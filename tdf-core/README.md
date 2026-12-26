# tdf-core — 図面(TDF)から製品の情報を読む共通の抽出(正本)

図番・製品マーク・設計符号・サイズ・長さ・本数(台数)・左(下)継手・右(上)継手・「長さの確認」(推測・要確認)を読む。
**この項目の読み方を直すのは、ここだけ。** アプリごとの写しは直さない。

| ファイル | 中身 |
|---|---|
| `tdf_binary.py` | TDF から線・文字・円弧などを取り出す |
| `tdf_app.py` | 梁の図面。`extract_file(path, filename)` |
| `tdf_column.py` | 柱・間柱の図面。`extract_file(path, filename)`(継手は 下継手・上継手) |
| `tdf_master_extractor.py`・`tdf_master_extractor_multi.py` | 梁の読み取りの部品 |
| `sync.js` | 写しを作る・確かめる |

## 使っているアプリ
| アプリ | 写しの場所 | 使う項目 |
|---|---|---|
| tdf-master-web | `index.html` の埋め込み、`scripts/`(PCで動かすとき用) | 全部 |
| tdf-kanamono-list | `py/` | 継手以外。金物の拾い出しは専用の `extract.js` |
| column-sekkai | `py/`(`tdf_app.py` 以外) | 図番・製品マーク(サイズが □ の製品。`names_only=True` で長さを計算しない)。部材ごとの長さ・フロア・継手は専用の `extract.js` |
| jissun-tankan-list | `py/`(`tdf_app.py` 以外) | 製品マーク(柱符号)、図番(ファイル名との照合)。`names_only=True` で長さを計算しない。短管の区間・板・手配書との照合は専用の `tankan_core.py`・`plate.py` |


## 直し方
1. `tdf-core/*.py` を直す。
2. `python3 -I <test-tdf>/core/run.py tdf-core` で前回値と比べる。変わった図面はすべて確かめる。
3. `node tdf-core/sync.js` で全アプリへ写す(金物リスト・コラム切開明細の `PY_VER`、短管リストの `CORE_VER` と `app.js?v=` も書き換わる)。
4. 金物リストの回帰(`node <test-tdf>/kanamono/run.js tdf-kanamono-list/extract.js`)と短管リストの回帰(`python3 -I <test-tdf>/tankan/run.py jissun-tankan-list/py`)も流す。
5. コミットの前に `node tdf-core/sync.js --check` が「同じです」になることを見る。GitHub でも自動で確かめる(`.github/workflows/tdf-core-sync.yml`)。
6. 本番のデプロイ前に、ローカルセッションで正解Excel全件の回帰確認をする(CLAUDE.md 6章)。デプロイは指示があったときに、使っているアプリをまとめて行う。

## アプリ側の決まり
- 読み方を足す・変えるときは、CLAUDE.md 6章「図面の読み取りの決まり」に従う。
- 上の項目を、アプリ側で読み直したり書き換えたりしない。間違いは tdf-core を直す。
- 「長さの確認」が「推測」「要確認」の製品は、どのアプリでも画面で知らせる。
- 「マークの確認」は、製品表の製品マークと1文字違う書き方が同じ図面の別の所(キープラン・断面図など)にある行にだけ付く(中身は別の書き方)。製品マークは製品表のまま変えない。今は tdf-master-web が画面で知らせる。
