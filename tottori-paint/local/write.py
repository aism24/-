"""アプリの「Excel保存」を受け取り、塗装日と担当者氏名を入れた出荷リストを保存する。「Excel保存の受付.bat」から、window.py の画面で動かす。
動かしている間は、10分ごとに新しい出荷リストと新しい工事を探して取り込み(import.py)、iPadで見る図面を新しくする(drawings.py)。

動かしている間、依頼を見に行く。最新の出荷リストを読み、アプリの記録を全部入れたものを、元と同じフォルダに
「元の名前（工場記入版）日時.xlsx」で書く。毎回べつのファイルになる。元の出荷リストは読むだけ。
設定.json の「ファイル名の頭」に文字を入れると、名前の頭に付く(デモのとき)。
  python write.py          閉じるまで受け付ける
  python write.py --once   今ある依頼だけ処理して終わる
"""
import collections
import datetime as dt
import importlib
import msvcrt
import os
import shutil
import sys
import tempfile
import threading
import time

import drawings
import places
from common import FACTORY, HERE, gas, newest_list, settings
from paint_excel import write_book

WAIT = 30          # 依頼を見に行く間隔(秒)
LOOK = 600         # 新しい出荷リストを探す間隔(秒)
PLACES = 3600      # 図面の場所を調べ直す間隔(秒)
take = importlib.import_module('import').run
STOP = threading.Event()        # 画面が閉じられる
SAVING = threading.Event()      # Excelを書いている間だけ立つ


def out(line):
    print(line, flush=True)


def say(text):
    out(f'{dt.datetime.now():%m/%d %H:%M:%S}　{text}')


def save(conf, no):
    state = gas(conf['GASのURL'], {'action': 'state', 'koji': no, 'version': ''})
    changes = {k: tuple(v[:3]) for k, v in state['marks'].items()}
    newest = newest_list(conf['進行中工事フォルダ'], conf['出荷リストの場所'], no)
    if not newest:
        raise RuntimeError('出荷リストが見つかりません')
    path = newest[3]
    stem = os.path.splitext(os.path.basename(path))[0]
    name = f"{conf.get('ファイル名の頭', '')}{stem}{FACTORY}{dt.datetime.now():%Y%m%d_%H%M%S}.xlsx"
    target = os.path.join(os.path.dirname(path), name)
    if os.path.exists(target):          # 今あるファイルには、何があっても上書きしない
        raise RuntimeError(f'同じ名前のファイルがもうあります: {name}')
    with tempfile.TemporaryDirectory() as tmp:
        src, dst, part = os.path.join(tmp, 'a.xlsx'), os.path.join(tmp, 'b.xlsx'), target + '.保存中'
        shutil.copyfile(path, src)
        _, notes, gone = write_book(src, dst, changes, state['people'])
        try:
            shutil.copyfile(dst, part)
            os.rename(part, target)
        except PermissionError:
            if os.path.exists(part):
                os.remove(part)
            raise RuntimeError('元の出荷リストのフォルダに書き込めません')
    warn = [n for n in notes if n.startswith(('計算式', '記録はある', '担当者氏名'))]
    # 書けなかった製品(出荷リストに無いもの)は、保存済みにしない
    records = [v[4] for k, v in state['marks'].items() if len(v) > 4 and k not in gone]
    return '　'.join([f'{name}(アプリの記録 {len(changes)}件)'] + warn), records


def once(conf):
    jobs = collections.defaultdict(list)
    for j in gas(conf['GASのURL'], {'action': 'excelJobs'})['jobs']:
        jobs[j['koji']].append(j['id'])
    for no, ids in jobs.items():
        SAVING.set()
        try:
            if STOP.is_set():       # 残りの依頼は、次に受付が開いたときに書く
                return
            say(f'[{no}] Excel保存を始めます')
            try:
                ok, (message, records) = True, save(conf, no)
            except Exception as e:
                ok, message, records = False, str(e), []
            say(f'[{no}] ' + ('保存しました ' if ok else '【失敗】') + message)
            gas(conf['GASのURL'], {'action': 'excelDone', 'ids': ids, 'ok': ok, 'message': message, 'records': records})
        finally:
            SAVING.clear()


def look(conf, told):
    """新しい出荷リストを取り込む。うまくいかなくても受付は止めず、次の回にやり直す。同じ知らせは繰り返さない"""
    try:
        failed = take(conf, say, quiet=True)
    except Exception as e:
        failed = {'取り込み': str(e)}
    for no, why in failed.items():
        if told.get(no) != why:
            say(f'[{no}] 【失敗】{why}')
    return failed


def find_places(conf):
    """図面の場所を、裏で1時間ごとに調べ直す(1分ほどかかるので、Excel保存を待たせない)"""
    said = ''
    while not STOP.is_set():
        try:
            places.refresh(conf)
            said = ''
        except Exception as e:
            if said != str(e):
                said = str(e)
                say(f'図面の場所を調べられません。1時間後にやり直します: {said}')
        STOP.wait(PLACES)


def draw(conf, told):
    """iPadで見る図面を送る。まだ残っていれば True。うまくいかなくても受付は止めず、次の回にやり直す"""
    try:
        more, why = drawings.send(conf, say), ''
    except Exception as e:
        more, why = False, str(e)
        if '不明なaction' in why:
            why = 'GASのコードが古いままです。新しい Code.gs を貼り付けて、新バージョンでデプロイしてください'
    if why and told.get('図面') != why:
        say(f'図面　【失敗】{why}')
    told['図面'] = why
    return more


def only_one():
    """受付は、どのPCでも合わせて1つだけ動かす。つかんだファイルを返す(閉じるか、PCが止まると外れる)"""
    path = os.path.join(HERE, '受付中.txt')
    f = open(path, 'a+', encoding='utf-8')
    f.seek(1000000)      # 中身を読むじゃまにならない、ずっと後ろをつかむ
    try:
        msvcrt.locking(f.fileno(), msvcrt.LK_NBLCK, 1)
    except OSError:
        with open(path, encoding='utf-8') as g:
            who = g.readline().strip()
        say(f'受付はもう動いています({who})。この画面は閉じてかまいません')
        return None
    f.seek(0)
    f.truncate()
    f.write(f'{os.environ.get("COMPUTERNAME", "")} {dt.datetime.now():%m/%d %H:%M} から\n')
    f.flush()
    return f


def main():
    conf = settings()
    if not conf['GASのURL']:
        raise RuntimeError('設定.json の「GASのURL」を入れてください')
    if '--once' in sys.argv:
        return once(conf)
    lock = only_one()       # 変数に持っている間だけ効く
    if not lock:
        return
    say('Excel保存の受付を始めました。出荷リストも10分ごとに確かめます。この画面は閉じないでください')
    threading.Thread(target=find_places, args=(conf,), daemon=True).start()
    down, told, next_look, next_draw, drawn = False, {}, 0, 0, {}
    while not STOP.is_set():
        try:
            once(conf)
            if down:
                say('つながりました')
            down = False
        except Exception as e:           # 通信が切れても止めず、次の回にやり直す
            if not down:
                say(f'つながりません。待っています: {e}')
            down = True
        if time.monotonic() >= next_look:
            told, next_look = look(conf, told), time.monotonic() + LOOK
        more = False
        if time.monotonic() >= next_draw and not STOP.is_set():
            more = draw(conf, drawn)
            next_draw = 0 if more else time.monotonic() + LOOK
        STOP.wait(1 if more else WAIT)


if __name__ == '__main__':
    sys.stdout.reconfigure(errors='replace')
    try:
        main()
    except KeyboardInterrupt:
        pass
    except Exception as e:
        say(f'【失敗】{e}')
        sys.exit(1)
