# py/ — 共通の抽出 tdf-core/ の写し

**ここでは直さない。** `tdf-core/*.py` を直して `node tdf-core/sync.js` を実行すると書き換わる(手順は `tdf-core/README.md`)。

金物リストは、TDFを取り込むときにブラウザ内の Python(Pyodide 0.26.4)で梁は `tdf_app.extract_file()`、柱は `tdf_column.extract_file()` を動かし、
製品マーク・長さ・サイズ・本数・設計符号と「長さの確認」(推測・要確認)を使う。2026-12-24 より前の写し直しの記録は git の履歴にある。
