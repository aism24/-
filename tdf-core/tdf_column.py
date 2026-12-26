"""柱・間柱(製品が縦向き)の詳細図から製品情報を抽出する(柱モード)。

梁の抽出(tdf_app.py)とは別のコード。TDFの読み込み(tdf_binary.py)と、梁のコードの
次の関数は読むだけで使い、変更しない: 図番・サイズの文字・長丸と中の文字の判定
(tdf_master_extractor.py)、ボルトの記号とその範囲 BOLT_REACH(tdf_master_extractor_multi.py)。

決めた仕様(2026-10-30、ユーザー確認):
- 長さは柱の上端から下端まで。ベースプレートの厚さを含める。
- 製品の行のサイズが「図示」のときは、図の中の「□-」のサイズを板厚を除いて出す。
  途中で外形が変わる柱は、下の節から上へ「□-700x700＿350x350」のようにつなぐ。
- 継手は「下継手」「上継手」。柱脚(ベースプレート・アンカーボルト)は出さない。
- 重量は、板厚を除いたサイズでは重量表から計算できないので空欄(JS側の計算が
  サイズで重量表を引くため、自然に空欄になる)。
"""
from __future__ import annotations

import bisect
import math
import re
import unicodedata

import tdf_binary as tb
import tdf_master_extractor as ex
import tdf_master_extractor_multi as exm

SAME_ROW_Y_TOL = 10.0
TABLE_GAP_RATIO = 5.0  # 製品の表の文字の空き(右端〜次の左端)の上限(「N台」と左隣の空きに対する倍率)
_BOX_SIZE = re.compile(r"^□\s*[\-‐]?\s*(\d+(?:\.\d+)?)\s*[xX×]\s*(\d+(?:\.\d+)?)(?:\s*[xX×]\s*(\d+(?:\.\d+)?))?")
_DIMS = re.compile(r"[\-‐]\s*(\d+(?:\.\d+)?)\s*[xX×]\s*(\d+(?:\.\d+)?)")
_NUMERIC = re.compile(r"^[0-9]+(?:\.[0-9]+)?$")

VERT_TOL = 0.5        # 垂直とみなすX座標の差
WIDTH_TOL = 1.0       # 外形の幅とみなす誤差
MIN_BODY = 1000.0     # 柱本体とみなす最小の長さ
END_PLATE_REACH = 200.0  # 本体の端からベースプレート等の板の外面までの範囲


def _norm(s: str | None) -> str:
    return unicodedata.normalize("NFKC", s or "").strip()


def _is_zushi(s: str | None) -> bool:
    return _norm(s).replace(" ", "") == "図示"


def _is_size(s: str | None) -> bool:
    t = _norm(s)
    return bool(_BOX_SIZE.match(t)) or ex._looks_like_size(t)


# ---------------------------------------------------------------------------
# 製品の行
# ---------------------------------------------------------------------------

def find_rows(tdf: tb.TdfData) -> list[dict]:
    """「N台」の左に並ぶ3つの文字を製品の行として読む。

    並びは2通り(26-14 の柱詳細図・間柱詳細図で確認):
      間柱: 製品マーク | 設計符号 | サイズ | 本数
      柱  : 設計符号 | 製品マーク | 図示 | 本数
    「図示」の行は、図の中でサイズの文字のすぐ上に書かれている方を設計符号とする
    (どちらにも無ければ並びのとおり)。
    """
    rows = []
    rest = []  # 製品の行にならなかった「N台」と、その左の文字
    for dai in tdf.texts:
        if abs(dai.rot) >= ROT_TOL or not tb.is_dai_cell(tdf.resolve_text(dai)):
            continue
        left = sorted(
            [r for r in tdf.texts if abs(r.rot) < ROT_TOL and tb.same_row(r, dai, SAME_ROW_Y_TOL)
             and r.cx < dai.cx and tdf.resolve_text(r)],
            key=lambda r: r.cx,
        )
        # 同じ高さに製品の表が横に並ぶ図面では、左隣の表の「N台」より右の文字だけを使う
        # (2026-11-13、26-17 の間柱 D1M1P-01。D1M1P340-1|P340|1台 と D1M1P25-1|P25|1台 が並び、
        # 右の行の製品マークが左の表の「1台」になっていた)
        prev = [i for i, r in enumerate(left) if tb.is_dai_cell(tdf.resolve_text(r))]
        if prev:
            left = left[prev[-1] + 1:]
        # 表の外の文字が同じ高さにあるときは除く(2026-12-07、26-19 の K3Ab-1C-05。部材の行
        # 「1CX27Y20-A | 1台」の左に離れて GPL-9 があり、製品として出ていた)。
        # 表の中では文字の空きがほぼそろうので、右から左へ見て、空きが「N台」と左隣の空きの5倍を超えたら、
        # そこより左は使わない。空きは右端〜次の左端で測る(2026-12-25。以前は左端どうしの間隔の2.5倍で、
        # 製品マークが長いだけで表の外になっていた: 26-14 の NT5C-1・2 の 5C21-N4ANA1)。柱・間柱の図面では
        # 表の中が最大2.0倍、表の外が最小7.3倍(サーバーの5,621図面で実測)
        if left:
            first = dai.left - left[-1].right
            for i in range(len(left) - 1, 0, -1):
                if left[i].left - left[i - 1].right > TABLE_GAP_RATIO * first:
                    left = left[i:]
                    break
        cells = left[-3:]
        # 製品マーク・設計符号とサイズの間の1文字の書き込み(材質の印「Ｂ」など)は飛ばす(梁モードの
        # ex.find_product_rows と同じ。2026-12-22、文字の実際の位置で行を見るようになり、左下の基準で書かれた
        # 「Ｂ」〈26-16 の 2G-01 など〉も同じ行に入るようになった。以前は記録の座標が行から120ずれて外れていた)
        multi = [r for r in left if len(_norm(tdf.resolve_text(r))) > 1]
        if len(multi) >= 3 and multi[-1] is left[-1] and len(multi) < len(left):
            cells = multi[-3:]
        if len(cells) < 3:
            rest.append((dai, left))
            continue
        a, b, c = (_norm(tdf.resolve_text(r)) for r in cells)
        pos = (cells[0].left, dai.cx, dai.top)  # 行の左端X・右端X・高さ(本体を行に割り当てるため。梁の ProductRow の x_mark・x_next・y と同じ)
        if _is_zushi(c):
            labels = _size_code_labels(tdf)
            if a in labels or b not in labels:
                code, mark = a, b
            else:
                code, mark = b, a
            rows.append({"mark": mark, "code": code, "size": None, "zushi": True,
                         "count": _norm(tdf.resolve_text(dai)), "pos": pos,
                         "cols": tuple(cells), "code_left": code == a})
        elif _is_size(c):
            rows.append({"mark": a, "code": b, "size": c, "zushi": False,
                         "count": _norm(tdf.resolve_text(dai)), "pos": pos})
        else:
            rest.append((dai, left))
    if not rows:
        # サイズの欄が無い表(製品マーク | 設計符号 | 本数)。図示と同じく図の中の「□-」でサイズを決める
        # (2026-11-13、26-17 の柱詳細図 B1M1C-01(9H) 等。ほかに製品の行が無い図面だけ)
        two = [(dai, left) for dai, left in rest if len(left) == 2]
        for dai, left in two:
            a, b = (_norm(tdf.resolve_text(r)) for r in left)
            # 2つ目がサイズの文字(寸法が x で並ぶもの。設計符号の「C2V」等は除く)なら、無いのは設計符号の欄(製品マーク | サイズ | 本数)。設計符号は空にする
            # (2026-12-25、26-12 の 2AP-05・06「2[125-1 | [-125x65x6x8 | 1台」。サイズが設計符号に入っていた)
            is_size = _is_size(b) and re.search(r"\d\s*[xX×]\s*\d", b) is not None
            rows.append({"mark": a, "code": None if is_size else b, "size": b if is_size else None,
                         "zushi": not is_size, "count": _norm(tdf.resolve_text(dai)), "pos": (left[0].left, dai.cx, dai.top)})
        rest = [x for x in rest if x not in two]
    rows = rows + _zushi_followers(tdf, rows, rest)
    rows = rows + _shared_rows(tdf, rows)
    # ×印(削除マーク)の付いた行は除く。製品マークか本数のセルが×印の範囲に入る行
    # (梁モードの exm.filter_deleted_rows と同じ判定。26-16 の EA2-1P-07 の EA22-1T1-1 は中止)
    x_marks = exm.find_x_marks(tdf)
    if x_marks:
        rows = [r for r in rows
                if not (exm._point_in_any_box(r["pos"][0], r["pos"][2], x_marks)
                        or exm._point_in_any_box(r["pos"][1], r["pos"][2], x_marks))]
    return rows


ZUSHI_FOLLOW_GAP = 400.0  # 「図示」の行に続く行とみなす行の間隔(表の1行は290)


def _zushi_followers(tdf: tb.TdfData, rows: list[dict], rest) -> list[dict]:
    """「図示」の行の上下に続く、設計符号と製品マークだけの行(サイズの欄が空)。

    26-16 の EA1-1C-04: 「1C1B | 1C-X17Y3 | 図 示 | １台」の下に「1C1B | 1C-X18Y3 | (空) | １台」。
    2行目は文字が2つしか無いので製品の行として読めず、1C-X18Y3 が抜けていた
    (ITM.xlsx の照合で判明。EA1-1C-06 は3行)。図は1つなので、同じ図の製品として
    "group" に同じ値を入れる。設計符号の文字が「図示」の行と同じで、設計符号・製品マーク・
    本数の位置がそろい、サイズの欄に文字が無い行だけを使う。
    """
    out = []
    zushi = [r for r in rows if r.get("zushi") and "cols" in r]
    if not zushi or not rest:
        return out
    taken = set()
    for n, z in enumerate(zushi):
        c_a, c_b, c_c = z["cols"]  # 「図示」の行の3つのセルの文字
        c_code, c_mark = (c_a, c_b) if z["code_left"] else (c_b, c_a)
        members = [z]
        changed = True
        while changed:  # 「図示」の行から1行ずつ上下へたどる
            changed = False
            for k, (dai, left) in enumerate(rest):
                if k in taken or abs(dai.cx - z["pos"][1]) > WIDTH_TOL:
                    continue
                if min(abs(dai.top - m["pos"][2]) for m in members) > ZUSHI_FOLLOW_GAP:
                    continue
                # 「図示」の行と同じ列(左・中央・右のどれかがそろう)の文字だけを見る(2026-12-22 から実際の文字の箱)
                at = [r for r in left if r.cx >= c_a.left - WIDTH_TOL]
                code = next((_norm(tdf.resolve_text(r)) for r in at if tb.same_col(r, c_code, WIDTH_TOL)), None)
                mark = next((_norm(tdf.resolve_text(r)) for r in at if tb.same_col(r, c_mark, WIDTH_TOL)), None)
                if (code != z["code"] or not mark or len(at) != 2
                        or any(tb.same_col(r, c_c, WIDTH_TOL) for r in at)):
                    continue
                taken.add(k)
                changed = True
                row = {"mark": mark, "code": code, "size": None, "zushi": True,
                       "count": _norm(tdf.resolve_text(dai)), "pos": (c_a.left, dai.cx, dai.top),
                       "group": ("zushi", n)}
                members.append(row)
                out.append(row)
        if len(members) > 1:
            z["group"] = ("zushi", n)
    return out


def _shared_rows(tdf: tb.TdfData, rows: list[dict]) -> list[dict]:
    """設計符号・サイズを複数の行で共有する表の、製品マークだけの行(梁モードと同じ
    exm.find_product_rows_shared_group で読む)。

    26-16 の EA2-1P-09: 製品マーク3行(EA21-1T1-3・-2・-1)に対し、設計符号 T1 と
    サイズ [-100x50x5x7.5 は真ん中の -2 の行にだけ書かれ、図は1つ。-2 は find_rows の
    行として読めるが、-1・-3 は製品マークしか無いので読めなかった。
    同じ表で共有する行(共有のセルが書かれた行を含む)は同じ図の製品なので、
    "group" に同じ値を入れ、本体の割り当て(_owner_row)では1つの製品として扱う。
    """
    existing = {(round(r["pos"][1], 1), round(r["pos"][2], 1)) for r in rows}
    shared = exm.find_product_rows_shared_group(tdf, existing_positions=existing)
    if not shared:
        return []
    clusters: list[list] = []
    for pr in sorted(shared, key=lambda r: (round(r.x_mark, 1), round(r.x_next, 1), r.y)):
        last = clusters[-1][-1] if clusters else None
        if (last is not None and abs(last.x_mark - pr.x_mark) <= WIDTH_TOL
                and abs(last.x_next - pr.x_next) <= WIDTH_TOL and pr.y - last.y <= 3000.0):
            clusters[-1].append(pr)
        else:
            clusters.append([pr])
    out = []
    for n, cl in enumerate(clusters):
        gid = ("shared", n)
        lo, hi = min(pr.y for pr in cl), max(pr.y for pr in cl)
        for r in rows:
            x_lo, x_hi, y = r["pos"]
            if (abs(x_lo - cl[0].x_mark) <= WIDTH_TOL and abs(x_hi - cl[0].x_next) <= WIDTH_TOL
                    and lo <= y <= hi and r["code"] == cl[0].design_code and r["size"] == cl[0].size):
                r["group"] = gid
        for pr in cl:
            out.append({"mark": _norm(pr.mark), "code": _norm(pr.design_code), "size": _norm(pr.size),
                        "zushi": False, "count": _norm(pr.count),
                        "pos": (pr.x_mark, pr.x_next, pr.y), "group": gid})
    return out


def _box_labels(tdf: tb.TdfData):
    out = []
    for r in tdf.texts:
        s = _norm(tdf.resolve_text(r))
        m = _BOX_SIZE.match(s)
        if m:
            out.append((r, m))
    return out


def _size_code_labels(tdf: tb.TdfData) -> set[str]:
    """図の中で「□-」のサイズの文字のすぐ上(1行上)にある文字(設計符号)。"""
    codes = set()
    for r, _m in _box_labels(tdf):
        for q in tdf.texts:
            if q is r:
                continue
            # 1行上 = 箱の縦の中央の差が高さ2つ分以内、同じ列(左・中央・右のどれかがそろう。2026-12-22 から実際の文字の箱)
            dy = q.cy - r.cy
            if 0 < dy <= max(r.h, 1.0) * 2.0 and tb.same_col(q, r, r.h * 3.0):
                s = _norm(tdf.resolve_text(q))
                if s:
                    codes.add(s)
    return codes


_MARK_LETTER = re.compile(r"^[A-Z]$")


def _has_material_mark(tdf: tb.TdfData, r) -> bool:
    """「□-」のサイズの文字のすぐ左(同じ行、文字の高さ4つ分以内)の文字が英字1文字か。"""
    h = max(r.h, 1.0)
    # 同じ行 = 箱の縦の中央の差が高さの半分以内、左 = 左の文字の中央からこの文字の左端まで(2026-12-22 から実際の文字の箱)
    left = [q for q in tdf.texts if q is not r and q.rot == r.rot and abs(q.cy - r.cy) <= h * 0.5
            and 0.0 < r.left - q.cx <= h * 4.0]
    if not left:
        return False
    nearest = max(left, key=lambda q: q.cx)
    return bool(_MARK_LETTER.match(_norm(tdf.resolve_text(nearest))))


def drawing_box_size(tdf: tb.TdfData) -> tuple[str | None, list[float]]:
    """図の中の「□-」のサイズを板厚を除いてまとめる(下の位置から上へ)。

    戻り値: (サイズの文字, 外形の幅の一覧[線から本体を探すため])
    """
    groups: dict[tuple[float, float], list[float]] = {}
    labels = _box_labels(tdf)
    # 左隣(同じ行・文字4つ分以内)に英字1文字(材質の印 B・P・R・C 等)がある「□-」が図面に
    # あれば、それだけを柱のサイズとする。印の無い「□-」は胴縁受け・シャッター下地などの
    # 小物のサイズ(2026-11-13 ユーザー指示。26-17 の B1M1C-01 の □-100x100x2.3、
    # EM4C-22 の □-100x100x3.2)。印のある「□-」が1つも無い図面は従来どおりすべて使う。
    marked = [(r, m) for r, m in labels if _has_material_mark(tdf, r)]
    if marked:
        labels = marked
    for r, m in labels:
        key = (float(m.group(1)), float(m.group(2)))
        groups.setdefault(key, []).append(r.cy)
    if not groups:
        return None, []
    order = sorted(groups, key=lambda k: sum(groups[k]) / len(groups[k]))  # 下(Yが小さい)から
    fmt = lambda v: str(int(v)) if v == int(v) else str(v)
    text = "□-" + "＿".join(f"{fmt(a)}x{fmt(b)}" for a, b in order)
    widths = sorted({w for k in order for w in k}, reverse=True)
    return text, widths


def _size_below_code(tdf: tb.TdfData, code: str) -> str | None:
    """図の中の設計符号のすぐ下(1行下)にあるサイズの文字(1種類のときだけ)。"""
    found = set()
    for r in tdf.texts:
        if abs(r.rot) >= ROT_TOL or _norm(tdf.resolve_text(r)) != code:
            continue
        for q in tdf.texts:
            dy = r.cy - q.cy  # _size_code_labels と同じ測り方(2026-12-22 から実際の文字の箱)
            if abs(q.rot) < ROT_TOL and 0 < dy <= max(r.h, 1.0) * 2.0 and tb.same_col(q, r, r.h * 3.0):
                s = _norm(tdf.resolve_text(q))
                if _is_size(s):
                    found.add(s)
    return found.pop() if len(found) == 1 else None


LEADER_JOIN_TOL = 3.0  # 引き出し線どうしがつながっているとみなす距離
LEADER_TIP_TOL = 20.0  # 引き出し線の先端が柱の外形線を指しているとみなす距離


def _leader_sizes(tdf: tb.TdfData):
    """引き出し線で部材を指すサイズの文字(x の入ったもの。□-・PL- は除く): [(サイズ, 先端X, 先端Y)]。
    文字のすぐ下の水平線(下線)の端から斜めの線が出ていれば、その線のもう一方の端を先端とする。"""
    out = []
    for r in tdf.texts:
        if abs(r.rot) >= ROT_TOL:
            continue
        s = _norm(tdf.resolve_text(r))
        if not (s and _is_size(s) and re.search(r"\d\s*[xX×]\s*\d", s)
                and not s.startswith("□") and not _PLATE_NAME.search(s)):
            continue
        h = max(r.h, 1.0)
        for ln in tdf.lines:
            # 下線 = 文字の箱の下端から高さ1つ分以内の水平線で、文字の書き出し(箱の左端)の下を通る(2026-12-22 から実際の文字の箱)
            if not (abs(ln.y1 - ln.y2) <= VERT_TOL and 0.0 <= r.bottom - ln.y1 <= h
                    and min(ln.x1, ln.x2) <= r.left + LEADER_JOIN_TOL and max(ln.x1, ln.x2) >= r.left):
                continue
            for ex_, ey in ((ln.x1, ln.y1), (ln.x2, ln.y2)):
                for m in tdf.lines:
                    if m is ln or abs(m.y1 - m.y2) <= VERT_TOL:
                        continue
                    for (ax, ay), (bx, by) in (((m.x1, m.y1), (m.x2, m.y2)), ((m.x2, m.y2), (m.x1, m.y1))):
                        if math.hypot(ax - ex_, ay - ey) <= LEADER_JOIN_TOL:
                            out.append((s.replace(" ", ""), bx, by))
    return out


def _single_size_in_drawing(tdf: tb.TdfData) -> str | None:
    """図の中の部材のサイズの文字(x の入ったもの。□-・PL- は除く)が1種類だけならそれ。
    製品の行にサイズの欄が無く、図の中に「□-」も設計符号の下のサイズも無いときに使う
    (2026-11-13、26-17 の間柱 B2M2P-01。2L-65x65x6 が引き出し線で書かれているだけ)。"""
    found = set()
    for r in tdf.texts:
        s = _norm(tdf.resolve_text(r))
        if (s and _is_size(s) and re.search(r"\d\s*[xX×]\s*\d", s)
                and not s.startswith("□") and not _PLATE_NAME.search(s)):
            found.add(s.replace(" ", ""))
    return found.pop() if len(found) == 1 else None


def _widths_from_size(size: str | None) -> list[float]:
    m = _BOX_SIZE.match(_norm(size)) or _DIMS.search(_norm(size))
    if not m:
        return []
    return sorted({float(m.group(1)), float(m.group(2))}, reverse=True)


# ---------------------------------------------------------------------------
# 区間(Yの範囲 [下, 上] の並び)の計算
# ---------------------------------------------------------------------------

def _merge(iv, gap: float = 0.5):
    """区間をつなぐ(切れ目が gap 以下ならつなぐ)。"""
    out = []
    for lo, hi in sorted(iv):
        if out and lo <= out[-1][1] + gap:
            out[-1][1] = max(out[-1][1], hi)
        else:
            out.append([lo, hi])
    return out


def _intersect(a, b):
    out, i, j = [], 0, 0
    while i < len(a) and j < len(b):
        lo, hi = max(a[i][0], b[j][0]), min(a[i][1], b[j][1])
        if hi > lo:
            out.append([lo, hi])
        if a[i][1] < b[j][1]:
            i += 1
        else:
            j += 1
    return out


def _subtract(a, b):
    """区間の集まり a から b を除いた残り。"""
    out = []
    for lo, hi in a:
        cur = lo
        for blo, bhi in b:
            if bhi <= cur or blo >= hi:
                continue
            if blo > cur:
                out.append([cur, blo])
            cur = max(cur, bhi)
        if cur < hi:
            out.append([cur, hi])
    return out


# ---------------------------------------------------------------------------
# 図面の線・長丸・ボルト・寸法の文字(1ファイルにつき1回だけ集める)
# ---------------------------------------------------------------------------

def _vertical_lines(tdf: tb.TdfData):
    """垂直線をX座標ごとに集め、Yの区間としてつないだもの。"""
    by_x: dict[float, list[tuple[float, float]]] = {}
    for ln in tdf.lines:
        if abs(ln.x1 - ln.x2) <= VERT_TOL and abs(ln.y1 - ln.y2) >= 20.0:
            x = round((ln.x1 + ln.x2) / 2 * 2) / 2
            by_x.setdefault(x, []).append((min(ln.y1, ln.y2), max(ln.y1, ln.y2)))
    return {x: _merge(iv) for x, iv in by_x.items()}


# 継手名は英字で始まる。小文字も入る(26-12 の JCc50-3、26-16 の WB1-3C-01 の
# 上継手 zCJ700 は小文字で始まる)。角形鋼管の「□」も入る(26-16 の EB3-EV1P-11 の EP□100)
_JOINT_NAME = re.compile(r"^[A-Za-z][A-Za-z0-9\-□]+$")
_PLATE_NAME = re.compile(r"PL-\d")
AXIS_TOL = 1.0
ROT_TOL = 1e-6  # 水平の文字とみなす角度(ラジアン)。水平でも -2e-16 のように記録されることがある


def _capsule_text(tdf: tb.TdfData, cap) -> str | None:
    for r in ex.texts_in_capsule(tdf, cap):
        s = _norm(tdf.resolve_text(r))
        if s:
            return s
    return None


def _capsule_joint_name(tdf: tb.TdfData, cap) -> str | None:
    """長丸の中の、2つ目以降の文字のうち継手名の形のもの(最初の文字が継手名の形でない
    ときに使う)。"""
    seen = False
    for r in ex.texts_in_capsule(tdf, cap):
        s = _norm(tdf.resolve_text(r))
        if not s:
            continue
        if seen and _JOINT_NAME.match(s) and not _PLATE_NAME.search(s):
            return s
        seen = True
    return None


def _capsules(tdf: tb.TdfData):
    """継手の長丸: 向きが水平か垂直で、中に継手名(英字で始まる2文字以上)があるもの。

    改訂の雲マークの円弧どうし(N4C-1)や、「N」等の1文字の丸囲みを除く。
    戻り値: [(ax, ay, bx, by, r, 継手名, 本体の区切りに使うか), ...]

    長丸の中の最初の文字が継手名の形でなくても、ほかに継手名の形の文字があれば継手として
    使う(2026-11-13、26-17 の D1M2C-07・08。上端の長丸 CJ2 に寸法「100」の文字の端が
    かかり、100 を読んで長丸ごと捨てていた)。ただしこの長丸は継手名を探すときだけに使い、
    柱本体の区切りや長さの確かめには使わない(従来の長さを変えないため。D1M2C-08 は外形線が
    上端を越えてこの長丸までつながり、区切ると 6743 が 3640 になる)。
    """
    out = []
    for c in ex._find_stadium_capsules_no_size(tdf):
        ax, ay, bx, by, _r = c
        if abs(ax - bx) > AXIS_TOL and abs(ay - by) > AXIS_TOL:
            continue
        name = _capsule_text(tdf, c)
        # 「GPL-22」等の板の名前を囲んだ長丸(N3C-9)は継手ではない
        if name and _JOINT_NAME.match(name) and not _PLATE_NAME.search(name):
            out.append((*c, name, True))
        elif name:
            other = _capsule_joint_name(tdf, c)
            if other:
                out.append((*c, other, False))
    return out


def _numeric_values(tdf: tb.TdfData) -> list[float]:
    vals = []
    for r in tdf.texts:
        s = _norm(tdf.resolve_text(r)).replace(",", "")
        if _NUMERIC.match(s):
            vals.append(float(s))
    return sorted(vals)  # _in_drawing は並んでいる前提で二分探索する


# ---------------------------------------------------------------------------
# 柱本体(立面図の外形線)
# ---------------------------------------------------------------------------

def _outline_pairs(by_x, widths: list[float], min_body: float = MIN_BODY):
    """幅が外形と同じだけ離れた垂直線の組。両方の線が重なる区間を持つ。"""
    xs = sorted(by_x)
    pairs = []
    for w in widths:
        for i, x1 in enumerate(xs):
            for x2 in xs[bisect.bisect_left(xs, x1 + w - WIDTH_TOL - 1e-6, i + 1):]:
                if x2 - x1 > w + WIDTH_TOL:
                    break
                if abs(x2 - x1 - w) <= WIDTH_TOL:
                    segs = _intersect(by_x[x1], by_x[x2])
                    cover = sum(hi - lo for lo, hi in segs)
                    if cover >= min_body:
                        pairs.append({"x1": x1, "x2": x2, "w": w, "segs": segs, "cover": cover})
    return pairs


INNER_REACH = 60.0   # 外形線の内側に板厚の線を探す範囲
INNER_MIN_RATIO = 0.3


def _has_inner_lines(by_x, x1: float, x2: float, segs) -> bool:
    """外形線の組の内側に、板厚の線(外形から60以内)か中心線があるか。

    寸法線どうしがたまたま外形の幅だけ離れている組(N1C-1の7539/8238)を除くため。
    柱(角形鋼管)は板厚の線、H形の間柱はフランジの板厚の線かウェブの線がある。
    """
    cover = sum(hi - lo for lo, hi in segs)
    cx = (x1 + x2) / 2
    inner = []
    for x, iv in by_x.items():
        if (x1 < x <= x1 + INNER_REACH) or (x2 - INNER_REACH <= x < x2) or abs(x - cx) <= 1.0:
            inner += iv
    got = sum(hi - lo for lo, hi in _intersect(_merge(inner), segs))
    return cover > 0 and got / cover >= INNER_MIN_RATIO


NESTED_MIN_RATIO = 0.3  # 内側の組の幅は外形の3割以上(板厚の線どうしの組を除く)
NESTED_MIN_RUN = 500.0  # 外形線の無い区間に内側の組が続く長さ
NESTED_GAP = 50.0       # 内側の組の長さを数えるときにつなぐ切れ目


def _nested_segs(by_x, x1: float, x2: float, main):
    """外形線の無い区間で、外形の内側に収まる縦線の組(幅は問わない)が500以上続く部分。

    柱の上の方が細い角形鋼管(N4C-1の□-350x350)やH形(N4C-5のH-300x300x10x15)に
    変わる柱は、その部分の外形線が内側に描かれる。サイズの文字は□の部分にしか無い
    ことがある(N4C-5)ので、幅をサイズから決めずに内側の組を本体の続きとする。
    外形線のある区間や、継手・ダイアフラムの短いすき間(30〜232)は足さない
    (内側の線がすき間を越えて継手の先の部材までつながることがあるため)。
    """
    xs = sorted(x for x in by_x if x1 - WIDTH_TOL <= x <= x2 + WIDTH_TOL)
    min_w = (x2 - x1) * NESTED_MIN_RATIO
    cx = (x1 + x2) / 2
    nested = []
    for i, xa in enumerate(xs):
        for xb in xs[i + 1:]:
            # 内側の組は、柱の中心をはさむものか、片方の線が外形線と同じ位置のもの(片側に寄せた
            # 細い部分: 26-14 の N4C-1 の □-350x350)だけ(2026-12-07、26-19 の K3Ab-1C-03・23。
            # 柱の上に立つ細い部材 K17 の線と柱の中心線の組を、上の細い部分として足し 6500 に
            # なっていた。正しくは 6223・6038)
            if xb - xa >= min_w and ((xa < cx - WIDTH_TOL and xb > cx + WIDTH_TOL)
                                     or abs(xa - x1) <= WIDTH_TOL or abs(xb - x2) <= WIDTH_TOL):
                nested += _intersect(by_x[xa], by_x[xb])
    rest = _subtract(_merge(nested), main)
    # 取り付く梁のフランジで25程度切れて描かれる(N4C-9の上のH形)ので、50までの切れ目は
    # つないで長さを数える(足すのは元の線のある区間だけ)
    runs = [r for r in _merge(rest, NESTED_GAP) if r[1] - r[0] >= NESTED_MIN_RUN]
    return _intersect(rest, runs)


_HLINES = {}  # 直前に読んだ図面の水平線(高さ順)。線の多い図面(17万本)で毎回全部の線を見ないため


def _hlines(tdf: tb.TdfData, lo: float, hi: float):
    """高さ lo〜hi の水平線の (Y, 左端X, 右端X)。"""
    got = _HLINES.get(id(tdf))
    if got is None or got[0] is not tdf:
        recs = sorted(((ln.y1 + ln.y2) / 2, min(ln.x1, ln.x2), max(ln.x1, ln.x2))
                      for ln in tdf.lines if abs(ln.y1 - ln.y2) <= VERT_TOL)
        got = (tdf, [r[0] for r in recs], recs)
        _HLINES.clear()
        _HLINES[id(tdf)] = got
    _tdf, ys, recs = got
    return recs[bisect.bisect_left(ys, lo):bisect.bisect_right(ys, hi)]


def _spanning_ys(tdf: tb.TdfData, x1: float, x2: float, lo: float, hi: float):
    """X1〜X2の幅を覆う水平線のY(lo〜hiの範囲)。"""
    return [y for y, a, b in _hlines(tdf, lo, hi) if a <= x1 + WIDTH_TOL and b >= x2 - WIDTH_TOL]


def _is_chain(ln) -> bool:
    """一点鎖線か(直線の ref0 の 5〜7 ビットが 3。0 は実線、2 は破線)。床・レベルの線や
    中心線が一点鎖線で描かれる。"""
    return (ln.ref0 >> 5) & 7 == 3


def _solid_at(tdf: tb.TdfData, y: float, xa: float, xb: float) -> bool:
    """高さ y に、xa〜xb を覆う実線(一点鎖線でない直線か、折れ線の辺)があるか。"""
    got = tdf.__dict__.get("_solid_hlines")
    if got is None:
        recs = sorted(((ln.y1 + ln.y2) / 2, min(ln.x1, ln.x2), max(ln.x1, ln.x2))
                      for ln in tdf.lines if abs(ln.y1 - ln.y2) <= VERT_TOL and not _is_chain(ln))
        got = tdf._solid_hlines = ([r[0] for r in recs], recs)
    ys, recs = got
    near = recs[bisect.bisect_left(ys, y - VERT_TOL - 1e-6):bisect.bisect_right(ys, y + VERT_TOL + 1e-6)]
    if any(a <= xa and b >= xb and abs(yy - y) <= VERT_TOL for yy, a, b in near):
        return True
    for _off, pts in getattr(tdf, "polylines", []):
        for (ax, ay), (bx, by) in zip(pts, pts[1:]):
            if abs(ay - y) <= VERT_TOL and abs(by - y) <= VERT_TOL and min(ax, bx) <= xa and max(ax, bx) >= xb:
                return True
    return False


def _end_plate_ys(tdf: tb.TdfData, x1: float, x2: float, y_end: float, direction: int):
    """外形線の端 y_end に接し、X1〜X2の幅を覆う板が折れ線(四角)で描かれているとき、その
    外側の面のY。direction は +1 が上の端、-1 が下の端。板の厚さは END_PLATE_REACH まで。"""
    out = []
    for _off, pts in getattr(tdf, "polylines", []):
        ys = [(ay + by) / 2 for (ax, ay), (bx, by) in zip(pts, pts[1:])
              if abs(ay - by) <= VERT_TOL and min(ax, bx) <= x1 + WIDTH_TOL and max(ax, bx) >= x2 - WIDTH_TOL]
        if any(abs(y - y_end) <= WIDTH_TOL for y in ys):
            out += [y for y in ys if WIDTH_TOL < (y - y_end) * direction <= END_PLATE_REACH]
    return out


def _center_ys(tdf: tb.TdfData, cx: float, lo: float, hi: float):
    """柱の中心を覆う水平線のY(lo〜hiの範囲)。上の方が細い部分の端の板(N4C-9の
    上端の厚さ22の板)は外形の幅を覆わないので、本体の外側ではこれも端の候補にする。"""
    return [y for y, a, b in _hlines(tdf, lo, hi) if a <= cx - 1.0 and b >= cx + 1.0]


SPLICE_MAX = 2 * END_PLATE_REACH  # 外形線の端をまたぐ添え板の線の長さの上限
_VRAW = {}


def _raw_vertical(tdf: tb.TdfData):
    """つなぐ前の垂直線を X ごとに(Y下, Y上)で。"""
    got = _VRAW.get(id(tdf))
    if got is None or got[0] is not tdf:
        by_x: dict[float, list[tuple[float, float]]] = {}
        for ln in tdf.lines:
            if abs(ln.x1 - ln.x2) <= VERT_TOL and abs(ln.y1 - ln.y2) >= 20.0:
                x = round((ln.x1 + ln.x2) / 2 * 2) / 2
                by_x.setdefault(x, []).append((min(ln.y1, ln.y2), max(ln.y1, ln.y2)))
        got = (tdf, by_x)
        _VRAW.clear()
        _VRAW[id(tdf)] = got
    return got[1]


def _cut_splice_plates(tdf: tb.TdfData, x1: float, x2: float, segs):
    """外形線の端をまたいで両側に伸びる短い縦線(継手の添え板)の、端より外の部分を
    外形線から除く。左右の外形線の両方で、長い線の同じ端を短い線(400以下)がまたぐ
    ときだけ(26-16 の WA2-1P-01: 下継手 PJ300W の添え板 9850〜10200 が、下端 10030 の
    外形線と同じ位置に描かれ、外形線が 9850 まで伸びていた)。"""
    raw = _raw_vertical(tdf)

    def lines(x):
        return [iv for k, ivs in raw.items() if abs(k - x) <= WIDTH_TOL for iv in ivs]

    def cuts(x):
        ls = lines(x)
        out = set()
        for a, b in ls:
            if b - a < SPLICE_MAX:
                continue
            for c, d in ls:
                if d - c > SPLICE_MAX:
                    continue
                if c < a - 1.0 and a + 1.0 < d < b:
                    out.add((round(a, 1), -1, c))   # 下端 a の下へ伸びる
                if a < c < b - 1.0 and d > b + 1.0:
                    out.add((round(b, 1), +1, d))   # 上端 b の上へ伸びる
        return out

    c1, c2 = cuts(x1), cuts(x2)
    both = {(e, s) for e, s, _ in c1} & {(e, s) for e, s, _ in c2}
    for e, s in both:
        far = [f for e2, s2, f in c1 | c2 if (e2, s2) == (e, s)]
        if s < 0:
            segs = _subtract(segs, [[min(far), e]])
        else:
            segs = _subtract(segs, [[e, max(far)]])
    return [list(v) for v in segs]


SEPARATE_GAP = 3000.0  # 外形線の組の切れ目がこれより長ければ別の図とみなす


def _split_far(segs, x1: float, x2: float, rows=()):
    """区間の並びを、SEPARATE_GAP より長い切れ目と、上の区間の製品の行(_owner_row)が入る切れ目で分ける。

    製品の行は、その製品の図の下に書かれるので、行より下は別の製品の図(2026-12-25、26-14 の
    S2P-05。上下に並ぶ2製品の図の切れ目が 2960 で1本の本体になり、下の製品は断面図の幅 150 を
    長さにしていた。正しくは 1220)。"""
    pos = {id(r): r["pos"][2] for r in rows}

    def row_between(lo, s):
        y = pos.get(_owner_row({"x1": x1, "x2": x2, "segs": [s]}, rows)) if rows else None
        return y is not None and lo < y < s[0]

    out = []
    for s in sorted(segs):
        if (out and s[0] - out[-1][-1][1] <= SEPARATE_GAP
                and not row_between(out[-1][-1][1], s)):
            out[-1].append(s)
        else:
            out.append([s])
    return out


def _bodies(tdf: tb.TdfData, widths: list[float], by_x, caps, tf: float | None = None,
            min_body: float = MIN_BODY, split_main: bool = False, drop_dims: bool = False, rows=()):
    """柱本体の候補(立面図が2つあれば2つ以上)と、その上下の端の候補のY。

    split_main: 外形線の組の線が長丸をまたぐときも、長丸の位置で切って使う
    (extract_column の measure で、長さが求まらなかったときだけ使う)。
    drop_dims: 幅の寸法の引き出し線を数字で見分けて除く(_drop_width_dim_segs)。

    - 外形線の組: 外形の幅だけ離れた垂直線の組で、内側に板厚の線か中心線があるもの。
      外形線の無い区間で内側に収まる細い組(上の方が細い角形やH形に変わる柱)も足す。
    - 幅の内側か、幅の外へ幅の半分までにある長丸(継手)で区切り、外形線が一番長く
      残る区間を本体とする(継手の先に描かれた隣の部材を除く)。柱の継手の長丸は
      幅の中(N3C-5のCJ2)か、少し横(N3C-11のCJ2は151、N3C-5のCJ5は185)に描かれる。
      柱の途中に取り付く梁の継手は外形から770以上横にあるので区切りにしない。
    - 端の候補: 区間の中の外形線の切れ目と、幅を覆う水平線(ダイアフラム・
      ベースプレート等。外形線の端から200の外側まで)、本体の外側で柱の中心を覆う水平線。
    - 順番: 本体の外形線の長い順。外形線の組が短いものを除くのは _drop_minor(1図面に
      製品が複数あるときは、製品ごとに分けてから除く)。
    戻り値: [dict(x1, x2, ends[Y一覧], cover, main_cover, segs), ...]
    """
    found = []
    for p in _outline_pairs(by_x, widths, min_body):
        if p["w"] != widths[0] or not _has_inner_lines(by_x, p["x1"], p["x2"], p["segs"]):
            continue
        x1, x2 = p["x1"], p["x2"]
        segs = _merge([list(s) for s in p["segs"]] + _nested_segs(by_x, x1, x2, p["segs"]))
        segs = _drop_extension_segs(tdf, x1, x2, segs)
        segs = _cut_splice_plates(tdf, x1, x2, segs)
        reach = (x2 - x1) / 2 + WIDTH_TOL
        cuts = sorted((c[1] + c[3]) / 2 for c in caps if x1 - reach <= (c[0] + c[2]) / 2 <= x2 + reach)
        # 同じ横位置に別の図(別の製品)が上下に描かれているときは、外形線の組の大きな切れ目
        # (SEPARATE_GAP より長い)で分けて、それぞれを本体の候補にする(2026-11-16、26-17 の
        # 間柱 D1M1P-06。D1M1P1-1 と D1M1P1-2 の図が上下に並び、1本の本体になっていた)
        for segs in _split_far(segs, x1, x2, rows):
            if drop_dims:
                segs = _drop_width_dim_segs(tdf, x1, x2, segs)
            bounds = [-1e18] + cuts + [1e18]
            best = None
            for k in range(len(bounds) - 1):
                lo_b, hi_b = bounds[k], bounds[k + 1]
                part = [s for s in segs if s[0] >= lo_b and s[1] <= hi_b]
                # 外形線の組と重ならない細い部分の線が長丸をまたぐときは、長丸の位置で
                # 切って使う(上の節の柱の線が細い部分の線と一続きに描かれ、上の継手の
                # 長丸をまたぐことがある: 26-12 の 2C-06 の □-650)。外形線の組をまたぐ
                # 線は従来どおり使わない(継手の先に描かれた隣の部材の線のため)。ただし
                # split_main のときは切って使う(下の節の柱の線が継手をまたいで一続きに
                # 描かれる: 26-16 の WA2-4C-03 の下継手 zCJ700A)。
                # 外形線の組とつながった区間でも、長丸より先の部分に外形線の組が無ければ切って使う
                # (2026-11-13、26-17 の D1M2C-02。幅650の外形線の短い区間と、上の細い □-600 の部分の
                # 線が一続きになり、細い部分の線が上端を越えて上の継手 CJ2 の長丸をまたいでいたため、
                # まるごと除いて 3460 になっていた。正しくは 6743)
                part += [(max(s[0], lo_b), min(s[1], hi_b)) for s in segs
                         if (s[0] < lo_b or s[1] > hi_b) and min(s[1], hi_b) > max(s[0], lo_b)
                         and (split_main or not _intersect(_subtract([list(s)], [[lo_b, hi_b]]),
                                                           [list(m) for m in p["segs"]]))]
                cover = sum(s[1] - s[0] for s in part)
                if not part or cover < min_body:
                    continue
                lo, hi = min(s[0] for s in part), max(s[1] for s in part)
                ends = {y for s in part for y in s}
                # 外形線の外の端の候補のうち、一点鎖線だけの高さは使わない(床・レベルの線。
                # 26-16 の EB2-0P-01 は間柱の下端の20下にガセットPLの取り合いの一点鎖線が
                # あり、1370 になっていた。正しくは 1350)。同じ高さに実線が重なるときは使う
                # (26-12 の 1P-17 はベースPL の下の線(折れ線)が一点鎖線に重なる: 5760)。
                ends.update(y for y in _spanning_ys(tdf, x1, x2, max(lo - END_PLATE_REACH, lo_b), min(hi + END_PLATE_REACH, hi_b))
                            if lo <= y <= hi or _solid_at(tdf, y, x1 + WIDTH_TOL, x2 - WIDTH_TOL))
                # 角形の柱の端に接する板(ダイアフラム等)が折れ線の四角だけで描かれているときは、
                # その外側の面も端の候補にする(2026-12-25、26-14 の S4C-03。上端の厚さ32の板の
                # 天端 5006 が候補に無く、途中のダイアフラムまでの 4300 になっていた)。H形の柱は
                # 端の面の線で確かめるので足さない(26-14 の NT5C-2 でブレースの寸法 4555 に偶然合う)
                if tf is None:
                    ends.update(y for y in _end_plate_ys(tdf, x1, x2, lo, -1) if y >= lo_b)
                    ends.update(y for y in _end_plate_ys(tdf, x1, x2, hi, +1) if y <= hi_b)
                cx = (x1 + x2) / 2
                ends.update(y for y in _center_ys(tdf, cx, max(lo - END_PLATE_REACH, lo_b), lo) if _solid_at(tdf, y, cx - 1.0, cx + 1.0))
                ends.update(y for y in _center_ys(tdf, cx, hi, min(hi + END_PLATE_REACH, hi_b)) if _solid_at(tdf, y, cx - 1.0, cx + 1.0))
                if tf is not None:
                    # H形の柱は、端の面の線(左右のフランジの厚さで区切られた水平線)も端の
                    # 候補にする。添え板で継ぐ柱は外形線が継手の先まで一続きに描かれ、
                    # 端に切れ目ができない(26-16 の EA1-4C-01 の下端 5750)。
                    y_lo, y_hi = max(lo - END_PLATE_REACH, lo_b), min(hi + END_PLATE_REACH, hi_b)
                    ends.update(y for y, a, b_ in _hlines(tdf, y_lo, y_hi)
                                if abs(a - x1) <= WIDTH_TOL and abs(b_ - (x1 + tf)) <= WIDTH_TOL
                                and _is_flange_end(tdf, x1, x2, y, tf))
                # 外形線の無い区間(細い部分)の中で柱の中心を覆う水平線も端の候補にする
                # (細い部分の上端の板。2C-06 の □-650 の上端)
                main = _intersect([list(s) for s in p["segs"]], [[lo, hi]])
                for lo_n, hi_n in _subtract([[lo, hi]], main):
                    ends.update(_center_ys(tdf, cx, lo_n, hi_n))
                cand = {"x1": x1, "x2": x2, "ends": sorted(ends), "cover": cover,
                        "main_cover": p["cover"], "segs": part}
                if best is None or cand["cover"] > best["cover"]:
                    best = cand
            if best is not None:
                found.append(best)
    # 本体の長さの順(立面図の片方が取り付く梁の長丸で区切られることがある: S3C-06)
    found.sort(key=lambda b: -b["cover"])
    return found


def _dim_points(tdf: tb.TdfData):
    """寸法の点(小さな丸)の (X, Y)。"""
    return [(a.cx, a.cy) for a in tdf.arcs if a.a1 is None and a.r < DIM_POINT_R]


def _drop_extension_segs(tdf: tb.TdfData, x1: float, x2: float, segs):
    """外形線の組のうち、一番長い区間から離れた区間で、遠い側の端に寸法の点が左右とも
    付いているものを除く(外形線と同じ位置に引かれた幅の寸法の引き出し線。26-16 の
    EB2-0P-01 の右の立面図で、上の引き出し線まで含めて 1650 になっていた)。"""
    if len(segs) < 2:
        return segs
    pts = _dim_points(tdf)
    def has_pt(x, y):
        return any(abs(px - x) <= WIDTH_TOL and abs(py - y) <= DIM_POINT_TOL for px, py in pts)
    raw = _raw_vertical(tdf)
    def inner_end(x, outer, up):
        # 遠い側の端(outer)まで届く元の線の、もう一方の端(左右の線のうち一番内側)
        ends = [lo if up else hi for k, iv in raw.items() if abs(k - x) <= WIDTH_TOL
                for lo, hi in iv if abs((hi if up else lo) - outer) <= WIDTH_TOL]
        return (min(ends) if up else max(ends)) if ends else None

    main = max(segs, key=lambda s: s[1] - s[0])
    out = []
    for s in segs:
        if s is not main:
            outer = s[1] if s[0] >= main[1] else (s[0] if s[1] <= main[0] else None)
            if outer is not None and has_pt(x1, outer) and has_pt(x2, outer):
                # 柱の外形線と引き出し線が一続きの区間は、引き出し線(遠い端まで届く元の線)
                # だけを除く。左右の元の線が同じ高さから始まるときだけ(2026-11-13、26-17 の
                # B1M1C-01: 上端 4839 の上に幅の寸法の引き出し線が 5379 まで続き、2462〜5379 を
                # まるごと除いて 6770 になっていた。正しくは 9150)
                up = outer == s[1]
                a, b = inner_end(x1, outer, up), inner_end(x2, outer, up)
                if (a is not None and b is not None and abs(a - b) <= WIDTH_TOL
                        and s[0] + WIDTH_TOL < a < s[1] - WIDTH_TOL):
                    out.append((s[0], a) if up else (a, s[1]))
                continue
        out.append(s)
    return out


WIDTH_TEXT_DY = 120.0  # 幅の寸法の線と、その数字の中心との距離


def _drop_width_dim_segs(tdf: tb.TdfData, x1: float, x2: float, segs):
    """一番上・下の区間のうち、外の端に外形の幅の寸法(端から端までの水平線と、その真ん中の
    幅の数字)があるものを除く(幅の寸法の引き出し線。寸法の点の無い図面でも見分けられる)。
    短い部材として測り直しても、断面図の幅しか取れないときだけ使う(2026-12-25、26-14 の S1P-12。長さ670の
    間柱の上下に690・420の引き出し線があり、長さが求まらなかった)。"""
    cx, w = (x1 + x2) / 2, x2 - x1
    nums = [t.cy for t in tdf.texts if abs(t.cx - cx) <= w / 2
            and _NUMERIC.match(_norm(tdf.resolve_text(t))) and abs(float(_norm(tdf.resolve_text(t))) - w) < 0.6]
    segs = sorted(segs, key=tuple)

    def is_dim(y):
        return (any(abs(c - y) <= WIDTH_TEXT_DY for c in nums)
                and any(abs(a - x1) <= WIDTH_TOL and abs(b - x2) <= WIDTH_TOL
                        for _, a, b in _hlines(tdf, y - 1.0, y + 1.0)))

    if len(segs) > 1 and is_dim(segs[-1][1]):
        segs = segs[:-1]
    if len(segs) > 1 and is_dim(segs[0][0]):
        segs = segs[1:]
    return segs


_PLATE_T = re.compile(r"PL-(\d+(?:\.\d+)?)")


def _plate_thicknesses(tdf: tb.TdfData) -> set[float]:
    """図面に書かれた板の厚さ(「PL-12x250x150」の 12 など)。"""
    out = set()
    for r in tdf.texts:
        m = _PLATE_T.search(_norm(tdf.resolve_text(r)))
        if m:
            out.add(float(m.group(1)))
    return out


def _ends_by_plate(body, plates):
    """外形線の端より外の端の候補を、外形線の端からの距離が板の厚さと同じ(差0.6未満)ものに絞る。"""
    lo = min(s[0] for s in body["segs"])
    hi = max(s[1] for s in body["segs"])
    keep = [e for e in body["ends"]
            if lo - WIDTH_TOL <= e <= hi + WIDTH_TOL
            or any(abs(abs(e - (lo if e < lo else hi)) - t) < 0.6 for t in plates)]
    return dict(body, ends=keep)


def _drop_minor(bodies):
    """外形線の組そのものが、一番長い組の半分に満たないものは除く(たまたま外形の幅だけ
    離れた別の線の組が、内側にある本物の柱の線を足して長くなることがある: N3C-8)。"""
    if not bodies:
        return bodies
    top_main = max(b["main_cover"] for b in bodies)
    return [b for b in bodies if b["main_cover"] >= top_main * 0.5]


def _top_plate_gap(tdf: tb.TdfData, body, top: float) -> float:
    """柱の長さの上端 top が、柱の一番上の板(折れ線の四角)の厚さの途中にあるとき、板の天端までの
    残りの高さ。無ければ 0。床の勾配などのため、寸法線が板の天端の数mm下で止まっていることが
    ある(2026-12-25、26-14 の NT5C-1。寸法は 5111.2、ダイアフラムの天端はその3mm上。
    ユーザー指示「ダイアフラム天端までの3mmが必要」)。"""
    x1, x2 = body["x1"], body["x2"]
    gap = 0.0
    for _off, pts in getattr(tdf, "polylines", []):
        ys = [(ay + by) / 2 for (ax, ay), (bx, by) in zip(pts, pts[1:])
              if abs(ay - by) <= VERT_TOL and min(ax, bx) <= x1 + WIDTH_TOL and max(ax, bx) >= x2 - WIDTH_TOL]
        if len(ys) < 2:
            continue
        under, face = min(ys), max(ys)
        if (face - under <= END_PLATE_REACH and under < top - WIDTH_TOL and 0.6 <= face - top <= EXTEND_MISWRITE_MM
                # 板の上へ柱が続いているとき(途中のダイアフラム)は使わない。吊りピース等の短い線は構わない
                and not any(s[0] <= face + WIDTH_TOL and s[1] > face + END_PLATE_REACH for s in body["segs"])):
            gap = max(gap, round(face - top, 1))
    return gap


def _share_view_ends(bodies):
    """同じ製品を2方向から見た立面図(幅が同じで、外形線の下端と上端の高さがどちらも同じ本体)
    のあいだで、端の候補を共有する。端の板や端の面の線は、片方の立面図にしか描かれない
    ことがある(2026-12-25、26-14 の NT5C-1〜4。下端の面の線は右の立面図、上端の板の面の線は
    左の立面図にだけあり、全長 5111.2 が使えずに途中のダイアフラムまでの 4455 になっていた)。"""
    def span(b):
        return min(s[0] for s in b["segs"]), max(s[1] for s in b["segs"])

    out = []
    for b in bodies:
        lo, hi = span(b)
        w = b["x2"] - b["x1"]
        ends = set(b["ends"])
        for o in bodies:
            olo, ohi = span(o)
            if o is not b and abs(o["x2"] - o["x1"] - w) <= WIDTH_TOL and abs(olo - lo) <= WIDTH_TOL and abs(ohi - hi) <= WIDTH_TOL:
                ends.update(o["ends"])
        out.append(dict(b, ends=sorted(ends)))
    return out


def _owner_row(body, rows):
    """1図面に製品が複数あるとき、本体を割り当てる製品の行: 本体の上端より下にある行の
    うち、本体の上端の中央から行(左端〜右端)までの横と縦の距離の和が一番小さいもの。
    製品ごとに図がまとまって描かれ、その真下に製品の行が書かれる(26-12 の 1P-09 等。
    1図面に最大5製品)。立面図の線が行より下の断面図まで続くことがある(1P-11)ので、
    下端ではなく上端で比べる。下に行が無ければ None。"""
    top = max(s[1] for s in body["segs"])
    cx = (body["x1"] + body["x2"]) / 2
    best = None
    for row in rows:
        x_lo, x_hi, y = row["pos"]
        if y >= top:
            continue
        d = max(x_lo - cx, 0.0, cx - x_hi) + (top - y)
        if best is None or d < best[0]:
            best = (d, id(row))
    return best[1] if best else None


def _in_drawing(vals, length):
    """長さが寸法の文字(vals。小さい順)に差0.6未満であるか。"""
    i = bisect.bisect_right(vals, length - 0.6)  # length-0.6 より大きい最初の値
    return i < len(vals) and vals[i] < length + 0.6


MIN_COVER_SHARE = 0.5  # 長さの範囲に、本体の外形線の半分以上が入ること


def determine_length(body, vals, chains=None):
    """柱の長さ: 端の候補2つの差のうち図面に寸法の文字(vals)として書かれているものから、
    その範囲に入る外形線が一番多いもの(同じなら、両端が寸法の点でつながるもの(chains を
    渡したとき)、それも同じなら長い方。ベースプレート等の板を含む)。

    範囲に入る外形線が本体の外形線の半分未満なら使わない(部材の詳細図に描かれた外形線
    の大半はその部材自身なので、半分も覆わない寸法は部分の寸法)。以前は「本体の外形線の
    長さの8割以上」としていたが、継手の先や梁の線の向こうに同じ幅の別の部分が描かれると
    外形線が長くなり、正しい長さが外れた(N2P-15のH-100の間柱 1190: 下に幅100の別の
    部分420が描かれ、外形線は1810)。
    戻り値: (長さ, 下端Y, 上端Y)。どれも無ければ None。
    """
    ends = body["ends"]
    segs = body["segs"]
    best = None
    for i, l in enumerate(ends):
        for h in ends[i + 1:]:
            length = round(h - l, 1)
            if not _in_drawing(vals, length):
                continue
            inside = sum(min(hi, h) - max(lo, l) for lo, hi in segs if min(hi, h) > max(lo, l))
            if inside < body["cover"] * MIN_COVER_SHARE:
                continue
            key = (round(inside, 1), bool(chains) and _on_dim_chain(chains, l, h), length)
            if best is None or key > best[0]:
                best = (key, (length, l, h))
    if best is None:
        return None
    if chains:
        ext = _extend_on_chain(best[1], ends, segs, chains)
        # 延ばした長さと数mmだけ違う寸法の文字(書き違えた全長)があるときだけ使う
        if ext is not None and any(0.6 <= abs(v - ext[0]) <= EXTEND_MISWRITE_MM for v in vals):
            return ext
    return best[1]


DIM_MID_TOL = 5.0        # 寸法の数字が範囲の真ん中にあるとみなす差
EXTEND_MIN = 500.0       # 上へ続く部分とみなす長さの下限
MISPLACED_COVER = 0.8    # 代わりの長さの範囲に入る外形線の、もとの長さに対する割合の下限


def _vertical_dims(tdf: tb.TdfData):
    """縦の寸法の数字(回転した文字)の (値, 中心のY)。"""
    out = []
    for t in tdf.texts:
        if abs(t.rot) >= ROT_TOL:
            s = _norm(tdf.resolve_text(t)).replace(",", "")
            if _NUMERIC.match(s):
                out.append((float(s), t.cy))
    return out


def _dim_at_mid(labels, l: float, h: float) -> bool:
    """l〜h の長さと同じ数字が、その真ん中の高さに書かれているか。"""
    return any(abs(v - (h - l)) < 0.6 and abs(y - (l + h) / 2) <= DIM_MID_TOL for v, y in labels)


def _extend_by_dims(tdf: tb.TdfData, body, got):
    """柱が got の上端より上へ続き、その先の寸法が足し算で書かれているときの全長。

    got の上端から次の端までの寸法の数字がその真ん中にあり、そのあいだにも外形線が続くとき、
    そこまで延ばすことをくり返す。最後の端は本体の一番上の外形線の端であること(2026-12-25、
    26-14 の S1P-02・04。間柱が途中の梁の高さを貫いて上へ続き、全長の寸法が無い:
    3310+2330=5640、3012+298+1730=5040。下の部分だけの 3310・3012 になっていた)。
    該当しなければ None。"""
    top = max(hi for _, hi in body["segs"])
    if top - got[2] < EXTEND_MIN:
        return None
    labels = _vertical_dims(tdf)
    if not _dim_at_mid(labels, got[1], got[2]):
        return None
    y = got[2]
    while top - y > WIDTH_TOL:
        up = [h for h in body["ends"] if h - y > WIDTH_TOL and h <= top + WIDTH_TOL and _dim_at_mid(labels, y, h)
              and sum(max(0.0, min(b, h) - max(a, y)) for a, b in body["segs"]) >= (h - y) * EXTEND_COVER_SHARE]
        if not up:
            return None
        y = max(up)
    return round(y - got[1], 1), got[1], y


def _add_end_plates(tdf: tb.TdfData, body, got):
    """角形の柱の長さが、上下の継手の板を除いた寸法だったときの、板を含む全長。

    got の上端と下端の両方に、板の範囲(200)以内の端の候補があり、そこまでの寸法の数字が
    それぞれ真ん中に書かれているとき(2026-12-25、26-14 の NPHP-01。116+3607.7+116=3839.7 で、
    全長の寸法が無い。ほかの階の同じ形の間柱は、板を含む全長の寸法が書かれている)。
    該当しなければ None。"""
    labels = _vertical_dims(tdf)
    if not _dim_at_mid(labels, got[1], got[2]):
        return None
    total, out = got[0], []
    for y, d in ((got[1], -1), (got[2], +1)):
        near = [e for e in body["ends"] if WIDTH_TOL < (e - y) * d <= END_PLATE_REACH
                and _dim_at_mid(labels, min(e, y), max(e, y))]
        if not near:
            return None
        e = max(near, key=lambda v: abs(v - y))
        total += min((v for v, _ in labels if abs(v - abs(e - y)) < 0.6), key=lambda v: abs(v - abs(e - y)))
        out.append(e)
    return round(total, 1), out[0], out[1]


DIM_START_GAP = 120.0  # 本体の端の板の面とみなす、外形線の端からの距離の上限


def _without_width_dims(tdf: tb.TdfData, body, got, vals, chains):
    """長さの端が、外形線と同じ位置に引かれた幅の寸法の引き出し線の途中にあるとき、引き出し線を
    本体から除いて求め直した長さ。

    引き出し線の分だけ外形線が多く入るため、本体の寸法より、床の線までの寸法を先に使っていた
    (2026-12-25、26-14 の S2P-02。本体は 4110、下の 2FL の線からの寸法は 4280)。
    引き出し線が床の線のあたりから始まるときも同じ(S3P-01。本体は 2851、3FL の線からは 3021)。本体の
    すぐ先から始まるときは、本体の端の板の面のことがあるので除かない。該当しなければ None。"""
    segs = [tuple(s) for s in body["segs"]]
    kept = [tuple(s) for s in _drop_width_dim_segs(tdf, body["x1"], body["x2"], segs)]
    dims = [s for s in segs if s not in kept]
    # 引き出し線が本体の外形線と一続きの区間(一番長い区間)は除かない(26-17 の D1M1P-07)
    if not dims or max(segs, key=lambda s: s[1] - s[0]) in dims:
        return None
    lo_k, hi_k = kept[0][0], max(hi for _, hi in kept)
    below, above = any(hi < lo_k for _, hi in dims), any(lo > hi_k for lo, _ in dims)

    def far(y):
        # 本体の端から離れていて、引き出し線のある側の高さ
        return (below and lo_k - y > DIM_START_GAP) or (above and y - hi_k > DIM_START_GAP)

    if not (any(lo + WIDTH_TOL < y < hi - WIDTH_TOL for lo, hi in dims for y in got[1:])
            or far(got[1]) or far(got[2])):
        return None
    ends = [y for y in body["ends"] if not far(y) and not any(lo - WIDTH_TOL <= y <= hi + WIDTH_TOL for lo, hi in dims)]
    return determine_length(dict(body, segs=kept, ends=ends, cover=sum(hi - lo for lo, hi in kept)), vals, chains)


def _misplaced_dim(tdf: tb.TdfData, body, got):
    """長さの数字が別の範囲の寸法で、たまたま端どうしの差と同じだったときの正しい長さ。

    縦の寸法の数字は、測る範囲の真ん中の高さに書かれる。got の数字がどれも別の範囲の寸法で
    (数字の位置から値の半分だけ上と下の両方に水平線がある。数字をずらして書いただけの
    ものは線が無いので当たらない)、真ん中に数字のある別の端の組があれば、そちらを使う(2026-12-25、26-14 の
    N5P-18。下の寸法の補助線の端から上端の板までが、たまたま階高と同じ 5500 で、本当の長さ
    5150 より先に使っていた)。該当しなければ None。"""
    labels = _vertical_dims(tdf)

    def mid(l, h):
        return _dim_at_mid(labels, l, h)

    def cover(l, h):
        return sum(max(0.0, min(hi, h) - max(lo, l)) for lo, hi in body["segs"])

    def line_at(y):
        return bool(_hlines(tdf, y - 1.0, y + 1.0))

    own = [(v, y) for v, y in labels if abs(v - got[0]) < 0.6]
    if mid(got[1], got[2]) or not own or not all(line_at(y - v / 2) and line_at(y + v / 2) for v, y in own):
        return None
    need = cover(got[1], got[2]) * MISPLACED_COVER
    ends = body["ends"]
    found = [(cover(l, h), h - l, l, h) for i, l in enumerate(ends) for h in ends[i + 1:]
             if cover(l, h) >= need and mid(l, h)]
    if not found:
        return None
    _, length, l, h = max(found)
    return round(length, 1), l, h


EXTEND_COVER_SHARE = 0.8  # 延ばす区間に外形線がこの割合以上あること
EXTEND_MISWRITE_MM = 5.0  # 書き違えた全長の寸法とみなす差の上限


def _extend_on_chain(got, ends, segs, chains):
    """長さの端が寸法の点の連なりの途中にあり、その先の区間にも寸法の文字があって、
    その区間の大部分(8割以上)に外形線が続き、区間の先が端の候補のときは、そこまで
    延ばす(寸法の合計)。全長の寸法の文字が図面の誤りで、内訳の1つを全長にしてしまう
    図面のため(2026-11-10、26-16 の WA2-3C-04。全長の寸法は 5793 だが柱の線と
    内訳 4789.8+1006.2 は 5796。ユーザー確認で 5796 が正しい)。
    呼び出し側(determine_length)は、延ばした長さと数mm(EXTEND_MISWRITE_MM)だけ違う
    寸法の文字があるときだけ使う(上の節の柱が続けて描かれた図面で、正しい全長の先まで
    延ばさないため: 26-16 の WA2-3C-05 等が 5796 → 5993 になった)。
    延ばしたときは (長さ, 下端Y, 上端Y)、延ばさないときは None。"""
    _length, lo, hi = got

    def covered(a, b):
        return sum(min(s1, b) - max(s0, a) for s0, s1 in segs if min(s1, b) > max(s0, a))

    def is_end(y):
        return any(abs(e - y) <= DIM_POINT_TOL for e in ends)

    new_lo, new_hi = lo, hi
    for pts, ok in chains:
        i = next((k for k, y in enumerate(pts) if abs(y - new_lo) <= DIM_POINT_TOL), None)
        j = next((k for k, y in enumerate(pts) if abs(y - new_hi) <= DIM_POINT_TOL), None)
        if i is None or j is None or i >= j or not all(ok[i:j]):
            continue
        while j + 1 < len(pts) and ok[j] and is_end(pts[j + 1]) \
                and covered(pts[j], pts[j + 1]) >= (pts[j + 1] - pts[j]) * EXTEND_COVER_SHARE:
            j += 1
        while i > 0 and ok[i - 1] and is_end(pts[i - 1]) \
                and covered(pts[i - 1], pts[i]) >= (pts[i] - pts[i - 1]) * EXTEND_COVER_SHARE:
            i -= 1
        new_lo, new_hi = pts[i], pts[j]
    if (new_lo, new_hi) == (lo, hi):
        return None
    return (round(new_hi - new_lo, 1), new_lo, new_hi)


DIM_POINT_R = 30.0     # 寸法の点(小さな丸)の半径の上限
DIM_POINT_TOL = 1.0    # 寸法の点と端の線が一致するとみなす差
DIM_TEXT_DX = 300.0    # 寸法線から寸法の文字までの横の距離


def _dim_chains(tdf: tb.TdfData):
    """縦に並ぶ寸法の点(小さな丸)の連なり。点と点のあいだに、その間隔と同じ値の
    寸法の文字が書かれているかを添える。
    戻り値: [(点のYの一覧, [各区間に寸法の文字があるか]), ...]
    """
    by_x: dict[float, list[float]] = {}
    for a in tdf.arcs:
        if a.a1 is None and a.r < DIM_POINT_R:
            by_x.setdefault(round(a.cx * 2) / 2, []).append(a.cy)
    labels = []
    for r in tdf.texts:
        s = _norm(tdf.resolve_text(r))
        if _NUMERIC.match(s):
            labels.append((r.cx, r.cy, float(s)))  # 文字の箱の中央(2026-12-22 から)
    chains = []
    for x, ys in by_x.items():
        ys = sorted(ys)
        pts = [ys[0]]
        for y in ys[1:]:
            if y - pts[-1] > DIM_POINT_TOL:
                pts.append(y)
        if len(pts) < 2:
            continue
        ok = []
        for a, b in zip(pts, pts[1:]):
            ok.append(any(abs(tx - x) <= DIM_TEXT_DX and a < ty < b and abs(v - (b - a)) < 0.6
                          for tx, ty, v in labels))
        chains.append((pts, ok))
    return chains


def _on_dim_chain(chains, lo: float, hi: float) -> bool:
    """下端と上端の両方に寸法の点があり、そのあいだの区間がすべて寸法の文字で
    つながっているか(全長が1つの寸法でなく、寸法の合計で書かれている図面)。"""
    for pts, ok in chains:
        i = next((k for k, y in enumerate(pts) if abs(y - lo) <= DIM_POINT_TOL), None)
        j = next((k for k, y in enumerate(pts) if abs(y - hi) <= DIM_POINT_TOL), None)
        if i is not None and j is not None and i < j and all(ok[i:j]):
            return True
    return False


def _flange_thickness(size: str | None) -> float | None:
    """H形のサイズ(H-414x405x18x28・BH-700x400x28x36)のフランジの厚さ(最後の数値)。"""
    nums = re.findall(r"\d+(?:\.\d+)?", _norm(size))
    return float(nums[3]) if len(nums) == 4 and "H" in _norm(size) else None


def _is_flange_end(tdf: tb.TdfData, x1: float, x2: float, y: float, tf: float) -> bool:
    """Yの高さに、H形の端の面の線があるか: 左右のフランジの厚さの分だけの水平線
    (x1〜x1+tf と x2-tf〜x2)。基準の線など、柱を横切る1本の長い線は端としない。"""
    left = right = False
    for _y, lo, hi in _hlines(tdf, y - DIM_POINT_TOL, y + DIM_POINT_TOL):
        left = left or (abs(lo - x1) <= WIDTH_TOL and abs(hi - (x1 + tf)) <= WIDTH_TOL)
        right = right or (abs(lo - (x2 - tf)) <= WIDTH_TOL and abs(hi - x2) <= WIDTH_TOL)
    return left and right


def determine_length_by_chain(tdf: tb.TdfData, body, chains, size: str | None):
    """determine_length で決まらないときの長さ(H形の柱だけ): 上下の端がH形の端の面の
    線(フランジの厚さで区切られた水平線)で、その両方に寸法の点があり、あいだが寸法の
    文字でつながっているもの(寸法の合計。26-12 の 2C-28 の 735+270+425=1430)。
    範囲に外形線の半分以上が入ること。外形線が寸法の引き出し線まで一続きに描かれる
    (2C-28)ので、本体の外形線の長さとは比べない。
    """
    tf = _flange_thickness(size)
    if tf is None:
        return None
    best = None
    ends = [y for y in body["ends"] if _is_flange_end(tdf, body["x1"], body["x2"], y, tf)]
    for i, l in enumerate(ends):
        for h in ends[i + 1:]:
            if not _on_dim_chain(chains, l, h):
                continue
            inside = sum(min(hi, h) - max(lo, l) for lo, hi in body["segs"] if min(hi, h) > max(lo, l))
            if inside < (h - l) * MIN_COVER_SHARE:
                continue
            key = (round(inside, 1), h - l)
            if best is None or key > best[0]:
                best = (key, (round(h - l, 1), l, h))
    return best[1] if best else None


# ---------------------------------------------------------------------------
# 継手
# ---------------------------------------------------------------------------

JOINT_DY = 700.0      # 端から長丸の中心までの上下の距離
JOINT_DX = 1000.0     # 柱の外形から長丸の中心までの横の距離
JOINT_FAR = 1500.0    # 柱の真下・真上(幅の半分以内の横)の長丸を探す端からの距離


def _bolts_on_member(bolts, x1: float, x2: float, y_end: float, direction: int) -> bool:
    """部材の幅の中、端より内側800以内にボルトの記号があるか(800は梁の継手の条件と
    同じBOLT_REACH。ボルトの記号は短い線2本以上が中点で交わるもの)。

    ボルトで継ぐ間柱は、ボルトが間柱の上の端より内側にある(上端の40下等)。屋上の柱の
    上端の外側(53〜103上)にもボルトの記号があるが、継手のボルトではないので数えない。
    """
    reach = (x2 - x1) / 2 + WIDTH_TOL
    return any(x1 - reach <= bx <= x2 + reach
               and 0.0 < (y_end - by) * direction <= exm.BOLT_REACH
               for bx, by in bolts)


def _joint_near(caps, bolts, x1: float, x2: float, y_end: float, direction: int, is_other=None) -> str | None:
    """柱の端の近くにある継手の長丸の名前(判定は _joint_near_found)。"""
    found = _joint_near_found(caps, bolts, x1, x2, y_end, direction, is_other)
    return found[1] if found else None


def _is_paired(cap, caps, x1: float, x2: float) -> bool:
    """長丸が柱の外にあり、柱の反対側の対称の位置に同じ名前の長丸があるか。柱の左右の面に
    付く板の継手で、柱の継手(1か所に1つ書かれる)ではない。"""
    cx, cy = (cap[0] + cap[2]) / 2, (cap[1] + cap[3]) / 2
    if x1 <= cx <= x2:
        return False
    return any(c[5] == cap[5] and abs((c[1] + c[3]) / 2 - cy) <= WIDTH_TOL
               and abs((c[0] + c[2]) / 2 + cx - x1 - x2) <= cap[4] for c in caps if c is not cap)


def _joint_near_found(caps, bolts, x1: float, x2: float, y_end: float, direction: int, is_other=None):
    """柱の端(direction=-1 下端、+1 上端)の近くにある継手の長丸。
    見つかったときは (端より内側の長丸か, 継手名) を返す。

    長丸は柱の幅の中か、端の横に描かれる(N1C-1のCJ1は幅の中、N1P-1のPJ200W・
    N4C-1のCJ350Kは横)。外形から横1000以内、端から上下700以内で一番近いもの。
    - 端の外側の長丸は使う(柱の継手。上端の上に360、下端の下に600〜670等。
      現場溶接でボルトは描かれない)。
    - 端より内側の長丸は、部材の幅の中で端より内側にボルトがあるときだけ使う
      (間柱の継手 PJ200W・ESPJ200 等は端より100〜304内側にあり、ボルトが間柱の
      上にある)。柱の頭の近くに取り付く梁の継手(NGW60等、端より300〜570内側)は、
      ボルトが梁の先(柱の外)にしか無いので使わない。距離だけでは両者を分けられない
      (ESPJ200の304とNGW60の300)ため、ボルトの位置で分ける(26-14の柱・間柱で確認)。
    - 端の外側に長丸があれば、内側の長丸より先に使う(26-16 の EB3-0P-01 は、下端の
      228上・横600に横の梁の継手 TB489 があり、下端にボルトがあるので内側でも候補に
      なっていた。間柱の継手 PJ294 は下端の570下・横630)。
      ただし、is_other の長丸(すぐ上か下に別の部材のサイズが書かれたもの。_size_by_cap)は、その部材の
      継手なので、外側にあっても先にしない。内側の長丸と同じ扱いにして近い方を使う
      (2026-12-25、26-12 の間柱 2P-05。下端の296下・横775に、左へ出るブラケット CSb20W
      H-200x200x8x12 の継手 BJ20W、下端の107上・横386に間柱の継手 PJ25W)。
      柱の左右に対で書かれた長丸(_is_paired)も同じ扱いにする(2026-12-26、26-16 の WA1-4CP-08。
      下端の下に、左右の板の継手 zCP78 が2つと、柱の継手 zC700 がある)。
    """
    inward_ok = _bolts_on_member(bolts, x1, x2, y_end, direction)
    half = (x2 - x1) / 2
    best = None
    for c in caps:
        cx, cy = (c[0] + c[2]) / 2, (c[1] + c[3]) / 2
        dy = abs(cy - y_end)
        dx = max(x1 - cx, 0.0, cx - x2)
        inward = (y_end - cy) * direction  # 端より柱の途中側へ入っている距離
        # 柱の幅の中か幅の半分以内の横にある長丸は、端の外へ JOINT_FAR まで使う
        # (26-16 の EA1-4CP-03 の下継手 zC700A は下端の1219下・横27)
        reach_out = JOINT_FAR if dx <= half else JOINT_DY
        if -reach_out <= inward <= (exm.BOLT_REACH if inward_ok else 0.0) and dx <= JOINT_DX:
            d = (inward > 0.0 or (is_other is not None and is_other(c)) or _is_paired(c, caps, x1, x2), math.hypot(dx, dy))  # 端の外側の長丸を先に
            if best is None or d < best[0]:
                best = (d, c[5], (cx, cy))
    # 3つ目は (長丸の中心, 端からの距離)。上下の端で同じ長丸を選んだときに近い方へ付けるため
    return (best[0][0], best[1], (best[2], best[0][1])) if best else None


LEVEL_TEXT_DY = 120.0  # 高さの数字の中心と線との距離


def _is_level_line(tdf: tb.TdfData, y: float, a: float, b: float, bottom: float) -> bool:
    """柱の下端からの高さを書いた寸法の線か: 線のすぐ上か下に横書きで、下端からその線までの高さと同じ
    数字が書かれている(2026-12-25、26-14 の N3P-01。下端から 500・1000… の線が柱の横に並び、
    そのあいだの下継手 PD300W を、横に取り付く梁の継手と間違えていた。N4P-01 は 3500 の数字だけ
    線の下に書かれていて、上継手 PD300W が抜けていた)。"""
    for t in tdf.texts:
        if abs(t.rot) < ROT_TOL and a <= t.cx <= b and abs(t.cy - y) <= LEVEL_TEXT_DY:
            s = _norm(tdf.resolve_text(t))
            if _NUMERIC.match(s) and abs(float(s) - (y - bottom)) < 1.0:
                return True
    return False


def _in_side_member(tdf: tb.TdfData, cap, x1: float, x2: float, bottom: float, top: float) -> bool:
    """水平の長丸が、柱の横に取り付く梁の外形線の内側にあるか: 長丸を上下からはさみ、
    どちらも柱を横切らずに柱の片側にだけある2本の水平線(長丸を覆う)で、柱に近い側の
    端がそろっているもの(梁の上下の線)がある。26-12 の 2P-03 の BJ29MX-3 は間柱の横の小梁
    Sb29M の上下の線のあいだ、26-14 の N3C-9 の NGW100B 等は柱の頭に取り付く梁の線の
    あいだにある。床の高さの線や寸法線は柱を横切るので、これには当たらない。
    2本の線がそれぞれ柱の上端・下端(bottom・top)から板の範囲(200)以内にあるときは、
    上下の梁のあいだに立つ間柱で、長丸は間柱自身の継手なので除かない(26-16 の
    EB2-1P-03 の T1。線は上端の20下と下端の85上)。"""
    ax, ay, bx, by, r = cap[:5]
    if abs(ay - by) > AXIS_TOL:
        return False
    cy = (ay + by) / 2
    lo_x, hi_x = min(ax, bx), max(ax, bx)

    left = hi_x < x1  # 長丸が柱の左にあるか

    def side(lines, join):
        # 柱を横切らず長丸と同じ側にある線。join のときは、同じ高さで途切れが長丸の
        # 半径以内の線をつなぐ(梁の線は破断記号のところで少し途切れて描かれる: 1P-23 の
        # Sb30Ng。つなぐと別の線とつながって端がそろわなくなる図面もあるので両方調べる)
        by_y: dict[float, list[list[float]]] = {}
        for y, a, b in lines:
            if (b <= x1 + WIDTH_TOL) if left else (a >= x2 - WIDTH_TOL):
                by_y.setdefault(round(y * 2) / 2, []).append([a, b])
        segs = [(y, a, b) for y, iv in by_y.items() for a, b in (_merge(iv, r) if join else iv)]
        # 長丸を両端の丸まで覆う線(近くの別の長丸の直線部分を数えないため: EB2-1P-03)
        return [(y, a, b) for y, a, b in segs
                if abs(y - cy) > r + WIDTH_TOL and a <= lo_x - r and b >= hi_x + r]

    for join in (False, True):
        above = side(_hlines(tdf, cy, cy + JOINT_DX), join)
        below = side(_hlines(tdf, cy - JOINT_DX, cy), join)
        # 柱に近い側の端がそろっていること(遠い側は寸法の補助線とつながることがある)
        if any(abs((b1 - b2) if left else (a1 - a2)) <= WIDTH_TOL
               and not (abs(top - y1) <= END_PLATE_REACH and abs(y2 - bottom) <= END_PLATE_REACH)
               and not _is_level_line(tdf, y1, a1, b1, bottom) and not _is_level_line(tdf, y2, a2, b2, bottom)
               for y1, a1, b1 in above for y2, a2, b2 in below):
            return True
    return False


SIZE_BELOW_CAP = 250.0  # 長丸のすぐ下(_size_by_cap ではすぐ上も)とみなす範囲(梁モードの取り付く部材の継手と同じ)


def _size_below_cap(tdf: tb.TdfData, cap, own_sizes) -> bool:
    """水平の長丸のすぐ下(250以内)に、長丸と横に重なる別の部材のサイズの文字があるか。
    柱の途中に取り付く梁の継手(梁のサイズが継手の下に書かれる)を見分けるため。
    サイズの文字は x の入ったもので、製品の行のサイズ(own_sizes)と違うものだけ(間柱自身の
    継手の下に間柱のサイズが書かれることがある: 26-16 の EB3-0P-02 の P300B と H-300x300x10x15)。
    柱の端より内側の長丸だけに使う(2026-11-13、26-17 の B2M3C-12。上端の247下・横988に
    左の梁 SB488 の継手 BJ488、その112下に H-488x300x11x18。梁のガセットのボルトが柱の
    すぐ横にあり、上継手になっていた。柱の上継手は無し)。
    横の重なりは実際の文字の箱で見る(サイズの文字は左端が長丸より左に出ることがある。2026-12-22 から。
    以前は記録の座標から 文字数×高さ×0.7 で見積もっていた)。"""
    return _size_by_cap(tdf, cap, own_sizes, above=False)


def _size_by_cap(tdf: tb.TdfData, cap, own_sizes, above: bool = True) -> bool:
    """水平の長丸のすぐ下(above のときはすぐ上も)に、長丸と横に重なる別の部材のサイズの
    文字があるか。部材の符号・サイズ・継手は縦に並べて書かれる(条件は _size_below_cap の説明)。"""
    ax, ay, bx, by, r = cap[:5]
    if abs(ay - by) > AXIS_TOL:
        return False
    cy = (ay + by) / 2
    lo_x, hi_x = min(ax, bx) - r, max(ax, bx) + r
    for t in tdf.texts:
        if abs(t.rot) >= ROT_TOL or not (0.0 < (abs(cy - t.cy) if above else cy - t.cy) <= SIZE_BELOW_CAP):
            continue
        s = _norm(tdf.resolve_text(t))
        if not s or not _is_size(s) or not re.search(r"\d\s*[xX×]\s*\d", s) or s.replace(" ", "") in own_sizes:
            continue
        if t.left <= hi_x and t.right >= lo_x:
            return True
    return False


OTHER_NAME_DY = 300.0  # 継手の長丸と、その部材の符号との上下の距離(あいだにサイズの1行が入る。NRP-03 で 251)
_JOINT_OF_MEMBER = re.compile(r"^([A-Z]{2,})J(\d.*)$")


def _names_other_member(tdf: tb.TdfData, cap, own_codes) -> bool:
    """長丸の継手名から J を除いた名前の、別の部材の符号がすぐ上か下に書かれているか
    (BRJ65K と BR65K。その部材の継手なので、柱の継手ではない)。2026-12-25、26-14 の NRP-02・03。
    柱の上端に継手が無く、柱に付くブレースの継手 BRJ65K を上継手にしていた。
    製品の設計符号(own_codes)の終わりと同じ名前は、柱自身の符号なので数えない。"""
    m = _JOINT_OF_MEMBER.match(_norm(cap[5]) or "")
    if not m:
        return False
    name = m.group(1) + m.group(2)
    if any(code.endswith(name) for code in own_codes):
        return False
    ax, ay, bx, by, r = cap[:5]
    cy = (ay + by) / 2
    lo_x, hi_x = min(ax, bx) - r, max(ax, bx) + r
    return any(abs(t.rot) < ROT_TOL and 0.0 < abs(cy - t.cy) <= OTHER_NAME_DY and t.left <= hi_x and t.right >= lo_x
               and re.fullmatch(r"\d*" + re.escape(name), _norm(tdf.resolve_text(t)) or "")
               for t in tdf.texts)


def _plated_name(s: str) -> str:
    """めっきの印の z を後ろにそろえた名前。継手は前(zP19)、部材の符号は後ろ(P19z)に付く。"""
    return s[1:] + "z" if re.match(r"z[A-Z]", s) else s


def _is_other_members_name(tdf: tb.TdfData, cap, caps, own_codes, own_sizes) -> bool:
    """長丸の継手名と同じ名前の別の部材が、図の中にサイズと並べて書かれているか(P441 と
    TH-441x199x6x9.5)。その部材の継手なので、柱の継手ではない(2026-12-26、26-16 の WB3-4C-04。
    柱の上に立つ間柱 P441 の継手を、柱の上継手にしていた)。めっきの印の z は前後どちらに付いても
    同じ名前とする(26-16 の EA2-4CP-06 の継手 zP19 と、柱の上に立つ P19z)。
    製品の設計符号(own_codes)・サイズ(own_sizes)と同じものは、柱自身なので数えない。
    長丸の中の文字は継手の名前なので数えない(同じ継手がもう一方の立面図にも描かれる:
    26-14 の S3C-04 の CD122、26-12 の 1C-14 の JCc50-3)。"""
    name = _plated_name(_norm(cap[5]) or "")
    if not name or any(code.endswith(name) for code in own_codes):
        return False

    def in_cap(t):
        return any(min(c[0], c[2]) - c[4] <= t.cx <= max(c[0], c[2]) + c[4]
                   and min(c[1], c[3]) - c[4] <= t.cy <= max(c[1], c[3]) + c[4] for c in caps)

    codes, sizes = [], []
    for t in tdf.texts:
        s = _norm(tdf.resolve_text(t)) or ""
        if _plated_name(s) == name:
            if not in_cap(t):
                codes.append(t)
        elif _is_size(s) and re.search(r"\d\s*[xX×]\s*\d", s) and s.replace(" ", "") not in own_sizes:
            sizes.append(t)
    # 符号とサイズは同じ向きで、行の間が SIZE_BELOW_CAP 以内、行の向きにも近くに並ぶ
    for c in codes:
        ux, uy = math.cos(c.rot), math.sin(c.rot)
        for z in sizes:
            if abs(z.rot - c.rot) >= ROT_TOL:
                continue
            dx, dy = z.cx - c.cx, z.cy - c.cy
            if (0.0 < abs(dy * ux - dx * uy) <= SIZE_BELOW_CAP
                    and abs(dx * ux + dy * uy) <= len(_norm(tdf.resolve_text(z))) * z.h * 0.7 / 2 + SIZE_BELOW_CAP):
                return True
    return False


def _joint_on_next_member(caps, by_x, x1: float, x2: float, y_end: float, direction: int) -> str | None:
    """端から700より遠い長丸のうち、端の先に描かれた隣の節の柱の外形線(端から700以内で
    始まる、同じ幅の縦線の組)の高さにあり、外形から横1000以内(_joint_near と同じ)に
    あるもの(26-12 の 2C-23 の下継手 CJ2A は下端の902下、下の節の柱の線の上。2C-28 の
    JCc50A-6 は下端の800下、続く線の横490)。隣の節の柱の線が端を通り抜けて一続きに
    描かれているものも使う(26-16 の WA2-4C-03 の zCJ700A は下端の875下)。一番近いもの。"""
    def near_lines(x):
        return [iv for k, ivs in by_x.items() if abs(k - x) <= WIDTH_TOL for iv in ivs]

    def on_line(x, cy):
        for lo, hi in near_lines(x):
            if lo <= cy <= hi:
                near_end = hi if direction < 0 else lo
                # 隣の部材の線は端から外へ JOINT_DY 以内で始まるもの(2026-11-16、26-17 の間柱
                # D1M1P-06。以前は向きが逆で、端より先にある線なら遠くても通り、上に描かれた別の図
                # (D1M1P1-2)の下継手 PJ1 を D1M1P1-1 の上継手にしていた)
                if (-JOINT_DY <= (near_end - y_end) * direction <= JOINT_DY) or lo <= y_end <= hi:
                    return True
        return False

    best = None
    for c in caps:
        cx, cy = (c[0] + c[2]) / 2, (c[1] + c[3]) / 2
        outward = (cy - y_end) * direction
        if outward <= JOINT_DY or max(x1 - cx, 0.0, cx - x2) > JOINT_DX:
            continue
        if on_line(x1, cy) and on_line(x2, cy) and (best is None or outward < best[0]):
            best = (outward, c[5])
    return best[1] if best else None


STUB_MIN = 50.0  # 上に立つ細い部材の線の長さの下限


def _stub_top_y(by_x, x1: float, x2: float, hi: float):
    """柱の上端(hi)から上へ、柱の中心に対して左右対称で柱の幅より細い縦線の組が立つとき、
    その縦線の上端のY。無ければ None。"""
    cx, half = (x1 + x2) / 2, (x2 - x1) / 2

    # 柱の上端から上へ伸びる縦線だけを先に集める
    from_end = [(k, [b for a, b in ivs if abs(a - hi) <= 2.0 and b - a > STUB_MIN]) for k, ivs in by_x.items()]
    from_end = [(k, bs) for k, bs in from_end if bs]

    def tops_from_end(x):
        return [b for k, bs in from_end if abs(k - x) <= WIDTH_TOL for b in bs]

    tops = []
    for k in (by_x if from_end else ()):
        d = k - cx
        if not (1.0 < d < half - WIDTH_TOL):
            continue
        right, left = tops_from_end(k), tops_from_end(cx - d)
        if right and left:
            tops.append(min(max(right), max(left)))
    return max(tops) if tops else None


def _stub_top(by_x, chains, vals, body, got):
    """柱の上端に細い部材が立つ製品の、その部材の上端までの長さ。

    26-16 の EA1-4C-04〜06: SH-800 の柱本体 3683 の上に H-150 が 247 立ち上がり、
    全長は 3930(寸法線あり)。H-150 は柱の幅と違うので本体の外形線にならず、上端が
    柱の頭の板で止まっていた。次をすべて満たすときだけ伸ばす。
    - 柱の上端から上へ、柱の中心に対して左右対称の縦線の組(柱の幅より細い)が始まる
    - 寸法の点が下端・上端・その先と続き、どの区間にも寸法の文字がある
    - その先の点が細い部材の縦線の上端から板の範囲(END_PLATE_REACH)以内にあり、
      下端からその点までの長さが寸法の文字として書かれている
    戻り値: (長さ, 下端Y, 上端Y)。当たらなければ None。
    """
    lo, hi = got[1], got[2]
    stub_top = _stub_top_y(by_x, body["x1"], body["x2"], hi)
    if stub_top is None:
        return None
    for pts, ok in chains:
        i = next((n for n, y in enumerate(pts) if abs(y - lo) <= DIM_POINT_TOL), None)
        j = next((n for n, y in enumerate(pts) if abs(y - hi) <= DIM_POINT_TOL), None)
        if i is None or j is None or i >= j or j + 1 >= len(pts) or not all(ok[i:j + 1]):
            continue
        y2 = pts[j + 1]
        if -2.0 <= y2 - stub_top <= END_PLATE_REACH:
            length = round(y2 - lo, 1)
            if _in_drawing(vals, length):
                return (length, lo, y2)
    return None


def _stub_total(by_x, chains, vals, body):
    """柱の上端に細い部材が立ち、本体だけの長さは寸法の文字に無いが、下端から細い部材の
    上端までが1つの寸法(または連なった寸法の合計)として書かれている製品の全長。

    26-16 の EA2-3C-09: □-550 の本体は 4397〜10390(5993。寸法の文字は無い)で、その上に
    H-100 が立ち、下端から細い部材の上端(12055)までの寸法の文字が 7658。_stub_top は
    本体の長さが寸法の文字にあるときしか使えない。次をすべて満たすときだけ使う。
    - 下端(lo)と、その上の本体の上端(hi)の外形線が、本体の外形線の半分以上を覆う
    - hi から上へ、柱の中心に対して左右対称の縦線の組(柱の幅より細い)が始まる
    - 寸法の点が lo から、細い部材の縦線の上端から板の範囲(END_PLATE_REACH)以内の点まで
      続き、どの区間にも寸法の文字があり、lo からその点までの長さが寸法の文字として書かれている
    戻り値: (長さ, 下端Y, 上端Y)。当たらなければ None。
    """
    ends, segs = body["ends"], body["segs"]
    best = None
    for hi in ends:
        stub_top = None
        for lo in ends:
            if lo >= hi:
                continue
            inside = sum(min(h, hi) - max(l, lo) for l, h in segs if min(h, hi) > max(l, lo))
            if inside < body["cover"] * MIN_COVER_SHARE:
                continue
            if stub_top is None:
                stub_top = _stub_top_y(by_x, body["x1"], body["x2"], hi) or False
            if stub_top is False:
                break
            for pts, ok in chains:
                i = next((n for n, y in enumerate(pts) if abs(y - lo) <= DIM_POINT_TOL), None)
                if i is None:
                    continue
                for j in range(i + 1, len(pts)):
                    y2 = pts[j]
                    if y2 <= hi or not all(ok[i:j]) or not (-2.0 <= y2 - stub_top <= END_PLATE_REACH):
                        continue
                    length = round(y2 - lo, 1)
                    if _in_drawing(vals, length):
                        key = (round(inside, 1), length)
                        if best is None or key > best[0]:
                            best = (key, (length, lo, y2))
    return best[1] if best else None


# ---------------------------------------------------------------------------
# 1ファイル分
# ---------------------------------------------------------------------------

def extract_column(tdf: tb.TdfData, filename: str | None = None, names_only: bool = False) -> list[dict]:
    """names_only=True は、図番・製品マーク・設計符号・サイズだけを返し、長さ・継手を求めない。
    この4項目の読み方は同じ。長さを使わないアプリ(コラム切開明細・短管リスト)用(2026-12-25。1枚 約30→14ms)。"""
    drawing_number = ex.find_drawing_number(tdf, filename)
    rows = find_rows(tdf)
    if not rows:
        return []
    by_x = caps = body_caps = bolts = vals = chains = plates = None

    def read_shapes():
        # 外形線と長丸。names_only では、引き出し線でサイズを決める図面(leader_size)でだけ要る
        nonlocal by_x, caps, body_caps
        by_x = _vertical_lines(tdf)
        caps = _capsules(tdf)
        body_caps = [c for c in caps if c[6]]  # 本体の区切り・長さの確かめに使う長丸(_capsules の説明)

    if not names_only:
        read_shapes()
        bolts = exm._bolt_marks(tdf)
        vals = _numeric_values(tdf)
        chains = _dim_chains(tdf)
        plates = _plate_thicknesses(tdf)
    own_sizes = {_norm(r["size"]).replace(" ", "") for r in rows if r.get("size")}
    own_codes = {_norm(r["code"]) for r in rows if r.get("code")}
    other_caps = {}

    def is_other(c):
        # 別の部材のサイズがすぐ上か下に書かれた長丸か。端の近くの長丸だけ調べる(同じ長丸は1回だけ)
        if c not in other_caps:
            other_caps[c] = _size_by_cap(tdf, c, own_sizes)
        return other_caps[c]

    found = {}  # 外形の幅ごとの本体の候補(製品ごとに分ける前)
    joint_caps = {}  # 本体ごとの継手の候補(横に取り付く梁の継手を除いた長丸)

    def jcaps(b, got):
        # 本体の位置で覚える(id(b) は、測るたびに作り直す本体では別の本体と同じ番号になることがある)
        key = (b["x1"], b["x2"], got[1], got[2])
        if key not in joint_caps:
            joint_caps[key] = [c for c in caps if not _names_other_member(tdf, c, own_codes)
                               and not _is_other_members_name(tdf, c, caps, own_codes, own_sizes)
                               and not _in_side_member(tdf, c, b["x1"], b["x2"], got[1], got[2])
                               and not (got[1] < (c[1] + c[3]) / 2 < got[2] and _size_below_cap(tdf, c, own_sizes))]
        return joint_caps[key]

    def measure(size, widths, h_in_drawing, owner):
        res = measure_with(size, widths, h_in_drawing, owner, False)
        if res[0] is None and widths:
            # 長さが求まらなかったときだけ、長丸をまたぐ外形線も切って使って測り直す
            # (いつも切ると、継手の先の隣の部材を本体に含めてしまう図面がある:
            # 26-14 の N4C-8 が 4943 → 5500.3)
            alt = measure_with(size, widths, h_in_drawing, owner, True)
            if alt[0] is not None:
                return alt
            # それでも求まらなかったときだけ、外形の幅以上・長さ1000未満の外形線の組も本体の
            # 候補にして測り直す(2026-11-16、26-17 の間柱 EM4P-04・05。立面図の間柱は幅175の
            # 外形線が梁の外の短い線だけで、梁の間は幅153の線。上の断面図(長さ1467)が本体に
            # なるため、本体が無いときの探し方に進まず長さが空になっていた)
            alt = measure_with(size, widths, h_in_drawing, owner, False, short=True)
            # H形の部材で、断面図の幅(H-175 の 175)しか取れなかったときは、
            # 幅の寸法の引き出し線を除いて測り直す(26-14 の S1P-12)
            if _flange_thickness(size) is not None and alt[0] is not None and abs(alt[0] - widths[0]) < 0.6:
                alt2 = measure_with(size, widths, h_in_drawing, owner, False, short=True, drop_dims=True)
                if alt2[0] is not None:
                    return alt2
            if alt[0] is not None:
                return alt
        return res

    def measure_with(size, widths, h_in_drawing, owner, split_main, short=False, drop_dims=False):
        tf = _flange_thickness(size)
        key = (tuple(widths), tf, split_main, short, drop_dims)
        if key not in found:
            kw = {"min_body": widths[0], "drop_dims": drop_dims} if short else {}
            got = _bodies(tdf, widths, by_x, body_caps, tf, rows=split_rows, split_main=split_main, **kw) if widths else []
            if widths and not got:
                # 柱本体が1つも無いときだけ、外形の幅以上・長さ1000未満の外形線の組も
                # 本体の候補にする(長さ470の間柱: 26-12 の 1P-08)
                got = _bodies(tdf, widths, by_x, body_caps, tf, rows=split_rows, min_body=widths[0], split_main=split_main)
            found[key] = got
        bodies = found[key]
        if owner is not None:
            # 1図面に製品が複数あるときは、その製品の行に割り当てた本体だけで求める
            bodies = [b for b in bodies if unit.get(_owner_row(b, rows)) == owner]
            if widths and not bodies:
                # この製品に本体が無いときは、長さ1000未満の外形線の組も本体の候補にする
                # (26-16 の EB3-0P-02 の EB32-0P300B-2 は 685。同じ図面の -1・-3 は1000以上)
                skey = key + ("short",)
                if skey not in found:
                    found[skey] = _bodies(tdf, widths, by_x, body_caps, tf, rows=split_rows, min_body=widths[0], split_main=split_main)
                bodies = [b for b in found[skey] if unit.get(_owner_row(b, rows)) == owner]
        if short:
            # 短い組も入れた測り直しでは、長さの求まらない本体(断面図など)と比べて除かない
            # (EM4P-04 の立面図の外形線の組は 708、上の断面図は 1942)
            bodies = [b for b in bodies
                      if determine_length(b, vals, chains) or determine_length_by_chain(tdf, b, chains, size)]
        bodies = _drop_minor(bodies)
        if tf is not None:
            bodies = _share_view_ends(bodies)
        # 長さ1000未満の短い部材は、外形線の端より外の端の候補を、間の距離が図面の板の厚さ
        # (PL-t の t)と同じものだけにする(2026-11-16、26-17 の D1M1P-03 の D1M1T2-1。上下の梁の
        # 線どうしの 540 を選んでいた。正しくは下の板 PL-12 を含めた 425.5)
        bodies = [_ends_by_plate(b, plates) if b["cover"] < MIN_BODY else b for b in bodies]
        length = bottom = top = None
        # 長さは外形線の一番長い立面図で求める。継手の長丸は立面図の片方にだけ
        # 描かれることがある(N1P-1のPJ200W)ので、同じ長さになる立面図から順に探す
        gots = [(b, determine_length(b, vals, chains) or determine_length_by_chain(tdf, b, chains, size)) for b in bodies]
        gots = [(b, got and (_without_width_dims(tdf, b, got, vals, chains) or got)) for b, got in gots]
        gots = [(b, got and (_misplaced_dim(tdf, b, got) or got)) for b, got in gots]
        if tf is not None:
            gots = [(b, got and (_extend_by_dims(tdf, b, got) or got)) for b, got in gots]
        else:
            gots = [(b, got and (_add_end_plates(tdf, b, got) or got)) for b, got in gots]
        if h_in_drawing and tf is not None:
            # 図の中のH形の文字からサイズを取った柱は、上下の端のどちらかがH形の端の面の
            # 線のときだけ長さを使う。外形線が寸法の引き出し線や継手の先の部材まで一続きに
            # 描かれ、寸法線の位置を端としてしまうことがある(26-16 の EA1-4C-04 で 5000、
            # 正しくは 3683)ので、確かめられないものは出さない。上下の両方の端の近くに
            # 継手の長丸があるときは、継手の位置で端を確かめられるので使う(26-12 の 2C-14 の
            # 12893: 下端の657下に JCc50-3、上端の360上に JCc50-2)。
            gots = [(b, got) for b, got in gots
                    if got is not None and (_is_flange_end(tdf, b["x1"], b["x2"], got[1], tf)
                                            or _is_flange_end(tdf, b["x1"], b["x2"], got[2], tf)
                                            or (_joint_near([c for c in jcaps(b, got) if c[6]], bolts, b["x1"], b["x2"], got[1], -1, is_other)
                                                and _joint_near([c for c in jcaps(b, got) if c[6]], bolts, b["x1"], b["x2"], got[2], +1, is_other)))]
        # 上端に細い部材が立つ柱は、その部材の上端までを長さにし、上継手は探さない
        # (上の部材に付く別の部材の継手を拾うため: EA1-4C-04 の zB150)
        stub = set()
        for n, (b, got) in enumerate(gots):
            # 本体だけの長さが寸法の文字に無いときは、下端から細い部材の上端までの寸法を探す
            ext = _stub_top(by_x, chains, vals, b, got) if got is not None else _stub_total(by_x, chains, vals, b)
            if ext is not None:
                gots[n] = (b, ext)
                stub.add(id(b))
        # 立面図ごとの長さが食い違うときは、長さの両端に寸法の点があり寸法の文字で
        # つながるもの(_on_dim_chain)を先に、その中では長い方から使う。
        # - 片方の立面図にしか描かれていない部分(上が細いH形に変わる柱の上の部分)が
        #   あると、もう片方では下の部分の長さしか取れない(26-16 の WB1-3C-01: 全長 7243、
        #   Y方向の立面図では□の部分の 4599.9。どちらも寸法でつながる)。
        # - 柱の断面図(SEC)が縦に並ぶと、その外形線が本体の候補になり、たまたま図面に
        #   ある値と長さが合うことがある(26-16 の EA2-1C-01 で 7000、正しくは 6993)。
        #   断面図の長さの両端には寸法の点が無いので後に回す。
        # 同じものどうしは従来の順番(外形線の長い順)のまま。
        gots.sort(key=lambda bg: (bg[1] is not None and _on_dim_chain(chains, bg[1][1], bg[1][2]),
                                  bg[1][0] if bg[1] is not None else -1.0), reverse=True)
        # 同じ製品の図が複数あるとき(正面と横から見た図など)は、端の外側の長丸を、別の図の
        # 端より内側の長丸より先に使う(2026-11-13、26-14 の N2P-15・17。横から見た図の
        # 下端の110上にブレースの継手 BRJ32K、正面の図の下端の89下に間柱の継手 PJ100WK)。
        bottoms, tops = [], []
        for b, got in gots:
            if got is None:
                continue
            if length is None:
                length = got[0]
            elif abs(got[0] - length) > 0.6:
                continue
            f = _joint_near_found(jcaps(b, got), bolts, b["x1"], b["x2"], got[1], -1, is_other)
            if f:
                bottoms.append(f)
            if id(b) not in stub:
                f = _joint_near_found(jcaps(b, got), bolts, b["x1"], b["x2"], got[2], +1, is_other)
                if f:
                    tops.append(f)
        # どちらの図の長丸も同じ側のときは、端に近い方を使う(2026-12-25、26-14 の N3P-15。横から
        # 見た図の上端の926先のブレースの継手 BRJ32K を、正面の図の409先の間柱の継手 PJ100WK より
        # 先に使っていた)
        pick = lambda fs: min(fs, key=lambda f: (f[0], f[2][1])) if fs else None
        fb, ft = pick(bottoms), pick(tops)
        # 上下の端で同じ長丸(端より内側)を選んだときは、近い方の端だけの継手にする(2026-11-16、
        # 26-17 の D1M1P-03 の D1M1T2-1。長さ425.5の部材の上端の100下にある TJ2 が下継手にもなっていた)
        if fb and ft and fb[0] and ft[0] and fb[2][0] == ft[2][0]:
            if fb[2][1] <= ft[2][1]:
                ft = None
            else:
                fb = None
        bottom = bottom or (fb[1] if fb else None)
        top = top or (ft[1] if ft else None)
        for b, got in gots:
            if got is None or length is None or abs(got[0] - length) > 0.6:
                continue
            bottom = bottom or _joint_on_next_member(caps, by_x, b["x1"], b["x2"], got[1], -1)
            if id(b) not in stub:
                top = top or _joint_on_next_member(caps, by_x, b["x1"], b["x2"], got[2], +1)
        # 長さは一番上の板の天端まで(寸法線が天端の数mm下で止まっている図面)
        if length is not None:
            length = round(length + max([_top_plate_gap(tdf, b, got[2]) for b, got in gots
                                         if got is not None and id(b) not in stub and abs(got[0] - length) <= 0.6] or [0.0]), 1)
        return length, bottom, top

    # 同じサイズの行は結果も同じなので1回だけ求める(1枚に78行ある図面: 26-14 の4階間柱)。
    # 製品が複数の図面は、製品ごとに描かれた図から長さを求める(長さの違う製品が並ぶ:
    # 26-12 の 1P-09 の 1278 と 4220)
    if any("group" in r for r in rows):
        # 共有する表の行は製品マークの順に並べる(梁モードと同じ)
        rows.sort(key=lambda r: exm.mark_sort_key(r["mark"]))
    # 本体を割り当てる単位: 共有する表の行はまとめて1つ(同じ図の製品)
    unit = {id(r): r.get("group", id(r)) for r in rows}
    multi = len(set(unit.values())) >= 2
    split_rows = rows if multi else []  # 上下に並ぶ製品の図を分けるのに使う行
    measured = {}
    out = []
    leaders = None
    leader_bodies = {}  # (サイズ, 短い部材か) → _bodies の結果。同じサイズを何度も調べ直さない

    def leader_size(row):
        # 製品の行にサイズの欄が無く、図の中に「□-」も設計符号の下のサイズも無いとき、その
        # 製品の柱本体の外形線を引き出し線で指しているサイズの文字(1種類のときだけ)を使う
        # (2026-11-13、26-17 の間柱 D1M1P-01。D1M1P340-1 は H-340x250x9x14、D1M1P25-1 は
        # H-250x250x9x14。図の中にはほかに梁の H-250x125x6x9 等もある)
        nonlocal leaders
        if leaders is None:
            leaders = _leader_sizes(tdf)
            if by_x is None:
                read_shapes()
        got = set()
        for short in (False, True):
            # 長さ1000以上の部材で見つからなければ、短い部材も候補にする(2026-11-16、26-17 の
            # D1M1P-03 の D1M1T2-1。[-100x50x5x7.5 の 413.5)
            if got:
                break
            for sz, tx, ty in leaders:
                widths = _widths_from_size(sz)
                if not widths:
                    continue
                if (sz, short) not in leader_bodies:
                    kw = {"min_body": widths[0]} if short else {}
                    leader_bodies[(sz, short)] = _bodies(tdf, widths, by_x, body_caps, _flange_thickness(sz), rows=split_rows, **kw)
                for b in leader_bodies[(sz, short)]:
                    if multi and unit.get(_owner_row(b, rows)) != unit[id(row)]:
                        continue
                    # 先端は外形線か、その内側の板厚の線(外形線から8: D1M1P-04 の D1M1P340-2)
                    if ((b["x1"] - LEADER_TIP_TOL <= tx <= b["x1"] + LEADER_TIP_TOL
                            or b["x2"] - LEADER_TIP_TOL <= tx <= b["x2"] + LEADER_TIP_TOL)
                            and any(lo - WIDTH_TOL <= ty <= hi + WIDTH_TOL for lo, hi in b["segs"])):
                        got.add(sz)
        return got.pop() if len(got) == 1 else None

    for row in rows:
        h_in_drawing = False
        if row["zushi"]:
            size, widths = drawing_box_size(tdf)
            if size is not None and not any(_has_material_mark(tdf, r) for r, _m in _box_labels(tdf)):
                # 材質の印のある「□-」が無い図面は、製品の柱本体を引き出し線で指すサイズを先に使う
                # (2026-11-16、26-17 の間柱 EMRP-01・02。印の無い □-100x100x3.2 は胴縁受けで、
                # 本体は H-244x175x7x11・H-300x300x10x15)。無ければ従来どおり「□-」を使う。
                ls = leader_size(row)
                if ls:
                    size, widths, h_in_drawing = ls, _widths_from_size(ls), True
            if size is None:
                size = (_size_below_code(tdf, row["code"]) or leader_size(row)
                        or _single_size_in_drawing(tdf))
                widths = _widths_from_size(size)
                h_in_drawing = size is not None
        else:
            size, widths = row["size"], _widths_from_size(row["size"])
        if names_only:
            out.append({"図番": drawing_number, "製品マーク": row["mark"], "設計符号": row["code"], "サイズ": size})
            continue
        owner = unit[id(row)] if multi else None
        key = (size, tuple(widths), h_in_drawing, owner)
        if key not in measured:
            measured[key] = measure(size, widths, h_in_drawing, owner)
        length, bottom, top = measured[key]
        out.append({
            "図番": drawing_number, "製品マーク": row["mark"], "設計符号": row["code"],
            "サイズ": size, "本数": row["count"].strip() if row["count"] else row["count"],
            "長さ": None if length is None else length / 1000.0, "重量": None,
            "下継手": bottom if length is not None else None,
            "上継手": top if length is not None else None,
        })
    # 1枚の図面で長さを求められない製品が1つでもあれば、その図面の全行の長さ・継手を
    # 空にする(製品マーク・設計符号・サイズ・本数だけ出す)。図の描き方が普通でなく、
    # 求められた行の長さも確かめられないため(26-16 の EA2-1P-10・11。ユーザー指示)。
    # 画面では「長さ抽出範囲が不明瞭」として知らせる。
    if not names_only and any(r["長さ"] is None for r in out):
        for r in out:
            r["長さ"] = r["下継手"] = r["上継手"] = None
    return out


def extract_file(path: str, filename: str | None = None, names_only: bool = False) -> list[dict]:
    """1つの.tdfファイル(柱・間柱の詳細図)を解析して製品情報のリスト(dict)を返す。

    filename は元のファイル名(ブラウザでは /input.tdf に書き込むため別に渡す)。
    省略時は path のファイル名を使う。names_only は extract_column の説明のとおり。"""
    tdf = tb.load(path)
    rows = extract_column(tdf, filename or path, names_only)
    return rows if names_only else tb.add_mark_doubts(tdf, rows)
