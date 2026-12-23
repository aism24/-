"""「Excel保存の受付」の画面。「Excel保存の受付.bat」から動かす。中身は write.py。
「✕」で閉じようとすると確認を出す(黒い画面では止められないので、ウィンドウにしている)。
"""
import ctypes
import os
import queue
import threading
import tkinter as tk
import traceback
from tkinter import messagebox

TITLE = '鳥取塗装管理 Excel保存の受付'
ASK = '塗装結果のExcel保存ができなくなりますがOKですか？'


def main(root):
    import write
    lines, ended = queue.Queue(), threading.Event()
    root.geometry('860x340')
    top = tk.Label(root, text='受付中です。閉じないでください(最小化はかまいません)', font=('Yu Gothic UI', 13, 'bold'), bg='#217346', fg='white', pady=8)
    top.pack(fill='x')
    log = tk.Text(root, font=('Yu Gothic UI', 11), wrap='word', state='disabled', padx=10, pady=8)
    log.pack(fill='both', expand=True)

    def work():
        try:
            write.main()
        except Exception as e:
            write.say(f'【失敗】{e}')
        ended.set()

    def show():
        stopped = ended.is_set()        # 先に見てから残りを出す(最後の1行を落とさない)
        while not lines.empty():
            log.config(state='normal')
            log.insert('end', lines.get() + '\n')
            log.delete('1.0', 'end-2000l')
            log.config(state='disabled')
            log.see('end')
        if stopped and not write.STOP.is_set():
            top.config(text='このPCでは受け付けていません。この画面は閉じてかまいません', bg='#a61b1b')
        root.after(200, show)

    def close():
        if not ended.is_set() and not write.STOP.is_set():
            if not messagebox.askokcancel(TITLE, ASK, icon='warning', default='cancel', parent=root):
                return
            write.STOP.set()
        leave()

    def leave():
        if write.SAVING.is_set() and not ended.is_set():      # 書きかけのファイルを残さない
            top.config(text='今の保存が終わったら閉じます', bg='#a66a00')
            root.after(200, leave)
        else:
            os._exit(0)

    write.out = lines.put
    root.protocol('WM_DELETE_WINDOW', close)
    threading.Thread(target=work, daemon=True).start()
    show()


if __name__ == '__main__':
    ctypes.windll.shcore.SetProcessDpiAwareness(1)
    root = tk.Tk()
    root.title(TITLE)
    try:
        main(root)
    except Exception:
        messagebox.showerror(TITLE, '受付を始められませんでした。\n\n' + traceback.format_exc()[-800:])
        raise SystemExit(1)
    root.mainloop()
