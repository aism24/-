"""「実寸法師を開く」の検索用データに無い製品の図面を、図番と同じ名前の .tdf で補う。

工事の「正光施工図」の「詳細図」の下にある .tdf の場所を1時間ごとに調べ、「図面の場所.json」に残す(調べるのは write.py の裏の仕事)。
図番と同じ名前の図面(後ろに「　260723」などが付いたものも)が1つだけのときに使う。旧図・発行図などのフォルダは見ない。
"""
import collections
import concurrent.futures
import json
import os
import re
import urllib.parse

from common import HERE, gas
from paint_excel import nfkc

FILE = os.path.join(HERE, '図面の場所.json')
SKIP = ('旧', '発行', '出図', '履歴', '比較', 'CAD', 'DWG', 'PDF')
_kept = {'stamp': None, 'koji': {}}


def scan(koji):
    """工事フォルダの中の {図面の名前: [場所]}。1つでも読めないフォルダがあれば OSError(消えたと見間違えないように)"""
    def look(folder):
        with os.scandir(folder) as found:
            return [(e.name, e.path, e.is_dir()) for e in found]
    todo = [p for n, base, d in look(koji) if d and '正光施工図' in n for n2, p, d2 in look(base) if d2 and '詳細図' in n2]
    names = collections.defaultdict(list)
    with concurrent.futures.ThreadPoolExecutor(4) as pool:
        while todo:
            below = []
            for inside in pool.map(look, todo):
                for name, path, is_dir in inside:
                    if is_dir:
                        if not any(k in nfkc(name).upper() for k in SKIP):
                            below.append(path)
                    elif name.lower().endswith('.tdf'):
                        names[nfkc(name[:-4]).upper()].append(path)
            todo = below
    return names


def refresh(conf):
    """取り込んである工事の図面の場所を調べ直す。読めなかった工事は前のまま"""
    root = conf.get('図面のフォルダ')
    if not root:
        return
    want, kept = {k['no'] for k in gas(conf['GASのURL'], {'action': 'list'})['koji']}, load()
    now = {}
    for e in os.scandir(root):
        m = re.match(r'\d{2}-\d{2,3}[A-Z]?(?![0-9A-Za-z])', nfkc(e.name))
        if m and m[0] in want and e.is_dir():
            try:
                now[m[0]] = scan(e.path)
            except OSError:
                if m[0] in kept:
                    now[m[0]] = kept[m[0]]
    part = FILE + '.作成中'
    with open(part, 'w', encoding='utf-8') as f:
        json.dump(now, f, ensure_ascii=False)
    os.replace(part, FILE)


def load():
    """{工事番号: {図面の名前: [場所]}}。まだ調べていなければ空"""
    try:
        mark = os.stat(FILE).st_mtime_ns
        if _kept['stamp'] != mark:
            with open(FILE, encoding='utf-8') as f:
                _kept.update(koji=json.load(f), stamp=mark)
        return _kept['koji']
    except (OSError, ValueError):
        return _kept['koji']


def find(names, zu):
    """図番の図面へのリンク。1つに決まらなければ空"""
    zu = nfkc(zu).upper()
    if not zu:
        return ''
    paths = names.get(zu) or [p for n, ps in names.items() if n.startswith(zu) and not re.match(r'[0-9A-Z-]', n[len(zu):]) for p in ps]
    return link(paths[0]) if len(paths) == 1 else ''


def link(path):
    return 'jissun://' + urllib.parse.quote(path, safe="!'()*~")


def links():
    """場所を調べてある図面のリンク全部"""
    return {link(p) for names in load().values() for ps in names.values() for p in ps}
