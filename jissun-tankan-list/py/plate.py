# (jissun-tankan-list: ローカルの Python 版 plate.py と同じ。write_svg が SVG を文字でも返すようにしただけ)
# 大組図TDFの断面から、指定した板マークのダイアフラム平面の外形を取り、線画(SVG)にする
#  関数として使う: measure(t, mark, colsize) → 結果(外形・中心・寸法)、 write_svg(結果, 出力パス)
#  コマンドとして使う: python plate.py <toolsフォルダ> <tdf> <板マーク> <柱の外寸mm> <出力.svg>
import sys, os, math, struct
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))   # tdf_binary.py は同じフォルダ
import tdf_binary as tb

SNAP = 1.0      # 線の端と端を「つながっている」とみなす距離(mm)
R = 620         # 板の中心から外形を探す範囲(mm)。520 だと 1060 角の板(26-16 □-1000 の ND17H)の外周が範囲外で、柱の線(1000)を測っていた


def arc_angles(t, a):
    """円弧の開始角・終了角(解析モジュールは開始角だけ返すため、生データから読む)"""
    off = a.offset + 48
    try:
        if struct.unpack_from("<i", t.raw, off)[0] == tb._SIZE_ARC_ANGLE:
            return struct.unpack_from("<2d", t.raw, off + 16)
    except struct.error:
        pass
    return None


class _Chord:  # 角の丸み(円弧)も外周の一部としてつなぐ(両端を結ぶ線として扱う)
    __slots__ = ("x1", "y1", "x2", "y2", "length")
    def __init__(s, x1, y1, x2, y2):
        s.x1, s.y1, s.x2, s.y2 = x1, y1, x2, y2; s.length = math.hypot(x2 - x1, y2 - y1)


def _centers(t, mark, lab):
    """板の中心の候補(近い順に最大20)"""
    tries = []
    for lb in lab:   # ①板マークの左上にある中央の大穴
        lx, ly = lb.x, lb.y
        big = [a for a in t.arcs if 140 <= a.r <= 185 and ly < a.cy < ly + 1800 and lx - 1800 < a.cx < lx + 400]
        tries += sorted(big, key=lambda a: math.hypot(a.cx - lx, a.cy - ly))[:6]
    for lb in lab:   # 予備: ②板マークの周り2500以内の大穴 ③中央に穴の無い板は四隅の穴4つの中心
        lx, ly = lb.x, lb.y
        big = [a for a in t.arcs if 140 <= a.r <= 185 and abs(a.cy - ly) < 2500 and abs(a.cx - lx) < 2500]
        tries += sorted(big, key=lambda a: math.hypot(a.cx - lx, a.cy - ly))[:6]
        sm = [a for a in t.arcs if 15 <= a.r <= 130 and abs(a.cy - ly) < 2500 and abs(a.cx - lx) < 2500]
        for a in sm:
            for b in sm:
                if abs(b.r - a.r) < 0.5 and 150 < b.cx - a.cx < 800 and 150 < b.cy - a.cy < 800 and abs((b.cx - a.cx) - (b.cy - a.cy)) < 1:   # 間隔150〜(26-14 □-450 は226)
                    if _corner(sm, a.cx, b.cy, a.r) and _corner(sm, b.cx, a.cy, a.r):
                        tries.append(type("C", (), dict(cx=(a.cx + b.cx) / 2, cy=(a.cy + b.cy) / 2))())
    return sorted(tries, key=lambda a: min(math.hypot(a.cx - lb.x, a.cy - lb.y) for lb in lab))[:20] if tries else tries


def _corner(sm, x, y, r):
    return any(abs(c.cx - x) < 1 and abs(c.cy - y) < 1 and abs(c.r - r) < 0.5 for c in sm)


def _outline(t, mark, cx, cy, want=None):
    """中心から右へ伸ばした線が当たる辺から、角ごとに一番左に曲がる線を選んで外周をたどる。
    want(手配書の縦横): いつもの選び方の輪が手配書の大きさと合わず、この板の線でたどれた別の輪が手配書の大きさ(±1)なら、そちらを使う
    (26-14 N棟2節 N2C-17 の F断面 ADF1A: 正方形の辺の線と、手配書と同じ 760x841 の形の違う板の外形の線の両方が描かれている。2026-12-08)"""
    inbox = lambda x, y: abs(x - cx) <= R and abs(y - cy) <= R
    cand = [l for l in t.lines if inbox(l.x1, l.y1) and inbox(l.x2, l.y2) and l.length > 1]
    oudy = mark.startswith("OUDY")
    for a_ in t.arcs:
        ang = arc_angles(t, a_)
        if ang and 5 < a_.r < (40 if oudy else 120) and inbox(a_.cx, a_.cy):  # 内ダイアは切欠きの小さな丸みだけ
            p1 = (a_.cx + a_.r * math.cos(ang[0]), a_.cy + a_.r * math.sin(ang[0])); p2 = (a_.cx + a_.r * math.cos(ang[1]), a_.cy + a_.r * math.sin(ang[1]))
            if math.hypot(p1[0] - p2[0], p1[1] - p2[1]) > 1: cand.append(_Chord(*p1, *p2))
    # 外周に使える線(矢印の短い線・中心を通る対角線/中心線は除く)と、端点の索引(1mm升目)
    usable = []
    for i, m in enumerate(cand):
        if m.length < 5 and not isinstance(m, _Chord): continue   # 矢印の短い線は除く(15→5: 26-14 ADF4 の外周に 7.6 の線がある)
        if m.length > 300 and abs((m.x2 - m.x1) * (cy - m.y1) - (m.y2 - m.y1) * (cx - m.x1)) / m.length < 30: continue   # 中心の近くを通る対角線(26-14 □-450 の形の違う板は中心から16ずれる)
        usable.append(i)
    grid = {}
    for i in usable:
        m = cand[i]
        for k, (px, py, qx, qy) in enumerate(((m.x1, m.y1, m.x2, m.y2), (m.x2, m.y2, m.x1, m.y1))):
            grid.setdefault((math.floor(px), math.floor(py)), []).append((i, k, (px, py), (qx, qy)))

    def nexts(v):   # 点 v から出る線(元の並び順を保つ: 同点のときの選び方を変えないため)
        fx, fy = math.floor(v[0]), math.floor(v[1])
        found = [e for i in (-1, 0, 1) for j in (-1, 0, 1) for e in grid.get((fx + i, fy + j), ())]
        return sorted(found, key=lambda e: (e[0], e[1]))

    hits = []
    for l in cand:
        if abs(l.y2 - l.y1) < 1e-6 or not (min(l.y1, l.y2) <= cy <= max(l.y1, l.y2)):
            continue
        xh = l.x1 + (cy - l.y1) * (l.x2 - l.x1) / (l.y2 - l.y1)
        if xh > cx + 200:
            hits.append((xh, l))
    loops = []
    for xh, l in sorted(hits, key=lambda h: h[0] if oudy else -h[0]):  # 外側の線から順に(内ダイアは内側から)
        for sgn in (1, -1):                                             # 左回り優先・右回り優先の両方
            a, b = ((l.x1, l.y1), (l.x2, l.y2)) if l.y2 > l.y1 else ((l.x2, l.y2), (l.x1, l.y1))
            pth = [a, b]; ok = False
            for _ in range(60):
                u, v = pth[-2], pth[-1]
                din = math.atan2(v[1] - u[1], v[0] - u[0])
                nxt = None
                for i, k, p, q in nexts(v):
                    if math.hypot(p[0] - v[0], p[1] - v[1]) < SNAP and math.hypot(q[0] - u[0], q[1] - u[1]) > SNAP:
                        turn = sgn * ((math.atan2(q[1] - v[1], q[0] - v[0]) - din + math.pi) % (2 * math.pi) - math.pi)
                        if abs(turn) > math.radians(160): continue  # ほぼ引き返す線(Uターン)は外周ではない
                        # 同じ向きの線が重なっているとき(26-14 ADF5: 外周の辺に孔の印の短い線が重なる)は長い方
                        d_ = math.hypot(q[0] - v[0], q[1] - v[1])
                        if nxt is None or turn > nxt[0] + 1e-6 or (abs(turn - nxt[0]) <= 1e-6 and d_ > nxt[2]):
                            nxt = (turn, q, d_)
                if nxt is None:
                    break
                q = nxt[1]
                if math.hypot(q[0] - pth[0][0], q[1] - pth[0][1]) < SNAP:
                    ok = True; break
                pth.append(q)
            if ok and len(pth) >= 4:
                xs_ = [p[0] for p in pth]; ys_ = [p[1] for p in pth]
                if min(xs_) < cx < max(xs_) and min(ys_) < cy < max(ys_) and 400 < max(xs_) - min(xs_) < 1240 and 400 < max(ys_) - min(ys_) < 1240:
                    area = abs(sum(pth[i][0] * pth[i - 1][1] - pth[i - 1][0] * pth[i][1] for i in range(len(pth)))) / 2
                    if area > 0.6 * (max(xs_) - min(xs_)) * (max(ys_) - min(ys_)):  # 行き来しただけの輪は外形ではない
                        loops.append((0 if sgn == 1 else 1, len(loops), pth))
    if not loops:
        raise ValueError("板の外形がたどれません")
    path = min(loops)[2]   # 左回りでたどれた輪を優先、無ければ右回り
    if want:
        bb = lambda pth: sorted([max(p[0] for p in pth) - min(p[0] for p in pth), max(p[1] for p in pth) - min(p[1] for p in pth)])
        fit = lambda pth: abs(bb(pth)[0] - min(want)) <= 1 and abs(bb(pth)[1] - max(want)) <= 1
        if not fit(path):
            # 分かれ道ではどの線も試し(外側へ曲がる線から)、手配書の大きさ(±1)をはみ出した道はやめる。
            #   手配書の大きさで閉じる外形がこの板の線にあるときだけ見つかる(無理に手配書に合わせない)
            def dfs(pth, budget):
                if budget[0] <= 0 or len(pth) > 60:
                    return None
                budget[0] -= 1
                d = bb(pth)
                if d[0] > min(want) + 1 or d[1] > max(want) + 1:
                    return None
                u, v = pth[-2], pth[-1]
                din = math.atan2(v[1] - u[1], v[0] - u[0])
                opts = []
                for i, k, p_, q in nexts(v):
                    if math.hypot(p_[0] - v[0], p_[1] - v[1]) < SNAP and math.hypot(q[0] - u[0], q[1] - u[1]) > SNAP:
                        turn = (math.atan2(q[1] - v[1], q[0] - v[0]) - din + math.pi) % (2 * math.pi) - math.pi
                        if abs(turn) <= math.radians(160) and not any(math.hypot(q[0] - w[0], q[1] - w[1]) < SNAP for w in pth[1:]):
                            opts.append((turn, q))
                for turn, q in sorted(opts, key=lambda o: o[0]):
                    if math.hypot(q[0] - pth[0][0], q[1] - pth[0][1]) < SNAP:
                        if len(pth) >= 4 and fit(pth) and min(p[0] for p in pth) < cx < max(p[0] for p in pth) and min(p[1] for p in pth) < cy < max(p[1] for p in pth):
                            return pth
                        continue
                    r_ = dfs(pth + [q], budget)
                    if r_:
                        return r_
                return None
            for xh, l in sorted(hits, key=lambda h: -h[0]):
                a, b = ((l.x1, l.y1), (l.x2, l.y2)) if l.y2 > l.y1 else ((l.x2, l.y2), (l.x1, l.y1))
                found = dfs([a, b], [3000])
                if found:
                    _outline.alt = [round(v, 1) for v in bb(path)]   # いつもの選び方の輪の大きさ(案内に出す)
                    _outline.old = path                                 # その輪(直し漏れの線。絵には描かない)
                    path = found
                    break
    out = []                # 一直線上の頂点をまとめる
    for i, p in enumerate(path):
        o_, n_ = path[i - 1], path[(i + 1) % len(path)]
        if abs((p[0] - o_[0]) * (n_[1] - p[1]) - (p[1] - o_[1]) * (n_[0] - p[0])) > 1e-3 * math.hypot(p[0] - o_[0], p[1] - o_[1]) * math.hypot(n_[0] - p[0], n_[1] - p[1]):
            out.append(p)
    return out, cand


def _onedge(H, x, y, tol=1.0):
    """外形の辺の上か"""
    n = len(H)
    for i in range(n):
        ax, ay = H[i]; bx, by = H[(i + 1) % n]
        L2 = (bx - ax) ** 2 + (by - ay) ** 2 or 1
        u = max(0, min(1, ((x - ax) * (bx - ax) + (y - ay) * (by - ay)) / L2))
        if math.hypot(ax + u * (bx - ax) - x, ay + u * (by - ay) - y) <= tol: return True
    return False


def _inside(H, x, y, tol=1.0):
    """外形の内側か(境界上も含む)。外形がへこんでいても正しく判定する(切欠きのある内ダイア等)"""
    n = len(H)
    if _onedge(H, x, y, tol): return True
    c = False            # 内側(交差数)
    for i in range(n):
        ax, ay = H[i]; bx, by = H[i - 1]
        if (ay > y) != (by > y) and x < (bx - ax) * (y - ay) / (by - ay) + ax: c = not c
    return c


def measure(t, mark, colsize, want=None):
    """板の外形を測る。戻り値 dict(H=外形の頂点, cx, cy, dim=[短辺,長辺], ...) / 測れないときは None。
    want: 手配書の縦横(_outline)。手配書の大きさの輪を選んだときは戻り値の alt にいつもの選び方の輪の大きさ"""
    # 板マークの位置は文字の箱の中央(2026-12-22 から。以前は記録の座標 = 文字の基準の位置)
    lab = [type("P", (), dict(x=r.cx, y=r.cy))() for r in t.texts if t.resolve_text(r) in (mark, "<" + mark + ">")]   # 「<ADF1>」(26-14 心斎橋。山かっこで囲んで書く)
    if not lab:   # 印の付いた文字の板マーク(26-16 WA2 の M900-50H 等。tdf_binary.flagged_texts)
        lab = [type("P", (), dict(x=a.cx, y=a.cy))() for a in getattr(t, "flagged_texts", []) if a[0] == mark]
    if not lab:
        return None
    for cen in _centers(t, mark, lab):
        try:
            _outline.alt = _outline.old = None
            H, cand = _outline(t, mark, cen.cx, cen.cy, want)
        except (ValueError, TypeError):
            continue
        if len(H) >= 4:
            return dict(t=t, mark=mark, colsize=colsize, H=H, cand=cand, cx=cen.cx, cy=cen.cy, alt=_outline.alt, old=_outline.old)
    return None


def summary(r):
    H = r["H"]; xs = [p[0] for p in H]; ys = [p[1] for p in H]
    return sorted([round(max(xs) - min(xs), 1), round(max(ys) - min(ys), 1)])


def write_svg(r, out):
    t, mark, H, cand, cx, cy = r["t"], r["mark"], r["H"], r["cand"], r["cx"], r["cy"]
    # 描く線は CAD の見た目と同じものだけ(2026-12-03 ユーザー指示「CADのようにスッキリ」):
    #   ①外形の辺に沿った線(両端と真ん中が辺の上) ②柱の外面・内面の線(縦・横で、真ん中が柱の中心の縦・横の線の上)。
    #   次は描かない(以前は中の線を全部描いていた):
    #   ・角の丸み(円弧)の両端を結んだ弦(_Chord。外形をたどるための線で、円弧そのものは別に描く。角に斜めの線が出ていた)
    #   ・図面の矢印の印(63〜67mm の「く」の字)・引き出し線(26-12 1C-26 ODY34H のL字、26-14 ADF1A・ADF5・ADF9)
    #   ・角と角を結ぶ×(26-14 N1C-8 ADF6・ADF11)
    inner = [l for l in cand if not isinstance(l, _Chord) and _inside(H, l.x1, l.y1) and _inside(H, l.x2, l.y2) and l.length >= 60]
    edge = lambda l: all(_onedge(H, x, y) for x, y in ((l.x1, l.y1), (l.x2, l.y2), ((l.x1 + l.x2) / 2, (l.y1 + l.y2) / 2)))
    ring = lambda l: (abs(l.y2 - l.y1) < 0.5 and abs((l.x1 + l.x2) / 2 - cx) < 5) or (abs(l.x2 - l.x1) < 0.5 and abs((l.y1 + l.y2) / 2 - cy) < 5)
    keep_lines = [l for l in inner if edge(l) or ring(l)]
    if r.get("old"):   # 手配書の大きさの外形を選んだとき、いつもの選び方の輪(直し漏れの線)の辺で、外形の辺でない線は描かない(26-14 N2C-17 F断面)
        O = r["old"]
        keep_lines = [l for l in keep_lines if edge(l) or not all(_onedge(O, x, y) for x, y in ((l.x1, l.y1), (l.x2, l.y2), ((l.x1 + l.x2) / 2, (l.y1 + l.y2) / 2)))]
    keep_arcs = []
    for a in t.arcs:
        if a.r < 300 and _inside(H, a.cx, a.cy) and math.hypot(a.cx - cx, a.cy - cy) < R:
            ang = arc_angles(t, a)
            if ang is None:
                # 半径15未満の丸は穴ではなく図面の印(引き出し線の端・中心の点 r11。26-12 ODY34H・26-14 ADF11)。描かない
                if a.r >= 15 and all(_inside(H, a.cx + dx, a.cy + dy) for dx, dy in ((a.r, 0), (-a.r, 0), (0, a.r), (0, -a.r))):
                    keep_arcs.append((a, None))
            elif a.r >= 15:   # 半径15未満の円弧は柱の中の補強リブのスカラップ(N4C-12 ADF23A の r13)。柱の角の丸みは 33 以上
                keep_arcs.append((a, ang))
    # 柱の面の線は角の丸み(円弧)の端どうしを結ぶ。両端が円弧の端に無い線(柱の中の補強リブ)は描かない
    #   (26-14 N棟4節 N4C-7 ADF31・ADF32、N4C-12 ADF23A・ADF37A。2026-12-09 ユーザー指示「中の板の絵は不要」)
    ends = [(a.cx + a.r * math.cos(v), a.cy + a.r * math.sin(v)) for a, ang in keep_arcs if ang for v in ang]
    if ends:
        _at = lambda x, y: any(math.hypot(x - ex, y - ey) < 1.5 for ex, ey in ends)
        keep_lines = [l for l in keep_lines if edge(l) or (_at(l.x1, l.y1) and _at(l.x2, l.y2))]
    xs = [p[0] for p in H]; ys = [p[1] for p in H]
    minx, maxx, miny, maxy = min(xs), max(xs), min(ys), max(ys)
    half = r["colsize"] / 2
    dl = round((cx - half) - minx, 1); dr = round(maxx - (cx + half), 1); dt = round(maxy - (cy + half), 1)
    fmt = lambda v: f"{v:.1f}".rstrip("0").rstrip(".")
    r["text"] = f"{mark}: 中心({cx:.1f},{cy:.1f}) 外形 {maxx-minx:.1f} x {maxy-miny:.1f} 頂点{len(H)} 線{len(keep_lines)} 円弧{len(keep_arcs)} 寸法 左{fmt(dl)} 右{fmt(dr)} 上{fmt(dt)}"
    M = 300  # 寸法と矢印の余白(mm)
    vx0, vx1, vy0, vy1 = minx - M, maxx + 80, miny - 230, maxy + M   # 下は X・Y の矢印の分(板の外形より下に置く)
    W, Hh = vx1 - vx0, vy1 - vy0
    P = lambda x, y: (x - vx0, vy1 - y)
    o = [f'<svg xmlns="http://www.w3.org/2000/svg" width="{W/10:.1f}mm" height="{Hh/10:.1f}mm" viewBox="0 0 {W:.1f} {Hh:.1f}">',
         f'<rect x="0" y="0" width="{W:.1f}" height="{Hh:.1f}" fill="white"/>',
         '<g stroke="black" stroke-width="6" fill="none" stroke-linecap="round">']
    for l in keep_lines:
        (a, b), (c, d) = P(l.x1, l.y1), P(l.x2, l.y2)
        o.append(f'<line x1="{a:.1f}" y1="{b:.1f}" x2="{c:.1f}" y2="{d:.1f}"/>')
    for a, ang in keep_arcs:
        ax, ay = P(a.cx, a.cy)
        if ang is None or abs(((ang[1] - ang[0]) % (2 * math.pi))) < 1e-6:
            o.append(f'<circle cx="{ax:.1f}" cy="{ay:.1f}" r="{a.r:.1f}"/>')
        else:
            a1, a2 = ang
            sweep = (a2 - a1) % (2 * math.pi)
            p1 = P(a.cx + a.r * math.cos(a1), a.cy + a.r * math.sin(a1))
            p2 = P(a.cx + a.r * math.cos(a2), a.cy + a.r * math.sin(a2))
            o.append(f'<path d="M{p1[0]:.1f},{p1[1]:.1f} A{a.r:.1f},{a.r:.1f} 0 {1 if sweep > math.pi else 0} 0 {p2[0]:.1f},{p2[1]:.1f}"/>')
    # 中心線(十字)は描かない(CAD の板の絵に無い線。2026-12-03 ユーザー指示「CADのようにスッキリ」)。X・Y の矢印は残す(下)
    o.append('</g>')
    fs = 120
    def dim_h(xa, xb, y, txt, anchor):
        (a, b), (c, d) = P(xa, y), P(xb, y)
        s = [f'<line x1="{a:.1f}" y1="{b:.1f}" x2="{c:.1f}" y2="{d:.1f}" stroke="black" stroke-width="3"/>']
        for xx in (xa, xb):
            e, f = P(xx, y)
            s.append(f'<line x1="{e:.1f}" y1="{f-25:.1f}" x2="{e:.1f}" y2="{f+25:.1f}" stroke="black" stroke-width="3"/>')
        tx = a if anchor == "start" else c
        s.append(f'<text x="{tx:.1f}" y="{b-18:.1f}" font-size="{fs}" font-family="MS Gothic" text-anchor="{anchor}">{txt}</text>')
        return s
    yd = maxy + 90
    o += dim_h(minx, cx - half, yd, fmt(dl), "start")
    o += dim_h(cx + half, maxx, yd, fmt(dr), "end")
    xd = minx - 90   # 左辺の上の寸法(縦)
    (a, b), (c, d) = P(xd, cy + half), P(xd, maxy)
    o.append(f'<line x1="{a:.1f}" y1="{b:.1f}" x2="{c:.1f}" y2="{d:.1f}" stroke="black" stroke-width="3"/>')
    for yy in (cy + half, maxy):
        e, f = P(xd, yy)
        o.append(f'<line x1="{e-25:.1f}" y1="{f:.1f}" x2="{e+25:.1f}" y2="{f:.1f}" stroke="black" stroke-width="3"/>')
    o.append(f'<text transform="translate({a-20:.1f},{(b+d)/2:.1f}) rotate(-90)" font-size="{fs}" font-family="MS Gothic" text-anchor="middle">{fmt(dt)}</text>')
    # X・Y の矢印(左下)。寸法の数字と重ならないよう、板の外形の左下の外に置く(2026-12-03 ユーザー指示「残して、寸法と重ならないように」)。
    #   原点は外形の左端より150左・下端より110下。X(上向き)は外形の下端+50まで、Y(右向き)は外形の左端+10まで。
    #   寸法は上辺の上(横)と左辺の上の方(縦、柱の上面〜外形の上端)だけなので、矢印・X・Y の字とは重ならない。
    #   以前は原点が下端の20下で、Y の字が外形の下の線に重なり、絵の下で切れていた
    Lx, Ly = 160, 160
    ox, oy = P(minx - 150, miny - 110)
    o.append(f'<g stroke="black" stroke-width="4" fill="none"><polyline points="{ox:.1f},{oy-Lx:.1f} {ox:.1f},{oy:.1f} {ox+Ly:.1f},{oy:.1f}"/>'
             f'<polyline points="{ox-18:.1f},{oy-Lx+35:.1f} {ox:.1f},{oy-Lx:.1f} {ox+18:.1f},{oy-Lx+35:.1f}"/>'
             f'<polyline points="{ox+Ly-35:.1f},{oy-18:.1f} {ox+Ly:.1f},{oy:.1f} {ox+Ly-35:.1f},{oy+18:.1f}"/></g>')
    o.append(f'<text x="{ox-25:.1f}" y="{oy-Lx+40:.1f}" font-size="{fs}" font-family="MS Gothic" text-anchor="end">X</text>')
    o.append(f'<text x="{ox+Ly+15:.1f}" y="{oy+40:.1f}" font-size="{fs}" font-family="MS Gothic">Y</text>')
    o.append('</svg>')
    r["svg"] = "\n".join(o)          # ブラウザ版はファイルに書かず文字で受け取る(out=None)
    if out: open(out, "w", encoding="utf-8").write(r["svg"])
    return r["text"]


if __name__ == "__main__":
    tdf_path, mark, colsize, out = sys.argv[2], sys.argv[3], float(sys.argv[4]), sys.argv[5]
    t = tb.load(tdf_path)
    r = measure(t, mark, colsize)
    if not r:
        sys.exit("板の外形がたどれません" if any(t.resolve_text(x) == mark for x in t.texts) else f"{mark} が図面にありません")
    print(write_svg(r, out))
