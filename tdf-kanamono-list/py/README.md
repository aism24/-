# py/ — 長さを tdf-master-web と同じ方法で求めるための Python(写し)

- `tdf-master-web/index.html` の `<script id="py-…" type="text/python-src">` の中身を、そのままファイルにしたもの(2026-12-07、main e119120 時点。初回は 2026-11-20 d9693a3)。**ここでは編集しない。**
- 金物リストは、TDFを取り込むときにブラウザ内の Python(Pyodide 0.26.4、tdf-master-web と同じ版)で `tdf_app.extract_file()` を動かし、製品ごとの「長さ」だけを使う(製品名で対応させる)。
- tdf-master-web の長さの読み方が直ったら、同じ手順でここを写し直す(取り出し方は docs/apps/tdf-kanamono-list.md)。
- 2026-11-20: 柱モードの `py-tdf-column` も `tdf_column.py` として写した(ほかの4つは tdf-master-web の最新と同じことを確認)。柱の図面(製品の行が「図示」)は `tdf_column.extract_file()` で長さを求める。
- 2026-12-04: tdf-master-web の #1822(斜め梁の継手)・#1824(寸法線1本の長さが製品の範囲を覆うとき梁の全長。K3Ab-2B-01 の 3Ab-2sb70M-2 が 6000→8352.8・サイズ H-700x300x13x24)に合わせて写し直した(変わったのは tdf_master_extractor.py・tdf_app.py。PY_VER=20261204a)。
- 2026-12-07: tdf-master-web の #1830(K3Ab-2B-10 の長さ)・#1831(K3Ab-2B-18 の種別・間柱の継手)・#1832(K3Ab-2B-22 の長さ・K3Ab-2B-26 の継ぎ目の継手)に合わせて写し直した(変わったのは tdf_master_extractor.py・tdf_app.py。PY_VER=20261207a)。
- 2026-12-07: tdf-master-web の #1835(K3Ab-3B-03・04・15・17・21 の長さ・サイズ)・#1836(K3Ab-3B-07 の PL-9 除外・全長・サイズ)に合わせて写し直した(変わったのは tdf_master_extractor.py・tdf_app.py。PY_VER=20261207b)。
- 2026-12-07: tdf-master-web の #1840(梁モードのサイズの前後の空白〈全角含む〉を除く。K4A-3B-3・K4A-3B-11A)に合わせて写し直した(変わったのは tdf_app.py。PY_VER=20261207c)。
- 2026-12-07: tdf-master-web の #1845(数え直しで全長の候補が同じ本数なら全長を使う。26-17 D1M3G-08)に合わせて写し直した(変わったのは tdf_master_extractor.py。PY_VER=20261207d)。
- 2026-12-07: tdf-master-web の #1848(柱モード: 表の外の同じ高さの文字を製品の行に使わない・柱の上に立つ細い部材と中心線の組を上の細い部分にしない。26-19 K3Ab-1C)に合わせて写し直した(変わったのは tdf_column.py。PY_VER=20261207e)。
- 2026-12-22: tdf-master-web の #2080(文字の位置を「基準の位置」から求めた実際の文字の箱で測る。tdf_binary.py の _set_box・same_row・same_col ほか、resolve_rot を削除)に合わせて写し直した(5ファイルとも。PY_VER=20261222a)。test-tdf の金物リスト202図面で、金物リストが使うモード(梁=tdf_app、柱=tdf_column)の製品マーク・長さ・サイズ・本数・設計符号は写す前と全件同じ。
- 2026-12-22: tdf-master-web の #2093(#2080 の回帰〈正解Excel 14行〉の修正)に合わせて写し直した(変わったのは tdf_binary.py・tdf_master_extractor.py。PY_VER=20261222b)。test-tdf の金物リスト204図面で、金物リストが使うモード(梁=tdf_app、柱=tdf_column)の製品マーク・長さ・サイズ・本数・設計符号は写す前と全件同じ(柱の図面 EA2-1C-02・EB1-0C-04 を梁モードで読んだ長さだけ変わるが、金物リストでは使わない)。
- 2026-12-22: tdf-master-web の #2114(抽出の高速化と、使われない引数・項目の整理)に合わせて写し直した(変わったのは tdf_binary.py・tdf_app.py・tdf_column.py・tdf_master_extractor.py。PY_VER=20261222c)。test-tdf の212図面 × 梁・柱 = 424通りで、抽出結果は写す前と全件同じ。計算時間の合計は 38秒→21秒。
