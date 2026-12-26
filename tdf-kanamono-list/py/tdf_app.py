"""ブラウザ(Pyodide)から呼び出すTDF抽出アプリのラッパー。

tdf_binary.py / tdf_master_extractor.py / tdf_master_extractor_multi.py は
一切変更せず、そのままインポートして使う。このファイルはExcel(openpyxl)への
書き込みを行っていた extract_to_excel_small_beam.py の「1ファイル分の抽出
ロジック」を、dictのリストとして返す形に置き換えただけの薄いラッパーであり、
判定ロジック自体は一切変更していない。

当初は大梁(1G系)・小梁(1B系)を別ロジックとして実装していたが、小梁側の
ロジックですべてのファイルが正しく抽出できることを確認できたため、大梁専用
コードは削除し、この1系統のみで運用している。
"""
from __future__ import annotations

import bisect
import math
import re

import tdf_binary as tb
import tdf_master_extractor as ex
import tdf_master_extractor_multi as exm

_AXIS_TOLERANCE_DEG = 0.1
TIER_Y_GAP_THRESHOLD = 3000.0


def classify_beam_type(main_axis_deg: float | None) -> str | None:
    if main_axis_deg is None:
        return None
    remainder = abs(main_axis_deg) % 90.0
    if remainder <= _AXIS_TOLERANCE_DEG or remainder >= 90.0 - _AXIS_TOLERANCE_DEG:
        return "普通梁"
    return "斜め梁"


# ---------------------------------------------------------------------------
# TDFファイル1件分の抽出ロジック — extract_to_excel_small_beam.py の
# 1ファイル分の処理をそのまま移植
# ---------------------------------------------------------------------------

def _get_rows_small(tdf: tb.TdfData) -> list:
    rows = ex.find_product_rows(tdf)
    existing = {(round(r.x_next, 1), round(r.y, 1)) for r in rows}
    rows = rows + exm.find_product_rows_shared_group(tdf, existing_positions=existing)
    # 「製品マーク|設計符号|本数(N台)」の3項目パターン(サイズ省略)。
    # サイズが元々描かれていない図面(2026-09-16、KIX01現場`N-1 2G-05`)に
    # 対応するため追加(既存の2パターンで拾われたdaiセルとは重複しない
    # ようにマージする)。
    existing = {(round(r.x_next, 1), round(r.y, 1)) for r in rows}
    rows = rows + ex.find_product_rows_no_size(tdf, existing_positions=existing)
    # 製品マークが本数の行から少し上下にずれて書かれた行(26-16 の EA1-2B-06)。
    # ほかの読み方で使われなかった「N台」だけを対象にする。
    existing = {(round(r.x_next, 1), round(r.y, 1)) for r in rows}
    rows = rows + ex.find_product_rows_offset_mark(tdf, existing_positions=existing)
    rows = exm.filter_deleted_rows(tdf, rows)
    # 設計符号の位置に、図番+3桁+「-番号」の部品の番号(D1M3G008-3 等)が書かれた行は、梁の製品ではない
    # (2026-11-11、26-17 D1M3G-08 の KGR206。この行が有ると製品が2つに数えられ、4H の長さを読めなかった)。
    rows = [r for r in rows if not (r.design_code and re.match(r"^[A-Za-z0-9]+\d{3}-\d+$", r.design_code))]
    return rows


def _has_deleted_product(tdf: tb.TdfData) -> bool:
    """×印で消された製品(×印の範囲の中に「N台」がある)が図面にあるか。"""
    boxes = exm.find_x_marks(tdf)
    return bool(boxes) and any(
        re.match(r"^\s*\d+\s*台\s*$", tdf.resolve_text(rec) or "") and exm._point_in_any_box(rec.cx, rec.cy, boxes)
        for rec in tdf.texts)


def _sort_rows_small(rows: list) -> None:
    prefix_max_y: dict[str, float] = {}
    prefix_min_x: dict[str, float] = {}
    for r in rows:
        p = exm.mark_prefix(r.mark)
        prefix_max_y[p] = max(prefix_max_y.get(p, r.y), r.y)
        prefix_min_x[p] = min(prefix_min_x.get(p, r.x_mark), r.x_mark)

    def key_func(r):
        p = exm.mark_prefix(r.mark)
        return (-prefix_max_y[p], prefix_min_x[p], exm.mark_sort_key(r.mark))

    rows.sort(key=key_func)


def _compute_tier_info_small(rows: list) -> dict:
    if not rows:
        return {}
    sorted_rows = sorted(rows, key=lambda r: -r.y)
    tiers = [[sorted_rows[0]]]
    for r in sorted_rows[1:]:
        if tiers[-1][-1].y - r.y > TIER_Y_GAP_THRESHOLD:
            tiers.append([r])
        else:
            tiers[-1].append(r)

    info = {}
    for i, tier in enumerate(tiers):
        tier_label = f"{i + 1}段"
        if i == 0:
            for r in tier:
                info[id(r)] = (tier_label, None)
            continue
        prev_tier = tiers[i - 1]
        # y_maxは「直上の段の範囲に踏み込まない」ための上限。当初は直上の段
        # 全体(列を問わない)の最小Y(=直上の段の最も下の行)を使っていたが、
        # 無関係な別列がたまたま直上の段で最も小さいYを持つ場合に境界が
        # 狭くなりすぎる不具合があり(EA2-1B-15のEA22-1TB489-9)、一度は
        # 「X範囲が重なる[同じ列とみなせる]行の最小Y」に限定する修正を
        # 行った。しかし今度は逆に、直上の段に同じ列の対応物が存在しない
        # 場合(WB3-1B-03のWB31-1TB441-9/10/14/15/16、直上の段の該当列には
        # 何も無い)に、直上の段全体の最小Y(=最も下の行)にフォールバック
        # すると狭すぎて実際の寸法線が範囲外になることが判明(2026-09-15、
        # ユーザー指摘・スクリーンショットで確認)。「同じ列」判定に頼らず、
        # 直上の段の最も上にある行のY(=段全体の最大Y)を上限とすることで
        # 解消した(直上の段のどの列であっても、その段が実際に始まる位置
        # より下は安全にtierN側の探索範囲とみなせるため)。
        y_max = max(r.y for r in prev_tier)
        for r in tier:
            info[id(r)] = (tier_label, y_max)
    return info



def _flange_thickness(size):
    """サイズ表記の最後の数値をフランジ厚として返す(H-346x174x6x9 なら 9)。"""
    if not size or "x" not in size:
        return None
    nums = re.findall(r"[0-9]+(?:\.[0-9]+)?", size.split("x", 1)[1])
    return float(nums[-1]) if nums else None


def _beam_depth(size):
    """サイズ表記の梁せいを返す(HY-1000x250x19x25 なら 1000)。
    BH-1523.3-1400x… のように梁せいが変わるもの・読めないものは None。"""
    m = re.match(r"^[^-0-9]*-([0-9]+(?:\.[0-9]+)?)x", size or "")
    return float(m.group(1)) if m else None


def _is_tapered(size):
    """梁せいが途中で変わるサイズ表記か(BH-1000-1500x400x19x32 など)。"""
    return bool(re.match(r"^[^-0-9]*-[0-9]+(?:\.[0-9]+)?-[0-9]+(?:\.[0-9]+)?x", size or ""))


def _covers_member(tdf, member, length, x0, x1, y_ref, y_max):
    """長さが length の直線(梁の線と平行、4本以上)のどれかが、梁の線 member を端から端まで含むか。

    梁せいが途中で変わる梁は、下フランジの平行な部分だけが梁の線として見つかり、図面の寸法より短くなる。
    寸法と同じ長さの線がその部分を含んでいれば、寸法は梁全体の長さなので「要確認」にしない
    (2026-12-26、26-14 の NRB-01。下フランジの平行部分は 3589.6・5592.9、寸法は 5141.5・7144.8)。
    """
    if length is None:
        return False
    member_length, (pa, pb), deg = member
    if length <= member_length:
        return False
    lines = _lines_for_length(tdf, length, x0, x1, y_ref, y_max, deg % 180.0)
    ux, uy = math.cos(math.radians(deg)), math.sin(math.radians(deg))
    lo, hi = sorted((pa[0] * ux + pa[1] * uy, pb[0] * ux + pb[1] * uy))
    spans = [sorted((ln.x1 * ux + ln.y1 * uy, ln.x2 * ux + ln.y2 * uy)) for ln in lines]
    return len(spans) >= 4 and any(s <= lo + 1.0 and e >= hi - 1.0 for s, e in spans)


def _healed_lines(near, tf, depth):
    """梁に重なる板の縁で切れて描かれたフランジの線を、つないだ1本の線にして返す。

    26-12 の 3EB-03・05・06、4EB-01 ほか: 梁の上にEVファスナーの板(PL-16)が載り、フランジの線が
    板の縁で切れている(2405 が 1435・350・620)。板の縁の線も途中で細かく分かれていたり、斜めだったり
    して、切れ目を一続きとみなせず、梁の一部を全長にしていた(2026-12-25 ユーザー確認)。
    同じ直線の上で隙間なく接する2本のうち、接する点を通る別の向きの線(つながる線は合わせて1本とみなす)が
    フランジの線の両側へ伸び、梁せいより長いものだけをつなぐ。縁がそこで止まるもの(梁の端の切断線)は
    つながない。フランジは板厚(tf)だけ離れた2本の線なので、2本とも同じようにつながったものだけを使う
    (片方だけつながるのは、梁の端に付く板の線など。26-12 の 2B-83)。near は _flange_member の (向き, 線) のリスト。"""
    if depth is None:
        return []
    groups: dict[float, list] = {}
    for t, ln in near:
        if ln.length >= 5:
            groups.setdefault(round(t % math.pi, 4), []).append(ln)
    ends, vert, slant = {}, {}, []  # 端点→線、X座標→縦の線、斜めの線。初めて使うときに作る

    def index_lines():
        for _t, ln in near:
            for q in ((ln.x1, ln.y1), (ln.x2, ln.y2)):
                ends.setdefault((round(q[0]), round(q[1])), []).append(ln)
            if abs(ln.x1 - ln.x2) <= 0.6:
                vert.setdefault(round((ln.x1 + ln.x2) / 2), []).append(ln)
            elif abs(ln.y1 - ln.y2) > 0.6:
                slant.append(ln)

    def edge_through(px, py, ux, uy):
        if not ends:
            index_lines()
        # 点(px,py)を通り、(ux,uy)の向きの線をまたいで梁せいより長く続く線があるか
        near_v = [ln for k in (-1, 0, 1) for ln in vert.get(round(px) + k, ())]
        for ln in near_v + slant:
            if not (min(ln.x1, ln.x2) - 0.6 <= px <= max(ln.x1, ln.x2) + 0.6
                    and min(ln.y1, ln.y2) - 0.6 <= py <= max(ln.y1, ln.y2) + 0.6) or ln.length < 5:
                continue
            vx, vy = (ln.x2 - ln.x1) / ln.length, (ln.y2 - ln.y1) / ln.length
            if (abs(ux * vy - uy * vx) < 0.17  # 梁とほぼ同じ向き(10度未満)
                    or abs((px - ln.x1) * vy - (py - ln.y1) * vx) > 0.6):
                continue
            tips = []
            for q, sg in (((ln.x1, ln.y1), -1), ((ln.x2, ln.y2), 1)):
                moved = True
                while moved:  # 同じ直線の上でつながる線をたどる
                    moved = False
                    for gx in (-1, 0, 1):
                        for gy in (-1, 0, 1):
                            for o in ends.get((round(q[0]) + gx, round(q[1]) + gy), ()):
                                for r, f in (((o.x1, o.y1), (o.x2, o.y2)), ((o.x2, o.y2), (o.x1, o.y1))):
                                    if (math.hypot(r[0] - q[0], r[1] - q[1]) <= 0.6
                                            and ((f[0] - q[0]) * vx + (f[1] - q[1]) * vy) * sg > 1.0
                                            and abs((f[0] - ln.x1) * vy - (f[1] - ln.y1) * vx) <= 0.6):
                                        q, moved = f, True
                tips.append(-(q[0] - px) * uy + (q[1] - py) * ux)
            if min(tips) < -0.6 and max(tips) > 0.6 and max(tips) - min(tips) > depth + 1.2:
                return True
        return False

    out = []
    for t, lns in groups.items():
        if len(lns) < 4:  # 2本の線がそれぞれ2つに切れているものが要る
            continue
        ux, uy = math.cos(t), math.sin(t)
        rows: dict[int, list] = {}
        for ln in lns:
            p = sorted((ln.x1 * ux + ln.y1 * uy, ln.x2 * ux + ln.y2 * uy))
            off = -ln.x1 * uy + ln.y1 * ux
            rows.setdefault(round(off * 2), []).append((p[0], p[1], off))
        # 接する位置(切れ目)を線の高さごとに集める。もう1本のフランジの線にも近く(板厚以内)に
        # 切れ目があるものだけ、縁の線を探す
        cuts: dict[int, list] = {}
        for k, ivs in rows.items():
            if len(ivs) >= 2:
                begins = {round(iv[0]) for iv in ivs}
                cut = sorted({iv[1] for iv in ivs if any(round(iv[1]) + d in begins for d in (-1, 0, 1))})
                if cut:
                    cuts[k] = cut

        def partner_cut(o, pos):
            for c in (o - tf, o + tf):
                for k in range(round(c * 2) - 2, round(c * 2) + 3):
                    v = cuts.get(k)
                    if v:
                        i = bisect.bisect_left(v, pos - tf - 0.6)
                        if i < len(v) and v[i] <= pos + tf + 0.6:
                            return True
            return False

        for k_row, ivs in rows.items():
            if k_row not in cuts:
                continue
            ivs = sorted({(round(a, 1), round(b, 1)): (a, b, o) for a, b, o in ivs}.values())
            starts: dict[int, list] = {}
            for iv in ivs:
                starts.setdefault(round(iv[0]), []).append(iv)
            used = set()
            for iv in ivs:
                if iv in used:
                    continue
                a, b, o = iv
                joined = False
                while True:
                    nx = [n for k in (-1, 0, 1) for n in starts.get(round(b) + k, ())
                          if abs(n[0] - b) <= 0.6 and n[1] > b + 0.6]
                    if not nx or not partner_cut(o, b) or not edge_through(b * ux - o * uy, b * uy + o * ux, ux, uy):
                        break
                    n = max(nx, key=lambda v: v[1])
                    used.add(n)
                    b, joined = n[1], True
                if joined and b - a >= 100:
                    out.append((t, o, a, b))
    return [(t, tb.LineRecord(0, 0, a * math.cos(t) - o * math.sin(t), a * math.sin(t) + o * math.cos(t),
                              b * math.cos(t) - o * math.sin(t), b * math.sin(t) + o * math.cos(t)))
            for t, o, a, b in out
            if any(t2 == t and abs(abs(o2 - o) - tf) < 0.6 and abs(a2 - a) <= tf + 0.6 and abs(b2 - b) <= tf + 0.6
                   for t2, o2, a2, b2 in out)]


def _flange_member(tdf, x_min, x_max, y_ref, y_max, tf, depth=None, with_others=False, angle_leg=False,
                   short_line=False):
    """梁本体の端から端を、フランジの形から求める。

    フランジは「板厚tfだけ離れて向かい合う平行な2本の線」として描かれる
    (寸法線・基準線にはこの性質がない)。2本の端のずれは開先の分としてtf以内まで
    認め、2本を合わせた端から端をそのフランジの長さとする。ずれがtfを超えても、
    一方の端からもう一方の線へ斜めの線(開先の線)が引かれていれば同じフランジとする。

    同じ高さに並ぶフランジの間に隙間があり、隙間の両端の線が梁全体(上下の
    フランジの外側)より外まで伸びている(=梁を横切る板。通しダイアフラム等)
    ときは、板を含めて一続きの梁とみなす。隙間の中に梁せいの中央を横切る線
    (取り付く部材の板)があり、隙間の両端に梁せいの中央を横切る線(梁の端の
    切断線)が無く、隙間の両端で上下のフランジの外側どうしがサイズの梁せい
    (depth)だけ離れているとき(=柱や小梁が取り付く位置でフランジの線が
    途切れている)も一続きとみなす。隙間なく接するものは、接する位置に梁せい
    全体をまたぐ線(取り付く部材の境界)があるときだけつなぐ。重なっているもの
    (継手の先の別の部材)はつながない。他のフランジの内側に収まる線(添え板・重ね描き)は使わない。

    梁本体は x_min..x_max に中点があるフランジから選び、その両端から同じ条件で
    つながるフランジがあれば範囲の外まで伸ばす(1枚の図面に製品が2つあると、
    梁の一部が次の製品マークより先まで描かれるため)。

    梁せいが分かるときは、もう1組のフランジが外側どうしで梁せいだけ離れた位置に
    あるものだけを使う(1組しか無い平行線は板であって梁ではない)。

    端が向きの違う別の候補のフランジの外側の線の上に載っているもの(梁に取り付く
    部材)は梁本体にしない。

    ハンチ等で短いフランジもあるため、最も長いものを梁本体とする。向きは線どうしで
    判定するので、斜めに描かれた梁にもそのまま使える。
    戻り値は (長さ, (左端, 右端), フランジの線の向き[度]) で、端は梁せいの中央の座標。
    見つからなければNone。with_others=True のときは (梁本体, [ほかの候補]) を返す
    (腰折れ梁の判定用。ほかの候補も同じ形)。

    short_line=True のときは、2本の線の片方の端がそろい、もう片方の端だけ SHORT_LINE_MAX 以内で
    ずれているフランジ(1本だけ短く描かれたもの)を、梁せいだけ離れた「もう1組」としてだけ認める。
    """
    if not tf:
        return None

    def _finish(c):
        return _finish_flange_member(c, joinable, depth)
    near = []
    for ln in tdf.lines:
        if not (min(ln.y1, ln.y2) > y_ref
                and (y_max is None or max(ln.y1, ln.y2) < y_max)):
            continue
        near.append((math.atan2(ln.y2 - ln.y1, ln.x2 - ln.x1) % math.pi, ln))
    segs = [(t, ln) for t, ln in near if ln.length >= 20]
    long_segs = [(t, ln) for t, ln in segs if ln.length >= 100]
    long_segs += _healed_lines(near, tf, depth)

    def end_point(ln, p, ux, uy):
        # 軸方向の位置がpの側の端点
        return (ln.x1, ln.y1) if abs(ln.x1 * ux + ln.y1 * uy - p) <= abs(ln.x2 * ux + ln.y2 * uy - p) else (ln.x2, ln.y2)

    by_end = {}  # 端点(1mm単位に丸めた座標) → (向き, その端点, 反対側の端点)。初めて使うときに作る

    def index_ends():
        if not by_end:
            for t, s in near:
                for p, o in (((s.x1, s.y1), (s.x2, s.y2)), ((s.x2, s.y2), (s.x1, s.y1))):
                    by_end.setdefault((round(p[0]), round(p[1])), []).append((t, p, o))

    def closed_end(th, x, y):
        # フランジの端の点(x, y)に、フランジと向きの違う線(端の切断線・開先の線)の端があるか
        index_ends()
        for gx in (round(x) - 1, round(x), round(x) + 1):
            for gy in (round(y) - 1, round(y), round(y) + 1):
                for t, (sx, sy), _o in by_end.get((gx, gy), ()):
                    d = abs(t - th)
                    if min(d, math.pi - d) >= math.radians(1) and math.hypot(sx - x, sy - y) <= 0.6:
                        return True
        return False

    def bevel(a, b, pa_end, pb_end, ux, uy):
        # 一方の線の端点から、もう一方の線の上で、その線の端から板厚以内の点へ
        # 斜めの線が引かれているか
        index_ends()
        th = math.atan2(uy, ux) % math.pi
        for outer, p_end, inner, q_end in ((a, pa_end, b, pb_end), (b, pb_end, a, pa_end)):
            ex_, ey_ = end_point(outer, p_end, ux, uy)
            di = -inner.x1 * uy + inner.y1 * ux
            pi_ = sorted((inner.x1 * ux + inner.y1 * uy, inner.x2 * ux + inner.y2 * uy))
            pi_ = [max(pi_[0], q_end - tf - 0.6), min(pi_[1], q_end + tf + 0.6)]
            kx, ky = round(ex_), round(ey_)
            for gx in (kx - 1, kx, kx + 1):
                for gy in (ky - 1, ky, ky + 1):
                    for t, (sx, sy), (ox, oy) in by_end.get((gx, gy), ()):
                        d = abs(t - th)
                        d = min(d, math.pi - d)
                        if d < math.radians(1) or abs(d - math.pi / 2) < math.radians(1):
                            continue
                        if math.hypot(sx - ex_, sy - ey_) > 0.6:
                            continue
                        if (abs(-ox * uy + oy * ux - di) <= 0.6
                                and pi_[0] - 0.6 <= ox * ux + oy * uy <= pi_[1] + 0.6):
                            return True
        return False

    # 下の総当たり(以前は全部の組を比べていた)で、比べる相手を先に絞る。
    # 相手は「向きの差が0.05度以内」かつ「向きに直交する方向の距離が板厚±0.6」の線
    # だけなので、
    #  ・向きがまったく同じ線(図面の線のほとんどは水平・垂直): 向きごとに直交方向の
    #    位置で並べておき、位置が板厚±0.6 のものを二分探索で取り出す(位置は相手の線と
    #    同じ式・同じ向きで計算するので、判定と同じ値になる)。
    #  ・向きが少しだけ違う線: 0.05度の範囲(0度と180度の境目をまたぐものも)の向きの
    #    線をすべて候補にする。
    # 候補には下の判定をそのままかけ、比べる順番(i の後ろの線を前から)も以前と同じ
    # にするので、見つかるフランジとその順番は総当たりと同じ(2026-11-09)。
    by_angle: dict[float, list] = {}
    for k, (t, ln) in enumerate(long_segs):
        ux, uy = math.cos(t), math.sin(t)
        by_angle.setdefault(t, []).append((-ln.x1 * uy + ln.y1 * ux, k))
    for v in by_angle.values():
        v.sort()
    offs_by_angle = {t: [o for o, _k in v] for t, v in by_angle.items()}
    pts_by_angle: dict[float, list] = {}
    for k, (t, ln) in enumerate(long_segs):
        pts_by_angle.setdefault(t, []).append((k, ln.x1, ln.y1))
    angles = sorted(by_angle)
    ang_win = math.radians(0.05) + 1e-9
    near_angles = {}
    for t in angles:
        found = []
        for c in (t, t + math.pi, t - math.pi):
            lo = bisect.bisect_left(angles, c - ang_win)
            hi = bisect.bisect_right(angles, c + ang_win)
            found.extend(angles[lo:hi])
        near_angles[t] = [u for u in found if u != t]

    def pair_candidates(i, ta, da, ux, uy):
        js = set()
        group, offs = by_angle[ta], offs_by_angle[ta]
        for c in (da - tf, da + tf):
            lo = bisect.bisect_left(offs, c - 0.6 - 1e-6)
            hi = bisect.bisect_right(offs, c + 0.6 + 1e-6)
            js.update(k for _o, k in group[lo:hi] if k > i)
        for u in near_angles[ta]:
            js.update([k for k, x, y in pts_by_angle[u] if k > i and abs(abs(da - (-x * uy + y * ux)) - tf) < 0.6])
        return sorted(js)

    flanges = []  # (向き, 直交方向の位置lo, hi, 軸方向の始点, 終点)
    short_flanges = []  # 1本だけ短く描かれたフランジ(short_line のときだけ集める)
    tips = {}  # フランジ → 両端の (軸方向の位置, 直交方向の位置)
    for i, (ta, a) in enumerate(long_segs):
        ux, uy = math.cos(ta), math.sin(ta)
        pa = sorted((a.x1 * ux + a.y1 * uy, a.x2 * ux + a.y2 * uy))
        da = -a.x1 * uy + a.y1 * ux
        for tb_, b in (long_segs[j] for j in pair_candidates(i, ta, da, ux, uy)):
            d = abs(ta - tb_)
            if min(d, math.pi - d) > math.radians(0.05):
                continue
            db = -b.x1 * uy + b.y1 * ux
            if abs(abs(da - db) - tf) >= 0.6:
                continue
            pb = sorted((b.x1 * ux + b.y1 * uy, b.x2 * ux + b.y2 * uy))
            if ((abs(pa[0] - pb[0]) > tf + 0.6 and not bevel(a, b, pa[0], pb[0], ux, uy))
                    or (abs(pa[1] - pb[1]) > tf + 0.6 and not bevel(a, b, pa[1], pb[1], ux, uy))):
                gaps = sorted((abs(pa[0] - pb[0]), abs(pa[1] - pb[1])))
                if short_line and gaps[0] <= 0.6 and gaps[1] <= SHORT_LINE_MAX:
                    short_flanges.append((ta, min(da, db), max(da, db), min(pa[0], pb[0]), max(pa[1], pb[1])))
                continue
            flanges.append((ta, min(da, db), max(da, db), min(pa[0], pb[0]), max(pa[1], pb[1])))
            tips[flanges[-1]] = (min((pa[0], da), (pb[0], db)), max((pa[1], da), (pb[1], db)))

    # フランジの線と同じ高さに、通り芯などまで届く別の線が重なって描かれていると、その線との組が
    # 板厚以内だけ長いフランジに見える。片方の端がそろい、もう片方の端だけが違う2つの組のうち、
    # 短いほうの端が切断線・開先の線で閉じていて、長いほうの端に何も無いときは、長いほうを使わない
    # (2026-12-25、26-12 の 4B-21 の 4CSb48M-1。梁は678で、7先の通り芯まで685の線が重なっていた。
    # ユーザー確認: 678)。
    def tip_closed(f, side):
        p, o = tips[f][side]
        ux, uy = math.cos(f[0]), math.sin(f[0])
        return closed_end(f[0], p * ux - o * uy, p * uy + o * ux)

    same_level = {}
    for f in set(flanges):
        same_level.setdefault((f[0], round(f[1]), round(f[2])), []).append(f)
    overrun = set()
    for group in same_level.values():
        for f in group:
            for g in group:
                if g is f:
                    continue
                if (abs(f[3] - g[3]) <= 0.6 and 0.6 < f[4] - g[4] <= tf + 0.6
                        and tip_closed(g, 1) and not tip_closed(f, 1)) or (
                        abs(f[4] - g[4]) <= 0.6 and 0.6 < g[3] - f[3] <= tf + 0.6
                        and tip_closed(g, 0) and not tip_closed(f, 0)):
                    overrun.add(f)
                    break
    if overrun:
        flanges = [f for f in flanges if f not in overrun]

    perp_cache = {}

    def perp_lines(th):
        # 主軸に直交する線の (主軸方向の位置, 直交方向の下端, 上端)。向きごとに1回だけ集める
        got = perp_cache.get(th)
        if got is None:
            ux, uy = math.cos(th), math.sin(th)
            got = perp_cache[th] = []
            for t, ln in segs:
                d = abs(t - th)
                if abs(min(d, math.pi - d) - math.pi / 2) > math.radians(0.05):
                    continue
                o1, o2 = -ln.x1 * uy + ln.y1 * ux, -ln.x2 * uy + ln.y2 * ux
                got.append(((ln.x1 + ln.x2) / 2 * ux + (ln.y1 + ln.y2) / 2 * uy, min(o1, o2), max(o1, o2)))
        return got

    def crossing_line(th, pos, lo, hi):
        # 主軸に直交し、主軸方向の位置がposで、梁全体(lo..hi)より外まで伸びる線があるか
        return any(abs(p - pos) <= 0.6 and o0 < lo - 0.6 and o1 > hi + 0.6 for p, o0, o1 in perp_lines(th))

    def mid_lines(th, p0, p1, lo, hi):
        # 主軸に直交し、主軸方向の位置がp0..p1にあり、梁せいの中央を横切る線があるか
        mid = (lo + hi) / 2
        return any(p0 <= p <= p1 and o0 < mid < o1 for p, o0, o1 in perp_lines(th))

    def spanning_line(th, pos, lo, hi):
        # 主軸に直交し、主軸方向の位置がposで、梁せい全体(lo..hi)をまたぐ線があるか
        return any(abs(p - pos) <= 0.6 and o0 <= lo + 0.6 and o1 >= hi - 0.6 for p, o0, o1 in perp_lines(th))

    def joinable(th, depth_at, end, s1):
        # 同じ高さのフランジの隙間(end..s1)をはさんで、一続きの梁とみなせるか
        dl, dr = depth_at(end), depth_at(s1)
        if not dl or not dr:
            return False
        lo, hi = min(dl[0], dr[0]), max(dl[1], dr[1])
        if abs(s1 - end) <= 0.6:
            # 隙間なく接するフランジは、接する位置に梁せい全体をまたぐ線(取り付く
            # 部材の境界)があるときだけ一続きとみなす(2026-11-04、26-12 の 2G-08。
            # 下に H350W が取り付く区間でフランジの線が 220・280・6545 に分かれて
            # 描かれ、6545 だけが梁本体になっていた。図面の長さは 7045)。
            return spanning_line(th, end, lo, hi)
        # 梁を横切る板は薄いので、隙間が梁せいより長ければ板とみなさない(2026-11-09、
        # 26-12 の 2B-85。横に並べた 2Sb20N-3 と -4 の図の間 3500 を、両側の柱の線が
        # 梁を横切るため1本の梁 6776 としてつないでいた)
        if (s1 - end <= (hi - lo) + 0.6
                and crossing_line(th, end, lo, hi) and crossing_line(th, s1, lo, hi)):
            return True  # 梁を横切る板
        return (depth is not None and abs((hi - lo) - depth) <= 0.6
                and abs((dl[1] - dl[0]) - depth) <= 0.6 and abs((dr[1] - dr[0]) - depth) <= 0.6
                and mid_lines(th, end + 0.6, s1 - 0.6, lo, hi)
                and not mid_lines(th, end - 0.6, end + 0.6, lo, hi)
                and not mid_lines(th, s1 - 0.6, s1 + 0.6, lo, hi))

    def _angle_back(th, lo, hi, start, end):
        # 山形鋼(L形)を横から見た図: 板厚の2本線(脚の1枚)の反対側に、外側どうしで
        # 脚の幅(depth)だけ離れた1本の線(もう1枚の脚の背)が、同じ向きで同じ長さ
        # (両端の差が板厚以内)に引かれているか(2026-11-10、26-16 の WB3-EVM1B-03 の
        # WB32-M1EL75-1。L-75x75x6 は板厚6の2本線と75離れた1本線で描かれ、
        # もう1組のフランジが無いため梁として見つからなかった)
        ux, uy = math.cos(th), math.sin(th)
        for o in (hi - depth, lo + depth):
            k = bisect.bisect_left(offs_by_angle.get(th, []), o - 0.6 - 1e-6)
            for off, j in by_angle.get(th, [])[k:]:
                if off > o + 0.6 + 1e-6:
                    break
                ln = long_segs[j][1]
                p = sorted((ln.x1 * ux + ln.y1 * uy, ln.x2 * ux + ln.y2 * uy))
                if abs(p[0] - start) <= tf + 0.6 and abs(p[1] - end) <= tf + 0.6:
                    return True
        return False

    cands = []  # (長さ, 向き, その向きのフランジ, 高さ, 始点, 終点)
    by_theta = {}
    for f in flanges + short_flanges:
        by_theta.setdefault(round(f[0], 4), []).append(f)
    short_set = set(short_flanges) - set(flanges)
    for fs in by_theta.values():
        th = fs[0][0]
        ux, uy = math.cos(th), math.sin(th)

        def depth_at(pos):
            near = [f for f in fs if f[3] - 0.6 <= pos <= f[4] + 0.6]
            return (min(f[1] for f in near), max(f[2] for f in near)) if near else None

        levels = {}
        for f in fs:
            if f in short_set:
                continue  # 梁本体には選ばない(もう1組のフランジとしてだけ使う)
            levels.setdefault((round(f[1]), round(f[2])), {})[(round(f[3], 1), round(f[4], 1))] = (f[3], f[4])
        for (lv_lo, lv_hi), ivs in levels.items():
            ivs = sorted(ivs.values())
            # 他のフランジの内側に収まる線(添え板・重ね描き)は梁の切れ端として扱わない
            ivs = [(s, e) for s, e in ivs
                   if not any(s2 <= s + 0.6 and e - 0.6 <= e2 and (s2, e2) != (s, e) for s2, e2 in ivs)]
            c_lv = (lv_lo + lv_hi) / 2
            # 梁本体は、中点がこの製品の範囲(x_min..x_max)にある切れ端だけから選ぶ
            ivs = [(s, e) for s, e in ivs if x_min <= (s + e) / 2 * ux - c_lv * uy <= x_max]
            for i, (start, end) in enumerate(ivs):
                for s1, e1 in ivs[i + 1:]:
                    if s1 < end - 0.6 or not joinable(th, depth_at, end, s1):
                        break
                    end = e1
                length = round(end - start, 1)
                # H形鋼のフランジは上下2組ある。もう1組が外側どうしで梁せい(depth)
                # だけ離れた位置に無いものは梁ではない(2026-10-29、N2B-31の
                # 2SB200W-N2。梁の上下のファスナー板[PL-12、tfと同じ12離れた2本線]が
                # 梁を横切る板の条件で一続きになり、4120の縦の梁と誤認された)。
                if depth is not None and not any(
                        (round(f[1]), round(f[2])) != (lv_lo, lv_hi)
                        and f[3] < end - 0.6 and f[4] > start + 0.6
                        and abs(max(f[2], lv_hi) - min(f[1], lv_lo) - depth) <= 0.6
                        for f in fs) and not (angle_leg and _angle_back(th, lv_lo, lv_hi, start, end)):
                    continue
                cands.append((length, th, fs, (lv_lo, lv_hi), start, end))

    def outer(c, pos):
        # 候補cの、軸方向の位置posでの梁全体の外側(lo, hi)
        near = [f for f in c[2] if f[3] - 0.6 <= pos <= f[4] + 0.6]
        return (min(f[1] for f in near), max(f[2] for f in near)) if near else None

    def rests_on(c, o):
        # 候補cの端が、向きの違う候補oのフランジの外側の線の上に載っているか
        _l, th_c, _fs, _lv, s_c, e_c = c
        _l2, th_o, _fs2, _lv2, s_o, e_o = o
        d = abs(th_c - th_o)
        if min(d, math.pi - d) < math.radians(1):
            return False
        ux, uy = math.cos(th_c), math.sin(th_c)
        vx, vy = math.cos(th_o), math.sin(th_o)
        for pos in (s_c, e_c):
            lh = outer(c, pos)
            if not lh:
                continue
            m = (lh[0] + lh[1]) / 2
            px, py = pos * ux - m * uy, pos * uy + m * ux
            a = px * vx + py * vy
            if not s_o - 0.6 <= a <= e_o + 0.6:
                continue
            face = outer(o, a)
            d_o = -px * vy + py * vx
            if face and min(abs(d_o - face[0]), abs(d_o - face[1])) <= 0.6:
                return True
        return False

    # 端が別の候補(同じサイズ)のフランジの外側の線の上に載っているものは、梁に
    # 取り付く部材であって梁本体ではない(2026-10-30、NRB-43のRSB150WK-N1。梁[650]の
    # 上に同じH-150の縦の部材[1155]が立っており、長いほうが梁と誤認された)。
    keep = [c for c in cands if not any(rests_on(c, o) for o in cands if o is not c)]
    if not keep:
        return None
    best = max(keep, key=lambda c: c[0])
    if not with_others:
        return _finish(best)
    return _finish(best), [_finish(c) for c in keep if c is not best]


def _finish_flange_member(c, joinable, depth):
    """_flange_member の候補を、両端を伸ばして (長さ, (左端, 右端), 向き[度]) にする。"""
    # 選んだ梁の両端から、同じ高さの切れ端へ同じ条件でつながるときは、製品の範囲の
    # 外まで伸ばす(1枚の図面に製品が2つあると、梁の一部が次の製品マークより先まで
    # 描かれるため)。
    _length, th, fs, level, start, end = c
    ux, uy = math.cos(th), math.sin(th)

    def depth_at(pos):
        near = [f for f in fs if f[3] - 0.6 <= pos <= f[4] + 0.6]
        return (min(f[1] for f in near), max(f[2] for f in near)) if near else None

    ivs = sorted({(round(f[3], 1), round(f[4], 1)): (f[3], f[4]) for f in fs
                  if (round(f[1]), round(f[2])) == level}.values())
    ivs = [(s, e) for s, e in ivs
           if not any(s2 <= s + 0.6 and e - 0.6 <= e2 and (s2, e2) != (s, e) for s2, e2 in ivs)]
    for s1, e1 in ivs:
        if e1 <= end + 0.6:
            continue
        if s1 < end - 0.6 or not joinable(th, depth_at, end, s1):
            break
        end = e1
    for s0, e0 in reversed(ivs):
        if s0 >= start - 0.6:
            continue
        if e0 > start + 0.6 or not joinable(th, depth_at, e0, start):
            break
        start = s0

    # 端の高さ(梁せいの中央)は、梁自身のフランジと、それと外側どうしで梁せいだけ
    # 離れたもう1組のフランジから求める。同じ位置にある別の図(平面図等)の同じ向きの
    # フランジまで含めると、端が梁の外へずれる(2026-10-30、WA1-1G-05のGJ140Fで
    # 1784、N2B-01の右端で2328。継手のボルトを端で探すために直した)。梁せいが
    # 分からない・組が見つからないとき(テーパー梁、2L等)は従来どおり。
    def own_depth(pos):
        near = [f for f in fs if f[3] - 0.6 <= pos <= f[4] + 0.6]
        bands = {(round(f[1]), round(f[2])): (f[1], f[2]) for f in near}
        mine = bands.get(level)
        if mine is None or depth is None:
            return depth_at(pos)

        def pairs(bs):
            return [v for k, v in bs.items()
                    if k != level and abs(max(v[1], mine[1]) - min(v[0], mine[0]) - depth) <= 0.6]
        # 傾いた梁の度切りの端では、もう1組のフランジが端の手前で終わる。端の位置に組が
        # 無ければ、梁せいの範囲で探す(2026-12-26、26-14 の SRG-11。別の図のフランジを拾い、左端が
        # 約2300ずれて左継手が取れなかった)
        pair = pairs(bands)
        if not pair and _tilted(math.degrees(th)):
            pair = pairs({(round(f[1]), round(f[2])): (f[1], f[2]) for f in fs
                          if f[3] - depth <= pos <= f[4] + depth})
        if not pair:
            return depth_at(pos)
        return (min(mine[0], pair[0][0]), max(mine[1], pair[0][1]))

    ends = []
    for pos in (start, end):
        lo, hi = own_depth(pos)
        c = (lo + hi) / 2
        ends.append((pos * ux - c * uy, pos * uy + c * ux))
    ends.sort()
    return (round(end - start, 1), (ends[0], ends[1]), math.degrees(th))

SHORT_LINE_MAX = 50.0  # フランジの2本の線のうち1本だけが短く描かれたとみなす、端のずれの上限(EA2-PHB-13 は25)
BENT_MIN_DEG = 0.05   # 腰折れ梁とみなす左右の梁の向きの差(下限。これ未満は同じ向き)
BENT_MAX_DEG = 10.0   # 同(上限)
BENT_MAX_GAP = 100.0  # 腰折れ梁の左右の梁の端(梁せいの中央)どうしの距離の上限(ダイアフラム等)
BENT_MAX_BRIDGE = 1500.0  # 通しダイアフラムの板をはさむときの、左右の梁の端どうしの距離の上限


def _tilted(deg):
    """梁の向き[度]が水平でも垂直でもないか。"""
    return abs((deg + 45.0) % 90.0 - 45.0) >= BENT_MIN_DEG


def _axis(deg):
    """向き(度)の単位ベクトル。左から右へ向くようにそろえる。"""
    ux, uy = math.cos(math.radians(deg)), math.sin(math.radians(deg))
    return (ux, uy) if ux > 1e-9 or (abs(ux) <= 1e-9 and uy > 0) else (-ux, -uy)


def _diaphragm_bridge(tdf, e_m, e_o, deg, depth):
    """左右の梁の端の間に、梁の上下のフランジをつなぐ板(通しダイアフラム)が描かれていれば
    その長さ(左右の梁の間の長さ)。無ければ None。

    柱を通るダイアフラムの部分は、梁の上下のフランジの高さに、左右の梁の端から端まで
    渡る線として描かれる(2026-11-06、26-16 の WB1-RG-10 の RG-X16Y5。左 6628.7 と
    右 588.1 の間に、410 の線が上下に2本ずつ[PL-36])。左右の梁の端の位置に両端が
    そろう、梁とほぼ同じ向きの線が2本以上あるときだけ、その線の長さを返す。
    """
    if not depth:
        return None
    ux, uy = _axis(deg)
    a, b = sorted((e_m[0] * ux + e_m[1] * uy, e_o[0] * ux + e_o[1] * uy))
    if not BENT_MAX_GAP < b - a <= BENT_MAX_BRIDGE:
        return None
    mid = (-(e_m[0] + e_o[0]) / 2 * uy + (e_m[1] + e_o[1]) / 2 * ux)
    tol = 2.0 + depth * 0.02  # 梁がわずかに傾いていても、水平の板の端がそろうように
    found = []
    for ln in tdf.lines:
        t = math.degrees(math.atan2(ln.y2 - ln.y1, ln.x2 - ln.x1))
        if abs((t - deg + 90.0) % 180.0 - 90.0) > BENT_MAX_DEG:
            continue
        p = sorted((ln.x1 * ux + ln.y1 * uy, ln.x2 * ux + ln.y2 * uy))
        if abs(p[0] - a) > tol or abs(p[1] - b) > tol:
            continue
        if abs(-(ln.x1 + ln.x2) / 2 * uy + (ln.y1 + ln.y2) / 2 * ux - mid) > depth:
            continue
        found.append(round(ln.length, 1))
    if len(found) < 2:
        return None
    return max(set(found), key=found.count)


def _bent_partner(member, others, tdf=None, depth=None):
    """腰折れ梁の、梁本体とつながるもう一方の梁。無ければ None。

    中央付近でダイアフラムをはさんで2つのH形鋼をつなぎ、1本の製品にした梁
    (屋根のように中央から左右に下る形)は、左右で向きのわずかに違う2本の梁として
    描かれる(2026-11-06、26-16 の EB1-RG-05 の RG-X15Y3。左 6541.2・+0.872°、
    右 5141・-0.776°、間 45)。同じサイズのフランジの組から求めたほかの候補のうち、
    向きの差が BENT_MIN_DEG〜BENT_MAX_DEG で、端(梁せいの中央)どうしが
    BENT_MAX_GAP 以内にあり、そこから反対側へ伸びるものを、もう一方の梁とする。
    端どうしがそれより離れていても、間に通しダイアフラムの板が描かれていれば
    (_diaphragm_bridge)、柱を通して1本にした製品として同じに扱う(26-16 の WB1-RG-10)。
    戻り値は (間の長さ, もう一方の梁, 梁本体の外側の端, もう一方の梁の外側の端,
    通しダイアフラムの長さ[無ければ None])。
    """
    _length, (pa, pb), deg = member
    best = None
    for o in others:
        d = abs((o[2] - deg + 90.0) % 180.0 - 90.0)
        if not BENT_MIN_DEG < d <= BENT_MAX_DEG:
            continue
        qa, qb = o[1]
        for e_m, far_m in ((pa, pb), (pb, pa)):
            for e_o, far_o in ((qa, qb), (qb, qa)):
                gap = math.hypot(e_o[0] - e_m[0], e_o[1] - e_m[1])
                bridge = None
                if gap > BENT_MAX_GAP:
                    bridge = _diaphragm_bridge(tdf, e_m, e_o, deg, depth) if tdf is not None else None
                    if bridge is None:
                        continue
                    gap = bridge
                # もう一方の梁は、つなぎ目から梁本体と反対の側へ伸びる
                if math.hypot(far_o[0] - far_m[0], far_o[1] - far_m[1]) <= math.hypot(e_m[0] - far_m[0], e_m[1] - far_m[1]):
                    continue
                if best is None or gap < best[0]:
                    best = (gap, o, far_m, far_o, bridge)
    return best


def _dim_values_between(tdf, lo, hi):
    """X方向の lo〜hi に中央がある、数字だけの文字の値。"""
    out = []
    for rec in tdf.texts:
        t = (tdf.resolve_text(rec) or "").strip().replace(",", "")
        if _NUMERIC_TEXT.match(t) and lo <= rec.cx <= hi:
            out.append(float(t))
    return out


def _bent_partner_outside(tdf, member, row, rows, y_max, tf, depth):
    """製品表の範囲の外に描かれた、腰折れ梁のもう一方の梁を探す。

    梁本体の候補は製品表の範囲に中点があるものに限るので、つなぎ目が梁の端に近く、短いほうが
    表より外に描かれていると見つからない(2026-12-26、26-16 の EA1-RB-02 の EA11-RTB587A-4。左 482.1 と
    右 5382.3 の梁が、右だけの 5382.3 になっていた。正しくは 5880.6)。梁本体の両側へ梁の長さ分だけ
    広げて探し、梁本体と端が接するもの(隙間が BENT_MAX_GAP 以内)だけを使う。中点が別の製品表の
    範囲にあるものは、その製品の梁かもしれないので使わない。
    戻り値は (_bent_partner の戻り値, 広げて見つけた候補)。無ければ (None, [])。
    """
    length, (pa, pb), _deg = member
    wide = _flange_member(tdf, min(pa[0], pb[0]) - length, max(pa[0], pb[0]) + length, row.y, y_max, tf,
                          depth=depth, with_others=True)
    if wide is None:
        return None, []
    cands = [wide[0]] + wide[1]
    others = []
    for c in cands:
        mx = (c[1][0][0] + c[1][1][0]) / 2
        if not any(r.x_mark <= mx <= r.x_next for r in rows
                   if (r.x_mark, r.x_next) != (row.x_mark, row.x_next) and abs(r.y - row.y) < 2000):
            others.append(c)
    bent = _bent_partner(member, others)
    return (bent, others) if bent is not None else (None, [])


def _below_dim(tdf, group, tf):
    """梁(同じ向き・同じ区間のフランジの組 group)の下側に書かれた長さの寸法の値。無ければ None。

    梁の長さの寸法は、上フランジ(上FLG)を梁の上側に、下フランジとウェブ(下FLG・WEB)を
    下側に書く。腰折れ梁・柱を通す梁では、下側の寸法を左右の梁の長さに使う(ユーザー指示。
    26-16 の EB1-RG-05 は 6541.2・5141、WB1-RG-10 は 6628.7・588.1。上側は 6541.8・5141.5、
    6628.3・595.1)。組のフランジの線より下にあり、区間の範囲に書かれ、値が組の長さと
    板厚(tf)以内の寸法の文字のうち、梁に一番近いものを使う。
    """
    if not group:
        return None
    ux, uy = _axis(group[0][2])
    th = math.radians(group[0][2])
    lens = [c[0] for c in group]
    offs, projs = [], []
    for ln in tdf.lines:
        if ln.length < 100 or not any(abs(ln.length - L) <= MEMBER_DIM_TOL for L in lens):
            continue
        t = math.atan2(ln.y2 - ln.y1, ln.x2 - ln.x1)
        if abs((math.degrees(t - th) + 90.0) % 180.0 - 90.0) > 0.05:
            continue
        offs.append(-(ln.x1 + ln.x2) / 2 * uy + (ln.y1 + ln.y2) / 2 * ux)
        projs += [ln.x1 * ux + ln.y1 * uy, ln.x2 * ux + ln.y2 * uy]
    if not offs:
        return None
    bottom, lo, hi = min(offs), min(projs), max(projs)
    best = None
    for rec in tdf.texts:
        s = (tdf.resolve_text(rec) or "").strip().replace(",", "")
        if not _NUMERIC_TEXT.match(s):
            continue
        v = float(s)
        if not any(abs(v - L) <= (tf or 0) + 1e-9 for L in lens):
            continue
        q = rec.cx * ux + rec.cy * uy  # 文字の箱の中央(2026-12-22 から。以前は記録の座標)
        o = -rec.cx * uy + rec.cy * ux
        if not (lo <= q <= hi and o < bottom):
            continue
        if best is None or o > best[0]:
            best = (o, v)
    return None if best is None else best[1]


def _bent_length(tdf, member, partner, cands, dim_values, tf, bridge=None):
    """腰折れ梁の、左右の梁の長さとつなぎ目の隙間の合計(mm)。

    上下のフランジで長さと端の位置が少しずつ違い、図面にも両方の寸法が書かれる
    (26-16 の EB1-RG-05: 上 6541.2・5141、下 6541.8・5141.5。つなぎ目が屋根形なので
    下側ほど隙間が広い)。左右それぞれ、同じ向き・同じ区間のフランジの組(長さが
    寸法の文字にあるものを優先)の中から、つなぎ目側のフランジの線の端どうしが
    一番近い組み合わせを選び、その長さ(寸法の文字の値)と端どうしの距離を足す
    (EB1-RG-05: 6541.2 + 45 + 5141 = 11727.2。ユーザー指示)。
    梁の下側に長さの寸法が書かれていれば、左右の梁の長さはその値を使う(_below_dim)。
    間に通しダイアフラムの板があるときは、間の長さはその板の長さ(bridge)にする
    (WB1-RG-10: 6628.7 + 410 + 588.1 = 7626.8。ユーザー指示)。
    """
    def same(a, b):
        d = abs((a[2] - b[2] + 90.0) % 180.0 - 90.0)
        if d > 0.05:
            return False
        ux, uy = math.cos(math.radians(a[2])), math.sin(math.radians(a[2]))
        pa = sorted(p[0] * ux + p[1] * uy for p in a[1])
        pb = sorted(p[0] * ux + p[1] * uy for p in b[1])
        return min(pa[1], pb[1]) - max(pa[0], pb[0]) > 0.5 * min(pa[1] - pa[0], pb[1] - pb[0])

    def group(seg):
        g = [c for c in cands if same(c, seg)] or [seg]
        drawn = [(c, _drawn_value(dim_values, c[0])) for c in g]
        return [(c, v) for c, v in drawn if v is not None] or [(c, None) for c in g]

    # つなぎ目の位置(両方の梁の端のうち一番近い2点の中点)
    _g, j1, j2 = min(((math.hypot(a[0] - b[0], a[1] - b[1]), a, b) for a in member[1] for b in partner[1]),
                     key=lambda v: v[0])
    jx, jy = (j1[0] + j2[0]) / 2, (j1[1] + j2[1]) / 2
    reach = 2 * (_g + 2 * (tf or 0)) + 1000  # つなぎ目の近くにある端点だけを見る

    def ends(seg, tol):
        # その組のフランジの線(長さが組の長さに一致する、同じ向きの線)のつなぎ目側の端点
        out = []
        th = math.radians(seg[2])
        for ln in tdf.lines:
            if ln.length < 100 or abs(ln.length - seg[0]) > tol:
                continue
            t = math.atan2(ln.y2 - ln.y1, ln.x2 - ln.x1)
            d = abs((math.degrees(t - th) + 90.0) % 180.0 - 90.0)
            if d > 0.05:
                continue
            for q in ((ln.x1, ln.y1), (ln.x2, ln.y2)):
                if math.hypot(q[0] - jx, q[1] - jy) <= reach:
                    out.append(q)
        return out

    best = None
    # 組の長さは0.1単位。平面図の寸法に合わせて長さが 6541.8 になった組は、立面図の
    # フランジの線(6541.2)と合わず、つなぎ目の端点が見つからない(2026-12-26、26-16 の
    # EA1-RG-06。隙間 45 を 26.8 とし、11727.2 が 11709 になった)。そのときだけ、
    # 長さの差を板厚まで許して探し直す
    for tol in (MEMBER_DIM_TOL, tf or 0):
        for cm, vm in group(member):
            em = ends(cm, tol)
            for cp, vp in group(partner):
                ep = ends(cp, tol)
                gaps = [math.hypot(a[0] - b[0], a[1] - b[1]) for a in em for b in ep]
                if not gaps:
                    continue
                gap = min(gaps)
                if best is None or gap < best[0]:
                    best = (gap, cm[0] if vm is None else vm, cp[0] if vp is None else vp)
        if best is not None:
            break
    if best is None:
        gap, seg_m, seg_p = _g, member[0], partner[0]
    else:
        gap, seg_m, seg_p = best
    if bridge is not None:
        gap = bridge
    below_m = _below_dim(tdf, [c for c in cands if same(c, member)] or [member], tf)
    below_p = _below_dim(tdf, [c for c in cands if same(c, partner)] or [partner], tf)
    if below_m is not None:
        seg_m = below_m
    if below_p is not None:
        seg_p = below_p
    return round(seg_m + gap + seg_p, 1)


_NUMERIC_TEXT = re.compile(r"^[0-9]+(?:\.[0-9]+)?$")


def _numeric_texts(tdf):
    """図面に書かれている数値だけの文字(寸法値)の一覧。"""
    vals = []
    for rec in tdf.texts:
        s = (tdf.resolve_text(rec) or "").strip().replace(",", "")
        if _NUMERIC_TEXT.match(s):
            vals.append(float(s))
    return vals


def _dim_sums(tdf):
    """同じ寸法線の上に並ぶ寸法の文字(同じ向き・同じ高さ)の、隣り合う2〜8個の合計の一覧。

    梁の全長の寸法が書かれておらず、部分の寸法だけが並んでいる図面で、長さを
    推測するのに使う(2026-11-04、26-12 の 1B-01 の 1Sb70MA-2。全長 2992.5 の
    寸法が無く、2458+534.5・530+650+1812.5 だけが書かれていた)。
    """
    lines = {}
    for rec in tdf.texts:
        s = (tdf.resolve_text(rec) or "").strip().replace(",", "")
        if not _NUMERIC_TEXT.match(s):
            continue
        # 同じ線 = 同じ向きで、文字の書き始め(左下)の回転後の高さが同じ。並びは文字の箱の中央で見る
        # (2026-12-22 から実際の文字の箱・参照の文字も自分の角度。以前は記録の座標・写し元の角度)
        rot = rec.rot or 0.0
        c, sn = math.cos(rot), math.sin(rot)
        key = (round(rot, 2), round(-rec.ox * sn + rec.oy * c))
        lines.setdefault(key, []).append((rec.cx * c + rec.cy * sn, float(s)))
    sums = set()
    for vals in lines.values():
        vals.sort()
        v = [x for _, x in vals]
        for i in range(len(v)):
            acc = v[i]
            for j in range(i + 1, min(len(v), i + 8)):
                acc += v[j]
                sums.add(round(acc, 1))
    return sums


def _member_length_options(tdf, member, tf, depth):
    """フランジから求めた梁の長さと、両端をウェブの端の線まで伸ばした長さの候補(短い順)。

    _web_member は板厚(tf)までしか伸ばさないが、フランジが端の手前で切られ、ウェブだけが
    先まで描かれていることがある(26-12 の 1B-01。フランジは 2942.5、ウェブの端の線は
    右へ50先で 2992.5)。寸法の合計で長さを推測するときだけ、梁せい(depth)まで探す。
    """
    length, (pa, pb), th_deg = member
    opts = {round(length, 1)}
    if not tf or not depth:
        return sorted(opts)
    th = math.radians(th_deg)
    ux, uy = math.cos(th), math.sin(th)
    m = -pa[0] * uy + pa[1] * ux
    web_lo, web_hi = m - depth / 2 + tf, m + depth / 2 - tf
    a, b = pa[0] * ux + pa[1] * uy, pb[0] * ux + pb[1] * uy
    start, end = min(a, b), max(a, b)

    def web_ends(p, outward):
        found = [0.0]
        for ln in tdf.lines:
            if ln.length < 20:
                continue
            t = math.atan2(ln.y2 - ln.y1, ln.x2 - ln.x1) % math.pi
            d = abs(t - th % math.pi)
            if abs(min(d, math.pi - d) - math.pi / 2) > math.radians(0.05):
                continue
            q = (ln.x1 + ln.x2) / 2 * ux + (ln.y1 + ln.y2) / 2 * uy
            o = sorted((-ln.x1 * uy + ln.y1 * ux, -ln.x2 * uy + ln.y2 * ux))
            if not (o[0] < m < o[1]) or o[0] < web_lo - 0.6 or o[1] > web_hi + 0.6:
                continue
            out = (q - p) * outward
            if 0.6 < out <= depth + 0.6:
                found.append(out)
        return found

    for el in web_ends(start, -1):
        for er in web_ends(end, +1):
            opts.add(round(end - start + el + er, 1))
    return sorted(opts)


def _in_drawing(dim_values, length):
    """長さ(mm)が図面の寸法の文字として実在するか。"""
    return length is not None and any(abs(v - length) < 0.05 for v in dim_values)


MEMBER_DIM_TOL = 0.1  # フランジから求めた長さと寸法の文字の差の許容
MEMBER_DIM_LOOSE_TOL = 0.5  # 「要確認」になる行だけに使う、寸法の文字の差の許容


def _drawn_value(dim_values, length):
    """フランジから求めた長さに一致する寸法の文字の値(差0.1以内で一番近いもの)。

    寸法の文字は小数1桁に丸めて書かれ、寸法の端がフランジの端とわずかにずれることも
    ある(2026-11-02、26-12 の 2G-13。フランジから 8154.33、寸法の文字は 8154.4)。
    長さには図面に書かれた寸法の値を使う(ユーザー指示)。無ければ None。
    """
    near = [v for v in dim_values if abs(v - length) <= MEMBER_DIM_TOL + 1e-9]
    return min(near, key=lambda v: abs(v - length)) if near else None


def _skew_cut_value(tdf, member, tf):
    """傾いた梁の端が度切りで、上下のフランジの長さが違うときの、長いほうの寸法の文字の値。

    梁の線は端の開先の分だけ長く読まれ、寸法の文字と0.1以内で合わないことがある。傾いた梁の
    フランジの寸法は梁と同じ向きに書かれるので、梁と平行で、梁の両端の間に書かれ、梁の線の
    長さとの差が板厚以内のものから一番長い値を使う(2026-12-26、26-14 の SRG-05・09・11。
    ユーザー指示: 上下で違うときは長いほう)。水平・垂直の梁では None。
    """
    length, (pa, pb), deg = member
    if not tf or not _tilted(deg):
        return None
    ux, uy = math.cos(math.radians(deg)), math.sin(math.radians(deg))
    a, b = sorted((pa[0] * ux + pa[1] * uy, pb[0] * ux + pb[1] * uy))
    vals = []
    for rec in tdf.texts:
        t = (tdf.resolve_text(rec) or "").strip().replace(",", "")
        if not _NUMERIC_TEXT.match(t) or abs(float(t) - length) > tf + MEMBER_DIM_TOL:
            continue
        d = abs(math.degrees(rec.rot or 0.0) - deg) % 180.0
        if min(d, 180.0 - d) <= BENT_MIN_DEG and a <= rec.cx * ux + rec.cy * uy <= b:
            vals.append(float(t))
    return max(vals) if vals else None


def _flange_width(size):
    """サイズ表記のフランジ幅(2番目の数値)を返す(H-300x300x10x15 なら 300)。"""
    m = re.match(r"^[^-0-9]*-[0-9]+(?:\.[0-9]+)?x([0-9]+(?:\.[0-9]+)?)x", size or "")
    return float(m.group(1)) if m else None


BASE_PLATE_MAX_T = 100.0  # ベースプレートの厚さの上限


def _base_plate_thickness(tdf, member, width, dim_values):
    """縦の部材(間柱等)の下端に付くベースプレートの厚さ。無ければ None。

    梁モードで読む間柱も、長さはベースプレートの厚さを含める(柱モードと同じ。
    2026-11-05、26-16 の WA2-1G-05A の 1P300-X22Y4。本体 1454 + PL-16 = 1470。
    図面の全長の寸法 1470 は書かれていない)。下端の真下に、部材の幅より広い板の
    四角(上辺は下端の高さ、下辺は厚さ t だけ下、左右の縦線)があり、t が寸法の
    文字として書かれているときだけ、その t を返す。
    """
    length, (pa, pb), th_deg = member
    if not width or abs(th_deg % 180.0 - 90.0) > 0.1:
        return None
    x0 = (pa[0] + pb[0]) / 2
    y_end = min(pa[1], pb[1])
    tol = 0.6
    horiz = [ln for ln in tdf.lines
             if abs(ln.y1 - ln.y2) < 0.01 and abs(ln.x2 - ln.x1) > width]
    tops = [ln for ln in horiz if abs(ln.y1 - y_end) < tol]
    for top in tops:
        lo, hi = sorted((top.x1, top.x2))
        # 板は部材より広く、部材の中心の左右に同じくらい張り出す
        if not (lo < x0 - width / 2 - tol and hi > x0 + width / 2 + tol):
            continue
        if abs((x0 - lo) - (hi - x0)) > tol:
            continue
        for bot in horiz:
            t = y_end - bot.y1
            if not (tol < t <= BASE_PLATE_MAX_T):
                continue
            blo, bhi = sorted((bot.x1, bot.x2))
            if blo > lo + tol or bhi < hi - tol:
                continue
            sides = 0
            for x_side in (lo, hi):
                if any(abs(ln.x1 - ln.x2) < 0.01 and abs(ln.x1 - x_side) < tol
                       and abs(min(ln.y1, ln.y2) - bot.y1) < tol
                       and abs(max(ln.y1, ln.y2) - y_end) < tol for ln in tdf.lines):
                    sides += 1
            if sides == 2 and _in_drawing(dim_values, t):
                return t
    return None


def _web_member(tdf, member, tf, depth):
    """フランジから求めた梁の両端を、ウェブの端の線まで伸ばしたもの。

    フランジの端が切欠き等でウェブの端より内側に描かれることがある(2026-11-02、
    26-12 の 4G-15。図面の長さは「5618(WEB寸法)」で、フランジは左端で2短く 5616)。
    梁の端から外側へ板厚(tf)以内にある、主軸に直交する線のうち、梁せいの中央を
    横切り、上下のフランジの内側に収まるもの(ウェブの端の線)の一番外側を端とする。
    戻り値は _flange_member と同じ形。梁せい・板厚が分からなければ None。
    """
    if not tf or not depth:
        return None
    _length, (pa, pb), th_deg = member
    th = math.radians(th_deg)
    ux, uy = math.cos(th), math.sin(th)
    m = -pa[0] * uy + pa[1] * ux  # 梁せいの中央(主軸に直交する方向の位置)
    web_lo, web_hi = m - depth / 2 + tf, m + depth / 2 - tf
    a, b = pa[0] * ux + pa[1] * uy, pb[0] * ux + pb[1] * uy
    start, end = min(a, b), max(a, b)

    def web_end(p, outward):
        best = None
        for ln in tdf.lines:
            if ln.length < 20:
                continue
            t = math.atan2(ln.y2 - ln.y1, ln.x2 - ln.x1) % math.pi
            d = abs(t - th % math.pi)
            if abs(min(d, math.pi - d) - math.pi / 2) > math.radians(0.05):
                continue
            q = (ln.x1 + ln.x2) / 2 * ux + (ln.y1 + ln.y2) / 2 * uy
            o = sorted((-ln.x1 * uy + ln.y1 * ux, -ln.x2 * uy + ln.y2 * ux))
            if not (o[0] < m < o[1]) or o[0] < web_lo - 0.6 or o[1] > web_hi + 0.6:
                continue
            out = (q - p) * outward
            if -0.6 <= out <= tf + 0.6 and (best is None or out > best):
                best = out
        return p if best is None else p + best * outward

    start, end = web_end(start, -1), web_end(end, +1)
    ends = sorted(((start * ux - m * uy, start * uy + m * ux), (end * ux - m * uy, end * uy + m * ux)))
    return (round(end - start, 1), (ends[0], ends[1]), th_deg)


END_PLATE_MAX_T = 50.0  # 梁の端のエンドプレートの厚さの上限


def _end_plate_member(tdf, member, depth, dim_values):
    """梁の端に付くエンドプレートの厚さを足した梁と、その長さの寸法の文字の値。

    2026-11-09、26-12 の 2B-53 の 2CSb30W-1・-2。左端に PL-16 のエンドプレートが
    付き、フランジは 729、図面の長さの寸法は 745(= 729 + 16)。梁の端から外側へ
    厚さ t(END_PLATE_MAX_T 以下)の位置に、主軸に直交し梁せい以上の長さで梁の中心を
    横切る線があり、梁の端とその線を結ぶ主軸方向の線(板の上辺か下辺)があるとき、
    その t を板の厚さとみなす。両端の板の組み合わせ(片端だけを含む)のうち、
    足した長さが寸法の文字として書かれているものだけを返す。無ければ None。
    """
    if not depth:
        return None
    length, (pa, pb), th_deg = member
    th = math.radians(th_deg)
    ux, uy = math.cos(th), math.sin(th)
    m = -pa[0] * uy + pa[1] * ux  # 梁せいの中央(主軸に直交する方向の位置)
    a, b = pa[0] * ux + pa[1] * uy, pb[0] * ux + pb[1] * uy
    start, end = min(a, b), max(a, b)
    tol = 0.6

    def along(x, y):
        return x * ux + y * uy

    def across(x, y):
        return -x * uy + y * ux

    def is_dir(ln, perp):
        t = math.atan2(ln.y2 - ln.y1, ln.x2 - ln.x1) % math.pi
        d = abs(t - th % math.pi)
        d = min(d, math.pi - d)
        return abs(d - math.pi / 2) <= math.radians(0.05) if perp else d <= math.radians(0.05)

    perp = [ln for ln in tdf.lines if is_dir(ln, True) and ln.length >= depth - tol]
    par = [ln for ln in tdf.lines if is_dir(ln, False) and ln.length <= END_PLATE_MAX_T + tol]

    def plates(p, outward):
        found = [0.0]
        for ln in perp:
            o = sorted((across(ln.x1, ln.y1), across(ln.x2, ln.y2)))
            if not (o[0] < m < o[1]):
                continue
            t = (along((ln.x1 + ln.x2) / 2, (ln.y1 + ln.y2) / 2) - p) * outward
            if not (tol < t <= END_PLATE_MAX_T):
                continue
            for e in par:
                q = sorted(((along(e.x1, e.y1) - p) * outward, (along(e.x2, e.y2) - p) * outward))
                if abs(q[0]) < tol and abs(q[1] - t) < tol and o[0] - tol <= across(e.x1, e.y1) <= o[1] + tol:
                    found.append(round(t, 1))
                    break
        return sorted(set(found))

    best = None
    for ts in plates(start, -1):
        for te in plates(end, +1):
            if ts == 0 and te == 0:
                continue
            drawn = _drawn_value(dim_values, length + ts + te)
            if drawn is not None and (best is None or ts + te < best[0]):
                s, e = start - ts, end + te
                ends = tuple(sorted(((s * ux - m * uy, s * uy + m * ux), (e * ux - m * uy, e * uy + m * ux))))
                best = (ts + te, ((round(e - s, 1), ends, th_deg), drawn))
    return best[1] if best else None


def _determine_length_counted(tdf, *args, **kwargs):
    """ex.determine_length の結果。向きを問わない探し直し(主軸の判定が外れたとき)で値を決めた場合は、
    候補の一致する直線の数も向きを問わない数に置き換える(2026-11-11、26-17 B1M3B-05 の
    B1M3TH489-3。縦向きの文字が多くて主軸が90°になり、長さ 3305 を11本の直線で決めたのに
    記録の本数が0本で、行をまとめる処理が別の梁の長さ 1655 に差し替えていた)。"""
    value, debug = ex.determine_length(tdf, *args, **kwargs)
    if debug.get("any_angle_candidates"):
        debug = {**debug, "candidates": debug["any_angle_candidates"]}
    return value, debug


def _lines_for_length(tdf, val, x0, x1, y_ref, y_max, axis_deg):
    """範囲内で、長さが val に一致し主軸の向きに合う直線(determine_length の数え方と同じ条件)。"""
    out = []
    for ln in tdf.lines:
        if not (x0 <= (ln.x1 + ln.x2) / 2 <= x1 and ln.y1 > y_ref and ln.y2 > y_ref
                and (y_max is None or (ln.y1 < y_max and ln.y2 < y_max))):
            continue
        if abs(ln.length - val) >= 0.5:
            continue
        ang = math.degrees(math.atan2(ln.y2 - ln.y1, ln.x2 - ln.x1)) % 180
        d = abs(ang - axis_deg)
        if min(d, 180 - d) <= 5.0:
            out.append(ln)
    return out


def _length_line_axis(tdf, length_value, debug, gx0, gx1, y_ref, y_max):
    """3項目パターンの種別に使う向き。長さに一致する直線が4本以上あり、すべて同じ向きなら、その直線(梁そのもの)の
    向きを使う。それ以外は寸法の文字の向きの多数決(main_axis_deg)のまま(2026-12-07、K3Ab-2B-18 の 3Ab-2sb35-6。
    水平の 3675.9 の直線が11本あるのに、-2.9°で書かれたピッチの寸法 600 が4つあり、斜め梁になっていた。
    ユーザー確認: 普通梁)。"""
    axis_deg = debug.get("main_axis_deg")
    if axis_deg is None:
        return None
    lines = _lines_for_length(tdf, length_value, gx0, gx1, y_ref, y_max, axis_deg % 180.0)
    if len(lines) < 4:
        return axis_deg
    angs = [math.degrees(math.atan2(l.y2 - l.y1, l.x2 - l.x1)) % 180.0 for l in lines]
    if all(min(abs(a - angs[0]), 180.0 - abs(a - angs[0])) <= 0.05 for a in angs):
        return angs[0]
    return axis_deg


def _splice_gap_length(tdf, current, debug, gx0, gx1, y_ref, y_max):
    """継ぎ目のすき間の寸法(文字「10」の付いた長さ10の水平な寸法線)が範囲にあるときは、
    すき間の端に届く候補(直線3本以上)のうち、いちばん長いものを全長とする
    (2026-12-07、K3Ab-3B-07。上の寸法が「2861.4 | 10 | 1000」「1100 | 10 | 1499.3」と並び、製品の長さはすき間の
    隣の寸法。-1 はブラケットを除いた 2576.4(下の段の「2576.4 | 10 | 560」のすき間にも届く)、-4 は下の段の 1500 に
    なっていた。ユーザー確認: 2.8614・1.4993)。"""
    if current is None or not debug.get("candidates"):
        return None
    axis_deg = debug.get("main_axis_deg") or 0.0
    # すき間は製品の端にあり、表の範囲の外のこともある(-1 は表の右端から約350外)ので、左右に1000広げて探す
    # 文字の位置は箱の中央(2026-12-22 から。以前は記録の座標)
    tens = [(r.cx, r.cy) for r in tdf.texts if tdf.resolve_text(r) == "10" and gx0 - 1000 <= r.cx <= gx1 + 1000 and r.cy > y_ref
            and (y_max is None or r.cy < y_max)]
    if not tens:
        return None
    edges = []
    for ln in tdf.lines:
        if abs(ln.length - 10.0) >= 0.05 or abs(ln.y1 - ln.y2) > 0.5:
            continue
        mx, my = (ln.x1 + ln.x2) / 2, (ln.y1 + ln.y2) / 2
        if not (gx0 - 1000 <= mx <= gx1 + 1000 and my > y_ref and (y_max is None or my < y_max)):
            continue
        if any(abs(tx - mx) <= 300 and abs(ty - my) <= 300 for tx, ty in tens):
            edges.extend([ln.x1, ln.x2])
    if not edges:
        return None

    def reaches(lines):
        return any(min(abs(l.x1 - e), abs(l.x2 - e)) <= 1.0 for l in lines for e in edges)
    best = None
    for c in debug["candidates"]:
        lines = _lines_for_length(tdf, c[0], gx0, gx1, y_ref, y_max, axis_deg)
        if len(lines) >= 3 and reaches(lines) and (best is None or c[0] > best):
            best = c[0]
    return best if best is not None and best != current else None


def _joint_capsule_centers(tdf):
    """文字の入った継手の長丸の中心。"""
    return [((c[0] + c[2]) / 2, (c[1] + c[3]) / 2)
            for c in ex._find_stadium_capsules_no_size(tdf) if ex.texts_in_capsule(tdf, c)]


def _jointed_both_ends(tdf, joint_caps, x0, x1, y_ref, y_max, length, reach=700.0):
    """長さが length の直線の両端の近く(X方向 reach・Y方向1500以内)に、継手の長丸があるか。"""
    ep = exm._find_reference_line_endpoints(tdf, x0, x1, y_ref, y_max, length)
    return ep is not None and all(any(abs(cx - e[0]) <= reach and abs(cy - e[1]) <= 1500 for cx, cy in joint_caps)
                                  for e in ep)


def _jointed_length(tdf, current, joint_caps, x0, x1, y_ref, y_max):
    """今の長さの両端に継手がそろっていないとき、両端に継手がある別の候補がちょうど1つなら、それを全長として返す。

    梁は継手から継手までなので、両端に継手の無い長さは、梁に付く部材や途中の寸法のことがある
    (2026-12-25、26-17 D1M3G-009 の D1M3G5H。改訂でデッキ受けの線が増え、一致する直線が 3930.5 は8本、
    全長 10581.1 は7本になった)。候補は、一致する直線が1位の半分以上、
    かつ4本以上(上下のフランジの線)のものだけ。サーバーの3項目の表
    932行では、両端に継手がある861行の長さはすべて正しく、この決まりで変わるのは読み違いの3行だけ。"""
    if current is None:
        return None
    _value, debug = _determine_length_counted(tdf, x0, x1, y_ref, y_max=y_max)
    cands = debug.get("candidates") or []
    top = max([c[1] for c in cands] or [0])
    near = [c[0] for c in cands if c[1] >= 4 and c[1] * 2 >= top and abs(c[0] - current) >= 0.5]
    if not near or _jointed_both_ends(tdf, joint_caps, x0, x1, y_ref, y_max, current):
        return None
    ended = [v for v in near if _jointed_both_ends(tdf, joint_caps, x0, x1, y_ref, y_max, v)]
    return ended[0] if len(ended) == 1 else None


def _spanning_length(tdf, current, g_debug, gx0, gx1, y_ref, y_max):
    """現在の長さの直線が範囲の端から端までかからないとき、直線が8本以上で端から端までかかる別の候補を返す。"""
    if current is None or not g_debug.get("candidates"):
        return None
    axis_deg = g_debug.get("main_axis_deg") or 0.0

    def spans(val):
        return any(min(l.x1, l.x2) <= gx0 + 1.0 and max(l.x1, l.x2) >= gx1 - 1.0
                   for l in _lines_for_length(tdf, val, gx0, gx1, y_ref, y_max, axis_deg))
    if spans(current):
        return None
    for c in sorted(g_debug["candidates"], key=lambda c: -c[1]):
        if c[1] >= 8 and c[0] != current and spans(c[0]):
            return c[0]
    return None


def _covering_length(tdf, current, debug, gx0, gx1, y_ref, y_max):
    """今の長さの直線が少ない(梁の一部や通り芯からの寸法など)とき、梁そのものの長さの候補に差し替える。

    ① 今の長さの直線が1本だけで、それより長い候補の直線が8本以上あり、その直線が範囲の端から端までかかり、
    今の長さの直線を含むときは、その候補を全長とする(2026-12-04、K3Ab-2B-01 の 3Ab-2sb70M-2。嵩上げ材の
    寸法 6000 の寸法線が製品の範囲を覆っていて、_spanning_length では差し替わらなかった。ユーザー確認: 8352.8)。
    ② ①で決まらず、今の長さの直線が2本以下のときは、直線が8本以上あり、そのどれかが範囲の端から端までかかる
    候補のうち、直線がいちばん多いものを全長とする(2026-12-07、K3Ab-2B-10 の 3Ab-2sb60M-3・4。通り芯からの
    寸法 8570(直線2本、うち寸法線1本)が選ばれ、連結の合計で 9300 になっていた。梁そのものの 8830 は直線11本。
    ユーザー確認: 8.83・H-588x300x12x20)。
    ②の「端から端までかかる」には、候補の直線が今の長さの直線をすべて含む場合も入れる(2026-12-07、K3Ab-2B-22 の
    3Ab-2sb25-10・11。ボルト穴の位置の寸法 400(寸法線2本)が選ばれていた。製品の表の範囲が梁より広く、梁そのものの
    1470.4・1399.5(直線11本)は範囲の端から端までかからない。ユーザー確認: 1.4704・1.3995、H-250x125x6x9、BJ25/BJ25)。
    また、候補の直線が今の長さの直線の4倍以上あるときも入れる(2026-12-07、K3Ab-3B-21 の 3Ab-3sb25-57・58。通り芯から
    測った 1500(直線2本)が選ばれ、連結の合計で通り芯の間の 2550.2 になっていた。梁そのものの 2314.8 は直線11本)。"""
    if current is None or not debug.get("candidates"):
        return None
    axis_deg = debug.get("main_axis_deg") or 0.0
    cur_lines = _lines_for_length(tdf, current, gx0, gx1, y_ref, y_max, axis_deg)
    if not cur_lines or len(cur_lines) > 2:
        return None

    def spans_range(l):
        return min(l.x1, l.x2) <= gx0 + 1.0 and max(l.x1, l.x2) >= gx1 - 1.0

    ca, sa = math.cos(math.radians(axis_deg)), math.sin(math.radians(axis_deg))

    def span(l):
        a, b = l.x1 * ca + l.y1 * sa, l.x2 * ca + l.y2 * sa
        return min(a, b), max(a, b)

    def covers_current(lines):
        return all(any(span(l)[0] <= span(cl)[0] + 1.0 and span(l)[1] >= span(cl)[1] - 1.0 for l in lines)
                   for cl in cur_lines)

    if len(cur_lines) == 1:
        c_lo, c_hi = span(cur_lines[0])
        for c in sorted(debug["candidates"], key=lambda c: -c[1]):
            if c[1] < 8 or c[0] <= current:
                continue
            lines = _lines_for_length(tdf, c[0], gx0, gx1, y_ref, y_max, axis_deg)
            if len(lines) >= 8 and all(spans_range(l) and span(l)[0] <= c_lo + 1.0 and span(l)[1] >= c_hi - 1.0
                                       for l in lines):
                return c[0]
    best = None
    for c in debug["candidates"]:
        if c[0] == current:
            continue
        lines = _lines_for_length(tdf, c[0], gx0, gx1, y_ref, y_max, axis_deg)
        if len(lines) >= 8 and (any(spans_range(l) for l in lines) or covers_current(lines)
                                or len(lines) >= 4 * len(cur_lines)) \
                and (best is None or len(lines) > best[1]):
            best = (c[0], len(lines))
    return best[0] if best else None


def _shared_beam(tdf, rows, row, joint_caps, y_max):
    """1つの梁の絵に、同じ設計符号の製品の表が横に並ぶとき、並んだ表をまとめた範囲で梁を探す。

    戻り値は (長さ, 判定の記録, (範囲の左, 範囲の右))。見つからなければ None。
    (2026-12-26、26-17 の D1M4B-03 の D1M4SB80-4A と B2M2G-06 の B2M2G9N。表「-4 | -4A」「9N | 12N」の片方は、
    範囲に梁の中点が入らず、部品の位置の寸法 5212.5・通り芯からの寸法 1500 が長さになっていた。
    図面の長さはどちらも隣の表と同じ 9380・1036)。
    まとめた範囲に、一致する直線が8本以上の長さがちょうど1つあり、その両端に継手があるときだけ使う
    (梁の絵が2つあるときは、どちらの梁か決められないので使わない)。"""
    tables = sorted((r for r in rows if abs(r.y - row.y) < 1.0 and r.design_code == row.design_code),
                    key=lambda r: r.x_mark)
    i = next(k for k, r in enumerate(tables) if r is row)
    lo = hi = i
    while lo > 0 and tables[lo].x_mark - tables[lo - 1].x_next <= 1000.0:
        lo -= 1
    while hi < len(tables) - 1 and tables[hi + 1].x_mark - tables[hi].x_next <= 1000.0:
        hi += 1
    if lo == hi:
        return None
    x0, x1 = tables[lo].x_mark, tables[hi].x_next
    _value, debug = _determine_length_counted(tdf, x0, x1, row.y, y_max=y_max)
    strong = [c[0] for c in (debug.get("candidates") or []) if c[1] >= 8]
    # 大梁に剛接合する小梁の継手の長丸は、通り芯の外に描かれる(D1M4B-03 は梁の端から約1200)ので1500まで見る
    if len(strong) != 1 or not _jointed_both_ends(tdf, joint_caps, x0, x1, row.y, y_max, strong[0], reach=1500.0):
        return None
    return strong[0], debug, (x0, x1)


def _angle_pieces(tdf, rows, drawing_number):
    """梁にボルトで付く山形鋼の製品(「BM2L65z-1 | 2台」のマークと台数だけの表)の行を返す。

    設計符号の欄が無く、サイズは近くの引き出し線の上に「L-65x65x6」と書かれている(2026-12-26、26-17 の
    B2M2B-06・D2M2B-09 など。ユーザー確認: 製品の行に入れる)。設計符号はマークの中の「L65z」。
    長さは、引き出し線の先に一番近い直線のうち、寸法の文字に書かれた長さの物。決まらなければ空欄。"""
    texts = [(tdf.resolve_text(r) or "", r) for r in tdf.texts]
    used = {(r.mark or "").strip() for r in rows}
    out = []
    for count, d in texts:
        if not re.match(r"^\s*\d+\s*台\s*$", count):
            continue
        for mark, m in texts:
            hit = re.match(r"^[A-Z0-9]*?[A-Z]\d+(L\d+[a-z]*)-\d+[A-Z]*$", mark.strip())
            if not hit or mark.strip() in used or abs(m.cy - d.cy) > m.h * 0.3 or not 0 < d.cx - m.cx < m.h * 12:
                continue
            sizes = [(s.strip(), r) for s, r in texts if re.match(r"^\s*L-\d+x\d+x[\d.]+\s*$", s)
                     and 0 < m.cy - r.cy < m.h * 6 and abs(r.cx - (m.cx + d.cx) / 2) < m.h * 12]
            if len(sizes) != 1:
                continue
            size, rec = sizes[0]
            length = _leader_member_length(tdf, rec, float(re.match(r"^L-(\d+)", size)[1]))
            used.add(mark.strip())
            out.append({
                "図番": drawing_number, "製品マーク": mark.strip(), "設計符号": hit[1], "サイズ": size,
                "本数": count.strip(), "長さ": None if length is None else length / 1000.0, "重量": None,
                "左継手": None, "右継手": None, "種別": "普通梁", "製品段": None, "長さの確認": None,
            })
    return out


def _leader_member_length(tdf, rec, width):
    """文字 rec の下線から出る引き出し線の先にある部材の長さ(寸法の文字に有る値だけ)。"""
    tips = []
    for u in tdf.lines:
        if abs(u.y1 - u.y2) > 1.0 or not 0 < rec.cy - u.y1 < rec.h * 1.2 or not min(u.x1, u.x2) < rec.cx < max(u.x1, u.x2):
            continue
        for ex_, ey in ((u.x1, u.y1), (u.x2, u.y2)):
            for ln in tdf.lines:
                if ln is u or abs(ln.y1 - ln.y2) <= 1.0:
                    continue
                for a, b in (((ln.x1, ln.y1), (ln.x2, ln.y2)), ((ln.x2, ln.y2), (ln.x1, ln.y1))):
                    if math.hypot(a[0] - ex_, a[1] - ey) <= 1.0:
                        tips.append(b)
    dims = _numeric_texts(tdf)
    found = []
    for tx, ty in tips:
        for ln in tdf.lines:
            if ln.length < width * 3 or not _in_drawing(dims, ln.length):
                continue
            ux, uy = (ln.x2 - ln.x1) / ln.length, (ln.y2 - ln.y1) / ln.length
            along = (tx - ln.x1) * ux + (ty - ln.y1) * uy
            off = abs((tx - ln.x1) * uy - (ty - ln.y1) * ux)
            if 0 <= along <= ln.length and off <= width:
                found.append((off, _drawn_value(dims, ln.length)))
    if not found:
        return None
    near = min(f[0] for f in found)
    values = {v for off, v in found if off <= near + 1.0}
    return values.pop() if len(values) == 1 else None


def _extract_small_beam(tdf: tb.TdfData, filename: str | None = None) -> list[dict]:
    drawing_number = ex.find_drawing_number(tdf, filename)
    rows = _get_rows_small(tdf)
    if not rows:
        return _angle_pieces(tdf, [], drawing_number)

    _sort_rows_small(rows)
    tier_info = _compute_tier_info_small(rows)
    # 製品が1つだけの図面は、左右に範囲を広げて梁を探す。×印で消された製品が横にあるときは、その梁が
    # 範囲に入るので広げない(2026-12-26、26-14 の S5B-10。中止の S3 の 4305 が、残る S4 の長さになっていた。正しくは 3160)
    alone = len(rows) == 1 and not _has_deleted_product(tdf)

    lengths: dict[int, float | None] = {}
    beam_types: dict[int, str | None] = {}
    joints_no_size: dict[int, tuple] = {}
    ends_no_size: dict[int, tuple] = {}  # 3項目パターンの行の長さの基準線の左右の端
    size_missing_debug: dict[int, dict] = {}
    member_ends: dict[int, tuple] = {}
    joint_axes: dict[int, float] = {}  # 斜め梁の角度(継手の長丸の向きの判定用)
    dim_values = _numeric_texts(tdf)
    dim_sums = None  # 寸法の合計(必要になったときだけ求める)
    length_checks: dict[int, str] = {}  # id(row) -> "推測" / "要確認"
    no_tier_limit: set[int] = set()  # 段の上限を外して梁を見つけた行
    # 3項目パターンで、同じ段(1段・2段。1つの立面図)の行が複数あるとき(1つの梁に製品マークが
    # 3つ以上付く図面。2026-11-11、26-17 の B1M2G-01・B1M2G-04・B1M4G-01・B1M4G-02。設計符号が
    # 違う行(4G1・4G2 等)も同じ梁)、行ごとの範囲だと梁の一部しか見えず、別の寸法(2750 等)を拾う。
    # 同じ段の行をまとめた範囲で探した結果の方が、一致する直線が2倍以上、かつ8本以上で支持され、
    # 行ごとの結果の支持が4本以下のときだけ、そちらを使う。
    group_range: dict[int, tuple] = {}
    joint_caps = None  # 継手の長丸の中心(必要になったときだけ求める)
    by_code: dict[str, list] = {}
    for r in rows:
        lab = tier_info.get(id(r), (None, None))[0]
        if r.size_missing and lab:
            by_code.setdefault(lab, []).append(r)
    for members in by_code.values():
        if len(members) >= 2:
            gx0 = min(m.x_mark for m in members)
            gx1 = max(m.x_next for m in members)
            for m in members:
                group_range[id(m)] = (gx0, gx1)
    for row in rows:
        _tier_label, tier_y_max = tier_info.get(id(row), (None, None))
        if row.size_missing:
            # 「マーク|設計符号|本数」3項目パターン専用の行だが、長さ判定
            # 自体は既存4項目パターン向けdetermine_lengthをそのまま流用する
            # (2026-09-16当初はサブ寸法和+直線頻度の専用ロジック
            # `determine_length_no_size`を新設したが、S-1 R1Gシリーズの
            # 検証で、そちらは不要どころか無条件の±5000mm緩和(RELAX_MARGIN)
            # が複数製品の近接する図面で別製品の寸法情報を巻き込む害がある
            # と判明。緩和なしのdetermine_lengthだけでN-1 2G・S-1 R1Gの
            # 大半の長さが正解することを確認済み)。
            widened = None
            length_value, debug = _determine_length_counted(tdf, row.x_mark, row.x_next, row.y, y_max=tier_y_max)
            own_a = max([c[1] for c in (debug.get("candidates") or [])] or [0])
            if alone:
                # 製品が1つだけの図面は、梁が製品の範囲の外まで描かれるので、左右に広げて探す
                # (2026-11-11、26-17 D1M2G-09。範囲内の 1775.1 でなく、全長 9981.1 が正しい)。
                # 広げた結果の方が一致する直線が多いときだけ使う。
                w_value, w_debug = _determine_length_counted(tdf, row.x_mark - ex.RELAX_MARGIN, row.x_next + ex.RELAX_MARGIN,
                                                       row.y, y_max=tier_y_max)
                wide_a = max([c[1] for c in (w_debug.get("candidates") or [])] or [0])
                # 範囲内の結果が直線4本以上で支持され、その直線が製品の範囲の端から端までかかるときは、広げた結果を使わない
                # (2026-11-11、26-17 EMRG-17。範囲内の全長 8580 の直線が範囲にかかり、広げると
                # 梁の両端の部分の 3240 の直線の方が多くなっていた)
                own_spans = length_value is not None and own_a >= 4 and any(
                    min(l.x1, l.x2) <= row.x_mark + 1.0 and max(l.x1, l.x2) >= row.x_next - 1.0
                    for l in _lines_for_length(tdf, length_value, row.x_mark, row.x_next, row.y,
                                               tier_y_max, debug.get("main_axis_deg") or 0.0))
                if w_value is not None and wide_a > own_a and not own_spans:
                    length_value, debug = w_value, w_debug
                    widened = (row.x_mark - ex.RELAX_MARGIN, row.x_next + ex.RELAX_MARGIN)  # 継手・サイズも同じ範囲で探す
            if id(row) in group_range:
                gx0, gx1 = group_range[id(row)]
                g_value, g_debug = _determine_length_counted(tdf, gx0, gx1, row.y, y_max=tier_y_max)
                own = max([c[1] for c in (debug.get("candidates") or [])] or [0])
                grp = max([c[1] for c in (g_debug.get("candidates") or [])] or [0])
                # 一致する直線の数が同じ候補が複数あるとき(26-17 B1M2G-04: 全長 10581.1 と途中の 3930.5)は、
                # 両端の近く(X方向700以内)に継手の長丸がある候補だけを全長とみなす。ちょうど1つのときだけ使う。
                tops = [c for c in (g_debug.get("candidates") or []) if c[1] == grp]
                if len(tops) > 1:
                    if joint_caps is None:
                        joint_caps = _joint_capsule_centers(tdf)
                    ended = []
                    for c in tops:
                        if _jointed_both_ends(tdf, joint_caps, gx0, gx1, row.y, tier_y_max, c[0]):
                            ended.append(c[0])
                    if len(ended) == 1:
                        g_value = ended[0]
                if g_value is not None:
                    # まとめた範囲で見つかった梁が、この行の範囲にかからないときは使わない(別の図の梁)
                    # (2026-11-13、26-17 EMRB-43 の EMRSB24-14。同じ段の左の EMRTH441-6 の梁 10173.1 を使っていた。
                    # ユーザー確認: H-248x124x5x8・0.543・BJ24 / BJ24)
                    g_ep = exm._find_reference_line_endpoints(tdf, gx0, gx1, row.y, tier_y_max, g_value)
                    if g_ep is not None and (max(g_ep[0][0], g_ep[1][0]) < row.x_mark
                                             or min(g_ep[0][0], g_ep[1][0]) > row.x_next):
                        g_value = None
                if g_value is not None and own <= 4 and grp >= 8 and grp >= 2 * max(own, 1) and g_value != length_value:
                    length_value, debug = g_value, g_debug
                else:
                    # 行ごとの結果の長さの直線が、まとめた範囲の端から端までかからず(梁の一部の寸法)、
                    # まとめた範囲では一致する直線が8本以上の別の候補の直線が端から端までかかるときは、
                    # その候補を全長とする(2026-11-11、26-17 EMRG-05A。2段の梁は全長 8580 の両端に
                    # 3240 の部分があり、左右の列の行が 3240 を拾っていた)。
                    alt = _spanning_length(tdf, length_value, g_debug, gx0, gx1, row.y, tier_y_max)
                    if alt is not None:
                        length_value, debug = alt, g_debug
                    else:
                        group_range.pop(id(row))
            if id(row) not in group_range and widened is None and own_a <= 1:
                if joint_caps is None:
                    joint_caps = _joint_capsule_centers(tdf)
                shared = _shared_beam(tdf, rows, row, joint_caps, tier_y_max)
                if shared is not None:
                    length_value, debug, group_range[id(row)] = shared
            if id(row) not in group_range and widened is None:
                # 行の範囲の寸法の文字に全長が無く、一致する直線も1本以下のとき(2026-11-11、26-17
                # D1M4G-05 の D1M4G4H。下の段の梁には全長の寸法の文字が無く、上の段の 10580 だけが
                # 図面にある)、この段の高さの範囲で、向きの合う同じ長さの直線が8本以上ある長さを探す。
                # その長さが図面のどこかに寸法の文字として書かれていて、直線の数が2位の4倍以上のときだけ使う。
                if own_a <= 1:
                    axis_d = debug.get("main_axis_deg") or 0.0
                    cnt_by_len: dict[float, list] = {}
                    for ln in tdf.lines:
                        if ln.y1 <= row.y or ln.y2 <= row.y:
                            continue
                        if tier_y_max is not None and (ln.y1 >= tier_y_max or ln.y2 >= tier_y_max):
                            continue
                        ang = math.degrees(math.atan2(ln.y2 - ln.y1, ln.x2 - ln.x1)) % 180
                        dd = abs(ang - axis_d)
                        if min(dd, 180 - dd) > 5.0 or ln.length < 3000:
                            continue
                        cnt_by_len.setdefault(round(ln.length * 2) / 2, []).append(ln)
                    ranked_l = sorted(cnt_by_len.items(), key=lambda kv: -len(kv[1]))
                    if ranked_l and len(ranked_l[0][1]) >= 8 and _in_drawing(dim_values, ranked_l[0][0]) \
                            and (len(ranked_l) < 2 or len(ranked_l[0][1]) >= 4 * len(ranked_l[1][1])):
                        lv, lns = ranked_l[0]
                        length_value = lv
                        debug = {"main_axis_deg": debug.get("main_axis_deg"), "candidates": [(lv, len(lns), 1, 0)]}
                        group_range[id(row)] = (min(min(l.x1, l.x2) for l in lns), max(max(l.x1, l.x2) for l in lns))
            if id(row) not in group_range and widened is None and length_value is not None:
                # 行の範囲の結果の直線が行の範囲の端から端までかからず(梁の一部の寸法)、一致する直線が
                # 8本以上の別の候補の直線が端から端までかかるときは、その候補を全長とする
                # (2026-11-11、26-17 B1M2B-06 の B1M2SB60-2。梁の一部の 1655 でなく全長 3555)。
                alt = _spanning_length(tdf, length_value, debug, row.x_mark, row.x_next, row.y, tier_y_max)
                if alt is None:
                    alt = _covering_length(tdf, length_value, debug, row.x_mark, row.x_next, row.y, tier_y_max)
                if alt is None:
                    alt = _splice_gap_length(tdf, length_value, debug, row.x_mark, row.x_next, row.y, tier_y_max)
                if alt is not None:
                    length_value = alt
            if widened is not None and id(row) not in group_range:
                group_range[id(row)] = widened
            lengths[id(row)] = length_value
            size_missing_debug[id(row)] = debug
            continue
        if alone:
            x_min = row.x_mark - ex.RELAX_MARGIN
            x_max = row.x_next + ex.RELAX_MARGIN
        else:
            x_min = row.x_mark
            x_max = row.x_next
        length_value, debug = ex.determine_length(tdf, x_min, x_max, row.y, y_max=tier_y_max)
        found = _flange_member(tdf, x_min, x_max, row.y, tier_y_max, _flange_thickness(row.size),
                               depth=_beam_depth(row.size), with_others=True)
        member, others = found if found is not None else (None, [])
        if member is None:
            # フランジの2本の線のうち1本だけが短く描かれていて梁が見つからないとき(2026-12-26、26-16 の
            # EA2-PHB-13 の EA21-PHb1z-24・26。上フランジの外側の線だけ 1796.8 で、ほかの3本と寸法は 1821.9。
            # 左右の隣の梁を使い、24 の長さと、隣の 25・27 の継手が間違っていた)。寸法の文字に合うときだけ使う
            short = _flange_member(tdf, x_min, x_max, row.y, tier_y_max, _flange_thickness(row.size),
                                   depth=_beam_depth(row.size), with_others=True, short_line=True)
            if short is not None and _drawn_value(dim_values, short[0][0]) is not None:
                member, others = short
        if member is None and not alone:
            # 製品の範囲に梁の中点が無いとき、右の範囲を次の製品マークまで(同じ段に
            # 無ければ範囲の幅1つ分)広げて探す。寸法の文字に合う長さが見つかった
            # ときだけ使う(2026-11-09、26-12 の 2B-03 の 2Sb70M-5。左の 2Sb70M-5A と
            # 1本につながって描かれ、梁の中点がこの製品の範囲の右端より少し右にある。
            # 図面の長さは 8490.1 で、全体の 12673.9 になっていた)。
            nxt = [r.x_mark for r in rows if r is not row and abs(r.y - row.y) < 1 and r.x_mark > row.x_mark]
            x_ext = min(nxt) if nxt else x_max + (x_max - x_min)
            wide = _flange_member(tdf, x_min, x_ext, row.y, tier_y_max, _flange_thickness(row.size),
                                  depth=_beam_depth(row.size), with_others=True)
            if wide is not None and _drawn_value(dim_values, wide[0][0]) is not None:
                member, others = wide
        if member is None and not alone:
            # 同じ梁に製品の表が2つ以上並び、梁の中点が左の表の範囲(右へ広げた範囲)に入るとき、
            # 右の表の行は左へ広げて探す。寸法の文字に合う長さが見つかったときだけ使う
            # (2026-11-11、26-16 の WA2-PHB-06 の -14〜-21。梁の中点が -5〜-13 の表の右端と
            # -14〜-21 の表の左端の間にあり、長さが空になっていた。正解は 10264.5)
            prv = [r.x_mark for r in rows if r is not row and abs(r.y - row.y) < 1000 and r.x_mark < row.x_mark - 1.0]
            x_left = max(prv) if prv else x_min - (x_max - x_min)
            left = _flange_member(tdf, x_left, x_max, row.y, tier_y_max, _flange_thickness(row.size),
                                  depth=_beam_depth(row.size), with_others=True)
            if left is not None and _drawn_value(dim_values, left[0][0]) is not None:
                member, others = left
        if member is None and tier_y_max is not None:
            # 上の段の行の高さで探す範囲を切ると梁が入らないとき、上限を外して探す。
            # 長さが寸法の文字にあり、梁とこの行の間(梁の中点の真下)に別の製品の行が
            # 無いときだけ使う(2026-11-09、26-16 の EB2-1B-07 の EB22-1TB788-1。右の列の
            # -2 の行が上の段とみなされ、梁 8345 の手前で範囲が切られていた。ITM.xlsx の照合で判明)
            up = _flange_member(tdf, x_min, x_max, row.y, None, _flange_thickness(row.size),
                                depth=_beam_depth(row.size), with_others=True)
            if up is not None and _drawn_value(dim_values, up[0][0]) is not None:
                (_a, (p1, p2), _b) = up[0]
                mx, my = (p1[0] + p2[0]) / 2.0, max(p1[1], p2[1])
                between = [r for r in rows if r is not row and r.x_mark <= mx <= r.x_next
                           and row.y < r.y < my]
                if not between:
                    member, others = up
                    no_tier_limit.add(id(row))  # 継手も上限を外して探す
        if member is None and re.match(r"^L-", row.size or ""):
            # 山形鋼(L-)は脚の背の1本線を2組目のフランジの代わりにして探す。
            # 長さが寸法の文字にあるときだけ使う(2026-11-10、26-16 の WB3-EVM1B-03)
            ang = _flange_member(tdf, x_min, x_max, row.y, tier_y_max, _flange_thickness(row.size),
                                 depth=_beam_depth(row.size), with_others=True, angle_leg=True)
            if ang is not None and _drawn_value(dim_values, ang[0][0]) is not None:
                member, others = ang
        bent =(_bent_partner(member, others, tdf, _beam_depth(row.size))
                if member is not None else None)
        if member is not None and bent is None:
            bent, more = _bent_partner_outside(tdf, member, row, rows, tier_y_max,
                                               _flange_thickness(row.size), _beam_depth(row.size))
            if bent is not None:
                others = more
        # 図面に寸法として書かれていない数値は長さにしない(ユーザー指示。フランジの
        # 形から求めた値が寸法の文字に無ければ、従来の寸法から選ぶ方式の値を使う)
        axis = debug.get("main_axis_deg")
        drawn = _drawn_value(dim_values, member[0]) if member is not None and bent is None else None
        if bent is not None:
            # 腰折れ梁(2026-11-06、ユーザー指示): 全長の寸法が書かれていればその値。
            # 無ければ「長さの記載漏れ」として、左右の梁の長さ(寸法の文字があればその値)と
            # 間の隙間(ダイアフラム)の合計を暫定の長さにし、「推測」の印を付けて
            # 取り込み後のダイアログとセルの色で知らせる。継手は左右の外側の端で探し、
            # 長丸の向きは左右どちらの梁の向きでもよい。
            gap, partner, far_m, far_p, bridge = bent
            total = _bent_length(tdf, member, partner, [member] + others, dim_values,
                                 _flange_thickness(row.size), bridge)
            # 全長の寸法は、この梁の左右の端の間に書かれたものだけ(隣の製品の 5880.7 を、足し算で
            # 5880.6 になる梁の全長の寸法としない。2026-12-26、26-16 の EA1-RB-02)
            lo_x, hi_x = sorted((far_m[0], far_p[0]))
            whole = _drawn_value(_dim_values_between(tdf, lo_x, hi_x), total)
            if whole is not None:
                length_value = whole
            else:
                length_value = total
                length_checks[id(row)] = "推測"
            member_ends[id(row)] = tuple(sorted((far_m, far_p)))
            axis = member[2]
            joint_axes[id(row)] = [member[2] % 180.0, partner[2] % 180.0]
            lengths[id(row)] = length_value
            beam_types[id(row)] = classify_beam_type(axis)
            continue
        if member is not None and drawn is None:
            # フランジの長さに合う寸法が無ければ、ウェブの端まで伸ばした長さで探す
            web = _web_member(tdf, member, _flange_thickness(row.size), _beam_depth(row.size))
            if web is not None and web[0] != member[0]:
                drawn = _drawn_value(dim_values, web[0])
                if drawn is not None:
                    member = web
        if member is not None and drawn is None:
            # まだ合わなければ、梁の端に付くエンドプレートの厚さを足した長さで探す
            ep = _end_plate_member(tdf, member, _beam_depth(row.size), dim_values)
            if ep is not None:
                member, drawn = ep
        if member is not None and drawn is None:
            # 傾いた梁の度切りで上下のフランジの長さが違うときは、長いほうの寸法
            drawn = _skew_cut_value(tdf, member, _flange_thickness(row.size))
        if drawn is not None:
            _member_length, member_ends[id(row)], axis = member
            length_value = drawn
            plate_t = _base_plate_thickness(tdf, member, _flange_width(row.size), dim_values)
            if plate_t is not None:
                # 全長は図面に書かれていない(寸法の合計)ので「推測」の印を付け、
                # 取り込み後のダイアログとセルの色で知らせる(ユーザー指示)
                length_value = drawn + plate_t
                length_checks[id(row)] = "推測"
        elif member is not None:
            # 梁の線の長さに合う寸法の文字が図面に無い(寸法線の不足等)。同じ寸法線の
            # 上の隣り合う寸法の合計が梁の長さに合えば、その合計を長さとし「推測」の
            # 印を付ける。合わなければ従来の寸法から選ぶ方式の値のまま「要確認」の
            # 印を付ける(2026-11-04、ユーザー指示。取り込み後に画面で知らせる)。
            # ただし従来の方式の値が図面の寸法の文字で、梁の線との差が板厚以内なら、
            # 端の切り方の違い等とみなしてその値を残す(26-16 の EA1-RB-02 等の
            # RTB587A。上フランジの寸法 5382.3 が書かれ、梁の線は 5390.5 で、隙間の
            # 寸法との合計 8.2+5382.3 が梁の線に一致してしまう)。
            tf = _flange_thickness(row.size)
            est = None
            if not (length_value is not None and tf and _in_drawing(dim_values, length_value)
                    and abs(length_value - member[0]) <= tf + 1e-9):
                if dim_sums is None:
                    dim_sums = _dim_sums(tdf)
                for cand in _member_length_options(tdf, member, tf, _beam_depth(row.size)):
                    near = [s for s in dim_sums if abs(s - cand) <= MEMBER_DIM_TOL + 1e-9]
                    if near:
                        est = min(near, key=lambda s: abs(s - cand))
                        break
            loose = None
            if est is None:
                # 「要確認」になる行だけ: 梁の線の長さとの差が0.5以内の寸法の文字があれば、
                # 寸法の値を長さにする(寸法は整数で書かれ、梁の線が端数を持つ図面がある。
                # 26-16 の EB3-1G-15 の 1G-X11Y1: 梁の線 2410.5、寸法 2410。ITM.xlsx の照合で判明)
                near = [v for v in dim_values if abs(v - member[0]) <= MEMBER_DIM_LOOSE_TOL + 1e-9]
                if near:
                    loose = min(near, key=lambda v: abs(v - member[0]))
            if est is not None:
                length_value = est
                length_checks[id(row)] = "推測"
            elif loose is not None:
                length_value = loose
                _member_length, member_ends[id(row)], axis = member
            elif not (_is_tapered(row.size)
                      and _covers_member(tdf, member, length_value, x_min, x_max, row.y, tier_y_max)):
                length_checks[id(row)] = "要確認"
        lengths[id(row)] = length_value
        # 梁の向きは、フランジから求めたときはフランジの線の向きで判定する。寸法線は
        # 斜めの部材でも水平・垂直に引かれることがある(2026-10-29、N2B-36〜39の
        # 間柱2V11。部材は約25〜30°だが寸法線は垂直で、普通梁と判定されていた)
        beam_types[id(row)] = classify_beam_type(axis if length_value is not None else None)
        if beam_types[id(row)] == "斜め梁":
            joint_axes[id(row)] = axis % 180.0

    # 3項目パターンの行同士で同じY(行)を共有するもの(1枚の図面に2製品の
    # 寸法チェーンが連結して描かれているケース)は、隣接製品の確定した長さと
    # 直線が実際に連結しているかで長さ候補を絞り込む(S-1 R1G-07〜10対応。
    # 詳細はtdf_master_extractor._connected_length_candidateのコメント参照)。
    size_missing_rows = [r for r in rows if r.size_missing]
    by_row_y: dict[float, list] = {}
    for r in size_missing_rows:
        by_row_y.setdefault(round(r.y, 1), []).append(r)
    for members in by_row_y.values():
        if len(members) < 2:
            continue
        for row in members:
            candidates = size_missing_debug.get(id(row), {}).get("candidates")
            if not candidates:
                continue
            # 既存のdetermine_length自体が高信頼(一致直線数が多い、または
            # primary_cnt>0)で選んでいる値は、連結判定で上書きしない(僅差の
            # 場合のみ連結判定を試みる安全弁。masamizsumi-dotcom/
            # tdf-master-extractの同種の変更に合わせたもの)。
            ranked = sorted(candidates, key=lambda c: (-c[3], -c[1], -c[2]))
            top_a, top_primary = ranked[0][1], ranked[0][3]
            if top_primary > 0 or top_a > ex._AMBIGUOUS_MATCH_MAX:
                continue
            for other in members:
                if other is row:
                    continue
                sibling_length = lengths.get(id(other))
                if sibling_length is None:
                    continue
                connected = ex._connected_length_candidate(tdf, candidates, sibling_length)
                if connected is not None and connected != lengths.get(id(row)):
                    lengths[id(row)] = connected
                    break

    # 候補値のうち、端点連結した直線チェーンの合計として最も多くの系統
    # (重複して描かれた控え線群)で裏付けられるものを優先する(S-1 R1G-14〜16
    # 対応。詳細はtdf_master_extractor._chain_sum_candidateのコメント参照)。
    #
    # 上記の隣接製品連結判定と違い、こちらは「一致直線数(a)が僅差の場合の
    # み」という事前ゲートを設けていない(S-1 R1G-13の`R1GX2Y2`で、誤った
    # 答えの一致直線数[5本]が正しく動作している`N-1 2G-05`[こちらも一致
    # 直線数5本]と見分けがつかず、このゲートが正しい連結チェーン判定[系統数
    # 8]の実行を妨げていたため撤廃。代わりに`_chain_sum_candidate`側の
    # 採用基準[系統数]自体を引き上げて安全弁とした。
    # masamizsumi-dotcom/tdf-master-extractの同種の変更に合わせたもの)。
    for row in size_missing_rows:
        candidates = size_missing_debug.get(id(row), {}).get("candidates")
        if not candidates:
            continue
        _tier_label, tier_y_max = tier_info.get(id(row), (None, None))
        chain_val = ex._chain_sum_candidate(tdf, row, candidates, tier_y_max)
        if chain_val is not None and chain_val != lengths.get(id(row)):
            # 今の長さが一致する直線6本以上で支持され、連結の合計で選ばれた値の支持が3本以下のときは
            # 上書きしない(2026-11-11、26-17 D1M2G-01・D1M2G-08。図面の枠の寸法 11000・13000 に上書きされていた)
            def _support(v):
                return max([c[1] for c in candidates if v is not None and abs(c[0] - v) < 1e-6] or [0])
            if not (_support(lengths.get(id(row))) >= 6 and _support(chain_val) <= 3):
                lengths[id(row)] = chain_val

    for row in size_missing_rows:
        _tier_label, tier_y_max = tier_info.get(id(row), (None, None))
        if joint_caps is None:
            joint_caps = _joint_capsule_centers(tdf)
        # 今の長さを見つけた範囲だけで探す。使わなかった「行をまとめた範囲」まで広げない(同じ段に左右に並ぶ
        # 別の製品の梁が入り、片端に継手の無い製品がその長さになる。2026-12-25、26-17 D1ML-02・B1M2B-003 など8行)
        rng = group_range.get(id(row), (row.x_mark, row.x_next))
        jointed = _jointed_length(tdf, lengths[id(row)], joint_caps, *rng, row.y, tier_y_max)
        if jointed is not None:
            lengths[id(row)] = jointed
        length_value = lengths[id(row)]
        debug = size_missing_debug.get(id(row), {})
        beam_types[id(row)] = classify_beam_type(
            _length_line_axis(tdf, length_value, debug, *group_range.get(id(row), (row.x_mark, row.x_next)),
                              row.y, tier_y_max) if length_value is not None else None
        )
        endpoints = (
            exm._find_reference_line_endpoints(
                tdf, *group_range.get(id(row), (row.x_mark, row.x_next)), row.y, tier_y_max, length_value,
            ) if length_value is not None else None
        )
        left, right, left_jobj, right_jobj = ex.determine_joints_no_size(
            tdf, row.y, endpoints, y_max=tier_y_max
        ) if length_value is not None else (None, None, None, None)
        if (length_value is not None and endpoints is not None and (left is None or right is None)
                and ex.determine_size_no_size(tdf, endpoints, left_jobj, right_jobj) is None):
            # 片側の継手が取れず、サイズも取れないとき、同じ長さの直線が別の高さにも描かれていれば(上の図と下の図など)、
            # その高さで探し直す。左右の継手とサイズが取れたときだけ使う(2026-11-11、26-17 B2M2B-08 の
            # B2M2HB100z-1・3。基準線を下の図で拾い、その近くの別の継手 tJ1z だけが右に取れて、
            # 上の図の本物の継手 HBJ100z と サイズを読めなかった)。
            gx0, gx1 = group_range.get(id(row), (row.x_mark, row.x_next))
            ref_y0 = (endpoints[0][1] + endpoints[1][1]) / 2.0
            levels = []
            for ln in tdf.lines:
                if abs(ln.length - length_value) >= 0.5 or abs(ln.y1 - ln.y2) > 1.0:
                    continue
                y = (ln.y1 + ln.y2) / 2.0
                if y <= row.y or (tier_y_max is not None and y >= tier_y_max) or abs(y - ref_y0) <= 600:
                    continue
                if not any(abs(y - v) <= 300 for v in levels):
                    levels.append(y)
            for lvl in sorted(levels, key=lambda v: abs(v - ref_y0)):
                alt_ep = ((endpoints[0][0], lvl), (endpoints[1][0], lvl))
                al, ar, alj, arj = ex.determine_joints_no_size(tdf, row.y, alt_ep, y_max=tier_y_max)
                if al is not None and ar is not None and                         ex.determine_size_no_size(tdf, alt_ep, alj, arj) is not None:
                    left, right, left_jobj, right_jobj, endpoints = al, ar, alj, arj, alt_ep
                    break
        joints_no_size[id(row)] = (left, right)
        if endpoints is not None:
            ends_no_size[id(row)] = endpoints
        if length_value is not None:
            row.size = ex.determine_size_no_size(tdf, endpoints, left_jobj, right_jobj)
            if row.size and endpoints is not None and (left is not None or right is not None):
                # サイズが決まったら、すぐ下に別のサイズが書かれた長丸(取り付く別の部材の継手)を除いて
                # 継手を選び直す(2026-11-13、26-17 B2M4B-05 の B2M4TH489-5 の SSJ3)
                joints_no_size[id(row)] = ex.determine_joints_no_size(
                    tdf, row.y, endpoints, y_max=tier_y_max, row_size=row.size)[:2]

    # 2つの製品の端が同じ位置で接する継ぎ目(1本の梁を継手でつないだもの)は、片方だけ継手が取れたとき、
    # もう片方の端にも同じ継手を使う(2026-12-07、K3Ab-2B-26 の 3Ab-2sb40M-2。継ぎ目の継手 BG40M の長丸が
    # -2 の端から約540内側に描かれていて、-1 の右継手にだけ選ばれていた。ユーザー確認: -2 の左継手は BG40M・右継手は無し)
    for ra in size_missing_rows:
        for rb in size_missing_rows:
            if ra is rb or id(ra) not in ends_no_size or id(rb) not in ends_no_size:
                continue
            a_r = max(ends_no_size[id(ra)], key=lambda p: p[0])
            b_l = min(ends_no_size[id(rb)], key=lambda p: p[0])
            # 継ぎ目のすき間(2B-26 は10)を見込んで20以内
            if math.hypot(a_r[0] - b_l[0], a_r[1] - b_l[1]) > 20.0:
                continue
            al, ar = joints_no_size.get(id(ra), (None, None))
            bl, br = joints_no_size.get(id(rb), (None, None))
            if ar is not None and bl is None:
                joints_no_size[id(rb)] = (ar, br)
            elif ar is None and bl is not None:
                joints_no_size[id(ra)] = (al, bl)

    # 3項目パターンの行はassign_joints_batch(既存の4項目パターン専用の
    # グルーピングロジック)には一切渡さない。
    member_depths = {id(r): _beam_depth(r.size) for r in rows
                     if id(r) in member_ends and _beam_depth(r.size)}
    joint_tier = dict(tier_info)
    for rid in no_tier_limit:
        joint_tier[rid] = (joint_tier[rid][0], None)
    joints = exm.assign_joints_batch(
        tdf, [r for r in rows if not r.size_missing], joint_tier, lengths, member_ends, joint_axes,
        member_depths,
    )
    joints.update(joints_no_size)

    out = []
    for row in rows:
        tier_label, _y_max = tier_info.get(id(row), (None, None))
        length_value = lengths[id(row)]
        check = length_checks.get(id(row))
        if check != "推測" and not _in_drawing(dim_values, length_value):
            length_value = None  # 寸法の文字に無い数値は出さない(空欄にする)
        left, right = joints.get(id(row), (None, None))
        if length_value is None:
            left = right = None
        # 記録はm単位(内部の判定ロジックはmm前提のまま、出力直前だけ変換)。
        # masamizsumi-dotcom/tdf-master-extract の同種の変更に合わせたもの。
        length_value_m = None if length_value is None else length_value / 1000.0
        out.append({
            "図番": drawing_number, "製品マーク": row.mark, "設計符号": row.design_code,
            "サイズ": row.size.strip() if row.size else row.size, "本数": row.count.strip() if row.count else row.count, "長さ": length_value_m, "重量": row.weight,
            "左継手": left, "右継手": right, "種別": beam_types[id(row)], "製品段": tier_label,
            "長さの確認": check,
        })
    return out + _angle_pieces(tdf, rows, drawing_number)


# ---------------------------------------------------------------------------
# JS側から呼び出すエントリポイント
# ---------------------------------------------------------------------------

def extract_file(path: str, filename: str | None = None) -> list[dict]:
    """1つの.tdfファイルを解析して製品情報のリスト(dict)を返す。

    filename は元のファイル名(ブラウザでは /input.tdf に書き込むため別に渡す)。
    省略時は path のファイル名を使う。"""
    tdf = tb.load(path)
    return tb.add_mark_doubts(tdf, _extract_small_beam(tdf, filename or path))
