"""「Excel保存の受付」が開いているかを調べ、開け閉めする。Claudeが使う(2026-12-26 ユーザー指示)。
    python uketsuke.py          開いているか調べるだけ(何も変えない)
    python uketsuke.py open     このPCで開く(もうどこかで開いていれば何もしない)
    python uketsuke.py close    このPCの受付を閉じる
    python uketsuke.py restart  閉じて開き直す(設定.json や pyファイルを直したあと)
閉じるときは、人が「✕」→「OK」を押すのと同じ合図を送る。Excelを書いている途中なら、書き終えてから閉じる。強制終了はしない。
"""
import ctypes
import msvcrt
import os
import subprocess
import sys
import time
from ctypes import wintypes

HERE = os.path.dirname(os.path.abspath(__file__))
LOCK = os.path.join(HERE, '受付中.txt')
TITLE = '鳥取塗装管理 Excel保存の受付'         # window.py と同じ
user32 = ctypes.windll.user32


def is_open():
    """write.py の only_one と同じ場所をつかめるか試す。つかめたらすぐ放す(中身と更新日時は変わらない)"""
    if not os.path.exists(LOCK):
        return False
    with open(LOCK, 'r+b') as f:
        f.seek(1000000)
        try:
            msvcrt.locking(f.fileno(), msvcrt.LK_NBLCK, 1)
        except OSError:
            return True
        f.seek(1000000)
        msvcrt.locking(f.fileno(), msvcrt.LK_UNLCK, 1)
        return False


def who():
    with open(LOCK, encoding='utf-8') as f:
        return f.readline().strip()


def windows(kind):
    """このPCで開いている、受付の画面(TkTopLevel)か確認の画面(#32770)"""
    found = []

    @ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)
    def each(h, _):
        name, title = ctypes.create_unicode_buffer(64), ctypes.create_unicode_buffer(200)
        user32.GetClassNameW(h, name, 64)
        user32.GetWindowTextW(h, title, 200)
        if name.value == kind and title.value == TITLE:
            found.append(h)
        return True
    user32.EnumWindows(each, 0)
    return found


def wait(done, seconds):
    end = time.monotonic() + seconds
    while time.monotonic() < end:
        if done():
            return True
        time.sleep(0.5)
    return done()


def close():
    if not is_open():
        return True, '受付は閉じています'
    main = windows('TkTopLevel')
    if not main:
        return False, f'このPCの受付ではないので閉じられません。開いているのは: {who()}'
    for h in main:
        user32.PostMessageW(wintypes.HWND(h), 0x0010, 0, 0)            # WM_CLOSE(「✕」)
    if wait(lambda: windows('#32770'), 10):
        for h in windows('#32770'):
            user32.PostMessageW(wintypes.HWND(h), 0x0111, 1, 0)        # WM_COMMAND の IDOK(「OK」)
    if wait(lambda: not is_open(), 180):
        return True, '受付を閉じました'
    return False, '受付が閉じません。画面を見てください(保存の途中なら、終わってから閉じます)'


def start():
    if is_open():
        return True, f'受付はもう開いています: {who()}'
    exe = os.path.join(os.environ.get('LOCALAPPDATA', ''), 'Python', 'bin', 'pythonw.exe')
    line = f'"{exe if os.path.exists(exe) else "pythonw.exe"}" "{os.path.join(HERE, "window.py")}"'
    # Windowsに頼んで開く。Claudeのアプリの下で開くと、アプリの更新や終了と一緒に止まるため
    made = subprocess.run(['powershell', '-NoProfile', '-Command',
                           "(Invoke-CimMethod Win32_Process -MethodName Create -Arguments @{CommandLine=$env:UKETSUKE}).ReturnValue"],
                          env={**os.environ, 'UKETSUKE': line}, capture_output=True, text=True)
    if made.stdout.strip() != '0':
        return False, f'受付を開けませんでした: {made.stdout.strip()} {made.stderr.strip()[:300]}'
    if wait(lambda: is_open() and windows('TkTopLevel'), 60):
        return True, f'受付を開きました: {who()}'
    return False, '受付が開きません。画面にエラーが出ていないか見てください'


def main(what):
    if what == 'open':
        return start()
    if what == 'close':
        return close()
    if what == 'restart':
        ok, message = close()
        return start() if ok else (ok, message)
    return True, f'受付は開いています: {who()}' if is_open() else '受付は閉じています'


if __name__ == '__main__':
    sys.stdout.reconfigure(encoding='utf-8')
    ok, message = main(sys.argv[1] if len(sys.argv) > 1 else '')
    print(message)
    sys.exit(0 if ok else 1)
