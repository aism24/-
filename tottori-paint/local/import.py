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
import unicodedata
import urllib.request

import openpyxl

HERE = os.path.dirname(os.path.abspath(__file__))
SETTINGS = os.path.join(HERE, '設定.json')
STATE = os.path.join(HERE, '取り込んだ記録.json')
LOG = os.path.join(HERE, '結果.txt')
MAIN_SHEET = re.compile(r'^リスト【(\d+節|リスト)】$')      # 「リスト【1節】 (2)」などの写しは見ない
nfkc = lambda s: unicodedata.normalize('NFKC', str(s)).strip()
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


def text(v):
    if v is None:
        return ''
    if isinstance(v, dt.datetime):
        return f'{v:%Y/%m/%d}'
    return str(v).strip()


def number(v, digits):
    return str(round(v, digits)) if isinstance(v, (int, float)) else ''


def columns(row, names, where):
    """見出しの名前 → 列。同じ名前が2つあるときは左(「塗装」は2つあり、左が区分)"""
    at = {}
    for i, v in enumerate(row):
        at.setdefault(nfkc(v) if v is not None else '', i)
    missing = [n for n in names if n not in at]
    if missing:
        raise RuntimeError(f'{where}に見出しがありません: {"、".join(missing)}')
    return at


def read_list(path):
    wb = openpyxl.load_workbook(path, read_only=True, data_only=True)
    try:
        sheet = lambda name: [r for r in wb[name].iter_rows(values_only=True)]
        notes = []
        # 建方日は「建方」シートの「日付」だけを使う(節シートには古い日付が残ることがある)
        rows = sheet('建方')
        at = columns(rows[1], ['ブロック', '日付'], '「建方」シート')
        dates = {}
        for r in rows[2:]:
            if r[at['ブロック']] is not None:
                dates.setdefault(text(r[at['ブロック']]), text(r[at['日付']]))

        # 節シートの加工日と、塗装(日付・済・×)
        marks = collections.defaultdict(list)
        for name in wb.sheetnames:
            if not MAIN_SHEET.match(name):
                continue
            rows = sheet(name)
            head = [nfkc(v) if v is not None else '' for v in rows[2]]
            at = columns(rows[2], ['図番', '製品名', '加工', '塗装'], f'「{name}」')
            paint = [i for i, v in enumerate(head) if v == '塗装']
            if len(paint) < 2:
                raise RuntimeError(f'「{name}」に塗装日の列がありません')
            for r in rows[3:]:
                if r[at['製品名']] is None:
                    continue
                made = text(r[at['加工']])
                made = made if re.match(r'\d', made) else ''
                marks[(text(r[at['図番']]), text(r[at['製品名']]))].append((made, text(r[paint[1]])))

        rows = sheet('ﾃﾞｰﾀ')
        need = ['ブロック', '部位', '加工先', '図番', '製品マーク', 'サイズ', '長さ', '本数', '重量', '塗装', '形状', '節/フロア']
        at = columns(rows[2], need, '「ﾃﾞｰﾀ」シート')
        products, seen, no_sheet, odd = [], collections.Counter(), [], []
        for r in rows[3:]:
            if r[at['製品マーク']] is None:
                continue
            g = lambda n: r[at[n]] if at[n] < len(r) else None
            zu, mark, block = text(g('図番')), text(g('製品マーク')), text(g('ブロック'))
            seen[(zu, mark)] += 1
            n = seen[(zu, mark)]
            # 図番も製品マークも同じ製品は、上から順に #2、#3 を付けて別の製品として扱う
            key = f'{zu}|{mark}' + (f'#{n}' if n > 1 else '')
            here = marks.get((zu, mark), [])
            if len(here) < n:
                no_sheet.append(f'{mark}(図番{zu})')
            made, painted = here[n - 1] if len(here) >= n else ('', '')
            if painted and painted not in ('×', '済') and not re.fullmatch(r'\d{4}/\d\d/\d\d', painted):
                odd.append(f'{mark}「{painted}」')
                painted = ''
            products.append([key, text(g('節/フロア')), block, dates.get(block, ''), text(g('部位')), text(g('加工先')), zu, mark,
                             text(g('サイズ')), number(g('長さ'), 3), text(g('本数')), number(g('重量'), 4), text(g('塗装')), text(g('形状')), made, painted])
        if not products:
            raise RuntimeError('「ﾃﾞｰﾀ」シートに製品がありません')
        for k, c in seen.items():
            if c > 1:
                notes.append(f'図番も製品マークも同じ製品が{c}件: {k[1]}(図番{k[0]})')
        if no_sheet:
            notes.append(f'節シートに無い製品{len(no_sheet)}件: ' + '、'.join(no_sheet[:10]))
        extra = [f'{k[1]}(図番{k[0]})の{"・".join(m[1] or "空欄" for m in v)}' for k, v in marks.items() if len(v) > seen[k]]
        if extra:
            notes.append(f'節シートのほうが行の多い製品{len(extra)}件(上の行を使用): ' + '、'.join(extra[:10]))
        if odd:
            notes.append(f'塗装の列が日付・済・×のどれでもない製品{len(odd)}件(未塗装として取り込み): ' + '、'.join(odd[:10]))
        no_date = sorted({p[2] for p in products if not p[3]})
        if no_date:
            notes.append('建方日の無いブロック: ' + '、'.join(no_date[:20]))
        return products, notes
    finally:
        wb.close()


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
                products, notes = read_list(copy)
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
