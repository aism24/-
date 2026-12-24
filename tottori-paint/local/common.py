"""import.py と write.py の両方で使うもの(設定、最新の出荷リストを探す、図面のリンク、GASとの通信)"""
import collections
import datetime as dt
import hashlib
import json
import os
import re
import urllib.request

from paint_excel import nfkc

FACTORY = '（工場記入版）'      # アプリが書いたExcelの名前に付ける。取り込みでは、これが付いたものを読まない
HERE = os.path.dirname(os.path.abspath(__file__))


def settings():
    with open(os.path.join(HERE, '設定.json'), encoding='utf-8-sig') as f:
        return json.load(f)


def folders(root):
    """進行中工事フォルダにある工事 {工事番号: フォルダ名から番号を除いた名前}"""
    found = {}
    for e in os.scandir(root):
        m = re.match(r'\d{2}-\d{2,3}[A-Z]?(?![0-9A-Za-z])', nfkc(e.name))
        if m and e.is_dir():
            found.setdefault(m[0], e.name[len(m[0]):].strip())
    return found


def newest_list(root, places, no):
    """名前の先頭6桁の日付がいちばん新しい出荷リスト。保存日時は前後することがあるので、同じ日付のときだけ使う"""
    found, factory = [], nfkc(FACTORY)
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
                    if m and factory not in nfkc(e.name) and e.is_file():
                        try:
                            dt.datetime.strptime(m[1], '%y%m%d')
                        except ValueError:
                            continue
                        st = e.stat()
                        found.append((m[1], st.st_mtime, st.st_size, e.path))
    return max(found) if found else None


_links = {'stamp': None, 'koji': {}}       # 前に読んだ図面のリンク。大きいので、ファイルが変わったときだけ読み直す


def drawing_links(path):
    """「実寸法師を開く」の検索用データから {工事番号: {(図番, 製品名): リンク}}。読めないときは None(リンクだけのために取り込みを止めない)"""
    if not path:
        return None
    try:
        st = os.stat(path)
        if _links['stamp'] != (path, st.st_mtime, st.st_size):
            with open(path, encoding='utf-8-sig') as f:
                body = f.read()
            koji = collections.defaultdict(dict)
            for r in json.loads(body[body.index('{'):body.rindex('}') + 1])['records']:
                link = r.get('drawingLink') or ''
                if link.startswith('jissun://'):
                    here, key = koji[nfkc(r['workNo'])], (nfkc(r['drawingNo']), nfkc(r['mark']))
                    here[key] = link if here.get(key, link) == link else ''      # 図面が1つに決まらないものは付けない
            _links.update(stamp=(path, st.st_mtime, st.st_size), koji=dict(koji))
        return _links['koji']
    except (OSError, ValueError, KeyError):         # 朝の更新で書いている途中など。次の回に読む
        return None


def links_mark(links, names):
    """リンクの中身を表す短い印。変わったら取り込み直す。頭の数字は、取り込む列を変えたときに上げる"""
    return '3-' + hashlib.md5(repr([sorted(links.items()), sorted(names.items())]).encode()).hexdigest()[:12]


def gas(url, body):
    req = urllib.request.Request(url, data=json.dumps(body).encode(), headers={'Content-Type': 'text/plain'})
    with urllib.request.urlopen(req, timeout=180) as res:
        answer = json.loads(res.read())
    if answer.get('status') != 'success':
        raise RuntimeError(answer.get('message', 'GASから返事がありません'))
    return answer
