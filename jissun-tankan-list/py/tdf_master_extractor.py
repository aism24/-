"""実寸法師(.tdf)から製品マスタ情報(図番・製品マーク・設計符号・サイズ・本数・
重量・長さ・左継手・右継手)を抽出するロジック。

2026-09-11、YK-AB01(普通梁)・WR-1G-1(斜め梁)の2ファイルの実機解析で確立した
ルールをコード化したもの。適用範囲はこの2パターンの検証に基づく。

前提となる図面構造:
  - 製品情報は「製品マーク | 設計符号 | サイズ | 本数(N台) [| 重量(N.Nkg)]」という
    横並びテーブルとして、pad=0の通常テキストで描画されている。
  - 図番はタイトル欄のテキスト(高さH=100前後、他の注記より大きい)。
  - 「長さ」は、製品マーク〜本数のX範囲・製品マークのYより上にある数値寸法群の
    うち、(a)図面の主軸方向に沿う直線と長さが一致する本数が最多で、
    (b)出現回数が多すぎる値(取付ピッチ)は原則除外するが、他の系列との合計が
    一致するなら復活する、という手順で1つに絞り込む。
  - 「左継手・右継手」は、長丸(半径が一致し開始角の差が180度の円弧ペア)の
    中心に対応するテキストを候補とし、回転後座標で同じY(勾配)を持つペアを
    その製品の継手とみなし、X(回転後)の小さい方を左、大きい方を右とする。
"""
from __future__ import annotations

import collections
import math
import re
import unicodedata
from dataclasses import dataclass

import tdf_binary as tb


# ---------------------------------------------------------------------------
# 共通ユーティリティ
# ---------------------------------------------------------------------------

def _try_float(s: str | None) -> float | None:
    if s is None:
        return None
    try:
        return float(s)
    except ValueError:
        return None


# 断面種別の接頭辞。2026-09-15、「TDF＿マスタ作成」スプレッドシートの
# 設定シート(サイズ／重量対応表、4016件)を全件突き合わせて確定した一覧
# (ボルト類[12GSHTB/F10T等]・フラットバー[FB]・PI[プレート系]は対象外、
# ユーザー確認済み)。H系統(HF/HFT/HY/HYT)・L系統(LH)は接頭辞が長い方を
# 先に置く必要はない(全体一致に失敗すれば他の候補へバックトラックされる
# ため)が、可読性のため長い接頭辞を先に並べている。
# 2026-09-16、KIX01現場`S-1 R1G-07`で`MHY-1200x500x22x40`という表記
# (`M`+H系統)が実データで初めて確認されたため追加。
# 2026-10-29、N2B-36〜42の間柱`2L-75x75x9`(L形鋼2枚)を追加。サイズと
# 認識されず「マーク|設計符号|本数」の3項目の表として1列ずれて読まれていた。
# 2026-11-09、26-16 EB3-EVM1B-04 の角形鋼管`□-100x100x3.2`を追加。同じく
# 3項目の表として読まれ、製品マーク以降が1列ずれていた。
# 2026-11-09、26-12 2B-81 のブレース`2LS-75x75x6`(L形鋼2枚)を追加。同じく
# 1列ずれていた。
SIZE_PATTERN = re.compile(
    r"^(2LS|2L|BBOX|BCP|BCR|BOX|BH|BT|CT|C|MHY|HFT|HYT|HF|HY|H|I|LH|L|P|SH|TH|[0-9]+φ|\[|角|□)[\-‐]?\s*[0-9]"
)

# 「同じ行」とみなすY座標の許容誤差。当初1.0(ほぼ完全一致)だったが、
# WA1-1B-02Aで、同じ行のはずのマーク+本数セル(Y=10984.3)と設計符号+
# サイズセル(Y=10978.0)の間に6.3程度のズレがあり、行として認識されず
# 2マーク(WA11-1TB441-5/6)が丸ごと欠落する不具合があった(2026-09-14)。
# 行間隔は実測240前後あるため、10.0に広げても別の行と混同するリスクは
# 十分小さい。
SAME_ROW_Y_TOLERANCE = 10.0


def _looks_like_size(text: str) -> bool:
    return bool(SIZE_PATTERN.match(text.strip()))


# ---------------------------------------------------------------------------
# 製品情報テーブルの検出
# ---------------------------------------------------------------------------

@dataclass
class ProductRow:
    mark: str
    design_code: str | None
    size: str | None
    count: str | None
    weight: str | None
    x_mark: float  # 製品マークの文字の左端(2026-12-22 から実際の文字の箱。以前は記録の座標)
    x_next: float  # 本数セルの文字の横の中央(長さ判定のX範囲右端に使う)
    # y = 本数セルの文字の上端(この行より上を図とみなす)。表の文字はほとんど上の基準
    # (本数は上中央、製品マーク・設計符号・サイズは左上)で書かれ、以前の記録の座標と同じ値になる
    y: float
    length: float | None = None
    # True: find_product_rows_no_size(「マーク|設計符号|本数」3項目パターン)由来の行。
    # この行だけ、継手・サイズの判定を別の専用ロジック(determine_joints_no_size等)に
    # 振り分ける(既存の4項目パターン向けdetermine_length等は一切変更しない)。
    # デフォルトFalseのため、既存のfind_product_rows/find_product_rows_shared_groupが
    # 作る行には影響しない(2026-09-16、KIX01現場`N-1 2G-05`対応)。
    size_missing: bool = False


def find_product_rows(tdf: tb.TdfData) -> list[ProductRow]:
    """「N台」セルを起点に、同じ行の製品マーク・設計符号・サイズを逆算して集める。

    本体・参照のどちらも行の起点になり得るため、resolve_text()で文字列を解決した
    上で、実際の配置座標(重複しない)ごとに1行として扱う。
    """
    dai_cells = []
    for r in tdf.texts:
        if r.rot != 0:
            continue
        text = tdf.resolve_text(r)
        if text and tb.is_dai_cell(text):
            dai_cells.append(r)

    rows: list[ProductRow] = []
    for dai in dai_cells:
        # 同じ行とみなせるY範囲で、Xがdaiより小さい通常テキスト(rot=0)を
        # 集めて左から並べる
        same_row = [
            r for r in tdf.texts
            if r.rot == 0 and tb.same_row(r, dai, SAME_ROW_Y_TOLERANCE) and r.cx < dai.cx and tdf.resolve_text(r)
        ]
        same_row.sort(key=lambda r: r.cx)
        if len(same_row) < 3:
            continue
        # 直近3つを [製品マーク, 設計符号, サイズ] の順とみなす(サイズがdaiに一番近い)
        size_rec, code_rec, mark_rec = same_row[-1], same_row[-2], same_row[-3]
        # 設計符号とサイズの間に1文字の書き込み(26-16 WB1-2G-03 の「N」「Ｂ」)が
        # あると、それを製品マーク・設計符号と取り違える。1文字の文字を飛ばして
        # 左に2つ残るときだけ、その2つを製品マーク・設計符号にする。
        before = [r for r in same_row[:-1] if len(tdf.resolve_text(r).strip()) > 1]
        if len(before) >= 2 and len(before) < len(same_row) - 1:
            code_rec, mark_rec = before[-1], before[-2]
        elif all(len(tdf.resolve_text(r).strip()) == 1 for r in (code_rec, mark_rec)):
            # 1文字の書き込み(材質の印「N」「B」)だけが残るのは、製品マークの欄が空の表(2026-12-26、
            # 26-14 の NRB-02A。「RSB1500AP | N B | BH-… | 1台」で、製品「N」・設計符号「B」になっていた)。
            # 製品マークが分からないので行にしない。
            continue
        size_text = tdf.resolve_text(size_rec)
        if not _looks_like_size(size_text):
            continue
        # 製品マークの位置に「N台」(隣の表の本数)が来たものは製品の行ではない
        # (26-16 の EA1-2B-06: 製品マークが行から下にずれて書かれ、左の表の「1台」を
        # 製品マークと読んでいた。ITM.xlsx の照合で判明)。find_product_rows_offset_mark で読む。
        if tb.is_dai_cell(tdf.resolve_text(mark_rec)):
            continue

        # 重量(daiより右、ほぼ同じY、"N.Nkg"形式)があれば拾う。重量セルは本数セルと
        # 数ピクセル分Yがずれることがあるため、許容幅を広めに取る。
        weight_text = None
        same_row_right = [
            r for r in tdf.texts
            if r.rot == 0 and abs(r.cy - dai.cy) < 100.0 and r.cx > dai.cx and tdf.resolve_text(r)
        ]
        same_row_right.sort(key=lambda r: r.cx)
        if same_row_right:
            cand = tdf.resolve_text(same_row_right[0])
            if cand and cand.rstrip().endswith("kg"):
                weight_text = cand

        rows.append(ProductRow(
            mark=tdf.resolve_text(mark_rec), design_code=tdf.resolve_text(code_rec),
            size=size_text, count=tdf.resolve_text(dai), weight=weight_text,
            x_mark=mark_rec.left, x_next=dai.cx, y=dai.top,
        ))

    rows.sort(key=lambda r: r.x_mark)
    return rows


def dai_key(dai) -> tuple[float, float]:
    """「N台」セルを見分けるキー(ProductRow の x_next・y と同じ値。2026-12-22)。"""
    return (round(dai.cx, 1), round(dai.top, 1))


OFFSET_MARK_DY = 130.0  # 製品マークが本数の行からずれて書かれていてもよい上下の幅(行の間隔240の約半分)
_MARK_LIKE = re.compile(r"^[A-Za-z0-9]+(?:-[A-Za-z0-9]+)+$")


def find_product_rows_offset_mark(
    tdf: tb.TdfData, existing_positions: set[tuple[float, float]] | None = None,
) -> list[ProductRow]:
    """製品マークが本数の行から少し上下にずれて書かれた行(ほかの読み方で使われなかった
    「N台」だけを対象にする)。

    26-16 の EA1-2B-06: EA12-2B35-51〜54 の製品マークが「1台」の行より60下に書かれ、
    同じ行の文字として読めず、4製品が抜けていた(ITM.xlsx の照合で判明)。-53・-54 は
    2行で設計符号・サイズを共有し、その文字は2行の真ん中(120ずれ)にある。

    「N台」から左へ、同じ高さの直前の「N台」より右の範囲で、上下 OFFSET_MARK_DY 以内の
    文字を見る。サイズの文字とその左の設計符号(サイズと同じ高さ)があり、さらに左で一番
    近い製品マークらしい文字(英数字とハイフン)を製品マークにする。

    「N台」だけが小さい文字の表もある(2026-12-26、26-16 の WB1-PHB-01。マークは高さ120、本数は90で、
    上端がそろう)。左の表の「N台」は文字の高さが違っても境目とし(以前は境目にならず、WB11-PHB44z-11 の
    行が左の表の WB11-PHB44z-2 になっていた)、上下のずれは中央・上端・下端の近い方で測る。
    """
    def dy(r, d):
        return min(abs(r.cy - d.cy), abs(r.top - d.top), abs(r.bottom - d.bottom))

    existing_positions = existing_positions or set()
    dais = [r for r in tdf.texts if r.rot == 0 and tdf.resolve_text(r) and tb.is_dai_cell(tdf.resolve_text(r))]
    rows: list[ProductRow] = []
    for dai in dais:
        if dai_key(dai) in existing_positions:
            continue
        prev_x = max((d.cx for d in dais if d.cx < dai.cx and dy(d, dai) < SAME_ROW_Y_TOLERANCE), default=None)
        win = [r for r in tdf.texts
               if r.rot == 0 and r.cx < dai.cx and (prev_x is None or r.cx > prev_x)
               and dy(r, dai) <= OFFSET_MARK_DY and tdf.resolve_text(r)
               and not tb.is_dai_cell(tdf.resolve_text(r))]
        sizes = [r for r in win if _looks_like_size(tdf.resolve_text(r))]
        if not sizes:
            continue
        size_rec = min(sizes, key=lambda r: (dy(r, dai), -r.cx))
        codes = [r for r in win if r.cx < size_rec.cx and tb.same_row(r, size_rec, SAME_ROW_Y_TOLERANCE)]
        if not codes:
            continue
        code_rec = max(codes, key=lambda r: r.cx)
        marks = [r for r in win if r.cx < code_rec.cx and r is not size_rec
                 and _MARK_LIKE.match(unicodedata.normalize("NFKC", tdf.resolve_text(r)).strip())
                 and not _looks_like_size(tdf.resolve_text(r))]
        if not marks:
            continue
        mark_rec = max(marks, key=lambda r: r.cx)
        # 製品マークは、同じ列の「N台」のうちこの「N台」に一番近いこと(2行の表で取り違えない)
        col = [d for d in dais if tb.same_col(d, dai, 1.0)]
        if min(col, key=lambda d: abs(d.cy - mark_rec.cy)) is not dai:
            continue
        rows.append(ProductRow(
            mark=tdf.resolve_text(mark_rec), design_code=tdf.resolve_text(code_rec),
            size=tdf.resolve_text(size_rec), count=tdf.resolve_text(dai), weight=None,
            x_mark=mark_rec.left, x_next=dai.cx, y=dai.top,
        ))
    rows.sort(key=lambda r: r.x_mark)
    return rows


_H_TYPE_PREFIX = re.compile(r"^(2LS|2L|BBOX|BCP|BCR|BOX|BH|BT|CT|C|MHY|HFT|HYT|HF|HY|H|I|LH|L|SH|TH)")


def _is_code_not_size(text: str) -> bool:
    """H形鋼などの接頭辞で始まるが、「x」(寸法の区切り)が無い文字は、サイズでなく設計符号。
    (2026-11-11、26-17 B1M2B-05。設計符号「TH441」がサイズの書き方「TH-441x…」と同じ形とみなされ、
    製品の行が読み飛ばされて0行になった。サイズには必ず幅や厚さの「x」が入る。)"""
    t = unicodedata.normalize("NFKC", text).strip()
    return bool(_H_TYPE_PREFIX.match(t)) and not re.search(r"[xX×*]", t)


def find_product_rows_no_size(
    tdf: tb.TdfData, existing_positions: set[tuple[float, float]] | None = None,
) -> list[ProductRow]:
    """「製品マーク | 設計符号 | 本数(N台)」の3項目パターン(サイズ省略)を検出する。

    `find_product_rows`(4項目: マーク・設計符号・サイズ・本数)では見つからない
    「N台」セルを対象に、直近2つを[設計符号, マーク]とみなす。サイズが元々
    描かれていない図面(2026-09-16、KIX01現場`N-1 2G-05`で発覚)に対応する。

    同じY(行)に複数の「N台」セルが離れて並ぶ図面では、単純に「daiより
    小さい全X」を対象にすると、手前の別の製品の本数・マーク等まで巻き込んで
    しまう(例: マーク単体の行が2つ、同じYに離れて存在する場合)。これを
    避けるため、同じY(行)にある**直前の**「N台」セルより右側だけを検索範囲
    とする(直前の「N台」が無ければ従来通り無制限)。
    """
    existing_positions = existing_positions or set()

    dai_cells = []
    for r in tdf.texts:
        if r.rot != 0:
            continue
        text = tdf.resolve_text(r)
        if text and tb.is_dai_cell(text):
            if dai_key(r) in existing_positions:
                continue
            dai_cells.append(r)

    # 同じ行の「N台」セル(直前の境界を求める)
    all_dais = [r for r in tdf.texts if r.rot == 0 and tb.is_dai_cell(tdf.resolve_text(r))]

    rows: list[ProductRow] = []
    for dai in dai_cells:
        prev_x = max(
            (r.cx for r in all_dais if r.cx < dai.cx and tb.same_row(r, dai, 0.1)), default=None,
        )
        same_row = [
            r for r in tdf.texts
            if r.rot == 0 and tb.same_row(r, dai, SAME_ROW_Y_TOLERANCE)
            and r.cx < dai.cx and (prev_x is None or r.cx > prev_x)
            and tdf.resolve_text(r)
        ]
        same_row.sort(key=lambda r: r.cx)
        if len(same_row) < 2:
            continue
        code_rec, mark_rec = same_row[-1], same_row[-2]
        code_text = tdf.resolve_text(code_rec)
        if re.match(r"^(G?PL|FB)-?\d", tdf.resolve_text(mark_rec).strip()):
            # 板の表記(PL-9 など)は製品マークにしない(2026-12-07、K3Ab-3B-07。設計符号の欄が無い小さな表
            # 「3Ab-3csb40M-1-1 | 1台」の左の引き出しの文字 PL-9 を製品マークとして読んでいた。ユーザー指示: 除外)
            continue
        if _looks_like_size(code_text) and not _is_code_not_size(code_text):
            # サイズが実は描かれていた(3つ目が本来のサイズ)=4項目パターンの
            # 対象であり、既にfind_product_rowsで処理されているはず。ここでは
            # 二重集計を避けるため無視する。
            continue

        rows.append(ProductRow(
            mark=tdf.resolve_text(mark_rec), design_code=code_text,
            size=None, count=tdf.resolve_text(dai), weight=None,
            x_mark=mark_rec.left, x_next=dai.cx, y=dai.top,
            size_missing=True,
        ))

    rows.sort(key=lambda r: r.x_mark)
    return rows


_DRAWING_NUMBER_PATTERN = re.compile(r"^[A-Za-z][A-Za-z0-9\-]{2,19}$")

# ラベル(「図面番号」)近傍の候補にのみ適用する緩和版パターン。現場によっては
# 図番の区切りに半角/全角スペースが使われることがある(例: "N-1 2G-5"が
# "N-1 2G-5"のようにスペースを含んだ1つのテキストとして描画される)。
# ページ全体を対象とするフォールバック(文字高さ最大)にこの緩和を適用すると、
# スペースを含む無関係な注記(タイトル欄の他の項目等)まで拾ってしまう
# リスクが上がるため、緩和はラベルとの位置的な近さで絞り込んだ候補にのみ
# 適用する(2026-09-16、KIX01現場の`N-1 2G-05`で図番が読み取れない問題を
# 受けて追加)。
_DRAWING_NUMBER_PATTERN_LOOSE = re.compile(r"^[A-Za-z][A-Za-z0-9\- 　]{2,19}$")


def _find_zumenbango_label_pos(tdf: tb.TdfData) -> tuple[float, float] | None:
    """「図」「面」「番」「号」の4文字が同じY・等間隔でX方向に連続して並ぶ
    箇所(タイトル欄の「図面番号」ラベルそのもの)を探し、その(Y, X中心)を
    返す。単独の「図」「面」等の文字が他の場所にも現れることがあるため、
    4文字が実際に連続しているものだけを対象にする。"""
    chars: dict[str, list] = {"図": [], "面": [], "番": [], "号": []}
    for r in tdf.texts:
        text = tdf.resolve_text(r)
        if text and r.rot == 0 and text.strip() in chars:
            chars[text.strip()].append(r)

    if not all(chars.values()):
        return None

    for zu in chars["図"]:
        row = [zu]
        cur = zu
        for nextchar in ("面", "番", "号"):
            cand = [
                r for r in chars[nextchar]
                if tb.same_row(r, zu, 1.0) and cur.cx < r.cx < cur.cx + cur.h * 3
            ]
            if not cand:
                break
            cur = min(cand, key=lambda r: r.cx)
            row.append(cur)
        else:
            # 位置は文字の箱の中央(2026-12-22 から実際の文字の箱。以前は記録の座標)
            return (sum(r.cy for r in row) / len(row), sum(r.cx for r in row) / len(row))
    return None


_FILENAME_SEPARATORS = (" ", "　", "_", "(", "（")


def _drawing_number_from_filename(tdf: tb.TdfData, filename: str) -> str | None:
    """ファイル名の先頭と一致する図面の文字を図番として返す。

    ファイル名が「1C-01　261023.tdf」のように図番で始まるとき、図面の文字の中から
    ファイル名の先頭(全体、または区切り文字の直前まで)と一致するものを探す。
    返すのは図面に書かれた文字で、ファイル名そのものは図番にしない。
    一致する文字が複数あれば長いものを優先し、同じ長さなら右下(表題欄の側)に
    近いものを採る。一致が無ければNoneを返し、従来の判定に任せる。

    2026-11-02、26-12 C棟の柱詳細図1C-01で、表題欄に「図面番号」ラベルが無く、
    図番「1C-01」が数字で始まるため候補にならず、階の名前「CB1FL」を図番として
    いた問題を受けて追加。"""
    stem = filename.replace("\\", "/").rsplit("/", 1)[-1]
    if stem.lower().endswith(".tdf"):
        stem = stem[:-4]
    stem = stem.strip()
    matches = []
    for r in tdf.texts:
        if r.text is None or r.rot != 0:
            continue
        t = r.text.strip()
        if not t or t.isdigit() or not stem.startswith(t):
            continue
        if len(stem) > len(t) and not stem[len(t)].startswith(_FILENAME_SEPARATORS):
            continue
        matches.append(r)
    if not matches:
        return None
    matches.sort(key=lambda r: (-len(r.text.strip()), -r.cx, r.cy))
    return matches[0].text.strip()


def find_drawing_number(tdf: tb.TdfData, filename: str | None = None) -> str | None:
    """タイトル欄の図番らしきテキストを推定する。

    ファイル名が渡されたときは、ファイル名の先頭と一致する図面の文字を最優先する
    (_drawing_number_from_filename)。

    まず「図面番号」ラベル(4文字が連続して並ぶ箇所)を探し、その近く
    (Y座標の差が500mm以内)にある英数字+ハイフンの候補の中で、ラベルに
    最もX方向で近いものを図番として採用する。ラベルが見つからない場合や
    近くに候補が無い場合は、従来通り文字高さが最も大きいものを採用する
    (フォールバック)。

    2026-09-14、鳥取現場図面EA1-1G-14で、製品テーブルの「設計符号」欄が
    たまたまタイトル欄の図番と同じ文字高さだったため誤って設計符号の方を
    採用してしまう問題が発覚し、位置情報(ラベルとの近さ)を優先する方式に
    改訂した。"""
    if filename:
        from_name = _drawing_number_from_filename(tdf, filename)
        if from_name is not None:
            return from_name

    candidates = []
    for r in tdf.texts:
        if r.text is None or r.rot != 0:
            continue
        t = r.text.strip()
        if _DRAWING_NUMBER_PATTERN.match(t) and not t.isdigit():
            candidates.append(r)

    label_pos = _find_zumenbango_label_pos(tdf)
    if label_pos is not None:
        label_y, label_x = label_pos
        # ラベル近傍だけは緩和版パターン(スペース許容)で候補を探し直す。
        # 緩和版は非緩和版を包含するため、従来一致していたものは変わらず
        # 一致し続ける。
        near = []
        for r in tdf.texts:
            if r.text is None or r.rot != 0:
                continue
            t = r.text.strip()
            if not t or t.isdigit():
                continue
            if not _DRAWING_NUMBER_PATTERN_LOOSE.match(t):
                continue
            if abs(r.cy - label_y) < 500.0:
                near.append(r)
        if near:
            near.sort(key=lambda r: abs(r.cx - label_x))
            return near[0].text.strip()

    if not candidates:
        return None
    candidates.sort(key=lambda r: -r.h)
    return candidates[0].text.strip()


# ---------------------------------------------------------------------------
# 「長さ」の判定
# ---------------------------------------------------------------------------

def _axis_key(rot_deg: float, xr: float, yr: float) -> tuple[str, float]:
    r = rot_deg % 180
    if r > 90:
        r = 180 - r
    if r < 45:
        return ("yr", round(yr, 0))
    return ("xr", round(xr, 0))


def _main_axis_by_lines(tdf, items, rot_counts, x_min, x_max, y_ref, y_max):
    """determine_length の主軸(度)。文字の向きごとに、その向きの寸法の値(同じ値は1回)と同じ長さ(±0.5)・
    同じ向き(5°以内)の範囲の中の直線の本数を合計し、多い向き。同じなら文字全部の数(rot_counts)が多い向き。"""
    by_len: dict[int, list] = {}
    for ln in tdf.lines:
        mid_x = (ln.x1 + ln.x2) / 2
        if not (x_min <= mid_x <= x_max and ln.y1 > y_ref and ln.y2 > y_ref
                and (y_max is None or (ln.y1 < y_max and ln.y2 < y_max))):
            continue
        ang = math.degrees(math.atan2(ln.y2 - ln.y1, ln.x2 - ln.x1)) % 180
        by_len.setdefault(round(ln.length), []).append((ln.length, ang))
    backed: dict[float, int] = {}
    seen = set()
    for _t, v, _x, _y, rot, _xr, _yr in items:
        key = round(math.degrees(rot), 1)
        if (key, round(v, 1)) in seen:
            continue
        seen.add((key, round(v, 1)))
        deg = math.degrees(rot) % 180
        n = 0
        for k in (round(v) - 1, round(v), round(v) + 1):
            for length, ang in by_len.get(k, ()):
                d = abs(ang - deg)
                if abs(length - v) < 0.5 and min(d, 180 - d) <= 5.0:
                    n += 1
        if n:
            backed[key] = backed.get(key, 0) + n
    return max(rot_counts.items(), key=lambda kv: (backed.get(kv[0], 0), kv[1]))[0]


def determine_length(tdf: tb.TdfData, x_min: float, x_max: float, y_ref: float,
                      min_value: float = 300.0, y_max: float | None = None,
                      line_backed_max: bool = False) -> tuple[float | None, dict]:
    """製品のX範囲・Y範囲内から「長さ」を1つに絞り込む。

    `y_max`を指定すると、Y範囲の上限をそこで打ち切る(1枚の図面に梁の
    立面が2段に描かれている場合、下段の行から見て上段の行より上は
    別の梁の寸法線なので含めてはいけない。2026-09-14追加)。指定が無い
    場合は従来通り上方向は無制限。

    戻り値: (長さの値 or None, デバッグ情報dict)
    """
    seen_coords = set()
    items = []  # (text, value, x, y, rot, xr, yr)
    for r in tdf.texts:
        text = tdf.resolve_text(r)
        v = _try_float(text)
        if v is None:
            continue
        # 範囲に入るかは文字の書き始め(回転前の左下 ox・oy)で見る。範囲の左端は製品マークの書き始め
        # (箱の左端)なので、寸法の文字も書き始めで比べる(2026-12-22、26-19 K3Ab-M4B-09。箱の中央で
        # 見ると、範囲の17左から書かれた隣の寸法 507.9 が入り、同じ線の文字が3つになって取付ピッチと
        # みなされ、正しい長さ 1143.2 が消えた)。同じ寸法線の系列(取付ピッチ)を見分ける回転後の座標も
        # 書き始めから求める(基準の位置が違っても、同じ線に並ぶ文字は回転後の y がそろう)。
        # 角度は参照の文字も自分の記録の値(2026-12-22 から。以前は記録の座標・写し元の角度)
        if not (x_min <= r.ox <= x_max and r.oy > y_ref and (y_max is None or r.oy < y_max)):
            continue
        key = (round(r.cx, 1), round(r.cy, 1))
        if key in seen_coords:
            continue
        seen_coords.add(key)
        rot = r.rot
        theta = -rot
        px, py = r.ox, r.oy
        xr = px * math.cos(theta) - py * math.sin(theta)
        yr = px * math.sin(theta) + py * math.cos(theta)
        items.append((text, v, r.cx, r.cy, rot, xr, yr))

    if not items:
        return None, {"reason": "no numeric texts in range"}

    # 主軸方向(最頻のrot)を推定。回転行列の計算に使うため、符号を保持した
    # 生の角度(-180〜180)のまま集計する(% 180で丸めると符号情報が失われ、
    # 後段の回転変換が180度近くずれてしまう)。
    # 1/5フィルタ(次のステップ)より前の、絞り込み前の全テキストから求める。
    # 先に1/5フィルタをかけてしまうと、たまたま小さい値ばかりが多い向きの
    # テキストが削られて、残った少数派の向きに主軸が引っ張られることがある
    # (2026-09-14、夢前現場図面WA1-1G-02で確認。フィルタ順序を修正)。
    rot_counts: dict[float, int] = {}
    for _t, _v, _x, _y, rot, _xr, _yr in items:
        key = round(math.degrees(rot), 1)
        rot_counts[key] = rot_counts.get(key, 0) + 1
    # 向きは、その向きの寸法の値と同じ長さ・同じ向きの直線の本数の合計で決め、同じなら文字の数で決める
    # (2026-12-22、26-19 K3C-2B-03。斜めの梁 −5.7° と水平の部材 0° の寸法の文字が12対11と拮抗し、
    # 参照の文字の角度を自分の記録の値にしただけで逆転して、長さを読み違えた。梁の外形線が多い
    # −5.7° の方が直線は多い。候補の長さを直線の本数で選ぶのと同じ考え方)。直線が無いときは従来どおり。
    main_axis_deg = _main_axis_by_lines(tdf, items, rot_counts, x_min, x_max, y_ref, y_max)

    # 範囲内の最大値の1/5未満の値は「取付ピッチ」等の小さい寸法とみなし、
    # 長さ候補から除外する(小さすぎる値がスコアリングで誤って勝つのを防ぐ)。
    max_v = max(v for _t, v, *_ in items)
    if line_backed_max:
        # 下の「どの候補にも向きの合う直線が無い」ときのやり直し用: 同じ長さの直線が範囲に1本も無い
        # 寸法の文字は、1/5の基準の最大値に使わない
        def _has_any_line(val):
            return any(abs(ln.length - val) < 0.5 and x_min <= (ln.x1 + ln.x2) / 2 <= x_max
                       and ln.y1 > y_ref and ln.y2 > y_ref
                       and (y_max is None or (ln.y1 < y_max and ln.y2 < y_max)) for ln in tdf.lines)
        backed = [v for _t, v, *_ in items if _has_any_line(v)]
        if backed:
            max_v = max(backed)
    threshold = max_v / 5.0
    items = [it for it in items if it[1] >= threshold]
    if not items:
        return None, {"reason": "no items after 1/5 filter"}

    # 出現回数
    occurrence: dict[float, list] = {}
    for text, v, x, y, rot, xr, yr in items:
        occurrence.setdefault(round(v, 2), []).append((x, y))

    # 回転後座標でのグループ化(取付ピッチ系列の検出)
    group_map: dict[tuple, list] = {}
    for text, v, x, y, rot, xr, yr in items:
        key = _axis_key(math.degrees(rot), xr, yr)
        group_map.setdefault(key, []).append((text, v, x, y, xr, yr))

    excluded = set()
    for val, coords in occurrence.items():
        if len(coords) >= 5:
            excluded.add(val)
    for key, members in group_map.items():
        if len(members) >= 3:
            for text, v, x, y, xr, yr in members:
                excluded.add(round(v, 2))

    group_sums = []
    for key, members in group_map.items():
        total = sum(v for text, v, x, y, xr, yr in members)
        group_sums.append((key, total, len(members), [m[0] for m in members]))

    # 除外された値でも他系列合計と一致するなら復活
    revived = set()
    for val in list(excluded):
        for key, total, cnt, texts in group_sums:
            member_vals = {round(_try_float(tx), 2) for tx in texts if _try_float(tx) is not None}
            if val in member_vals:
                continue
            if abs(total - val) < 1.0:
                revived.add(val)
                break

    def line_angle_deg(x1, y1, x2, y2):
        return math.degrees(math.atan2(y2 - y1, x2 - x1)) % 180

    # 範囲の中の直線を長さ(1mm単位)で引ける表。寸法の値ごとに図面の全部の直線を見直さないため
    by_len: dict[int, list] = {}
    for ln in tdf.lines:
        if (x_min <= (ln.x1 + ln.x2) / 2 <= x_max and ln.y1 > y_ref and ln.y2 > y_ref
                and (y_max is None or (ln.y1 < y_max and ln.y2 < y_max))):
            by_len.setdefault(round(ln.length), []).append(ln)

    def lines_of_length(val):
        """範囲の中の、長さが val と同じ(差0.5未満)直線"""
        k = round(val)
        return [ln for i in (k - 1, k, k + 1) for ln in by_len.get(i, ()) if abs(ln.length - val) < 0.5]

    def has_primary_line(val, angle_tol=5.0):
        """ref0==3(実寸法師が自動生成する主要な寸法線)の一致直線が
        1本でもあれば、取付ピッチ等の繰り返し寸法とみなす除外ロジックを
        無視して良いという確実な証拠になる(2026-09-14、EA2-1G-11で、本来
        の長さが他の数値と同じ行に並んでいたために誤って除外されていた
        問題を受けて追加)。"""
        for ln in lines_of_length(val):
            if ln.ref0 != 3:
                continue
            ang = line_angle_deg(ln.x1, ln.y1, ln.x2, ln.y2)
            diff = abs(ang - main_axis_deg)
            diff = min(diff, 180 - diff)
            if diff <= angle_tol:
                return True
        return False

    candidates = [
        round(v, 2) for v in occurrence
        if v > min_value and (
            round(v, 2) not in excluded
            or round(v, 2) in revived
            or has_primary_line(round(v, 2))
        )
    ]
    if not candidates:
        return None, {"reason": "no candidates after filtering", "main_axis_deg": main_axis_deg}

    def count_matching_lines(val, angle_tol=5.0):
        cnt = 0
        primary_cnt = 0  # ref0==3(実寸法師が自動生成する主要な寸法線)の本数
        for ln in lines_of_length(val):
            ang = line_angle_deg(ln.x1, ln.y1, ln.x2, ln.y2)
            diff = abs(ang - main_axis_deg)
            diff = min(diff, 180 - diff)
            if diff <= angle_tol:
                cnt += 1
                if ln.ref0 == 3:
                    primary_cnt += 1
        return cnt, primary_cnt

    scored = []
    for val in candidates:
        a, primary_cnt = count_matching_lines(val)
        b = sum(1 for key, total, cnt, texts in group_sums if abs(total - val) < 1.0)
        scored.append((val, a, b, primary_cnt))

    # ref0==3の本数(主要寸法線としての一致数)を最優先。同点ならa、さらに同点ならb。
    # ボルトピッチ・リブ等の手動追加線はref0が3以外の値を持つため、これらの
    # 候補は自然と後順位になる(2026-09-14、鳥取現場図面での検証で確立)。
    scored.sort(key=lambda x: (-x[3], -x[1], -x[2]))

    # 直線の本数で勝った候補の直線が、すべて別のもっと長い候補の外形線(3本以上)の内側に収まっているときは、
    # 梁に付く別の部材(胴縁受けの部品等)の長さとみなし、長い方を使う(2026-11-20、26-17 D2ML-06 の D2M3L-3。
    # 梁 4130 の上に付く 1200 の部材の直線が7本あり、4130(4本)より多くて 1200 になっていた)。
    if scored and scored[0][3] == 0:
        def _matched(val):
            out = []
            for ln in lines_of_length(val):
                ang = line_angle_deg(ln.x1, ln.y1, ln.x2, ln.y2)
                diff = abs(ang - main_axis_deg)
                if min(diff, 180 - diff) <= 5.0:
                    out.append(ln)
            return out
        _ca, _sa = math.cos(math.radians(main_axis_deg)), math.sin(math.radians(main_axis_deg))
        def _span(ln):
            a, b = ln.x1 * _ca + ln.y1 * _sa, ln.x2 * _ca + ln.y2 * _sa
            return min(a, b), max(a, b)
        top = scored[0]
        top_lines = _matched(top[0])
        # 外形線の種類(ref0 の下1バイトが 3)の直線を、勝った候補は1本も持たず、長い方は3本以上持つときだけ
        if top_lines and not any((ln.ref0 & 0xFF) == 3 for ln in top_lines):
            for cand in scored[1:]:
                if cand[0] <= top[0]:
                    continue
                c_lines = [ln for ln in _matched(cand[0]) if (ln.ref0 & 0xFF) == 3]
                if len(c_lines) < 3:
                    continue
                spans = [_span(ln) for ln in c_lines]
                if all(any(lo - 1.0 <= _span(ln)[0] and _span(ln)[1] <= hi + 1.0 for lo, hi in spans)
                       for ln in top_lines):
                    scored.remove(cand)
                    scored.insert(0, cand)
                    break

    # 長さが min_value 以下の短い梁は候補に入らず、梁の両側の控えまで含めた寸法(芯から芯)が選ばれる。
    # 一直線に端がつながる3本の寸法線(3つとも寸法の文字がある)の合計が選んだ値で、真ん中の値
    # (min_value 以下)に一致する直線が4本以上、かつ選んだ値の2倍以上あるときは、真ん中の値が梁の長さ
    # なので差し替える(2026-12-26、26-14 の NMRB-04 の RHB250W-N1。寸法は「149.9 | 252 | 136.1」で
    # 合計 538。538 の直線は3本、梁の 252 は10本)。文字は手で動かされて高さが数mmずれることがあるので、
    # 文字の並びではなく寸法線の端で見る。
    def _axis_ends(ln):
        ca, sa = math.cos(math.radians(main_axis_deg)), math.sin(math.radians(main_axis_deg))
        a, b = ln.x1 * ca + ln.y1 * sa, ln.x2 * ca + ln.y2 * sa
        off1, off2 = -ln.x1 * sa + ln.y1 * ca, -ln.x2 * sa + ln.y2 * ca
        return (min(a, b), max(a, b), off1) if abs(off1 - off2) <= 1.0 else None

    def _middle_of_three(mid, total):
        sides = [e for v in occurrence for e in map(_axis_ends, lines_of_length(v)) if e is not None]
        for m in filter(None, map(_axis_ends, lines_of_length(mid))):
            left = [e[0] for e in sides if abs(e[1] - m[0]) <= 0.5 and abs(e[2] - m[2]) <= 0.5]
            right = [e[1] for e in sides if abs(e[0] - m[1]) <= 0.5 and abs(e[2] - m[2]) <= 0.5]
            if any(abs(r - l - total) < 0.5 for l in left for r in right):
                return True
        return False

    for mid in sorted((round(v, 2) for v in occurrence if v <= min_value), reverse=True):
        a, primary_cnt = count_matching_lines(mid)
        if a >= 4 and a >= 2 * scored[0][1] and _middle_of_three(mid, scored[0][0]):
            scored.insert(0, (mid, a, 0, primary_cnt))
            break

    best = scored[0]
    debug = {"main_axis_deg": main_axis_deg, "candidates": scored,
              "threshold": threshold, "max_v": max_v}
    if best[3] == 0 and best[1] <= 1 and len(scored) > 1:
        # 傾いて描かれた梁で、寸法の文字の向きの多数決の主軸(0°)が梁と合わず、主軸に沿った直線が1本だけの
        # 別の寸法(通り芯の間)を選ぶことがある(2026-11-13、26-17 EMRB-01 の EMRb2-1。6.9°傾いた 1419.5 の
        # 直線が9本あるのに、0°の 1645.5(直線1本)になっていた。ユーザー確認: 1.4195・斜め梁)。
        # 候補の寸法の文字自身の向きに沿った同じ長さの直線が4本以上、かつ選んだ候補の4倍以上あれば、
        # その候補とその向きを使う。
        own_rots: dict[float, set] = {}
        for _t, v, _x, _y, rot, _xr, _yr in items:
            own_rots.setdefault(round(v, 2), set()).add(round(math.degrees(rot) % 180.0, 1))
        best_alt = None
        for val, _a, _b, _p in scored[1:]:
            for rdeg in own_rots.get(val, ()):
                if min(abs(rdeg - main_axis_deg % 180.0), 180.0 - abs(rdeg - main_axis_deg % 180.0)) <= 5.0:
                    continue
                cnt = 0
                for ln in tdf.lines:
                    mid_x = (ln.x1 + ln.x2) / 2
                    if not (x_min <= mid_x <= x_max and ln.y1 > y_ref and ln.y2 > y_ref
                            and (y_max is None or (ln.y1 < y_max and ln.y2 < y_max))):
                        continue
                    if abs(ln.length - val) >= 0.5:
                        continue
                    dd = abs(line_angle_deg(ln.x1, ln.y1, ln.x2, ln.y2) - rdeg)
                    if min(dd, 180 - dd) <= 5.0:
                        cnt += 1
                if cnt >= 4 and cnt >= 4 * max(best[1], 1) and (best_alt is None or cnt > best_alt[1]):
                    best_alt = (val, cnt, rdeg)
        if best_alt is not None:
            debug["main_axis_deg"] = best_alt[2]
            # 候補ごとの直線の本数も、使う向きで数え直す(2026-12-07、K3Ab-3B-04 の 3Ab-3sb40-7。最初の向きで数えた
            # 8980 の直線が0本のまま残り、後の連結の合計 9300 への上書きを止められなかった。正しくは 8980 の直線11本)
            # (柱の図面を梁モードで読んだときの縦の向きでは数え直さない)
            if min(best_alt[2] % 180.0, 180.0 - best_alt[2] % 180.0) <= 30.0:
                main_axis_deg = best_alt[2]
                recounted = sorted(
                    [(val, count_matching_lines(val)[0], b, count_matching_lines(val)[1]) for val, _a, b, _p in scored],
                    key=lambda x: (-x[3], -x[1], -x[2]))
                debug["candidates"] = recounted
                # 数え直したとき、選んだ候補より長く、直線が4本以上かつ選んだ候補と同じか多い候補があれば、
                # その長い方(梁の全長)を使う(2026-12-07、26-17 D1M3G-08 の D1M3G4H。0.84°傾いた梁で、水平の
                # 文字の 9360(梁の一部)を選び、数え直すと全長 9981.1 も同じ6本だった。正解 9.9811)
                mine = max([c[1] for c in recounted if c[0] == best_alt[0]] or [0])
                longer = [c for c in recounted if c[0] > best_alt[0] and c[1] >= 4 and c[1] >= mine]
                if longer:
                    best_alt = (max(longer, key=lambda c: (c[1], c[0]))[0],) + tuple(best_alt[1:])
            return best_alt[0], {**debug, "reason": "own-text-axis candidate used"}
    _m = main_axis_deg % 180.0
    if len(scored) > 1 and 30.0 <= min(_m, 180.0 - _m) <= 60.0:
        # 寸法の文字の向きの多数決が、30〜60°の斜め(梁に斜めに付く山形鋼の寸法など)で梁と30°以上違い、その向きの短い部材の
        # 長さを選んだとき、文字自身の向きに沿った同じ長さの直線が8本以上かつ選んだ候補以上ある、もっと長い候補があれば、
        # その候補とその向きを使う(2026-12-07、K3Ab-3B-15 の 3Ab-3sb25-29・30 など。梁の下に -45° で付く 2L-75x75x9 の
        # 768.7(直線10本)になっていた。梁そのものの 2172.2 は 1.1° の直線11本)
        own_rots2: dict[float, set] = {}
        for _t, v, _x, _y, rot, _xr, _yr in items:
            own_rots2.setdefault(round(v, 2), set()).add(round(math.degrees(rot) % 180.0, 1))
        best_alt2 = None
        for val, _a, _b, _p in scored[1:]:
            if val <= best[0]:
                continue
            for rdeg in own_rots2.get(val, ()):
                dd0 = abs(rdeg - main_axis_deg % 180.0)
                # 梁の向き(水平から30°以内)の候補だけ(柱の図面を梁モードで読んだときの縦の線は使わない)
                if min(dd0, 180.0 - dd0) < 30.0 or min(rdeg, 180.0 - rdeg) > 30.0:
                    continue
                cnt = 0
                for ln in tdf.lines:
                    mid_x = (ln.x1 + ln.x2) / 2
                    if not (x_min <= mid_x <= x_max and ln.y1 > y_ref and ln.y2 > y_ref
                            and (y_max is None or (ln.y1 < y_max and ln.y2 < y_max))):
                        continue
                    if abs(ln.length - val) >= 0.5:
                        continue
                    dd = abs(line_angle_deg(ln.x1, ln.y1, ln.x2, ln.y2) - rdeg)
                    if min(dd, 180 - dd) <= 5.0:
                        cnt += 1
                if cnt >= 8 and cnt >= best[1] and (best_alt2 is None or cnt > best_alt2[1]):
                    best_alt2 = (val, cnt, rdeg)
        if best_alt2 is not None:
            main_axis_deg = best_alt2[2]
            debug["main_axis_deg"] = best_alt2[2]
            debug["candidates"] = sorted(
                [(val, count_matching_lines(val)[0], b, count_matching_lines(val)[1]) for val, _a, b, _p in scored],
                key=lambda x: (-x[3], -x[1], -x[2]))
            return best_alt2[0], {**debug, "reason": "own-text-axis candidate used (cross axis)"}
    if best[3] == 0 and best[1] == 0:
        # フォールバック(2026-09-14追加): 小梁の斜め材で、寸法テキスト自身の
        # rotが部材の傾きと一致しないケース(EA2-1B-03のEA21-1b2)があり、
        # main_axis_deg(テキストのrot多数決)が誤って0度になってしまい、
        # 本来の長さ(斜め方向の直線)が「主軸不一致」で除外されてしまっていた。
        # この場合に限り、向きを問わず「長さが完全一致する直線の本数」だけで
        # 再スコアリングする(ユーザー確認: EA21-1b2-1/2の正解2688.6は、
        # 向きが斜め[157.17度]の直線が範囲内に7本[最多]あることで裏付けられる)。
        # 通常ケース(大梁48ファイル・小梁の他の行)は最初のスコアリングで
        # 候補が見つかるため、このフォールバックが実行されることはない。
        any_angle_scored = []
        for val, _a, b, _primary_cnt in scored:
            cnt = 0
            primary_cnt = 0
            for ln in lines_of_length(val):
                cnt += 1
                if ln.ref0 == 3:
                    primary_cnt += 1
            any_angle_scored.append((val, cnt, b, primary_cnt))
        any_angle_scored.sort(key=lambda x: (-x[3], -x[1], -x[2]))
        fallback_best = any_angle_scored[0]
        debug["any_angle_candidates"] = any_angle_scored
        if fallback_best[3] == 0 and fallback_best[1] == 0:
            if not line_backed_max:
                # 範囲の中の最大の寸法の文字に直線が無く(別の図と同じ書き込み等)、その1/5未満の本当の長さが
                # 候補から外れていることがある(2026-11-13、26-17 EMRB-43 の EMRSB24-14。図の中の「10140」の
                # 1/5 = 2028 で、フランジの直線が8本以上ある 543 が外れていた)。直線のある値だけで基準を作り直す。
                lv2, dbg2 = determine_length(tdf, x_min, x_max, y_ref, min_value=min_value, y_max=y_max,
                                             line_backed_max=True)
                if lv2 is not None:
                    return lv2, {**dbg2, "reason": "line-backed 1/5 filter retry"}
            return None, {**debug, "reason": "no direction-matched line for any candidate"}

        # 採用した値に実際に一致した直線自身の角度を、真の主軸として
        # 採用し直す(2026-09-14追加。フォールバック前のmain_axis_degは
        # テキストのrot多数決による誤った値[0度]のままだったため、
        # 「種別」列[普通梁/斜め梁]の判定にも誤って使われ、EA21-1b2
        # [実際は斜め梁]が「普通梁」と誤表示される不具合があった)。
        matched_angles: dict[float, int] = {}
        for ln in tdf.lines:
            mid_x = (ln.x1 + ln.x2) / 2
            if not (x_min <= mid_x <= x_max and ln.y1 > y_ref and ln.y2 > y_ref
                    and (y_max is None or (ln.y1 < y_max and ln.y2 < y_max))):
                continue
            if abs(ln.length - fallback_best[0]) >= 0.5:
                continue
            ang = round(line_angle_deg(ln.x1, ln.y1, ln.x2, ln.y2), 1)
            matched_angles[ang] = matched_angles.get(ang, 0) + 1
        if matched_angles:
            debug["main_axis_deg"] = max(matched_angles.items(), key=lambda kv: kv[1])[0]

        return fallback_best[0], {**debug, "reason": "axis-less fallback used"}
    return best[0], debug


# ---------------------------------------------------------------------------
# 「製品マーク|設計符号|本数(N台)」3項目パターン(サイズ省略)専用の
# 継手・サイズ判定
# ---------------------------------------------------------------------------
#
# find_product_rows_no_size()が見つけた行(ProductRow.size_missing=True)だけを
# 対象にする(2026-09-16、KIX01現場`N-1 2G-05`対応で追加)。
#   - 継手: 確定した長さと一致する直線の実端点(_find_reference_line_endpoints)の
#     近傍にある長丸のうち、各端点に最も近いものを採用する。
#   - サイズ: 各継手位置に最も近いサイズ文字列が長さのX範囲の外側にあれば
#     「継手側(接続先部材)のサイズ」とみなし、そのY座標帯(±_SIZE_JOINT_Y_BAND)・
#     長さのX範囲内で改めて探した単一候補を採用する。
#
# 2026-11-09: この節の長さ判定(determine_length_no_size と補助関数)と、
# 旧来の「GJ始まり」の継手判定(determine_joints・find_stadium_centers)、
# 単独実行用の extract() は、アプリから呼ばれていなかったので削除した。

# 製品が1種類だけの図面で、長さを探すX範囲を左右に広げる幅(tdf_app から使う)
RELAX_MARGIN = 5000.0
_SIZE_JOINT_Y_BAND = 300.0
_JOINT_END_X = 1200.0  # 継手の高さを比べるとき、梁の端からX方向にこの範囲の長丸だけを使う
_JOINT_LEVEL_TOL = 60.0  # 継手の長丸の高さの違いがこれ以内なら、同じ高さに描かれたものとみなす
_JOINT_IN_MAX = 200.0  # 梁の端より内側に、継手の長丸の中心がこれ以上入っていたら、その端の継手にしない
_JOINT_Y_NEAR = 600.0  # 継手の長丸を、長さの基準線のこの上下の範囲から優先して選ぶ
_JOINT_NEAR_OUT_MAX = 1500.0  # 基準線の近くの長丸として数えるのは、梁の端から外へX方向にこの範囲まで(26-17 B1M2B-01 の BGJ8003A は1202外)


def _nearest_size_text_no_size(tdf: tb.TdfData, cx: float, cy: float):
    """(cx, cy)に最も近いサイズらしきテキストを返す(絶対閾値なし。
    DXFアプリのnearest_sizeと同じ考え方)。"""
    best = None
    best_d = float("inf")
    for r in tdf.texts:
        text = tdf.resolve_text(r)
        if not text or not _looks_like_size(text):
            continue
        d = math.hypot(r.cx - cx, r.cy - cy)  # 文字の箱の中央から(2026-12-22 から。以前は記録の座標)
        if d < best_d:
            best_d = d
            best = (r.left, r.cy, text)  # 位置 = 書き出し(箱の左端)・縦の中央
    return best


def _find_stadium_capsules_no_size(tdf: tb.TdfData, angle_tol_deg: float = 1.0,
                                    radius_tol: float = 0.5, max_dist_factor: float = 20.0):
    """長丸(半径一致・開始角180度差の円弧ペア)を探し、中点だけでなく
    2つの円弧中心そのもの(カプセルの両端点)も返す。

    2026-09-16、KIX01現場`N-1 2G-06`で、継手記号(半径57.0)とは別に、
    フランジ沿いのボルト穴らしき小さい円弧ペア(半径4.6)も同じ条件を
    満たしてしまい、「中心に最も近いテキスト」方式では継手と無関係な
    テキストを誤って拾う問題が見つかった。実際に長丸(カプセル)の中に
    テキストが入っているかで判定するには、中点だけでなく2端点(カプセルの
    軸)が必要なため、この専用版を追加した。

    Returns: [(ax, ay, bx, by, r), ...]
    """
    # 同じ図面で何度も呼ばれる(梁の行ごと・柱)ので、結果は tdf に覚えておく(2026-11-16)
    key = (angle_tol_deg, radius_tol, max_dist_factor)
    cache = tdf.__dict__.setdefault("_capsule_cache", {})
    if key not in cache:
        cache[key] = _find_stadium_capsules_uncached(tdf, angle_tol_deg, radius_tol, max_dist_factor)
    return list(cache[key])


def _find_stadium_capsules_uncached(tdf, angle_tol_deg, radius_tol, max_dist_factor):
    arcs = [a for a in tdf.arcs if a.a1 is not None]
    pairs = []
    used = set()
    n = len(arcs)
    for i in range(n):
        a = arcs[i]
        if a.offset in used:
            continue
        for j in range(i + 1, n):
            b = arcs[j]
            if b.offset in used:
                continue
            if abs(a.r - b.r) > radius_tol:
                continue
            a1d = math.degrees(a.a1)
            b1d = math.degrees(b.a1)
            diff = abs((a1d - b1d) % 360)
            diff = min(diff, 360 - diff)
            if abs(diff - 180.0) > angle_tol_deg:
                continue
            dist = math.hypot(b.cx - a.cx, b.cy - a.cy)
            if not (0.1 < dist < a.r * max_dist_factor):
                continue
            pairs.append((a.cx, a.cy, b.cx, b.cy, a.r))
            used.add(a.offset)
            used.add(b.offset)
            break
    return pairs


def _point_in_capsule_no_size(px: float, py: float, ax: float, ay: float,
                               bx: float, by: float, r: float) -> bool:
    """点(px,py)がカプセル(2端点ax,ay〜bx,by・半径r)の中に入っているかを判定する。"""
    dx, dy = bx - ax, by - ay
    seg_len2 = dx * dx + dy * dy
    if seg_len2 == 0:
        return math.hypot(px - ax, py - ay) <= r
    t = ((px - ax) * dx + (py - ay) * dy) / seg_len2
    t = max(0.0, min(1.0, t))
    cx, cy = ax + t * dx, ay + t * dy
    return math.hypot(px - cx, py - cy) <= r


def _text_ends(tdf):
    """文字ごとの (rec, 始点x, 始点y, 終点x, 終点y)。文字の無いものは除く(テキストは点ではなく範囲を
    持つため、開始点だけ/終了点だけがカプセルに入っているケースも拾う。2026-09-16 ユーザー指摘)。
    始点・終点は実際の文字の箱の左端・右端の、高さの真ん中(2026-12-22 から。以前は記録の座標を始点、
    幅の値×文字数〈実際の幅の半分〉を足した所を終点にしていて、右・中央の基準の文字は箱からずれていた)。
    1ファイルで1回だけ求めて tdf に覚えておく。"""
    te = tdf.__dict__.get("_text_ends")
    if te is None:
        te = []
        for rec in tdf.texts:
            text = tdf.resolve_text(rec)
            if not text:
                continue
            cs, sn = math.cos(rec.rot), math.sin(rec.rot)
            sx, sy = rec.ox - sn * rec.h / 2, rec.oy + cs * rec.h / 2
            te.append((rec, sx, sy, sx + rec.width * cs, sy + rec.width * sn))
        tdf._text_ends = te
    return te


def texts_in_capsule(tdf, capsule):
    """長丸(カプセル)の中に入っている文字の一覧(tdf.texts の順)。文字の開始点か終了点の
    どちらかがカプセルの中にあるもの。2つ以上のときは、文字の箱の中央が長丸の中央に近い順(2026-12-22)。

    以前は製品の行ごとに全部の文字と全部の長丸を比べ直していた(梁の抽出時間の約1/4)。
    長丸ごとの結果を tdf に覚え、長丸を囲む四角の外の点は先に除く。判定と結果の順番は
    以前と同じ(2026-11-16)。"""
    cache = tdf.__dict__.setdefault("_capsule_texts", {})
    got = cache.get(capsule)
    if got is None:
        ax, ay, bx, by, r = capsule
        x0, x1 = min(ax, bx) - r - 1e-6, max(ax, bx) + r + 1e-6
        y0, y1 = min(ay, by) - r - 1e-6, max(ay, by) + r + 1e-6
        got = []
        for rec, sx, sy, ex_, ey in _text_ends(tdf):
            if ((x0 <= sx <= x1 and y0 <= sy <= y1 and _point_in_capsule_no_size(sx, sy, ax, ay, bx, by, r))
                    or (x0 <= ex_ <= x1 and y0 <= ey <= y1 and _point_in_capsule_no_size(ex_, ey, ax, ay, bx, by, r))):
                got.append(rec)
        # 2つ以上入っているときは、文字の箱の中央が長丸の中央に近い順にする(2026-12-22、26-17 EMRB-01。
        # 長丸の左に書かれた溝形鋼のサイズ [-150x75x6.5x10 の右端が右継手 BJ2 の長丸に届き、
        # 先に見つかったサイズの文字を継手にしていた。長丸の文字は長丸の中央に書かれる)
        if len(got) > 1:
            mx, my = (ax + bx) / 2, (ay + by) / 2
            got.sort(key=lambda rec: math.hypot(rec.cx - mx, rec.cy - my))
        cache[capsule] = got
    return got


def determine_joints_no_size(tdf: tb.TdfData, y_ref: float, endpoints,
                              y_max: float | None = None, row_size: str | None = None):
    """3項目パターン専用の継手判定。確定した長さに一致する参照直線の実端点
    (endpoints、左右端点の(x, y))
    それぞれについて、**実際に長丸(カプセル)に囲まれているテキスト**だけを
    候補にし、その中で最も近いものを左右継手として採用する(絶対閾値は
    設けない)。

    2026-09-16、KIX01現場`N-1 2G-06`で「長丸の中心に最も近いテキスト」
    方式だと、継手記号とは無関係な小さい円(ボルト穴等)の方が近く、
    無関係なテキストを誤って拾う不具合が見つかったため、「カプセルに
    実際に囲まれているか」で候補を絞り込む方式に改訂した。

    `y_max`を指定すると、段(tier)が2段以上ある図面で、自分の段より上に
    ある別の段の継手候補を除外する(2026-09-16、S-1 R1G-03対応。後述の
    X軸のみでの距離判定に切り替えたことで、Y方向の距離という暗黙の段
    分離効果が失われたため、明示的なY範囲の打ち切りが別途必要になった)。

    Returns: (left_text, right_text, left_center, right_center)
             継手候補が1つも無い場合は (None, None, None, None)
    """
    if endpoints is None:
        return None, None, None, None
    (lx, ly), (rx, ry) = endpoints

    # 2026-09-16、S-1 R1G-06(屋根梁、主軸が約0.6度傾いている)で、継手ラベル
    # 自身も同じ0.6度回転して描かれていたため「回転角がちょうど0度」という
    # 事前フィルタに一致せず、無関係な回転0度の別継手(BJ12)が誤って採用
    # されていた。カプセル内包判定(texts_in_capsule)自体は
    # テキストの回転を考慮して始点・終点を計算する実装のため、この事前
    # フィルタ自体が不要かつ有害(ユーザー承認済み、N-1 2G回帰11行に影響
    # ないことを確認済み)。
    capsules = [
        c for c in _find_stadium_capsules_no_size(tdf)
        if (c[1] + c[3]) / 2 > y_ref and (y_max is None or (c[1] + c[3]) / 2 < y_max)
    ]
    candidates = []  # (mid_x, mid_y, text)
    cand_text_pos = {}  # 候補 -> 長丸の中の文字の位置
    for ax, ay, bx, by, r in capsules:
        for rec in texts_in_capsule(tdf, (ax, ay, bx, by, r)):
            candidates.append(((ax + bx) / 2, (ay + by) / 2, tdf.resolve_text(rec)))
            cand_text_pos[candidates[-1]] = (rec.left, rec.cy, min(ax, bx) - r, max(ax, bx) + r)
            break  # 1つのカプセルには通常1つのテキストしか描かれていない

    if row_size and candidates:
        # 長丸のすぐ下(縦250以内・横250以内)に行と違うサイズの文字があれば、梁に取り付く別の部材の
        # 継手として使わない(4項目パターンの assign_joints_batch の other_size_caps と同じ条件。
        # 2026-11-13、26-17 B2M4B-05 の B2M4TH489-5・5A。右端の90内側の SSJ3 の下に、シャッター下地の
        # □-100x100x2.3 が書かれている。正しい右継手は端の外の THJ489)
        # 文字の位置 = 書き出し(箱の左端)と縦の中央(2026-12-22 から実際の文字の箱。以前は記録の座標)
        size_texts = [(rec.left, rec.cy, st) for rec in tdf.texts
                      for st in [tdf.resolve_text(rec)] if st and SIZE_PATTERN.match(st)]

        # 距離は長丸の中の文字の位置から測る(B2M4B-05 では長丸の中心から282、文字から240)。
        # 横は、文字の書き出しの位置が長丸の左右の端から250以内でもよい(2026-12-07、K3Ab-2B-18 の 3Ab-2sb35-5。
        # 下フランジに取り付く間柱の継手 HPJ30M のすぐ下に H-294x200x8x12 があり、書き出しは長丸の文字から266左、
        # 長丸の左端から194左だった。ユーザー確認: 左右の継手は無し)
        def _other_size_below(c) -> bool:
            tx, ty, cx0, cx1 = cand_text_pos.get(c, (c[0], c[1], c[0], c[0]))
            below = [(ty - sy, st) for sx, sy, st in size_texts
                     if 0 < ty - sy <= 250 and (abs(sx - tx) <= 250 or cx0 - 250 <= sx <= cx1 + 250)]
            return bool(below) and min(below)[1] != row_size

        all_candidates = candidates
        candidates = [c for c in candidates if not _other_size_below(c)]
    else:
        all_candidates = candidates

    if not candidates:
        return None, None, None, None

    # 2026-09-16、S-1 R1G-14〜16で、全長の寸法線が実際の部材・継手位置から
    # Y方向に大きくオフセットされた「見やすさのための注記段」に描かれていた
    # ため、その寸法線の実端点との2次元距離で継手候補を探すと、Y位置がたまたま
    # その注記段に近い無関係な継手(BJ12)を誤って拾ってしまっていた。
    # ユーザー指摘: 継手の判定は「マーク群より上の範囲で、長さの左端X〜右端X
    # (斜め梁ならその勾配に沿って)付近にある長丸テキスト」であるべきで、
    # 寸法線自体のY位置に依存すべきではない。実端点のY座標を無視し、主軸の
    # 傾きに沿って回転させたX座標だけで最も近いものを選ぶ(Y方向の距離は
    # 見た目上の都合でいくらでも離れうるため無視してよい)。
    main_axis_deg = math.degrees(math.atan2(ry - ly, rx - lx))
    theta = -math.radians(main_axis_deg)

    def _rotate_x(x: float, y: float) -> float:
        return x * math.cos(theta) - y * math.sin(theta)

    lx_r = _rotate_x(lx, ly)
    rx_r = _rotate_x(rx, ry)

    # 長さの基準線の近く(上下600以内)に、左右の端それぞれの側の長丸があれば、そちらだけから選ぶ
    # (2026-11-11、26-17 B1M2G-01 の 2G12: 梁の中ほどに付く別の部材の継手 BTJB の方がXでは近く、
    # 梁の端の J7207A を選べなかった)。左右どちらかの側に無いときは今までどおり全部から選ぶ
    # (全長の寸法線が離れた位置に描かれた図面。S-1 R1G-14〜16)。
    mid_xr = (lx_r + rx_r) / 2.0
    # 長丸の高さは、長さの基準線からの距離(梁に直角な向き)で比べる。以前は左右の端の平均の高さとの
    # Yの差で比べていたため、斜め梁では端の近くの継手が上下600の外になった(2026-12-04、K3Ab-2G-22 の
    # 2GA2Y22。左端の GJ45B が平均の高さから688離れ、左継手が空だった。基準線からは左右とも約226。
    # ユーザー確認: 左継手は GJ45B)。水平の基準線では今までと同じ値になる。基準線が45°以上傾くとき
    # (柱の図面を梁モードで読んだときの縦の線)は、今までどおりYの差で比べる。
    off_theta = theta if abs(math.sin(theta)) < math.sin(math.radians(45.0)) else 0.0
    ref_yr = (lx * math.sin(off_theta) + ly * math.cos(off_theta)
              + rx * math.sin(off_theta) + ry * math.cos(off_theta)) / 2.0

    def _off(c) -> float:
        return abs(c[0] * math.sin(off_theta) + c[1] * math.cos(off_theta) - ref_yr)
    # 梁の端から外へX方向に1500(_JOINT_NEAR_OUT_MAX)より離れた長丸は、基準線の近くにあっても隣の部材の継手と
    # みなし、ここでは数えない(2026-11-13、26-17 D2M2B-12 の D2M2HB100z-2。基準線の近くには右端の
    # 2177外の、隣の D2M2SB24az-3 の BJ24az しか無く、左継手が空・右継手が BJ24az になっていた)
    def _near(pool):
        return [c for c in pool if _off(c) <= _JOINT_Y_NEAR
                and lx_r - _JOINT_NEAR_OUT_MAX <= _rotate_x(c[0], c[1]) <= rx_r + _JOINT_NEAR_OUT_MAX]
    near = _near(candidates)
    # 基準線の近くの長丸が、すぐ下に別のサイズが書かれたもの(取り付く別の部材の継手)だけのときも、
    # 継手が基準線の近くに描かれている図面として扱い、離れた別の部材の継手を選ばない(2026-12-07、K3Ab-2B-18 の
    # 3Ab-2sb35-5。間柱の継手 HPJ30M を除くと、約3900・2700離れた隣の梁の BJ35 を左右に選んでいた。
    # ユーザー確認: 左右の継手は無し)
    near_any = bool(near) or bool(_near(all_candidates))
    # 梁の端より内側に200以上入った長丸は、その端の継手にしない(2026-11-11、26-17 D1MM2G-01。
    # 右端より559内側にある別の梁の PJ340 を、右端の継手に選んでいた。正しい継手は端の外側に付く)
    left_near = [c for c in near if _rotate_x(c[0], c[1]) < mid_xr and _rotate_x(c[0], c[1]) <= lx_r + _JOINT_IN_MAX]
    right_near = [c for c in near if _rotate_x(c[0], c[1]) >= mid_xr and _rotate_x(c[0], c[1]) >= rx_r - _JOINT_IN_MAX]
    if left_near and right_near:
        # 基準線に最も近い高さに描かれた長丸だけにする(2026-11-11、26-17 D1M3G-03・-06。基準線の上下600に
        # 別の部材の継手 BTJB(427上)と梁の継手 J7207A(350下)があり、X方向では BTJB の方が近かった)。
        # 左右の側がそろうときだけ絞る。
        # (端から X方向に1200以内にある長丸だけで高さを比べる。遠くの別の部材の長丸は含めない)
        l_end = [c for c in left_near if abs(_rotate_x(c[0], c[1]) - lx_r) <= _JOINT_END_X]
        r_end = [c for c in right_near if abs(_rotate_x(c[0], c[1]) - rx_r) <= _JOINT_END_X]
        near_dy = min(_off(c) for c in l_end + r_end) if (l_end and r_end) else None
        ln = [c for c in left_near if near_dy is not None and _off(c) <= near_dy + _JOINT_LEVEL_TOL]
        rn = [c for c in right_near if near_dy is not None and _off(c) <= near_dy + _JOINT_LEVEL_TOL]
        if ln and rn:
            left_near, right_near = ln, rn
        left_pool, right_pool = left_near, right_near
    elif near_any:
        # 継手が基準線の近くに描かれている図面で、片側の端の近くには継手が無いとき(その端は継手なし)、
        # 離れた別の部材の継手を選ばない(2026-11-11、26-17 D1MM2G-01。左端に継手が無い梁が、
        # 上の別の部材の HVJ4z を選んでいた)。
        left_pool, right_pool = left_near, right_near
    else:
        # 基準線の近くに長丸が無いときも、梁の端より内側に200以上入った長丸はその端の継手にしない
        # (2026-11-13、26-17 B2M4B-07 の B2M4SB39z-1。梁の端より約2200内側の、斜めのブレース HV4z の
        # 継手 HVJ4z を左右の継手に選んでいた。ユーザー確認: 継手は無し)
        left_pool = [c for c in candidates if _rotate_x(c[0], c[1]) <= lx_r + _JOINT_IN_MAX]
        right_pool = [c for c in candidates if _rotate_x(c[0], c[1]) >= rx_r - _JOINT_IN_MAX]

    def _nearest(target_xr: float, pool):
        if not pool:
            return None, None, None
        # X方向の近さが同じ(上の図と下の図で同じ位置に描かれた長丸)なら、基準線に近い高さのものを選ぶ
        # (2026-11-13、26-17 D2M2B-12 の D2M2HB100z-2)
        c = min(pool, key=lambda c: (round(abs(_rotate_x(c[0], c[1]) - target_xr), 1), _off(c)))
        return c

    left_cx, left_cy, left_text = _nearest(lx_r, left_pool)
    right_cx, right_cy, right_text = _nearest(rx_r, right_pool)
    return (
        left_text, right_text,
        {"cx": left_cx, "cy": left_cy} if left_text is not None else None,
        {"cx": right_cx, "cy": right_cy} if right_text is not None else None,
    )


def _char_multiset_overlap_no_size(a: str, b: str) -> int:
    """2つの文字列の「1文字ずつの多重集合」としての共通部分の個数を返す。
    サイズ表記(例: H-900x300x16x28)同士の類似度の簡易指標として使う。"""
    ca = collections.Counter(a)
    cb = collections.Counter(b)
    return sum((ca & cb).values())


# 継手と同じ高さとみなす幅(3つ目の方法。2026-11-13、26-17 D1MM2B-03・04 の下の図は継手の文字から313・314下に
# 梁のサイズが書かれていた)
_SIZE_NEAR_JOINT_Y_BAND = 400.0


def _y_gap(r, y: float) -> float:
    """高さ y の線から文字の箱までの上下の距離(箱が y にかかっていれば0)。サイズの文字を基準線・継手の
    近くで探すときに使う(2026-12-22、26-19 K3Ab-3B-15。箱の縦の中央で測ると、梁の上700の所に書かれた
    H-250x125x6x9 が文字の高さの半分だけ遠くなって範囲の外に出て、下の山形鋼 2L-75x75x9 だけが残った。
    以前は記録の座標〈ふつうは箱の下端〉で測っていた)。"""
    if r.bottom <= y <= r.top:
        return 0.0
    return min(abs(r.bottom - y), abs(r.top - y))
_SIZE_WIDE_Y_BAND = 700.0  # 最後の方法: 長さの基準線からこの上下の範囲・長さのX範囲の中のサイズの文字


def _has_dims(text: str) -> bool:
    """「H-200x200x8x12」のように寸法が x でつながった文字か。「C100」のような部材の名前だけの文字は
    梁本体のサイズに使わない(2026-11-13、26-17 D1MM2B-03 の D1MM2HB11-1 が上の図の C100 になっていた。
    正解Excelのサイズに x の無いものは無い)。"""
    return bool(re.search(r"\d\s*[xX×*]\s*\d", unicodedata.normalize("NFKC", text)))


def determine_size_no_size(tdf: tb.TdfData, endpoints, left_jobj, right_jobj):
    """3項目パターン専用のサイズ判定。左右継手位置に最も近いサイズ文字列を
    探し、それが長さのX範囲(endpointsのX最小〜最大)の外側にあれば
    「継手側(接続先部材)のサイズ」とみなし(DXFアプリのis_joint_size)、
    そのY座標帯(±300)・長さのX範囲内で改めて候補を探す。

    候補が単一ならそれを採用。複数件の場合は、継手側サイズ(refs)との
    1文字多重集合の一致数が最も多い候補を採用する(DXFアプリのフォールバック
    と同じ考え方: 断面形状記号や寸法が近い側が本体サイズである可能性が高い)。
    一致数が同点の場合や候補0件の場合はNoneを返す。
    """
    if endpoints is None:
        return None
    (lx, _ly), (rx, _ry) = endpoints
    x_lo, x_hi = min(lx, rx), max(lx, rx)

    # 長さの基準線の近く(上下300以内)・長さのX範囲の中に、サイズの文字がちょうど1種類だけあれば、
    # それが梁本体のサイズ(2026-11-11、26-17 B1M2G-01 の 2G2・2G12。継手の近くのサイズ文字は
    # 継手の途中に付く別の部材 BT-300 等を拾ってしまう)。
    # サイズの文字の位置は、横は書き出し(箱の左端)、上下は線から箱までの距離(_y_gap)で見る(2026-12-22 から実際の文字の箱。以前は記録の座標)
    near_ref = set()
    for r in tdf.texts:
        text = tdf.resolve_text(r)
        if (text and _looks_like_size(text) and _has_dims(text) and x_lo <= r.left <= x_hi
                and _y_gap(r, (_ly + _ry) / 2.0) <= _SIZE_JOINT_Y_BAND):
            near_ref.add(text)
    if len(near_ref) == 1:
        return next(iter(near_ref))

    def _between_joint_and_end(pos, jobj) -> bool:
        # 長さのX範囲の外でも、継手の印と梁の端の間にあるサイズの文字は、継手の先の部材ではなく梁自身のもの
        # (2026-11-20、26-17 D1ML-02 の D1M2L-4。梁の左端の88外側から書き出した L-200x90x9x14 が
        # 継手側のサイズとみなされて空になっていた)
        if jobj is None:
            return False
        jx = jobj["cx"]
        if jx < x_lo:
            return jx < pos[0] < x_lo
        if jx > x_hi:
            return x_hi < pos[0] < jx
        return False

    def _is_joint_size(pos) -> bool:
        return not (x_lo <= pos[0] <= x_hi)

    # 上の2つで決まらないとき: 継手と同じ高さ(上下400以内)・長さのX範囲の中に、サイズの文字がちょうど
    # 1種類だけあれば、それが梁本体のサイズ(2026-11-13、26-17 B2M4B-09 の B2M4HB100z-3。短い梁で、
    # 継手にいちばん近いサイズの文字が梁自身の上の文字になり、隣の部材のサイズとみなされず空になっていた)
    def _near_joints_in_range():
        ys = [j["cy"] for j in (left_jobj, right_jobj) if j]
        if not ys:
            return None
        found = set()
        for r in tdf.texts:
            text = tdf.resolve_text(r)
            if (text and _looks_like_size(text) and _has_dims(text) and x_lo <= r.left <= x_hi
                    and any(_y_gap(r, y) <= _SIZE_NEAR_JOINT_Y_BAND for y in ys)):
                found.add(text)
        return next(iter(found)) if len(found) == 1 else None

    def _wide_band():
        # ほかの方法で決まらないとき、長さのX範囲の中・基準線の上下700以内に、寸法の書かれたサイズの文字が
        # 1種類だけあればそれを使う(2026-11-13、26-17 D1M2B-14 の D1M2TH441-9。長さ1061の短い梁で、
        # TH-441x199x6x9.5 が梁の上に引き出し線付きで基準線から626上に書かれていた)
        found = set()
        for r in tdf.texts:
            text = tdf.resolve_text(r)
            if (text and _looks_like_size(text) and _has_dims(text) and x_lo <= r.left <= x_hi
                    and _y_gap(r, (_ly + _ry) / 2.0) <= _SIZE_WIDE_Y_BAND):
                found.add(text)
        if len(found) > 1:
            # 2つ以上あるときは、長さの基準線と同じ長さ・同じ両端の水平な線の上下の幅(梁のせい)と、高さが合うサイズを使う
            # (2026-12-07、K3Ab-3B-03 の 3Ab-3sb40-6。梁の H-400x200x8x13 と、梁の下に付く BT-270x200x9x9 が
            # どちらも700以内にあった。梁の線の上下の幅は400)
            # 斜め梁は梁の向きに直角な距離で測る(2026-12-07、K3Ab-3B-15 の 3Ab-3sb25-29。1.1°の梁で、梁の
            # H-250x125x6x9 と下に付く 2L-75x75x9 がどちらも700以内にあった)
            length = math.hypot(rx - lx, _ry - _ly)
            ux, uy = (rx - lx) / length, (_ry - _ly) / length
            ys = []
            for ln in tdf.lines:
                if abs(ln.length - length) >= 0.5:
                    continue
                if abs((ln.x2 - ln.x1) * uy - (ln.y2 - ln.y1) * ux) > ln.length * math.sin(math.radians(0.5)):
                    continue
                p1 = (ln.x1 - lx) * ux + (ln.y1 - _ly) * uy
                p2 = (ln.x2 - lx) * ux + (ln.y2 - _ly) * uy
                if abs(min(p1, p2)) >= 2.0 or abs(max(p1, p2) - length) >= 2.0:
                    continue
                off = -((ln.x1 + ln.x2) / 2.0 - lx) * uy + ((ln.y1 + ln.y2) / 2.0 - _ly) * ux
                if abs(off) <= 1000.0:
                    ys.append(off)
            if len(ys) >= 2:
                depth = max(ys) - min(ys)
                fit = set()
                for text in found:
                    m = re.match(r"^[^-0-9]*-([0-9]+(?:\.[0-9]+)?)x", text)
                    if m and abs(float(m.group(1)) - depth) <= 1.0:
                        fit.add(text)
                if len(fit) == 1:
                    return next(iter(fit))
        return next(iter(found)) if len(found) == 1 else None

    size_l = _nearest_size_text_no_size(tdf, left_jobj["cx"], left_jobj["cy"]) if left_jobj else None
    size_r = _nearest_size_text_no_size(tdf, right_jobj["cx"], right_jobj["cy"]) if right_jobj else None
    own = {p[2] for p, j in ((size_l, left_jobj), (size_r, right_jobj))
           if p is not None and _has_dims(p[2]) and _between_joint_and_end(p, j)
           and abs(p[1] - (_ly + _ry) / 2.0) <= _SIZE_JOINT_Y_BAND}
    if len(own) == 1:
        return next(iter(own))
    refs = [p for p in (size_l, size_r) if p is not None and _is_joint_size(p)]
    if not refs:
        return _near_joints_in_range() or _wide_band()

    y_lo = min(p[1] for p in refs) - _SIZE_JOINT_Y_BAND
    y_hi = max(p[1] for p in refs) + _SIZE_JOINT_Y_BAND
    exclude_xy = {(p[0], p[1]) for p in refs}

    values = set()
    for r in tdf.texts:
        text = tdf.resolve_text(r)
        if not text or not _looks_like_size(text):
            continue
        if (r.left, r.cy) in exclude_xy:
            continue
        if not (x_lo <= r.left <= x_hi and y_lo <= r.cy <= y_hi):
            continue
        values.add(text)

    if len(values) == 1:
        return next(iter(values))
    if len(values) > 1:
        ref_texts = [p[2] for p in refs]
        scored = sorted(
            (
                (max(_char_multiset_overlap_no_size(v, rt) for rt in ref_texts), v)
                for v in values
            ),
            key=lambda item: item[0],
            reverse=True,
        )
        if len(scored) >= 2 and scored[0][0] == scored[1][0]:
            # 同点のときは、継手の高さ・基準線の近くで1つに決まるサイズを使う(2026-12-07、K3Ab-3B-03 の 3Ab-3sb40-6。
            # 梁の下に付く BT-270x200x9x9 や間柱の H-100x100x6x8 と同点で空欄だった。基準線から700以内のサイズは
            # 梁の H-400x200x8x13 だけ)
            return _near_joints_in_range() or _wide_band()
        return scored[0][1]
    found = _near_joints_in_range() or _wide_band()
    if found is None:
        # 梁の範囲の中にサイズの文字が無く、継手の側のサイズが1種類だけで、長さの基準線から700以内にあるときは、
        # それを使う(2026-12-07、K3Ab-3B-07 の 3Ab-3csb40M-2〜4。継ぎ目 BG40M の外側に BH-390x300x12x16 が書かれて
        # いた。ユーザー確認: サイズはすべて BH-390x300x12x16)
        # (H形の梁のサイズだけ。柱の図面を梁モードで読んだときの □- は使わない)
        ref_texts = {p[2] for p in refs if _has_dims(p[2]) and re.match(r"^[A-Z]*H-", p[2])
                     and abs(p[1] - (_ly + _ry) / 2.0) <= _SIZE_WIDE_Y_BAND}
        if len(ref_texts) == 1 and not any(
                x_lo <= r.left <= x_hi and _y_gap(r, (_ly + _ry) / 2.0) <= _SIZE_WIDE_Y_BAND
                and (lambda t: t and _looks_like_size(t))(tdf.resolve_text(r)) for r in tdf.texts):
            found = next(iter(ref_texts))
    return found


# ---------------------------------------------------------------------------
# 「製品マーク|設計符号|本数」3項目パターン専用: 隣接製品との直線連結による
# 長さ候補の絞り込み(2026-09-16、S-1 R1G-07〜10対応)
# ---------------------------------------------------------------------------
#
# 1枚の図面に2製品の寸法チェーンが連結して描かれているケース(例:
# R1GX2Y1[9491.2]とR1GX2Y1a[11480]が同じ全体寸法線の続きとして描かれている)
# で、単純な「範囲内で一致する直線の本数が多い方を採用」という判定だと、
# 無関係な繰り返し寸法(重複コピーが複数存在する値)の方が本数で勝ってしまう
# ことがあった。ユーザー指摘: 「隣接製品の長さが確定している場合、その直線と
# 同じ角度で繋がっている(端点が一致する)直線を持つ候補を優先すべき」。
#
# 「重複コピーが無い、単独の直線」だけに絞って端点の連結を見ることで、
# 繰り返し寸法(常に複数コピーが存在する)を自然に除外できる。
_SINGULAR_LINE_Y_TOL = 100.0  # 同じ長さの直線が近いYに複数あるかの判定幅
_CONNECT_POINT_TOL = 50.0     # 隣接製品の直線と端点が繋がっているとみなす距離
_CONNECT_ANGLE_TOL = 3.0      # 端点連結を認める角度差(度)
_AMBIGUOUS_MATCH_MAX = 3      # この一致直線数以下(かつprimary_cnt=0)の場合のみ連結判定を試みる


def _is_singular_length_line(tdf: tb.TdfData, ln, value: float, y_tol: float = _SINGULAR_LINE_Y_TOL) -> bool:
    ty = (ln.y1 + ln.y2) / 2
    count = 0
    for other in tdf.lines:
        if abs(other.length - value) > 0.5:
            continue
        oy = (other.y1 + other.y2) / 2
        if abs(oy - ty) < y_tol:
            count += 1
    return count == 1


def _singular_lines_for_value(tdf: tb.TdfData, value: float) -> list:
    cands = [ln for ln in tdf.lines if abs(ln.length - value) < 0.5]
    return [ln for ln in cands if _is_singular_length_line(tdf, ln, value)]


def _line_angle_deg(ln) -> float:
    return math.degrees(math.atan2(ln.y2 - ln.y1, ln.x2 - ln.x1)) % 180


def _connected_length_candidate(tdf: tb.TdfData, candidates: list, sibling_length: float) -> float | None:
    """候補値のうち、隣接製品(sibling_length、確定済み)の「単独直線」と端点が
    繋がっている「単独直線」を持つものを返す(無ければNone)。candidatesは
    determine_lengthのdebug['candidates'](val, a, b, primary_cnt)のリスト。"""
    sib_lines = _singular_lines_for_value(tdf, sibling_length)
    if not sib_lines:
        return None
    best_val = None
    best_dist = float("inf")
    for val, _a, _b, _primary in candidates:
        cand_lines = _singular_lines_for_value(tdf, val)
        for cln in cand_lines:
            for sln in sib_lines:
                for px, py in ((cln.x1, cln.y1), (cln.x2, cln.y2)):
                    for qx, qy in ((sln.x1, sln.y1), (sln.x2, sln.y2)):
                        dist = math.hypot(px - qx, py - qy)
                        if dist > _CONNECT_POINT_TOL:
                            continue
                        diff = abs(_line_angle_deg(cln) - _line_angle_deg(sln))
                        diff = min(diff, 180 - diff)
                        if diff > _CONNECT_ANGLE_TOL:
                            continue
                        if dist < best_dist:
                            best_dist = dist
                            best_val = val
    return best_val


# ---------------------------------------------------------------------------
# 「製品マーク|設計符号|本数」3項目パターン専用: 端点連結した直線群の合計長
# による長さ候補の絞り込み(2026-09-16、S-1 R1G-14〜16対応)
# ---------------------------------------------------------------------------
#
# S-1 R1G-14で、正解の全長(10480.6)には対応する数値テキストラベルが1つしか
# 無く、その1本の直線に対する一致本数(a=1)では、別の無関係な値(12900.0、
# これも1本)と決着がつかなかった。ユーザー提案: 「寸法線(の合計)が候補の
# 数値テキストと一致し、その一致(合計)が複数系統で成立するものを優先する」。
#
# 実際に調べたところ、10480.6は「2465.24+3625.11+4390.25」という、個別には
# 数値ラベルの無い(直線だけの)3本の連結チェーンの合計と一致し、しかも
# こうした独立した合計の系統(重複して描かれた別のYの控え線群)が4つ見つかった
# (12900.0は3つ)。この「合計が一致する連結チェーンの本数」を数え、既存の
# 候補(determine_lengthが既に検出した数値テキスト)の中で最も多い系統数を
# 持つものを優先する。
_CHAIN_MIN_SEG_LEN = 500.0   # 直線チェーンを構成する最小の直線長(ボルト・矢印等の
                              # 極小ノイズを除外)
_CHAIN_CONNECT_TOL = 30.0    # チェーンとみなす端点同士の距離
_CHAIN_ANGLE_TOL = 5.0       # ほぼ水平とみなす角度差(度、既存のline角度判定と同程度)
_CHAIN_SUM_TOL = 1.0         # 合計とテキスト候補値が一致するとみなす誤差
# 2026-09-16、S-1 R1G-13対応で2→4に引き上げ: 呼び出し側(extract_to_excel.py)
# の「一致直線数(a)が僅差の場合のみ試す」という事前ゲートを撤廃したため、
# 誤って高い一致直線数を持つ候補(`N-1 2G-05`の正解10480.0は一致直線数5本、
# 誤答12900.0の系統数はたった3)を巻き込まないよう、この採用基準自体を
# 引き上げて安全弁とした。
_CHAIN_MIN_WIN_COUNT = 4     # この系統数以上、かつ他候補より厳密に多い場合のみ採用


def _chain_sum_counts(tdf: tb.TdfData, y_ref: float, y_max: float | None = None) -> dict[float, int]:
    """y_ref(行のY)より上・(y_maxがあればそれより下)にあるほぼ水平な直線
    (_CHAIN_MIN_SEG_LEN以上)を対象に、端点が連結している(_CHAIN_CONNECT_TOL以内)
    グループを求め、2本以上のグループについて合計長を集計する。
    戻り値: {合計長(丸め): 出現した連結グループの数}
    """
    lines = []
    for ln in tdf.lines:
        ang = math.degrees(math.atan2(ln.y2 - ln.y1, ln.x2 - ln.x1)) % 180
        if min(ang, 180 - ang) > _CHAIN_ANGLE_TOL:
            continue
        if ln.y1 <= y_ref or ln.y2 <= y_ref:
            continue
        if y_max is not None and (ln.y1 >= y_max or ln.y2 >= y_max):
            continue
        if ln.length < _CHAIN_MIN_SEG_LEN:
            continue
        lines.append(ln)

    n = len(lines)
    parent = list(range(n))

    def _find(x):
        while parent[x] != x:
            parent[x] = parent[parent[x]]
            x = parent[x]
        return x

    def _union(a, b):
        parent[_find(a)] = _find(b)

    pts = [((ln.x1, ln.y1), (ln.x2, ln.y2)) for ln in lines]
    for i in range(n):
        for j in range(i + 1, n):
            for p in pts[i]:
                for q in pts[j]:
                    if math.hypot(p[0] - q[0], p[1] - q[1]) <= _CHAIN_CONNECT_TOL:
                        _union(i, j)

    groups: dict[int, list] = {}
    for i, ln in enumerate(lines):
        groups.setdefault(_find(i), []).append(ln)

    counts: dict[float, int] = {}
    for members in groups.values():
        if len(members) < 2:
            continue
        total = round(sum(m.length for m in members), 1)
        counts[total] = counts.get(total, 0) + 1
    return counts


def _chain_sum_candidate(tdf: tb.TdfData, row: ProductRow, candidates: list, y_max: float | None = None) -> float | None:
    """候補値のうち、連結直線チェーンの合計として最も多くの系統で裏付けられる
    ものを返す(他候補より厳密に多く、かつ_CHAIN_MIN_WIN_COUNT以上の場合のみ。
    そうでなければNone)。"""
    counts = _chain_sum_counts(tdf, row.y, y_max)
    scored = []
    for val, _a, _b, _primary in candidates:
        cnt = sum(c for cv, c in counts.items() if abs(cv - val) < _CHAIN_SUM_TOL)
        scored.append((val, cnt))
    scored.sort(key=lambda t: -t[1])
    if len(scored) < 2:
        return None
    best_val, best_cnt = scored[0]
    second_cnt = scored[1][1]
    if best_cnt >= _CHAIN_MIN_WIN_COUNT and best_cnt > second_cnt:
        return best_val
    return None
