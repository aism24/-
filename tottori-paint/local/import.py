"""サーバーの最新の出荷リストを読み、塗装管理アプリへ取り込む。「出荷リスト取り込み.bat」から動かす。

サーバーの出荷リストは読むだけ(手元に写してから開く。書き込み・削除はしない)。
  python import.py            前に取り込んだときから変わった工事だけ取り込む
  python import.py --all      変わっていなくても取り込む
  python import.py --check    読み取った件数を出すだけで、取り込まない
"""
import collections
import datetime as dt
import json
import os
import re
import shutil
import sys
import tempfile
import urllib.request

from paint_excel import nfkc, read_book

HERE = os.path.dirname(os.path.abspath(__file__))
SETTINGS = os.path.join(HERE, '設定.json')
STATE = os.path.join(HERE, '取り込んだ記録.json')
LOG = os.path.join(HERE, '結果.txt')
FIELDS = 'key setsu block date part plant zu mark size len n weight kind shape made paint'.split()
lines = []


def say(text=''):
    print(text, flush=True)
    lines.append(text)


def newest_list(root, places, no):
    """名前の先頭6桁の日付がいちばん新しい出荷リスト。保存日時は前後することがあるので、同じ日付のときだけ使う"""
    found = []
    for koji in os.scandir(root):
        name = nfkc(koji.name)
        if not koji.is_dir() or not re.match(re.escape(no) + r'(?![0-9A-Za-z])', name):
            continue
        for place in places:
            base = os.path.join(koji.path, place)
            for folder in (base, os.path.join(base, '出来高更新')):
                if not os.path.isdir(folder):
                    continue
                for e in os.scandir(folder):
                    m = re.match(r'(\d{6})(?!\d).*出荷リスト.*出来高更新\.xlsx$', nfkc(e.name))
                    if m and e.is_file():
                        try:
                            dt.datetime.strptime(m[1], '%y%m%d')
                        except ValueError:
                            continue
                        st = e.stat()
                        found.append((m[1], st.st_mtime, st.st_size, e.path))
    return max(found) if found else None


def gas(url, body):
    req = urllib.request.Request(url, data=json.dumps(body).encode(), headers={'Content-Type': 'text/plain'})
    with urllib.request.urlopen(req, timeout=180) as res:
        answer = json.loads(res.read())
    if answer.get('status') != 'success':
        raise RuntimeError(answer.get('message', 'GASから返事がありません'))
    return answer


def main():
    check, everything = '--check' in sys.argv, '--all' in sys.argv
    say(f'出荷リストの取り込み　{dt.datetime.now():%Y/%m/%d %H:%M}')
    with open(SETTINGS, encoding='utf-8-sig') as f:
        conf = json.load(f)
    if not check and not (conf['GASのURL'] and conf['合言葉']):
        raise RuntimeError('設定.json の「GASのURL」と「合言葉」を入れてください')
    state = {}
    if os.path.exists(STATE):
        with open(STATE, encoding='utf-8') as f:
            state = json.load(f)
    failed = False
    for koji in conf['工事']:
        no = koji['番号']
        say(f"[{no}] {koji['名前']}")
        try:
            newest = newest_list(conf['進行中工事フォルダ'], conf['出荷リストの場所'], no)
            if not newest:
                raise RuntimeError('出荷リストが見つかりません')
            day, mtime, size, path = newest
            name, stamp = os.path.basename(path), [os.path.basename(path), mtime, size]
            say(f'    {name}　(保存 {dt.datetime.fromtimestamp(mtime):%Y/%m/%d %H:%M})')
            if state.get(no) == stamp and not everything and not check:
                say('    変わりなし')
                continue
            with tempfile.TemporaryDirectory() as tmp:
                copy = os.path.join(tmp, 'list.xlsx')
                shutil.copyfile(path, copy)
                found, notes = read_book(copy)
            products = [[p[f] for f in FIELDS] for p in found]
            painted = collections.Counter('塗装済' if p[15] not in ('', '×') else '対象外' if p[15] else '未塗装' for p in products)
            say(f"    製品{len(products)}件(塗装済{painted['塗装済']}・対象外{painted['対象外']}・未塗装{painted['未塗装']})")
            for n in notes:
                say(f'    ※ {n}')
            if check:
                continue
            gas(conf['GASのURL'], {'action': 'import', 'pass': conf['合言葉'], 'koji': no, 'name': koji['名前'], 'file': name, 'products': products})
            state[no] = stamp
            with open(STATE, 'w', encoding='utf-8') as f:
                json.dump(state, f, ensure_ascii=False, indent=1)
            say('    取り込みました')
        except Exception as e:
            failed = True
            say(f'    【失敗】{e}')
    return 1 if failed else 0


if __name__ == '__main__':
    sys.stdout.reconfigure(errors='replace')
    try:
        code = main()
    except Exception as e:
        say(f'【失敗】{e}')
        code = 1
    try:
        with open(LOG, 'w', encoding='utf-8-sig') as out:
            out.write('\n'.join(lines) + '\n')
    except OSError:
        pass
    sys.exit(code)
