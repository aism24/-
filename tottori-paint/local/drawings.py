"""iPad・携帯で見る図面(.tdf)を、GAS経由でGoogleドライブへ送る。write.py(受付)から動かす。

送るのは、塗装が残っている製品の図面だけ。GASの返す「要る図面」と「今ある図面」を比べて、
  無い・サーバーの更新日時が違う → 送る(差し替え)　／　要らなくなった・サーバーから消えた → ドライブの写しを消す
サーバーの図面は読むだけ。読むのは「実寸法師を開く」の検索用データと、places.py が工事のフォルダで見つけた .tdf だけ(GASの一覧にあるだけでは読まない)。
"""
import base64
import concurrent.futures
import datetime as dt
import gzip
import os
import re
import time
import urllib.parse

import places
from common import drawing_links, gas

ONCE = 8                    # 1回の通信で送る枚数
LIMIT = 8 * 1024 * 1024     # これより大きい図面は送らない


def place(link):
    return urllib.parse.unquote(link[len('jissun://'):])


def text(mtime):
    return f'{dt.datetime.fromtimestamp(mtime):%Y/%m/%d %H:%M:%S}'


def stamps(links):
    """{リンク: サーバーの更新日時}。1枚ずつ聞くと遅いので、フォルダごとにまとめて調べる。
    サーバーにつながるのにファイルが無ければ ''、つながらなければ None"""
    folders = {os.path.dirname(place(l)) for l in links}

    def look(folder):
        try:
            with os.scandir(folder) as found:
                return {e.name.lower(): text(e.stat().st_mtime) for e in found if e.name.lower().endswith('.tdf')}
        except FileNotFoundError:
            share = re.match(r'\\\\[^\\]+\\[^\\]+', folder)
            return {} if share and os.path.isdir(share[0] + '\\') else None
        except OSError:
            return None
    with concurrent.futures.ThreadPoolExecutor(6) as pool:
        inside = dict(zip(folders, pool.map(look, folders)))
    at = {}
    for l in links:
        folder, name = os.path.split(place(l))
        at[l] = None if inside[folder] is None else inside[folder].get(name.lower(), '')
    return at


def load(path, was):
    """図面の中身。書いている途中(読む前後で日時が違う)や、図面でないものは None"""
    try:
        before = os.stat(path)
        if before.st_size > LIMIT or text(before.st_mtime) != was:
            return None
        with open(path, 'rb') as f:
            body = f.read()
        same = os.stat(path).st_mtime == before.st_mtime
    except OSError:
        return None
    ok = body[:4] == b'TDF\0' or body[:4] == b'\xd0\xcf\x11\xe0'
    return base64.b64encode(gzip.compress(body)).decode() if ok and same else None


def send(conf, say, seconds=20):
    """seconds 秒を目安に送り、まだ残っていれば True を返す(その間に Excel保存の依頼を受けられるように、少しずつ送る)"""
    url = conf['GASのURL']
    links = drawing_links(conf.get('図面リンクのデータ'))
    if links is None:           # 朝の更新で書いている途中など。要らない図面と見間違えないように、何もしない
        return False
    trusted = {l for found in links.values() for l in found.values() if l.lower().endswith('.tdf')} | places.links()
    now = gas(url, {'action': 'drawings', 'skipKoji': conf.get('図面を送らない工事', []), 'skipPlants': conf.get('図面を送らない加工先', [])})
    want, have = {w['link']: w['koji'] for w in now['want'] if w['link'] in trusted}, {h['link']: h['stamp'] for h in now['have']}
    at = stamps(want)
    end = time.monotonic() + seconds        # 日時を調べ終わってから数える(サーバーが遅い日も、毎回少しは送れるように)
    drop = [l for l in have if l not in want or at[l] == '']
    todo = [l for l in want if at[l] and have.get(l) != at[l]]
    todo.sort(key=lambda l: l not in have)          # 差し替えを先に送る
    unread, count, sent = sum(v is None for v in at.values()), len(todo), 0
    while todo and time.monotonic() < end:
        part, todo, files = todo[:ONCE], todo[ONCE:], []
        with concurrent.futures.ThreadPoolExecutor(ONCE) as pool:
            bodies = list(pool.map(lambda l: load(place(l), at[l]), part))
        for l, data in zip(part, bodies):
            if data:
                files.append({'link': l, 'koji': want[l], 'stamp': at[l], 'data': data})
            else:
                unread += 1
        if files:
            gas(url, {'action': 'drawingsPut', 'files': files, 'drop': [], 'done': False})
            sent += len(files)
    # 全部を確かめられたときだけ「確認した時刻」を進める
    gas(url, {'action': 'drawingsPut', 'files': [], 'drop': drop, 'done': not todo and not unread})
    if sent or drop:
        say(f'図面　送信{sent}枚・削除{len(drop)}枚' + (f'　残り{len(todo)}枚は続けて送ります' if todo else ''))
    if unread and not todo and count:
        say(f'図面　読めなかったもの{unread}枚は、次の回にやり直します')
    return bool(todo)
