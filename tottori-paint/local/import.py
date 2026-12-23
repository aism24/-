"""サーバーの最新の出荷リストを、「情報」シートにある工事の分だけ読み、塗装管理アプリへ取り込む。「出荷リスト取り込み.bat」から動かす。

サーバーの出荷リストは読むだけ(手元に写してから開く。書き込み・削除はしない)。
  python import.py            前に取り込んだときから変わった工事だけ取り込む
  python import.py --all      変わっていなくても取り込む
  python import.py 26-16      その工事だけ
  python import.py --check    読み取った件数を出すだけで、取り込まない
"""
import collections
import datetime as dt
import json
import os
import shutil
import sys
import tempfile

from common import HERE, gas, newest_list, settings, sources
from paint_excel import read_book

STATE = os.path.join(HERE, '取り込んだ記録.json')
LOG = os.path.join(HERE, '結果.txt')
FIELDS = 'key setsu block date part plant zu mark size len n weight kind shape made paint'.split()
lines = []


def say(text=''):
    print(text, flush=True)
    lines.append(text)


def main():
    check, everything = '--check' in sys.argv, '--all' in sys.argv
    say(f'出荷リストの取り込み　{dt.datetime.now():%Y/%m/%d %H:%M}')
    conf = settings()
    kojis, root = sources(conf)
    only = [a for a in sys.argv[1:] if not a.startswith('--')]
    state = {}
    if os.path.exists(STATE):
        with open(STATE, encoding='utf-8') as f:
            state = json.load(f)
    failed = False
    for koji in kojis:
        no = koji['no']
        if only and no not in only:
            continue
        say(f"[{no}] {koji['name']}")
        try:
            newest = newest_list(root, conf['出荷リストの場所'], no)
            if not newest:
                say('    出荷リストなし')
                continue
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
            gas(conf['GASのURL'], {'action': 'import', 'pass': conf['合言葉'], 'koji': no, 'name': koji['name'], 'file': name, 'products': products})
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
