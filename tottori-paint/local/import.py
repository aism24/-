"""鳥取サーバーの出荷リストを読み、塗装管理アプリへ取り込む。「出荷リスト取り込み.bat」と、write.py(10分ごと)から動かす。

取り込む工事: 「情報」シートにある工事と、サーバーに新しくできた工事(出荷リストの日付が NEW_DAYS 日以内のもの)。
前に取り込んだ出荷リストの名前・更新日時・リンクの印は「取り込み」シートにあり、どれも同じなら読まない。
図面のリンクは「実寸法師を開く」の検索用データ(設定.json の「図面リンクのデータ」)から、図番+製品名で探す。無ければ、図番と同じ名前の図面(places.py)。
サーバーの出荷リストは読むだけ(手元に写してから開く。書き込み・削除はしない)。
  python import.py            新しくなった工事だけ取り込む
  python import.py --all      変わっていなくても取り込む
  python import.py 26-16      その工事だけ
  python import.py --check    読み取った件数を出すだけで、取り込まない
"""
import collections
import datetime as dt
import os
import shutil
import sys
import tempfile

import places
from common import HERE, drawing_links, folders, gas, links_mark, newest_list, settings
from paint_excel import LIST, nfkc, read_book

NOTES = os.path.join(HERE, '取り込み結果')      # 工事ごとに、読み取った件数と気になった点を残す
NEW_DAYS = 60
FIELDS = 'key setsu block date part plant zu mark size len n weight kind shape made paint'.split()


def detail(p, links, names):
    """一覧に出す14列とリンク。未塗装の製品だけに付ける(塗装済は一覧に出ないので、送る量を減らす)。
    「リスト」シートに無い製品は、「ﾃﾞｰﾀ」シートで分かる列だけ入れる"""
    if p['paint']:
        return []
    cells = p['cells'] or {'加工先': p['plant'], '図番': p['zu'], '製品名': p['mark'], 'サイズ': p['size'], '製品長': p['len'], 'P': p['n'],
                           '重量': p['weight'], '塗装': p['kind'], '形状': p['shape']}
    return [cells.get(n, '') for n in LIST] + [links.get((nfkc(p['zu']), nfkc(p['mark']))) or places.find(names, p['zu'])]


def run(conf, say, only=(), everything=False, check=False, quiet=False):
    """取り込んで、うまくいかなかった工事 {工事番号: 理由} を返す。quiet=True は、変わりのない工事を書き出さない"""
    if not conf['GASのURL']:
        raise RuntimeError('設定.json の「GASのURL」を入れてください')
    root = conf['進行中工事フォルダ']
    if not os.path.isdir(root):
        raise RuntimeError(f'鳥取サーバーにつながりません: {root}')
    answer = gas(conf['GASのURL'], {'action': 'list'})
    if 'offices' not in answer:
        raise RuntimeError('GASのコードが古いままです。新しい Code.gs を貼り付けて、新バージョンでデプロイしてください')
    known, have = set(answer['known']), {k['no']: k for k in answer['koji']}
    since = f'{dt.date.today() - dt.timedelta(NEW_DAYS):%y%m%d}'
    failed, all_links = {}, drawing_links(conf.get('図面リンクのデータ'))
    if all_links is None and conf.get('図面リンクのデータ') and not quiet:
        say('図面のリンクのデータを読めません。リンクなしで進めます')
    for no, folder in sorted(folders(root).items(), reverse=True):
        if only and no not in only:
            continue
        name = have.get(no, {}).get('name') or folder
        try:
            newest = newest_list(root, conf['出荷リストの場所'], no)
            if not newest:
                if not quiet:
                    say(f'[{no}] {name}　出荷リストなし')
                continue
            day, mtime, _, path = newest
            file, updated = os.path.basename(path), f'{dt.datetime.fromtimestamp(mtime):%Y/%m/%d %H:%M:%S}'
            if no not in known and no not in have and day < since and not only:
                if not quiet:
                    say(f'[{no}] {name}　「情報」シートに無く、出荷リストも古いので取り込みません({file})')
                continue
            links, names = (all_links or {}).get(no, {}), places.load().get(no, {})
            old, links_are = have.get(no, {}), links_mark(links, names) if all_links is not None else ''
            if (old.get('file'), old.get('updated')) == (file, updated) and links_are in ('', old.get('links')) and not everything and not check:
                if not quiet:
                    say(f'[{no}] {name}　変わりなし({file})')
                continue
            with tempfile.TemporaryDirectory() as tmp:
                copy = os.path.join(tmp, 'list.xlsx')
                shutil.copyfile(path, copy)
                found, notes = read_book(copy)
            products = [[p[f] for f in FIELDS] + detail(p, links, names) for p in found]
            painted = collections.Counter('塗装済' if p[15] not in ('', '×') else '対象外' if p[15] else '未塗装' for p in products)
            text = [f'[{no}] {name}', f'    {file}　(更新 {updated})',
                    f"    製品{len(products)}件(塗装済{painted['塗装済']}・対象外{painted['対象外']}・未塗装{painted['未塗装']})",
                    f"    未塗装のうち図面のリンクあり{sum(len(p) > len(FIELDS) and p[-1] != '' for p in products)}件・「リスト」シートに無い{sum(not p['paint'] and not p['rows'] for p in found)}件"]
            notes = [f'    ※ {n}' for n in notes]
            if not check:
                gas(conf['GASのURL'], {'action': 'import', 'koji': no, 'name': name, 'file': file, 'updated': updated, 'links': links_are, 'products': products})
                text.append('    取り込みました' + ('' if no in have else '(新しい工事)'))
                os.makedirs(NOTES, exist_ok=True)
                with open(os.path.join(NOTES, no + '.txt'), 'w', encoding='utf-8-sig') as f:
                    f.write('\n'.join([f'{dt.datetime.now():%Y/%m/%d %H:%M}'] + text + notes) + '\n')
            for t in text + ([] if quiet else notes):
                say(t)
        except Exception as e:
            failed[no] = str(e)
            if not quiet:
                say(f'[{no}] {name}　【失敗】{e}')
    return failed


def main():
    print(f'出荷リストの取り込み　{dt.datetime.now():%Y/%m/%d %H:%M}', flush=True)
    only = [a for a in sys.argv[1:] if not a.startswith('--')]
    return 1 if run(settings(), lambda t: print(t, flush=True), only, '--all' in sys.argv, '--check' in sys.argv) else 0


if __name__ == '__main__':
    sys.stdout.reconfigure(errors='replace')
    try:
        code = main()
    except Exception as e:
        print(f'【失敗】{e}')
        code = 1
    sys.exit(code)
