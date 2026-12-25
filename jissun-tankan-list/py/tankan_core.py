# 大組図(TDF)から短管リストの中身を作る(ブラウザの Pyodide でも、PC の Python でも動く)。
# ローカルの Python 版(extract2.py・check.py・verify.py・draw_all.py の板の絵)と同じ決まり。正解Excelは使わない。
#   run(files, orders_csv, setsu=None) → dict(JSON にできる形)
#     files      {ファイル名: パス}  選んだ大組図 TDF(2C-01　….tdf と 2C-01A　….tdf)
#     orders_csv 注文書キャッシュ <工事番号>.csv の中身(先頭3列 = ファイル名・置き場所・ファイル更新日時、その後に手配書CSVの列)
#     setsu      手配書CSVの「節」列と同じ書き方(例 "2節")。省略時は図番の頭の数字から(2C → 2節)
import os, re, sys, csv, io, json, math, bisect, collections, unicodedata
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import tdf_binary as tb
import tdf_column   # 全アプリ共通の抽出(tdf-core の写し)。図番と製品名(柱符号)に使う
import plate

FNAME = re.compile(r"^((?:[0-9A-Za-z]+-)?[0-9A-Za-z]+)-(\d+)(A?)(?:[　 _(（]|\.tdf$)", re.I)   # 2C-01　261002.tdf / 2C-01A　261002.tdf / 日付の無い 3C-01.tdf(3節)
# 頭に工区が付いた形 WA1-1C-01　260717.tdf(26-16。断面図は A付きの別ファイルでなく同じファイルの中)も読む。図番の頭は「WA1-1C」
TOL = 1.0   # 重量の許容差(kg)。手配書のグロスは整数に丸められているため


def _retext(a, text, rot):
    """文字の一覧の要素 a(tb.TextTuple)の文字・角度だけを変えた写し(実際の文字の箱はそのまま)"""
    t = tb.TextTuple((text, a[1], a[2], rot, a[4]))
    t.__dict__.update(a.__dict__)
    return t


_NUM_RE = re.compile(r"\d+(\.\d+)?")


def _num(s):
    return _NUM_RE.fullmatch(s) is not None


def _hlines(t):
    """図面の横線(高さの差1未満)[(y1, 左端, 右端, 高さの差)]。図面1枚につき1回だけ作る(線の一覧の順番のまま)"""
    if "_hl" not in t.__dict__:
        t._hl = [(l.y1, min(l.x1, l.x2), max(l.x1, l.x2), abs(l.y1 - l.y2)) for l in t.lines if abs(l.y1 - l.y2) < 1]
    return t._hl


def _vlines(t):
    """図面の縦線(横の差0.5未満・長さ100超)[(x, y1, y2)]。図面1枚につき1回だけ作る"""
    if "_vl" not in t.__dict__:
        t._vl = [(l.x1, l.y1, l.y2) for l in t.lines if abs(l.x1 - l.x2) < 0.5 and abs(l.y1 - l.y2) > 100]
    return t._vl


_TDF_CACHE = {}   # {ファイル名: (中身のバイト列, 読んだ図面, 文字の一覧)}。続けて取り込んだとき、前と同じ中身の図面は読み直さない(2026-12-09)


class _Loader:
    def __init__(self, files):
        self.files, self.mem = files, {}
        self.far_marks = {}   # {図番: 断面図と結び付かなかった、板マークの形の文字}
        self.name_ng = []   # 製品名・図番の食い違い(読み込み後の案内に出す)
        # 今回選ばれていない図面は捨てる(覚えておくのは今の取り込みの図面だけ)
        for k in [k for k in _TDF_CACHE if k not in files]:
            del _TDF_CACHE[k]

    def _cached(self, name):
        with open(self.files[name], "rb") as fp:
            raw = fp.read()
        c = _TDF_CACHE.get(name)
        if c is None or c[0] != raw:
            t = tb.load(self.files[name], raw)
            c = _TDF_CACHE[name] = (raw, t, self._texts(t))
        return c

    def load(self, name):
        if name not in self.mem:
            c = self._cached(name)
            self.mem[name], self.mem[("texts", name)] = c[1], c[2]
        return self.mem[name]

    def texts(self, name):
        self.load(name)
        return self.mem[("texts", name)]

    def products(self, name):
        """共通の抽出(tdf-core の tdf_column)で読んだ (図番, [製品マーク])。読めないときは ("", [])"""
        t = self.load(name)
        if "_products" not in t.__dict__:
            try:
                rows = tdf_column.extract_column(t, name, names_only=True)   # 長さは使わない
            except Exception:   # 共通の抽出が止まっても、短管リストは以前の読み方で続ける(案内に出る)
                rows = []
            # 大組図の製品は柱。サイズが □ の行があればその行だけ(柱の図面に描かれた間柱・ピースを柱にしない)
            rows = [r for r in rows if str(r.get("サイズ") or "").startswith("□")] or rows
            t._products = (next((r["図番"] for r in rows if r.get("図番")), ""),
                           sorted({r["製品マーク"] for r in rows if r.get("製品マーク")}))
        return t._products

    @staticmethod
    def _texts(t):
        """図面の文字の一覧 [(文字, x, y, 向き, 高さ)]。図面1枚につき1回だけ作る。
        x, y は実際の文字の左下(2026-12-22 から。以前は記録の座標 = 文字の基準の位置で、左・下の基準でない文字はずれていた)。
        実際の文字の箱は属性 left・right・bottom・top・cx・cy(中央)・bx・by(文字の向きで見た下の辺の真ん中)でも持つ(tb.TextTuple)。
        決まりごとに測る所を選ぶ: 寸法の数字 = bx・by(寸法線に接する点)、断面の題「A SEC」と記号・板マーク = 中央、
        断面記号の列 = 横は左端・高さは中央、ほか = 左下。向きは参照の文字も自分の記録の値(以前は写し元の角度)"""
        out = []
        for r in t.texts:
            s = t.resolve_text(r)
            if s and abs(r.x) < 1e8 and abs(r.y) < 1e8:
                # テーパーの「□-900～800x36」(26-16)は 26-12 と同じ「□-900-800x900-800x36」の書き方にそろえる
                s = re.sub(r"^□-(\d+)～(\d+)x(\d+)$", r"□-\1-\2x\1-\2x\3", s.strip())
                out.append(tb.text_tuple(r, s.strip(), round(r.rot, 2)))
        # 印の付いた文字(26-16 WA2 の切板符号 M900-50H 等)は、板マークの形のものだけ足す(ほかの文字は今までどおり読まない)
        for a in getattr(t, "flagged_texts", []):
            if DIA.fullmatch(a[0].strip()):
                out.append(_retext(a, a[0].strip(), round(a[3], 2)))
        return out


def _index(files):
    """{図番の頭}, {番号: 立面のファイル名}, {番号: 断面(A付き)のファイル名}, 読まなかったTDF, 同じ図番で使わなかったTDF [(使わない, 使う)]。
    頭に工区が付いて頭が複数ある(26-16 B工区の EB1-1C・EB2-1C・EB3-1C を一緒に選んだ)ときは、節(1C)が同じものを全部読み、
    番号がぶつからないよう鍵を「EB1-1C-01」の形にする(2026-11-26 ユーザー指示)。頭が1つのときは今までどおり「01」"""
    full, sec, heads, skipped, dup = {}, {}, collections.Counter(), [], []
    for name in files:
        m = FNAME.match(name)
        if not m or not name.lower().endswith(".tdf"):
            if name.lower().endswith(".tdf"):
                skipped.append(name)
            continue
        heads[m.group(1)] += 1
        d, k = (sec if m.group(3) else full), (m.group(1), m.group(2))
        if k in d:   # 同じ図番のファイルが2つ(日付違い等)。後から選んだ方を使い、使わない方は読み込み後の案内に出す
            dup.append((d, k, d[k]))
        d[k] = name
    if not heads:
        raise ValueError("大組図のファイル名(例 2C-01　261002.tdf・3C-01.tdf)が見つかりません")
    # 節の頭(1C・N1C・D1M3C の形)の図面は、節が違っても全部読む(1〜3節をいっぺんに取り込んで、切板手配を全部の節で照合する。
    #   2026-12-08 ユーザー指示)。節の頭の形でないもの(KP-01 等)は読まない。節の頭の形が1つも無ければ、今までどおりいちばん多い頭
    use = sorted(h for h in heads if re.search(r"\d+C$", h.split("-")[-1]))
    if not use:
        zh = collections.Counter()
        for h, c in heads.items():
            zh[h.split("-")[-1]] += c
        z1 = zh.most_common(1)[0][0]
        use = sorted(h for h in heads if h.split("-")[-1] == z1)
    skipped += sorted(n for (h, no), n in list(full.items()) + list(sec.items()) if h not in use)
    dup = [(n, d[k]) for d, k, n in dup if k[0] in use]
    if len(use) == 1:
        z = use[0]
        return z, {no: n for (h, no), n in full.items() if h == z}, {no: n for (h, no), n in sec.items() if h == z}, skipped, dup
    return "・".join(use), {f"{h}-{no}": n for (h, no), n in full.items() if h in use}, {f"{h}-{no}": n for (h, no), n in sec.items() if h in use}, skipped, dup


def _short_no(no):
    """図番の番号の頭の 0 と全角・小文字の違いを除いた形(N1C-01 と N1C-1 を同じとみなす)"""
    return re.sub(r"-0+(?=\d)", "-", unicodedata.normalize("NFKC", no)).upper()


def _key(full, dwg):
    """図番(例 2C-01・EB1-1C-01)から full・sec の鍵。頭が複数のときは図番そのもの、1つのときは番号"""
    return dwg if dwg in full else dwg.split("-")[-1]


DIA = re.compile(r"O?[A-Z]*DY\w*|[A-Z]+D\d+[A-Z]?|[MK]\d{3,4}-\d{1,3}[A-Z]?|[MK]\d{2,3}-\d{1,3}-\d{1,3}[A-Z]?|[A-Z]*DF\d+[A-Z]?")   # ダイアの板マーク: ODY○○H(26-12)・GD5H/GD6(26-16 WA1)・M900-50H/M800-50(26-16 WA2)・K650-40/K650-40T・内ダイア K65-32-19K(26-17 北伊丹)


def _isinner(m):
    """内ダイア(短管を区切らない柱の中の板)の板マークか: OUDY○○(26-12)・K65-32-19K(26-17 北伊丹 B2M1C-13 断面D。柱の外寸65・柱の板厚32・板厚19)"""
    return bool(m) and (m.startswith("OUDY") or re.fullmatch(r"[MK]\d{2,3}-\d{1,3}-\d{1,3}[A-Z]?", m) is not None)


def _isdia(m):
    """手配書の符号がダイアの板マークか"""
    # K650-40T(26-17 北伊丹)も。図面に板厚の無い板の板厚を手配書から補う(2節 D1M2C-08 旧図 261207 の F。2026-12-07)
    return bool(m) and ("DY" in m or re.fullmatch(r"[A-Z]+D\d+[A-Z]?|[MK]\d{3,4}-\d{1,3}[A-Z]?|[MK]\d{2,3}-\d{1,3}-\d{1,3}[A-Z]?|[A-Z]*DF\d+[A-Z]?", m) is not None)   # ADF1(26-14 心斎橋)


def _dymark(s):
    """板マーク(ODY○○H・GD5H 等)。前に記号の書き損じが付いたもの(「-<ODY98H」「C<ODY108H」。3節 3C-23・3C-15)も読む"""
    if DIA.fullmatch(s):
        return s
    m = re.fullmatch(r"<([A-Z]*DF\d+[A-Z]?)>", s)   # 「<ADF1>」(26-14 心斎橋。山かっこで囲んで書く)
    if m:
        return m.group(1)
    m = re.fullmatch(r".*[^0-9A-Za-z](O[A-Z]*DY\d+[A-Z]?)", s)
    return m.group(1) if m else None


def _orders(orders_csv):
    rows = list(csv.reader(io.StringIO(orders_csv.lstrip("﻿")))) if orders_csv else []
    return (rows[0] if rows else []), rows[1:]


# 材質の印(図面の凡例): 囲み(○/◇)+中の文字(+左の「T」) → 材質。表に無い印・読めない印は None(Excelは空欄・黄色)
MATERIAL = {("○", "P", False): "BCP325", ("◇", "P", False): "BCP385",
            ("○", "B", True): "TMCP325B", ("○", "C", True): "TMCP325C",
            ("◇", "B", False): "TMCP385B", ("◇", "C", False): "TMCP385C",
            ("□", "R", False): "BCR295"}   # □R印=BCR295(26-16 の凡例)


# BH(組立H形鋼)の材質の印。大組図の凡例: ○Ｂ印=SN490B・STKN490B、○Ｃ印=SN490C(26-12 2節、ユーザー確認 2026-11-25)
BH_MATERIAL = {("○", "B", False): "SN490B", ("○", "C", False): "SN490C"}


def _mark_shape(t, cx, cy, R=90):
    """印の文字の中心 (cx, cy) を囲む形。○=円 / ◇=斜めの線4本以上 / それ以外は None"""
    circ = [a for a in t.arcs if math.hypot(a.cx - cx, a.cy - cy) < 30 and 30 < a.r < R]
    near = [l for l in t.lines if abs(l.x1 - cx) < 140 and abs(l.y1 - cy) < 140]   # 先に四角の範囲で絞る(下の2つの半径 R・140 はこの中)
    segs = [(l.x1, l.y1, l.x2, l.y2) for l in near if max(math.hypot(l.x1 - cx, l.y1 - cy), math.hypot(l.x2 - cx, l.y2 - cy)) < R]
    for _, pts in t.polylines:
        if pts and max(math.hypot(x - cx, y - cy) for x, y in pts) < R:
            segs += [(a[0], a[1], b[0], b[1]) for a, b in zip(pts, pts[1:])]
    diag = [s for s in segs if abs(s[2] - s[0]) > 10 and abs(s[3] - s[1]) > 10 and 0.5 < abs((s[3] - s[1]) / (s[2] - s[0])) < 2]
    if circ and not diag:
        return "○"
    if len(diag) >= 4 and not circ:
        return "◇"
    if not circ and not diag:
        # □(四角で囲んだ印。26-16 の凡例「BCR295 □R印」)。角は中心から少し遠いので広めに見る
        sq = [(l.x1, l.y1, l.x2, l.y2) for l in near if max(math.hypot(l.x1 - cx, l.y1 - cy), math.hypot(l.x2 - cx, l.y2 - cy)) < 140
              and 60 < math.hypot(l.x2 - l.x1, l.y2 - l.y1) < 200]
        hz = [s for s in sq if abs(s[3] - s[1]) < 1]; vt = [s for s in sq if abs(s[2] - s[0]) < 1]
        if len(hz) >= 2 and len(vt) >= 2 and min(s[1] for s in hz) < cy < max(s[1] for s in hz) and min(s[0] for s in vt) < cx < max(s[0] for s in vt):
            return "□"
    return None


COMPASS = ["北", "北北東", "北東", "東北東", "東", "東南東", "南東", "南南東", "南", "南南西", "南西", "西南西", "西", "西北西", "北西", "北北西"]


def north_tip(t, T):
    """方位記号の北の向き(度、図面の右=0・反時計回り)。2本の線の付け根と開いた側のうち、「N」の字に近い方を北(矢の先)とする。
    26-12 は付け根が「N」のすぐ横(先端)で、北=開いた向きの反対(約206.5°)。読めなければ None。
    「北・南・東・西」の字で囲んだ方位記号があればそれを先に使う(26-14 心斎橋 N1C-15: KEY PLAN の近くの別の「N」の字と線で逆向きに読んでいた)"""
    k = _north_kanji(t, T)
    if k is not None:
        return k
    for s, x, y in ((a[0], a.cx, a.cy) for a in T):   # 方位の字は文字の箱の中央で(2026-12-22 から)
        if s not in ("N", "Ｎ"):
            continue
        n = _north(t, [(s, x, y)], want_vertex=True)
        if n:
            ang, (vx, vy), (ex, ey) = n
            return ang if math.hypot(ex - x, ey - y) < math.hypot(vx - x, vy - y) else (ang + 180) % 360
    return None


def _north_kanji(t, T):
    """「北」「南」「東」「西」の字で囲んだ丸の方位記号(26-16): 丸の中の三角の先(丸の中心からいちばん遠い、2本の線が会う点)が北。
    先の向きが「北」の字の向きと45°以内のときだけ使う。戻り値は度(図面の右=0・反時計回り)、読めなければ None"""
    for s, x, y in ((a[0], a.cx, a.cy) for a in T):   # 方位の字は文字の箱の中央で(2026-12-22 から)
        if s != "北":
            continue
        circ = [a for a in t.arcs if 150 < a.r < 400 and math.hypot(a.cx - x, a.cy - y) < 900]
        if not circ:
            continue
        c = min(circ, key=lambda a: math.hypot(a.cx - x, a.cy - y))
        cx, cy, R = c.cx, c.cy, max(a.r for a in circ if math.hypot(a.cx - c.cx, a.cy - c.cy) < 2)
        ends = collections.Counter()
        for l in t.lines:
            if max(math.hypot(l.x1 - cx, l.y1 - cy), math.hypot(l.x2 - cx, l.y2 - cy)) < 2 * R:
                ends[(round(l.x1), round(l.y1))] += 1; ends[(round(l.x2), round(l.y2))] += 1
        tips = [p for p, k in ends.items() if k >= 2]
        if not tips:
            continue
        px, py = max(tips, key=lambda p: math.hypot(p[0] - cx, p[1] - cy))
        if math.hypot(px - cx, py - cy) < R * 0.8:
            continue
        ang = math.degrees(math.atan2(py - cy, px - cx)) % 360
        want = math.degrees(math.atan2(y - cy, x - cx)) % 360
        if abs((ang - want + 180) % 360 - 180) < 45:
            return ang
    return None


def _north(t, T, want_vertex=False):
    """KEY PLAN の方位記号: 「N」の近くで、同じ点から出る2本の線(開き 15〜45°)。その真ん中の向き(度、図面の右=0・反時計回り)。
    方位記号の先端が上下どちらでも、シームは「向かい合う2方向」なので結果は同じ。
    want_vertex: (向き, 付け根の点, 開いた側の2点の真ん中) を返す(北の向きを決める north_tip 用)"""
    # 方位の字は文字の箱の中央で(2026-12-22 から)。north_tip は箱の中央を (文字, x, y) のふつうのタプルで渡すので、そのときは x, y をそのまま使う
    #   (属性 cx が無くエラーになり、run() が握りつぶして北の向きが全部 None → 26-17 のシーム方向が空欄になっていた。2026-12-22 回帰で判明)
    for s, x, y in ((a[0], getattr(a, "cx", a[1]), getattr(a, "cy", a[2])) for a in T):
        if s not in ("N", "Ｎ"):
            continue
        ls = [l for l in t.lines if math.hypot((l.x1 + l.x2) / 2 - x, (l.y1 + l.y2) / 2 - y) < 700 and 100 < math.hypot(l.x2 - l.x1, l.y2 - l.y1) < 600]
        for i, a in enumerate(ls):
            for b in ls[i + 1:]:
                for pa, qa in (((a.x1, a.y1), (a.x2, a.y2)), ((a.x2, a.y2), (a.x1, a.y1))):
                    for pb, qb in (((b.x1, b.y1), (b.x2, b.y2)), ((b.x2, b.y2), (b.x1, b.y1))):
                        if math.hypot(pa[0] - pb[0], pa[1] - pb[1]) > 2:
                            continue
                        aa = math.degrees(math.atan2(qa[1] - pa[1], qa[0] - pa[0]))
                        ab = math.degrees(math.atan2(qb[1] - pb[1], qb[0] - pb[0]))
                        d = (ab - aa + 180) % 360 - 180
                        la, lb = math.hypot(qa[0] - pa[0], qa[1] - pa[1]), math.hypot(qb[0] - pb[0], qb[1] - pb[1])
                        # 同じ長さで、先が線で閉じていない(図中の旗のような閉じた三角は別物)
                        closed = any(min(math.hypot(l.x1 - qa[0], l.y1 - qa[1]) + math.hypot(l.x2 - qb[0], l.y2 - qb[1]),
                                         math.hypot(l.x2 - qa[0], l.y2 - qa[1]) + math.hypot(l.x1 - qb[0], l.y1 - qb[1])) < 4 for l in ls)
                        if 15 < abs(d) < 45 and abs(la - lb) < 0.05 * max(la, lb) and not closed:
                            if want_vertex:
                                return (aa + d / 2) % 360, pa, ((qa[0] + qb[0]) / 2, (qa[1] + qb[1]) / 2)
                            return (aa + d / 2) % 360
    return None


def seam_of(L, f):
    """大組図の「シーム方向」の上にある柱の平面図で、塗りつぶし三角(シームの印)が柱の左右か上下かを見て、方位の名前にする。
    戻り値 例 "南南西・北北東"(シームが2つ。南寄りを先に)/ "東面"(シームが1つ=三角が片側だけ)。読めなければ None。
    「シーム方向(柱頭)」「シーム方向(柱脚)」の2つがある図面(26-16)は柱脚を使う(2026-11-26 ユーザー指示)"""
    T = L.texts(f)
    sm = [a for a in T if a[0] == "シーム方向"]
    if not sm:
        return None
    t = L.load(f)
    foot = [a for a in sm if any(unicodedata.normalize("NFKC", b[0]) == "(柱脚)" and abs(b[1] - a[1]) < 300 and -300 < b[2] - a[2] < 0 for b in T)]
    # 「シーム方向」の文字は箱の中央から探す(seam_text_sides と同じ。左下では下中央の基準の文字が約110左へずれ、
    #   26-12 1C-13・2C-22 等の三角が範囲から外れて空欄になっていた。2026-12-22 回帰で判明)
    x0, y0 = (foot or sm)[0].cx, (foot or sm)[0].cy
    key = lambda x, y: (round(x), round(y))

    def triangles(box):   # 3本の線で閉じた三角(辺 80〜220)の重心。線の向きはそろっていなくてもよい(26-16 は辺100の白抜きの三角)
        ls = [l for l in t.lines if box(l.x1, l.y1) and box(l.x2, l.y2)]
        edges = {frozenset((key(l.x1, l.y1), key(l.x2, l.y2))) for l in ls if 80 < math.hypot(l.x2 - l.x1, l.y2 - l.y1) < 220}
        nb = collections.defaultdict(set)
        for e in edges:
            if len(e) == 2:
                p, q = tuple(e); nb[p].add(q); nb[q].add(p)
        out = set()
        for p in nb:
            for q in nb[p]:
                for r in nb[q] & nb[p]:
                    out.add(key((p[0] + q[0] + r[0]) / 3, (p[1] + q[1] + r[1]) / 3))
        return out
    box = lambda x, y: -1000 < x - x0 < 1000 and -100 < y - y0 < 1200
    tri = triangles(box)
    ar = [a for a in t.arcs if box(a.cx, a.cy)]
    if not tri or not ar:
        # 柱の平面図が「シーム方向」の下にあり、シームの印がひし形(26-14 心斎橋)。ひし形の側の「○面」
        return _seam_rhombus(t, T, x0, y0)
    cx, cy = sum(a.cx for a in ar) / len(ar), sum(a.cy for a in ar) / len(ar)
    hz = [abs(x - cx) > abs(y - cy) for x, y in tri]
    if not (all(hz) or not any(hz)):
        return None
    n = _north_kanji(t, T)   # 「北」の字の丸い方位記号(26-16・26-14)。あれば先に使う
    if n is None:
        n = _north(t, T)
    if n is None:
        return None
    # シームの数: 三角が柱の両側にあれば2つ。片側しか見つからないときは、少し広い範囲で、同じ軸の上の柱をはさんだ反対側の三角を探す
    # (26-12 2C-02・26-16 EB の柱脚は上の三角が狭い範囲の外にあった。狭い範囲の円弧から出す中心はずれるので使わない)。
    # それでも無ければシームは1つで「○○面」(26-16 WA1・WA2 の柱脚。2026-11-26 ユーザー指示)
    side = lambda x, y: (0 if x > cx else 180) if hz[0] else (90 if y > cy else 270)
    sides = {side(x, y) for x, y in tri}
    if len(sides) == 1:
        wide = triangles(lambda x, y: -1100 < x - x0 < 1100 and -100 < y - y0 < 1800)
        x1, y1 = next(iter(tri))
        if hz[0]:
            other = [p for p in wide if abs(p[1] - y1) < 60 and 600 < abs(p[0] - x1) < 1500 and (p[0] - cx) * (x1 - cx) < 0]
        else:
            other = [p for p in wide if abs(p[0] - x1) < 60 and 600 < abs(p[1] - y1) < 1500 and (p[1] - cy) * (y1 - cy) < 0]
        if not other:
            bearing = (n - next(iter(sides))) % 360
            return COMPASS[round(bearing / 22.5) % 16] + "面"
    names = []
    for a in ((0, 180) if hz[0] else (90, 270)):   # 図面の右・左 / 上・下
        bearing = (n - a) % 360                     # 北から時計回り
        names.append((bearing, COMPASS[round(bearing / 22.5) % 16]))
    names.sort(key=lambda v: not (90 < v[0] < 270))  # 南寄りを先に(提出済みExcelの書き方)
    return "・".join(v[1] for v in names)


def seam_text_sides(L, f):
    """「シーム」を含む文字(シーム・シーム方向・シーム面 など。工事で書き方も ▼●◎ などの記号も違う)が、いちばん近い柱の断面の
    どちら側に書いてあるか(度、図面の右=0・上=90・左=180・下=270)。記号は見ず、文字の位置だけで判断する(2026-12-08 ユーザー指示)。
    断面の中心 = 文字から 2500 以内で交わる長い縦線と横線(中心線。どちらも交点が端から 300 以上内側)のうち文字にいちばん近いもの。
    26-17 北伊丹: 「シーム方向」が G-SEC の断面の真上 → 上の面。読めなければ空"""
    T = L.texts(f)
    sm = [a for a in T if "シーム" in unicodedata.normalize("NFKC", a[0])]
    if not sm:
        return []
    t = L.load(f)
    out = []
    for s, x0, y0 in ((a[0], a.cx, a.cy) for a in sm):   # 「シーム方向」の文字は箱の中央で(2026-12-22 から)
        V = [l for l in t.lines if abs(l.x1 - l.x2) < 0.5 and abs(l.y1 - l.y2) > 800 and abs(l.x1 - x0) < 2500]
        H = [l for l in t.lines if abs(l.y1 - l.y2) < 0.5 and abs(l.x1 - l.x2) > 800 and abs(l.y1 - y0) < 2500]
        best = None
        for v in V:
            for h in H:
                cx, cy = v.x1, h.y1
                if min(abs(v.y1 - cy), abs(v.y2 - cy)) > 300 and min(abs(h.x1 - cx), abs(h.x2 - cx)) > 300                         and min(v.y1, v.y2) < cy < max(v.y1, v.y2) and min(h.x1, h.x2) < cx < max(h.x1, h.x2):
                    d = math.hypot(cx - x0, cy - y0)
                    if best is None or d < best[0]:
                        best = (d, cx, cy)
        if best:
            dx, dy = x0 - best[1], y0 - best[2]
            side = (0 if dx > 0 else 180) if abs(dx) > abs(dy) else (90 if dy > 0 else 270)
            if side not in out:
                out.append(side)
    return out


def seam_name(sides, n):
    """seam_text_sides の向きと北の向きから「北面」(1つ)/「南南西・北北東」(2つ。南寄りを先に)"""
    if not sides or n is None:
        return None
    names = sorted(((n - a) % 360 for a in sides), key=lambda b: not (90 < b < 270))
    names = [COMPASS[round(b / 22.5) % 16] for b in names]
    return names[0] + "面" if len(names) == 1 else "・".join(names)


def _seam_rhombus(t, T, x0, y0):
    """「シーム方向」の上か下の柱の平面図で、斜めの短い線4本で閉じたひし形(シームの印)が柱のどちら側かを「○面」で返す(26-14 心斎橋)。
    ひし形が2つ以上・読めなければ None"""
    box = lambda x, y: -1200 < x - x0 < 1000 and -1600 < y - y0 < 1300   # 平面図は「シーム方向」の下(N1C-1)のことも上(□-450 の N1C-5)のこともある
    key = lambda x, y: (round(x), round(y))
    ls = [l for l in t.lines if box(l.x1, l.y1) and box(l.x2, l.y2) and 40 < math.hypot(l.x2 - l.x1, l.y2 - l.y1) < 220
          and abs(l.x2 - l.x1) > 10 and abs(l.y2 - l.y1) > 10]
    nb = collections.defaultdict(set)
    for l in ls:
        p, q = key(l.x1, l.y1), key(l.x2, l.y2); nb[p].add(q); nb[q].add(p)
    cents = set()
    for p in nb:   # p-q-r-s-p の4本で閉じた形
        for q in nb[p]:
            for r in nb[q] - {p}:
                for s_ in (nb[r] & nb[p]) - {q}:
                    cents.add(key((p[0] + q[0] + r[0] + s_[0]) / 4, (p[1] + q[1] + r[1] + s_[1]) / 4))
    ar = [a for a in t.arcs if box(a.cx, a.cy) and a.r < 200]
    if len(cents) != 1 or not ar:
        return None
    # 柱の中心は、四隅に並んだ同じ半径の円(柱の平面図の角)だけで決める。範囲に入った通り芯の丸(NC・ND 等)は使わない
    #   (26-14 N棟3節 N3C-9: 通り芯の丸 4つ(半径132・165)が入り、中心がひし形の右下へずれて北面を西面と読んでいた。2026-12-09 ユーザー指摘)
    by_r = collections.defaultdict(dict)
    for a in ar:
        by_r[round(a.r)][key(a.cx, a.cy)] = a
    corners = []
    for r_, d_ in by_r.items():
        xs, ys = sorted({p[0] for p in d_}), sorted({p[1] for p in d_})
        if len(d_) == 4 and len(xs) == 2 and len(ys) == 2 and 100 < xs[1] - xs[0] < 2000 and abs((xs[1] - xs[0]) - (ys[1] - ys[0])) < 0.2 * (xs[1] - xs[0]):
            corners += list(d_.values())
    if corners:
        ar = corners
    cx, cy = sum(a.cx for a in ar) / len(ar), sum(a.cy for a in ar) / len(ar)
    x, y = next(iter(cents))
    side = (0 if x > cx else 180) if abs(x - cx) > abs(y - cy) else (90 if y > cy else 270)
    n = _north_kanji(t, T)
    if n is None:
        n = _north(t, T)
    if n is None:
        return None
    return COMPASS[round(((n - side) % 360) / 22.5) % 16] + "面"


def material_of(L, f, T, size_rec, table=None):
    """柱サイズの文字の左にある材質の印を読む。戻り値 (材質 or None, 印の説明)。table はBH用の表(省略時は角形の表)"""
    table = table or MATERIAL
    sx, sy = size_rec[1], size_rec[2]
    mk = sorted([a for a in T if 1 <= len(a[0]) <= 2 and -200 < a[1] - sx < 0 and abs(a[2] - sy) < 30], key=lambda a: sx - a[1])
    if not mk:
        return None, "印なし"
    ch, mx, my, h = unicodedata.normalize("NFKC", mk[0][0]), mk[0][1], mk[0][2], mk[0][4] or 90
    shape = _mark_shape(L.load(f), mx + h * 0.12, my + h / 2)
    tee = any(unicodedata.normalize("NFKC", a[0]) == "T" and -400 < a[1] - mx < -60 and abs(a[2] - my) < 40 for a in T)
    desc = ("T" if tee else "") + (shape or "?") + ch
    mat = table.get((shape, ch, tee))
    if mat is None:
        # 表に無い印: 印の左の英字(N・T・P・R)と図面の凡例で引く(26-17 北伊丹: P○B=BCP325B・T○C=TMCP325C 等。四角の囲みは見分けられず R□B は引けない)
        pre = [unicodedata.normalize("NFKC", a[0]) for a in T if unicodedata.normalize("NFKC", a[0]) in ("N", "T", "P", "R") and -400 < a[1] - mx < -60 and abs(a[2] - my) < 40]
        if pre:
            leg = _legend(L, f, T)
            if (pre[0], shape, ch) in leg:
                return leg[(pre[0], shape, ch)], pre[0] + (shape or "?") + ch
    return mat, desc


def _legend(L, f, T):
    """図面の材質の凡例 {(左の英字, 囲み, 中の文字): 材質}。材質名の右の同じ高さ(いちばん近いもの)に「英字 + 囲んだ文字」がある書き方(26-17 北伊丹)"""
    key = ("legend", f)
    if key in L.mem:
        return L.mem[key]
    t, out = L.load(f), {}
    for s, x, y, r, h in T:
        if not re.fullmatch(r"(?:SN|SM|SS|TMCP|BCP|BCR|STKN?)\d{3}[A-C]?(?:,.*)?", s):
            continue
        pre = [a for a in T if a[0] in ("N", "T", "P", "R") and 300 < a[1] - x < 1500 and abs(a[2] - y) < 15]
        if not pre:
            continue
        p = min(pre, key=lambda a: a[1] - x)
        # 印のすぐ左の材質名だけ(26-14 心斎橋 N棟5節: 凡例が SS400|無印|SN400B|N□B の並びで、SS400 を N□B と結んでいた。正しくは SN400B。2026-12-09)
        if any(x < a[1] < p[1] and abs(a[2] - y) < 15 and re.fullmatch(r"(?:SN|SM|SS|SSC|TMCP|BCP|BCR|STKR?N?)\d{3}[A-C]?(?:,.*)?", a[0])
               for a in T):
            continue
        inn =[a for a in T if a[0] in ("A", "B", "C") and 60 < a[1] - p[1] < 160 and abs(a[2] - p[2]) < 15]
        if not inn:
            continue
        c = inn[0]; hh = c[4] or 75
        sh = _mark_shape(t, c[1] + hh * 0.12, c[2] + hh / 2)
        out.setdefault((p[0], sh, c[0]), s.split(",")[0])
    L.mem[key] = out
    return out


def _dpt(a):
    """寸法の数字が寸法線に接する点: ふつうは下の辺の真ん中、上の基準で置いた数字(線の反対側に書いた)は上の辺の真ん中
    (26-14 N棟3節 N3C-14 の 246 は上・中央の基準で、下の辺では列から 120 ずれて連なりから抜けていた。2026-12-22)"""
    if getattr(a, "vy", 0) == 2:
        return a.bx - a[4] * math.sin(a[3]), a.by + a[4] * math.cos(a[3])
    return a.bx, a.by


def _chain_col(T, fx, lx=None, letters=None):
    """柱の左の仕上がり寸法の連なり(縦書きの数字が一番多い列)。(文字の高さ=区間の真ん中, 寸法) の下→上。
    数字の位置は文字の下の辺の真ん中(bx・by = 寸法線に接する点。2026-12-22 から。以前は記録の座標で、ほとんどの数字は下中央の基準)。
    階ラベルの左に数字が無い図面(26-16: 階ラベル「2FL」が連なりより左)は、断面記号の列から右で、
    隣り合う断面記号(板マークのあるもの)の高さの差に近い数字がいちばん多い列を使う"""
    num = [a for a in T if _num(a[0]) and abs(a[3] - 1.57) < 0.05 and fx - 1500 < _dpt(a)[0] < fx - 400]
    if letters:   # 断面記号(板マークのあるもの)の高さの範囲の数字だけ(26-14 心斎橋: 左上の注記の「7」を拾わない)
        _ly = [y for y, s in letters]
        num = [a for a in num if min(_ly) - 2000 < _dpt(a)[1] < max(_ly) + 2000]
    if not num and lx is not None and letters and len(letters) > 1:
        ys = sorted(y for y, s in letters)
        gaps = [(a, b, b - a) for a, b in zip(ys, ys[1:])]
        # 断面記号の列が階ラベルより右(26-14 心斎橋)なら、連なりは階ラベルと断面記号の列の間(右にある梁の端の寸法 800・210 を拾わない)
        cand = [a for a in T if _num(a[0]) and abs(a[3] - 1.57) < 0.05 and (fx < _dpt(a)[0] < lx if lx > fx else lx < _dpt(a)[0] < fx + 3000)]
        score = collections.Counter()
        for a in cand:
            v = float(a[0])
            if any(lo - 200 < _dpt(a)[1] < hi + 200 and abs(v - g) < 0.1 * g + 50 for lo, hi, g in gaps):
                score[round((_dpt(a)[0] - fx) / 30)] += 1
        if score:
            best = max(score, key=lambda k: (score[k], -k)) * 30
            num = [a for a in cand if abs(_dpt(a)[0] - fx - best) < 30]
    if not num:
        return []
    xs = collections.Counter(round(_dpt(a)[0] - fx) for a in num)
    cx = max(xs, key=lambda k: xs[k])
    if letters and len(letters) > 1:
        # 隣り合う断面記号の間隔に合う数字が、数字がいちばん多い列より多い列がほかにあれば、そちらを使う
        # (26-17 北伊丹: 階ラベルの左に昇降タラップの 400 ピッチの列があり、連なり 806・808.4 の列より数字が多い。
        #   2節 D1M2C-11: タラップの列の 320 が E〜F の間隔 410 にたまたま合い、連なり 906・204・466・340 の列を使っていなかった。2026-12-07)
        ys = sorted(y for y, s in letters)
        gaps = [(a, b, b - a) for a, b in zip(ys, ys[1:])]
        def _fit(k):
            return sum(1 for a in num if abs(_dpt(a)[0] - fx - k) < 30 and
                       any(lo - 200 < _dpt(a)[1] < hi + 200 and abs(float(a[0]) - g) < 0.1 * g + 50 for lo, hi, g in gaps))
        best = max(xs, key=lambda k: (_fit(k), xs[k]))
        if _fit(best) > _fit(cx):
            cx = best
    # 31: 列から ちょうど 30 横にずらして書いた数字も(26-14 N棟3節 N3C-14 の 246)
    out = sorted((_dpt(a)[1], float(a[0])) for a in num if abs(_dpt(a)[0] - fx - cx) < 31)
    # 区間が狭く横書きにした数字が連なりの列にちょうど並んでいるもの(26-14 N棟3節 N3C-14 5FL の 200。2026-12-09)
    if out:
        hz = [(_dpt(a)[1], float(a[0])) for a in T if _num(a[0]) and abs(a[3]) < 0.05 and abs(_dpt(a)[0] - fx - cx) < 1
              and out[0][0] - 1000 < _dpt(a)[1] < out[-1][0] + 1000 and not any(abs(_dpt(a)[1] - y) < 60 for y, v in out)]
        out = sorted(set(out) | set(hz))
    return out


def _beam_zones(t, T, fx):
    """梁の範囲(下面, 上面)。梁 = 立面図の「H-」「BH-」「SH-」等のサイズ表記。表記のすぐ上の横線を下面、せい(最初の数字)を足して上面。
    BH柱の図面では、柱そのもののBH表記(いちばん多いBH表記)は除く"""
    hl = [h for h in _hlines(t) if h[2] - h[1] > 150]
    bh = collections.Counter(s for s, x, y, r, h in T if re.fullmatch(r"BH-\d+x\d+x\d+x\d+", s))
    colsz = {bh.most_common(1)[0][0]} if bh and not any(s.startswith("□-") for s, *_ in T) else set()
    zones = []
    for a in T:
        # 梁の表記は文字の箱の中央で(左下では右の基準の表記が文字の幅だけ左へずれ、すぐ上の線の範囲から外れて梁が抜けていた。
        #   26-12 1節 1C-04・1C-07 の H-588 で上下の短管が1つになっていた。2026-12-22 回帰で判明)
        s, x, y, h = a[0], a.cx, a.cy, a[4]
        m = re.match(r"[A-Z]*H-(\d+)(?:-\d+)?x", s)
        if not m or not (fx - 500 < x < fx + 16000) or h > 100 or s in colsz:
            continue
        above = [h_[0] for h_ in hl if 0 < h_[0] - y < 400 and h_[1] - 50 <= x <= h_[2] + 50]
        if above:
            yb = min(above)
            zones.append((yb, yb + int(m.group(1))))
    return zones


def _has_plate(t, T, fx, lo, hi, skip_marked=False):
    """区間の中に材質の○印付きのプレート(○PL-22 等)の取り付けがあるか(1C-01 1階: D断面のダイアに PL-22。ユーザー説明 2026-11-25)"""
    for s, x, y, r, h in T:
        if re.fullmatch(r"PL-\d+", s) and fx - 500 < x < fx + 16000 and lo + 30 < y < hi - 30:
            # 断面図のダイアの板マークの注記「○C PL-32 <ADF25>」は取り付けではない(26-14 N棟3節 N3C-14: 断面F の注記を 1348 の長管の取り付けと読んでいた。2026-12-09)
            #   1000 以上の区間だけ(26-17 北伊丹 D1M2C-02 の 878.5・D1M1C-01 は今までどおり1つの短管。正解Excel どおり)
            if skip_marked and any(_dymark(a[0]) and 0 < y - a[2] < 200 and abs(a[1] - x) < 300 for a in T):
                continue
            if any(-200 < c.cx - x < 0 and -40 < c.cy - y - (h or 90) / 2 < 40 and 25 < c.r < 80 for c in t.arcs):
                if _in_part_detail(T, x, y):
                    continue
                return True
    return False


def _in_part_detail(T, x, y):
    """(x, y) が部品の詳細図の中か: いちばん近い断面の題「○ SEC」が 2000 以内で、その記号がカタカナ(「カ SEC」「イ SEC」。
    柱の断面は英字の「E SEC」等)。26-12 1節 1C-25・1C-26: デッキ受け(カ SEC)・OCD-V3AK(イ SEC)の詳細図の ○PL-12・○PL-22 を
    柱の取り付けと読み、上下の短管を1つにしていた(文字の位置が正しくなって見えるようになった。2026-12-22 ユーザー確認)。
    取り付けに使う ○PL は、いちばん近い題が英字か、カタカナの題から 3000 以上離れている(26-12 1C-01 の PL-22 は エ SEC から 3330)"""
    best = None
    for a in T:
        if a[0] != "SEC":
            continue
        d = abs(a.cx - x) + abs(a.cy - y)
        if best is None or d < best[0]:
            best = (d, a)
    if best is None or best[0] > 2000:
        return False
    sec = best[1]
    lab = [b[0] for b in T if 1 <= len(b[0]) <= 2 and b[0] != "SEC" and abs(b.cy - sec.cy) < 30 and 0 < sec.cx - b.cx < 400]
    return bool(lab) and all("\u30a0" <= ch <= "\u30ff" for ch in lab[0])


def _gap_chain(T, chain_all, zone, fx, lx):
    """隣り合うダイアの間ごとの仕上がり寸法 [(高さ, 寸法)](下→上)。連なりの列の数字がダイアの間に1つずつ無いとき(26-14 心斎橋 N1C-15:
    連なりの列は 1006 とまとめて書き、806・200 は隣の列)に使う。ダイアの間ごとに、まず連なりの列、無ければ階ラベルと断面記号の列の間の
    縦書きの数字から、記号の間隔に近いものを選ぶ。どこか1つでも見つからなければ None"""
    lo_x, hi_x = (fx, lx) if lx > fx else (lx, fx + 3000)
    other = [(a.by, float(a[0]), a.bx) for a in T if _num(a[0]) and abs(a[3] - 1.57) < 0.05 and lo_x < a.bx < hi_x]   # 数字は下の辺の真ん中(_chain_col と同じ)
    out = []
    for (y0, _a), (y1, _b) in zip(zone, zone[1:]):
        g = y1 - y0
        c = []
        # 断面記号が板の線より上に書かれた図面(26-14 N棟4節 N4C-1: 記号は線の約95上)は、区間の数字の真ん中が下の記号より下になる。
        #   記号の高さ ±40 で見つからなければ、下の記号から 区間の半分(150まで)下 〜 上の記号 で探す(使った数字は使わない)
        for lo, hi in ((y0 - 40, y1 + 40), (y0 - min(150, g / 2), y1)):
            ok = lambda cy, v: lo < cy < hi and abs(v - g) < 0.1 * g + 50 and (cy, v) not in out
            c = [(cy, v) for cy, v in chain_all if ok(cy, v)]
            if not c:
                c = [(cy, v) for cy, v, x in sorted(other, key=lambda o: abs(o[2] - fx)) if ok(cy, v)]
            if c:
                break
        if not c:
            return None
        out.append(min(c, key=lambda c_: abs(c_[1] - g)))
    return out


def _is_hcol(size):
    """BH柱・H形鋼の柱(26-14 N棟5節 H-300x300x10x15。BH柱と同じ扱い)"""
    return bool(re.match(r"(?:BH|H)-", size or ""))


def _plate_rect_near(t, y, th, fx):
    """断面記号の高さ y の 0〜200 下に、板厚 th の四角(ポリライン)で描いた板があれば (下面, 上面)。いちばん近いもの"""
    best = None
    for _, pts in t.polylines:
        xs, ys = [q[0] for q in pts], [q[1] for q in pts]
        lo_, hi_ = min(ys), max(ys)
        if 200 < max(xs) - min(xs) < 2000 and fx - 500 < min(xs) < fx + 16000 and abs(hi_ - lo_ - th) < 0.5 and 0 <= y - hi_ < 200:
            if best is None or y - hi_ < y - best[1]:
                best = (round(lo_, 1), round(hi_, 1))
    return best


def _rect_plate(t, y, th, fx, eq=False):
    """立面図で板を四角(ポリライン)で描き、その厚さが板マークの板厚と少し違うもの(1〜8)。辺の1つが高さ y にあれば (下面, 上面) を返す。
    26-17 北伊丹 D2工区1節 D2M1C-15 2FL: D(K650-28。断面図Dも PL-28)を立面図では 3323.4〜3348.4 の厚さ 25 で描いている。
    連なり 821 は描いた D の下面まで。2026-12-08 ユーザー指示「直して」。
    eq=True は板厚どおりの厚さで描いた四角も(D2工区2節 D2M2C-04 4FL: D の K600-28 は 3073.4〜3101.4 の四角だけで横線が無く、
    連なり 821 の上の端が D の下面だと分からず、仕上がりに D の板厚が入っていなかった。1627 → 1655)"""
    for _, pts in t.polylines:
        xs, ys = [q[0] for q in pts], [q[1] for q in pts]
        lo_, hi_ = min(ys), max(ys)
        if not (300 < max(xs) - min(xs) < 2000 and fx - 500 < min(xs) < fx + 16000 and (0 if eq else 1) <= abs(hi_ - lo_ - th) <= (0.5 if eq else 8)):
            continue
        if min(abs(lo_ - y), abs(hi_ - y)) < 1.5 and all(min(abs(v - lo_), abs(v - hi_)) < 0.5 for v in ys):
            return lo_, hi_
    return None


def _top_is_lower_face(t, p, th, fx, up=True):
    """連なりのいちばん上の境目(高さ p)が、上のダイアの下面か。その高さの横線と、板厚だけ上に同じ幅の横線があり、下には無いとき True。
    26-17 北伊丹 B2M1C-01: 連なり 806・808.4 の上の端は E(K650-28)の下面で、E の板厚が連なりに入っていない。
    up=False は逆向き: いちばん下の境目が、下のダイアの上面か(板厚だけ下に横線があり、上には無い)。
    26-12 1節 1C-23 2階: 連なり 289 の下の端は下の ODY3H の上面(9768。下面は 9736)で、板厚 32 が連なりに入っていない"""
    if not up:
        th = -th
    hl = [h[:3] for h in _hlines(t) if 300 < h[2] - h[1] < 2000 and fx - 500 < h[1] < fx + 16000]
    base = [h for h in hl if abs(h[0] - p) < 2]
    def mate(y):
        return any(abs(h[0] - y) < 1.5 and min(h[2], b_[2]) - max(h[1], b_[1]) > 200 for b_ in base for h in hl)
    if bool(base) and mate(base[0][0] + th) and not mate(base[0][0] - th):
        return True
    # 板を板マークと違う厚さで描いた図面(_rect_plate)も、境目が四角のどちらの辺かで見る(D2M1C-15)
    for eq in (False, True):
        r = _rect_plate(t, p, abs(th), fx, eq)
        if r and abs((r[0] if up else r[1]) - p) < 1.5:
            return True
    return False


SIZE_LO, SIZE_UP, SIZE_BELOW = 120, 30, 3000   # 短管の中の範囲(断面記号から下へ)・直下を探す範囲
COL_BELOW = 6000   # いちばん下の板のすぐ下の柱(col_below)の表記を探す範囲(D1M3C-02 は約3300下)


def _size_pick(cands, ldr, lo, hi, ref, below=None):
    """サイズ表記を選ぶ(2026-12-04 ユーザー指示)。高さは引き出し線があればその先、無ければ文字の位置。
    ① lo〜hi の中にあるもの(ref にいちばん近い) ② 無ければ lo より下で SIZE_BELOW 以内のいちばん上(直下)。上は見ない。無ければ None"""
    def ey(a):
        k = (a[0], a[1], a[2])
        return ldr[k][1] if k in ldr else a[2]
    ins = [a for a in cands if lo <= ey(a) <= hi]
    if ins:
        return min(ins, key=lambda a: abs(ey(a) - ref))
    bel = [a for a in cands if lo - (below or SIZE_BELOW) <= ey(a) < lo]
    return max(bel, key=ey) if bel else None


def _leader_targets(L, f):
    """□-のサイズ表記の下線の端から出る引き出し線の先の点を返す {(文字, x, y): (先のx, 先のy)}。
    26-17 北伊丹: 区間ごとのサイズは引き出し線で柱の高さを指しており、文字は区間から離れて書かれることがある(B2M1C-15)"""
    key = ("leader", f)
    if key in L.mem:
        return L.mem[key]
    t = L.load(f)
    segs = [(l.x1, l.y1, l.x2, l.y2) for l in t.lines]
    for _, pts in t.polylines:
        segs += [(a[0], a[1], b[0], b[1]) for a, b in zip(pts, pts[1:])]
    out = {}
    hsegs = [g for g in segs if abs(g[1] - g[3]) < 1]
    vsegs = [h for h in segs if abs(h[1] - h[3]) >= 20]   # 引き出し線になりうる線(横線は使わない)
    grid = collections.defaultdict(list)
    for k, h in enumerate(vsegs):
        for px, py in ((h[0], h[1]), (h[2], h[3])):
            grid[(int(px // 3), int(py // 3))].append(k)
    for a in L.texts(f):
        s, x, y = a[0], a[1], a[2]
        if not (s.startswith("□-") or re.match(r"H-\d", s)):   # H形鋼の柱の表記も(26-14 N棟5節 塔屋の短管を指す H-300。2026-12-09)
            continue
        ul = [g for g in hsegs if abs(g[1] - (y - 15)) < 8 and min(g[0], g[2]) - 1 < x < max(g[0], g[2]) + 1]
        for g in ul:
            ends = ((min(g[0], g[2]), g[1]), (max(g[0], g[2]), g[1]))
            hit = None
            near = set()
            for ex, ey in ends:
                for gx in range(int(ex // 3) - 1, int(ex // 3) + 2):
                    for gy in range(int(ey // 3) - 1, int(ey // 3) + 2):
                        near.update(grid.get((gx, gy), ()))
            for k in sorted(near):   # 元の順番(最後に当たったものを使うのも同じ)
                h = vsegs[k]
                for (px, py), (qx, qy) in (((h[0], h[1]), (h[2], h[3])), ((h[2], h[3]), (h[0], h[1]))):
                    if any(abs(px - ex) < 3 and abs(py - ey) < 3 for ex, ey in ends):
                        hit = (qx, qy)
            if hit:
                out[(s, x, y)] = hit
                break
    L.mem[key] = out
    return out


def _inner_face(t, ysec, th, fx):
    """内ダイアの下面の高さ。断面記号の高さ ysec の少し下にある、板厚 th だけ離れた同じ幅の横線の組(柱の内側の幅)を探す。
    26-17 北伊丹 B2M1C-13 断面D: 2107.9・2126.9(PL-19)。見つからなければ None"""
    hl = [h[:3] for h in _hlines(t) if h[3] < 0.5]
    for _, pts in t.polylines:
        hl += [(a[1], min(a[0], b[0]), max(a[0], b[0])) for a, b in zip(pts, pts[1:]) if abs(a[1] - b[1]) < 0.5]
    hl = [h for h in hl if 200 < h[2] - h[1] < 2000 and fx - 500 < h[1] < fx + 16000 and ysec - 400 < h[0] < ysec + 50]
    prs = [(lo_[0], hi_[0]) for lo_ in hl for hi_ in hl if abs(hi_[0] - lo_[0] - th) < 0.6 and abs(hi_[1] - lo_[1]) < 1 and abs(hi_[2] - lo_[2]) < 1]
    return max(prs, key=lambda q: q[1])[0] if prs else None


def _plate_faces(t, chain, pls, fx, odd=None):
    """連なりの境目ごとに、その高さの横線と板厚だけ上か下の同じ幅の横線から、ダイアの(下面, 上面)を出す(下→上)。どこか1つでも見分けられなければ None"""
    pts = [chain[0][0] - chain[0][1] / 2]
    for cy, v in chain:
        pts.append(pts[-1] + v)
    hl = [h[:3] for h in _hlines(t) if 300 < h[2] - h[1] < 2000 and fx - 500 < h[1] < fx + 16000]
    # 柱の縦線(外面・内面)。板の線が描かれていない所は、柱の縦線の端が板厚だけ上か下かで見分ける
    #   (26-17 北伊丹 2節 D1M2C-02: 上の2枚 K650-36・K650-32 はブラケットに隠れて横線が無い。柱の縦線は 1976.9〜2220.4 なので、
    #   境目 1940.9 は K650-36 の下面。上の区間 269.5 → 233.5、絵の寸法 347.5 → 311.5。2026-12-08 ユーザー指摘)
    vl = [v for v in _vlines(t) if fx - 500 < v[0] < fx + 16000]

    def vcount(y):
        return len({round(x, 1) for x, a, b in vl if min(abs(a - y), abs(b - y)) < 1})
    faces = []

    def by_rect(y0, m_, th):   # 板を板マークと違う厚さで描いた図面(D2M1C-15): 四角の辺が境目なら、板マークの板厚で面を出す
        r = _rect_plate(t, y0, th, fx)
        if not r:
            return False
        faces.append((y0, y0 + th) if abs(r[0] - y0) < 1.5 else (y0 - th, y0))
        if odd is not None and (m_, round(r[1] - r[0], 1), th) not in odd:
            odd.append((m_, round(r[1] - r[0], 1), th))
        return True
    for p, (m_, th) in zip(pts, pls):
        if not th:
            return None
        # 境目にいちばん近い線から(26-14 N1C-3 2FL: 境目 -4822.8 の近くに -4823.8 の線もあり、1 ずれていた。2026-12-07)
        base = sorted((h for h in hl if abs(h[0] - p) < 2), key=lambda h: abs(h[0] - p))
        if not base:
            vu, vd = vcount(p + th), vcount(p - th)
            if vu == vd:
                if by_rect(p, m_, th):
                    continue
                return None
            faces.append((p, p + th) if vu > vd else (p - th, p))
            continue
        def mate(y):   # 板厚だけ離れた横線の、境目の線と重なる長さ(いちばん長いもの。200 以下は 0)
            ov = [min(h[2], b_[2]) - max(h[1], b_[1]) for b_ in base for h in hl if abs(h[0] - y) < 1.5]
            return max([o for o in ov if o > 200], default=0)
        up, dn = mate(base[0][0] + th), mate(base[0][0] - th)
        # 上下どちらにも線があれば、重なりの長い方を板とみる(2節 D1M2C-08 旧図 261207 の E: 上面 1912.4 の 35 上に
        #   幅 325 の取り付けの線があり、板の下面 1876.4(幅 650)と見分けられなかった。2026-12-07)
        if up == dn:
            vu, vd = vcount(base[0][0] + th), vcount(base[0][0] - th)
            if vu == vd:
                if by_rect(base[0][0], m_, th):
                    continue
                return None
            up, dn = vu, vd
        up = up > dn
        y0 = base[0][0]
        faces.append((y0, y0 + th) if up else (y0 - th, y0))
    return faces


def _beam_depths(T, fx, lo, hi):
    """区間(lo〜hi)の近くに表記のある梁のせい(H-340・HY-1000 等)"""
    # テーパーの梁「BH-434～340x…」はせいの大きい側(26-14 N棟3節 N3C-14: C〜B の 440=434+6。2026-12-09)
    return [int(m.group(1)) for s, x, y, r, h in T for m in [re.match(r"[A-Z]*HY?-(\d+)(?:[-～]\d+)?x", s)]
            if m and fx - 500 < x < fx + 16000 and h <= 100 and lo - 1000 < y < hi + 1000]


def _beam_spans(t, T, chain, pls, fx):
    """梁を挟む板の組 [(下の板, 上の板, 梁のせい)](板は外ダイアの下からの番号)。短管リストの絵に、梁を挟む板の外面どうしの寸法を描くため
    (2026-12-08 ユーザー指示「取合う梁のサイズにダイアフラムが規定通り入っているか確認しやすく」)。
    梁(H・SH・BH 等。ブラケット BT は除く)の上下のフランジの線(せいだけ離れた横線の組で、端が板の端の近く)を探し、
    フランジの上の面より上で いちばん下の板・下の面より下で いちばん上の板を組にする(26-17 北伊丹 D1M2C-11 3FL: SH-700 は E の上面〜C の下面 720、
    SH-800 は F の上面〜D の下面 806、BH-900 は C の上面〜B の下面 906)。線で見つからない梁は、板の外面どうしがせい+5〜+6 の組(1組だけのとき)"""
    fc = _plate_faces(t, chain, pls, fx)
    if not fc:
        return []
    lo_y, hi_y = fc[0][0] - 60, fc[-1][1] + 60
    hl = [h[:3] for h in _hlines(t) if h[3] < 0.5]
    for _, pts in t.polylines:
        hl += [(a[1], min(a[0], b[0]), max(a[0], b[0])) for a, b in zip(pts, pts[1:]) if abs(a[1] - b[1]) < 0.5]
    hl = [h for h in hl if fx - 500 < h[1] < fx + 16000 and lo_y < h[0] < hi_y]
    # 板の端(板の面の高さにある幅 300〜2000 の横線の両端)
    edges = sorted({round(e, 1) for h in hl if 300 < h[2] - h[1] < 2000 and any(abs(h[0] - y) < 1 for f_ in fc for y in f_) for e in (h[1], h[2])})
    near = lambda x_: any(abs(x_ - e) < 45 for e in edges)
    out = []
    for d in sorted(set(_beam_depths(T, fx, fc[0][0], fc[-1][1]))):
        hit = None
        for a in hl:
            if a[2] - a[1] < 100 or not (near(a[1]) or near(a[2])):
                continue
            for b_ in hl:
                if abs(a[0] - b_[0] - d) < 0.6 and min(a[2], b_[2]) - max(a[1], b_[1]) > 50 and (near(b_[1]) or near(b_[2])):
                    up = [j for j in range(len(fc)) if fc[j][1] >= a[0] - 1]
                    dn = [i for i in range(len(fc)) if fc[i][0] <= b_[0] + 1]
                    if up and dn and dn[-1] < up[0] and 0 <= fc[up[0]][1] - fc[dn[-1]][0] - d <= 60:
                        hit = (dn[-1], up[0])
                        break
            if hit:
                break
        if not hit:
            # 梁せいに足す数は工事で違う(上3下3の+6・上2下4の+6・上2下3の+5 など。2026-12-08 ユーザー指摘)ので +5〜+6
            fit = [(i, j) for i in range(len(fc)) for j in range(i + 1, len(fc)) if 4.5 < fc[j][1] - fc[i][0] - d < 6.5]
            hit = fit[0] if len(fit) == 1 else None
        if hit and hit not in [(i, j) for i, j, _ in out]:
            out.append((hit[0], hit[1], d))
    return sorted(out)


def _bracket_depths(T, fx, lo, hi):
    """区間(lo〜hi)の近くに表記のあるブラケットのせい(BT-1010x300x12x12 等)。ブラケットのせいはダイアの外面どうしの寸法と同じ
    (26-17 北伊丹 2節 D1M2C-09・12: BT-1010 = D の上面〜G の上面 204+466+340。仕口が絡むので1つの短管。2026-12-07 ユーザー指示)"""
    #   テーパーのブラケット「BT-1315-1308.5x…」は見ない(D1M2C-01: 409+906=1315 だが、3F下(706=SH-700+6)と3FL(906=SH-900+6)の
    #   2つの短管に分かれる。2026-12-08 ユーザー指摘)
    return [float(m.group(1)) for s, x, y, r, h in T for m in [re.match(r"BT-(\d+(?:\.\d+)?)x", s)]
            if m and fx - 500 < x < fx + 16000 and h <= 100 and lo - 1000 < y < hi + 1000]


def _split_parts(nz, chain_all, bz, t, T, fx, TOL=60, lx=None, dep6=False, pls=None):
    """1つの階のダイア(下→上、内ダイアを除く)を短管ごとに分ける。区間(隣り合うダイアの間)に梁がかかる、または○PLの取り付けがあれば
    取り合いあり。取り合いの無い区間(長管)で分ける。短管は必ず上下のダイアがセット(区間1つ以上)。
    寸法の連なりと区間の数が合わないとき・取り合いが1つも無いときは、分けずにそのまま(従来どおり)"""
    if len(nz) < 3:
        return [nz]
    yl, yu = nz[0][0], nz[-1][0]
    # 区間の寸法(文字は区間の真ん中): いちばん下と上のダイアの間にあるものだけ(柱の端の区間を拾わない。1節 1C-01 2階)
    ch = [(i, c) for i, c in enumerate(chain_all) if yl - 80 < c[0] < yu + 30]
    if not ch:
        return [nz]
    if len(ch) == len(nz) - 1:
        idx = list(range(len(nz)))          # ダイア k = 区間の境目 k
    else:
        # 数が合わない(記号の無いダイアがある 1C-23 等): 区間の境目(寸法の連なりから)に、高さの近いダイアを当てる
        bnds = [ch[0][1][0] - ch[0][1][1] / 2] + [cy + v / 2 for _, (cy, v) in ch]
        idx = []
        for y, _s in nz:
            k = min(range(len(bnds)), key=lambda j: abs(bnds[j] - y))
            if abs(bnds[k] - y) > 300 or (idx and k <= idx[-1]):
                idx = None
                break
            idx.append(k)
        if idx is None and dep6:
            # 連なりの1つの区間の途中にあるダイア(26-16 EA2-1C-09 2FL の F: 連なりは 1006 とまとめて書き、610・396 は隣の列)は
            #   その区間の中(番号 j+0.5)として、残りのダイアを区間の境目に当てる(2026-12-04)
            idx = []
            for y, _s in nz:
                k = min(range(len(bnds)), key=lambda j: abs(bnds[j] - y))
                if abs(bnds[k] - y) > 150:
                    j = [j for j in range(len(bnds) - 1) if bnds[j] < y < bnds[j + 1]]
                    k = j[0] + 0.5 if j else None
                if k is None or (idx and k <= idx[-1]):
                    idx = None
                    break
                idx.append(k)
        if idx is None:   # ダイアの間ごとの寸法を取り直す(26-14 心斎橋 N1C-15)
            gc = _gap_chain(T, chain_all, nz, fx, lx) if lx is not None else None
            if not gc:
                return [nz]
            ch, idx = list(enumerate(gc)), list(range(len(nz)))
    cov = []
    for i, (cy, v) in ch:
        lo, hi = cy - v / 2, cy + v / 2
        ok = any(z0 - TOL <= lo and hi <= z1 + TOL for z0, z1 in bz) or \
            all(any(z0 - TOL <= p <= z1 + TOL for z0, z1 in bz) for p in [lo + (hi - lo) * k / 10 for k in range(1, 10)])
        if not ok and 0 < i < len(chain_all) - 1 and v < 1500:   # 柱の上下の端(次の節との継手)の区間は除く
            ok = _has_plate(t, T, fx, lo, hi, skip_marked=v >= 1000)
        cov.append(ok)
    # 梁のせい+6 にちょうど合う区間(続けて並ぶ区間の合計も)は取り合いあり(26-14 心斎橋: 梁の表記が梁の下に離れて書かれ、梁の範囲が取れない。
    #   346=H-340+6、1006=HY-1000+6(806+200)、806=HY-800+6)。断面記号の列が階ラベルより右の図面(26-14 の書き方)だけ
    #   (26-12 1節 1C-10 2階の長管 594 が別の梁 588+6 と同じ値になり、短管にしてしまうため)
    #   階ラベルが「2FL」の形(C の付かない形。26-16・26-17)の図面も(dep6。26-16 EA2-1C-09: 梁の表記が梁から離れて書かれ、梁の範囲が取れない。2026-12-04)
    # 連なりの境目が板の外面でない図面(26-14 N棟3節 N3C-14: 左の連なり 360・408 は C・B の下面まで。C の上面〜B の下面は 440=BH-434+6)は、
    #   板の外面どうしの寸法でも梁のせい+6 を見る(2026-12-09 ユーザー指示: 5F下 C〜B 440・コラム長さ 373)
    fc = None
    if pls and len(pls) == len(nz) and all(pls) and len(ch) == len(nz) - 1 and idx == list(range(len(nz))):
        fc = _plate_faces(t, [c for _, c in ch], [(None, th) for th in pls], fx)
    hl_ = [h[:3] for h in _hlines(t) if h[3] < 0.5 and h[2] - h[1] > 100 and fx - 500 < h[1] < fx + 16000] if fc else []

    hl_.sort()
    hy_ = [h[0] for h in hl_]
    fmemo = {}

    def _flange(d, a_, b_):   # 梁のフランジの線(せい d だけ離れた横線の組)が、板 a_ の下面〜板 b_+1 の上面の内側(端から 0〜60)にあるか
        k_ = (d, a_, b_)
        if k_ not in fmemo:
            lo_f, hi_f = fc[a_][0], fc[b_ + 1][1]
            us = hl_[bisect.bisect_left(hy_, hi_f - 60):bisect.bisect_right(hy_, hi_f)]
            ws = hl_[bisect.bisect_left(hy_, lo_f):bisect.bisect_right(hy_, lo_f + 60)]
            fmemo[k_] = any(abs(u[0] - w[0] - d) < 0.6 and min(u[2], w[2]) - max(u[1], w[1]) > 50 and 0 <= hi_f - u[0] <= 60 and 0 <= w[0] - lo_f <= 60
                            for u in us for w in ws)
        return fmemo[k_]
    for a_ in (range(len(ch)) if (lx is not None and lx > fx) or dep6 else []):
        for b_ in range(a_, len(ch)):
            lo = ch[a_][1][0] - ch[a_][1][1] / 2
            tot = sum(c[1] for _, c in ch[a_:b_ + 1]); hi = lo + tot
            tots = [tot] + ([round(fc[b_ + 1][1] - fc[a_][0], 1)] if fc else [])
            # 板の面が分かるとき、そのせいの梁のフランジの線がどこかの板の組の間に見つかれば、線のある組だけ(N3C-14: C の下面〜F の上面も
            #   たまたま 806 で、D〜C の長管 328 を短管にしていた。HY-800 のフランジ -7993・-8793 は D の下面〜G の上面の内側)
            ds = [d for d in _beam_depths(T, fx, lo, hi) if any(abs(tt - d - 6) <= 1 for tt in tots)]
            if fc and ds:
                ds = [d for d in ds if _flange(d, a_, b_) or not any(_flange(d, i, j) for i in range(len(ch)) for j in range(i, len(ch)))]
            if ds or any(abs(tot - d) <= 1 for d in _bracket_depths(T, fx, lo, hi)):
                for k in range(a_, b_ + 1):
                    cov[k] = True
    runs, cur = [], []
    for k, c in enumerate(cov):
        if c:
            cur.append(k)
        elif cur:
            runs.append(cur); cur = []
    if cur:
        runs.append(cur)
    parts = []
    for r in runs:   # 区間 r[0]〜r[-1] = 境目 r[0]〜r[-1]+1。両端にダイア(板マーク)のあるものだけ短管
        if r[0] in idx and r[-1] + 1 in idx:
            parts.append([z for z, k in zip(nz, idx) if r[0] <= k <= r[-1] + 1])
    if not parts:
        return [nz]
    # どの短管にも入らなかったダイア(柱の上端など)は、いちばん近い短管に足す(図面のダイアは全部どれかの短管に入る。
    # ユーザー指示 2026-11-25: 1C-01・1C-25 の上端のL断面、1C-25 1階のD断面。提出済みExcelはここが漏れている)
    pos = {id(z): i for i, z in enumerate(nz)}
    while True:
        inn = {id(z) for p in parts for z in p}
        lone = [z for z in nz if id(z) not in inn]
        if not lone:
            break
        z = lone[0]
        p = min(parts, key=lambda p: min(abs(z[0] - p[0][0]), abs(z[0] - p[-1][0])))
        a, b = min(pos[id(p[0])], pos[id(z)]), max(pos[id(p[-1])], pos[id(z)])
        parts[parts.index(p)] = nz[a:b + 1]
    return parts


FL_RE = r"(?:\d+|R|PH\d*)FL"   # 階ラベル「2FL」「RFL」「PHFL」(C の付かない形)


def extract(L, Z, full, sec, order_rows, progress=None):
    """extract2.py と同じ。戻り値 (blocks, log)"""
    res, log = [], []
    TMAP = {}   # 板厚の補い(断面図で板厚が読めない板): 注文書キャッシュの板厚
    PDIM = {}   # 板の短い辺(注文書キャッシュの縦横)。テーパーの柱を見分けるのに使う
    for _r in order_rows:
        if len(_r) > 15 and _isdia(_r[12]):
            try: TMAP.setdefault(_r[12], int(float(_r[15])))
            except ValueError: pass
        if len(_r) > 17 and _isdia(_r[12]):
            try: PDIM.setdefault(_r[12], min(float(_r[16]), float(_r[17])))
            except ValueError: pass
    for k_, key in enumerate(sorted(full)):
        f = full[key]
        no = key.split("-")[-1]
        head = key.rsplit("-", 1)[0] if "-" in key else Z   # 頭が複数のとき鍵は「EB1-1C-01」
        dwg = f"{head}-{no}"
        if progress: progress("図面を読んでいます", k_, len(full), f)
        T = L.texts(f)
        TA = L.texts(sec[key]) if key in sec else T
        # めっきの製品(図面に「製品めっき」。26-14 心斎橋 N1C-11)。短管リストに「メッキ製品」と書く(2026-12-08 ユーザー指示)。
        #   「めっき範囲」「溶融亜鉛めっき」だけの一部めっき(N1C-15)は含めない
        plating = any(re.search(r"製品\s*(?:めっき|メッキ|ﾒｯｷ)", s) for s, x, y, r, h in T)
        ZH = head.split("-")[-1]   # 柱符号の頭(「WA1-1C」の図面でも「1C」)
        syms = sorted({s for s, x, y, r, h in T if re.fullmatch(ZH + r"(?:-[A-Z])?[A-Z0-9]+", s) and h >= 110})
        if not syms and re.match(r"[A-Z]+\d+C$", ZH):   # 図番の頭「N1C」・柱符号「1CN1NA」(26-14 心斎橋 N棟)
            syms = sorted({s for s, x, y, r, h in T if re.fullmatch(ZH.lstrip("ABCDEFGHIJKLMNOPQRSTUVWXYZ") + r"[A-Z0-9]+[上下]?", s) and h >= 110})   # 「1CN5ND上」(1節の中で分けた柱)
            if not syms:   # 「5C21-N4ANA1」の形(26-14 心斎橋 N棟5節 NT5C-1〜4。図番の頭「NT5C」。2026-12-09)
                syms = sorted({s for s, x, y, r, h in T if re.fullmatch(ZH.lstrip("ABCDEFGHIJKLMNOPQRSTUVWXYZ") + r"[A-Z0-9]+-[A-Z0-9]+", s) and h >= 110})
        if any("-" in s for s in syms):   # 「1C-X17Y5」の形(製品名)があれば、横の「1C2」(符号)は使わない(26-16)
            syms = [s for s in syms if "-" in s]
        # 製品名(柱符号)は全アプリ共通の抽出で読む(2026-12-24)。上の読み方は照合用で、違えば案内に出す
        no_, marks = L.products(f)
        if marks and syms and marks != syms:
            L.name_ng.append(f"{dwg}: 柱符号が、以前の読み方({'・'.join(syms)})と違います。共通の抽出の {'・'.join(marks)} を使いました")
        elif syms and not marks:
            L.name_ng.append(f"{dwg}: 柱符号を共通の抽出で読めません。以前の読み方の {'・'.join(syms)} を使いました")
        elif not marks:   # どちらの読み方でも読めない(26-19 KN1-3C-01: 部材の表に柱名が無い)。推測で補わず知らせる(2026-12-25)
            L.name_ng.append(f"{dwg}: 柱符号を読めません。空欄のままです")
        syms = marks or syms
        if no_ and not _short_no(no_).endswith(_short_no(dwg)):
            L.name_ng.append(f"{dwg}: 図面に書かれた図番は {no_} です。ファイル名の {dwg} を使いました")
        qty = [s for s, x, y, r, h in T if re.fullmatch(r"[0-9０-９]+台", s) and h >= 110]
        fl_all = [(s, x, y) for s, x, y, r, h in T if re.fullmatch(r"C\dFL", s) and h >= 110]
        cstyle = bool(fl_all)   # 階ラベル「C2FL」の形(26-12)
        if not fl_all:   # 「2FL」「1FL」の形(26-16。文字の高さ105)。屋上「RFL」・塔屋「PHFL」「PH1FL」も(26-16 3節 EA1-3C-01。2026-12-02 ユーザー指示)
            fl_all = [(s, x, y) for s, x, y, r, h in T if re.fullmatch(FL_RE, s) and h >= 100]
        if not fl_all:   # 文字の高さ90(26-14 心斎橋)・84(26-17 北伊丹)。いちばん左の列だけ使う(断面図の中の「2FL」を使わない)
            fl_all = [(s, x, y) for s, x, y, r, h in T if re.fullmatch(FL_RE, s) and h >= 80]
        if not fl_all:
            log.append(f"{dwg}: 階ラベル無し"); continue
        fx = min(x for s, x, y in fl_all)
        fls = sorted([(y, s) for s, x, y in fl_all if abs(x - fx) < 500])
        _fy0, _fy1 = min(y for y, s in fls) - 2500, max(y for y, s in fls) + 2500   # 表題欄の文字(26-14 心斎橋の「H」「B」)を断面記号にしない
        # 高さの違う記号が2つ以上ある列だけ(26-14 心斎橋 N棟2節 N2C-5・N2C-12: 2FL が図面の下の方にあり、表題欄の「B」「H」「T」(同じ高さ)を
        #   断面記号の列と読んで短管が1つも出なかった。2026-12-09 ユーザー指摘)
        _lxy = [(round(x), round(y)) for s, x, y, r, h in T if re.fullmatch(r"[A-Z]", s) and fx - 700 < x <= fx and _fy0 < y < _fy1]
        lx = [x for x, y in _lxy] if len({y for x, y in _lxy}) >= 2 else []
        # 左の列の記号が断面図の題「○ SEC」の記号と1つも合わず、階の高さの範囲にも無ければ、その列は使わない
        #   (26-14 心斎橋 N棟3節 N3C-12: 左上の詳細図 a・f 断面の矢印「D・E・F」を断面記号の列と読み、5FL の短管が1つも出なかった。2026-12-09 ユーザー指摘)
        # 断面の題「A SEC」の記号と SEC は文字の箱の中央で比べる(2026-12-22 から。以前は記録の座標。SEC はほとんど中央の基準)
        _sp0 = [(b.cx, b.cy) for b in TA if b[0] == "SEC"]
        _sl0 = {a[0] for a in TA if re.fullmatch(r"[A-Z]", a[0]) and any(abs(a.cy - sy) < 5 and 0 < sx - a.cx < 400 for sx, sy in _sp0)}
        if lx and _sl0 and not any(s in _sl0 for s, x, y, r, h in T if re.fullmatch(r"[A-Z]", s) and fx - 700 < x <= fx and _fy0 < y < _fy1
                                   and fls[0][0] - 300 < y < fls[-1][0] + 300):
            lx = []
        if not lx:   # 断面記号の列が階ラベルより右(26-14 心斎橋: 階ラベルの右 約1900)。断面図の「○ SEC」にある記号だけ
            lx = [round(x) for s, x, y, r, h in T if re.fullmatch(r"[A-Z]", s) and s in _sl0 and fx < x < fx + 2500 and abs(r) < 0.05 and _fy0 < y < _fy1]
        if not lx:
            log.append(f"{dwg}: 断面記号無し"); continue
        lx = max(set(lx), key=lx.count)
        _lt, _ltall = {}, collections.defaultdict(list)
        for b in T:  # 断面記号: 柱の左の列(少し横にずれて書かれたものも拾う。同じ記号が2つあれば列に近い方)
            # 横は文字の左端(列の位置 lx と同じ)、高さは文字の箱の中央(2026-12-22 から。以前は記録の座標)
            s, x, y = b[0], b.ox, b.cy
            # 右に寄せて書かれた記号も(1C-26 H)。「E1」「K1」の形も(1節 1C-23)。「DA」「BA」の形も(26-16 EA2-1C-09。2026-12-04)
            # 階ラベルより 2500 以上下(表題欄)の記号は使わない(26-14 心斎橋 N棟5節 NT5C-2・4: 表題欄の「B」が列に近く、
            #   列から 460 左に書いた断面 B を取らず、下の短管が出なかった。2026-12-09)
            # 材質の印「N □B」の中の文字も使わない(NT5C-4: サイズ表記の前の「N B」の B が列に近かった)
            if re.fullmatch(r"[A-Z][0-9A-Z]?", s) and lx - 600 < x < lx + 500 and y > _fy0 and not any(
                    a[0] in ("N", "T", "P", "R") and abs(a.cy - y) < 5 and 80 < x - a.ox < 140 for a in T):
                _ltall[s].append((abs(x - lx), y))
                if s not in _lt or abs(x - lx) < _lt[s][0]:
                    _lt[s] = (abs(x - lx), y)
        # 同じ記号が列の上にもう1つ(高さが離れて)書かれていれば両方使う(26-16 EA2-1C-09: 断面 C が 2F下 の2か所。2026-12-04 ユーザー指示)
        letters = sorted({(y, k) for k, v in _lt.items() for d, y in _ltall[k] if abs(d - v[0]) < 5 and (y == v[1] or abs(y - v[1]) > 300)})
        secmark = {}
        secs = []
        for b in TA:
            s_, x, y = b[0], b.cx, b.cy   # 断面の題は文字の箱の中央で(上の _sp と同じ)
            if s_ == "SEC":
                lab = [a for a in TA if re.fullmatch(r"[A-Z][0-9A-Z]?", a[0]) and abs(a.cy - y) < 5 and 0 < x - a.cx < 400]   # 「E1」「K1」の形も(1節 1C-23)。「DA」も(26-16 EA2-1C-09)
                if lab:
                    secs.append((lab[0][0], x, y))
        pairs_ = []
        for b in TA:
            s_, x, y = _dymark(b[0]), b.cx, b.cy   # 板マークは文字の箱の中央で、断面の題(中央)と結ぶ(2026-12-22 から)
            if not s_:
                continue
            pl = [a for a in TA if re.fullmatch(r"PL-\d+", a[0]) and 0 < a[2] - y < 200 and abs(a[1] - x) < 300]
            t_ = int(min(pl, key=lambda a: a[2] - y)[0][3:]) if pl else None
            for Lb, sx, sy in secs:
                # 板マークは断面記号より上(26-16 EB2-1C-01 断面B は 77 上に書かれている。以前の下限 100 では結べず、ダイアが1枚抜けた)
                # 断面記号と同じ高さに書かれた板マークも(26-17 北伊丹 B2M1C-15 断面D の K650-28 は 0.3 下、
                #   D2工区1節 D2M1C-04 断面E の K650-28 は 13 下。以前の下限 5 では結べず E が抜け、-05 と違う短管になっていた。2026-12-08 ユーザー指摘)
                # 断面の題「C SEC」の横に書かれた板マークも(26-14 N棟2節 N2C-16 断面C の <ADF2> は 40.5 下、N2C-15 の <ADF1> は 42 下。
                #   以前の下限 20 では結べず、N2C-16 は真ん中の板が抜け、N2C-15 は 3FL の短管が出なかった。2026-12-09 ユーザー指摘)
                # 断面の題より下の、断面図の右下の引き出し線の先に書かれた板マークも(26-14 N棟3節 N3C-14 断面D の <ADF24> は 226 下。2026-12-09)
                # 上下の範囲は板マークの箱の、題に近い辺で測る(中央では左上の基準の <ADF24> が 271 下になり、範囲から外れていた。2026-12-22)
                ye = b.top if y < sy else b.bottom
                if -250 < ye - sy < 2700 and -1700 < x - sx < 1700:
                    pairs_.append((math.hypot((x - sx) - 800, (y - sy) - 500), (round(x), round(y)), Lb, s_, t_))
        used = set()
        for d_, key, Lb, s_, t_ in sorted(pairs_):  # 近い組から順に、板マークと断面記号を1対1で結ぶ
            if key in used or Lb in secmark:
                continue
            used.add(key); secmark[Lb] = (s_, t_, d_, key)
        # 結べなかった断面記号: 隣が先に取った板マークを、その隣が別の余った板マークに付け替えられるなら付け替える(3節 3C-02 F・G)
        edges = collections.defaultdict(list)
        for d_, key, Lb, s_, t_ in sorted(pairs_):
            edges[Lb].append((d_, key, s_, t_))
        owner = {v[3]: k for k, v in secmark.items()}
        def _aug(Lb, seen):
            for d_, key, s_, t_ in edges[Lb]:
                if key in seen:
                    continue
                seen.add(key)
                if key not in owner or _aug(owner[key], seen):
                    owner[key] = Lb; secmark[Lb] = (s_, t_, d_, key)
                    return True
            return False
        if len(used) < len({p[1] for p in pairs_}):   # 余った板マークがあるときだけ
            for Lb in sorted({p[2] for p in pairs_} - set(secmark)):
                _aug(Lb, set())
        used = set(owner)
        # 2回目: まだ結べていない板マークと断面記号だけ、上下に離れた所(2700〜4000)まで探す(大きい断面図。1節 1C-26 ODY34H・1C-15 ODY11H。
        #   26-16 2節 EB3-2C-02 の F の ND24 は梁の取り付けまで描いた断面図で 3696 上。以前の上限 3600 では結べず、3FL の短管が 300 だけになっていた。2026-12-04)
        pairs2 = []
        for b in TA:
            s_, x, y = _dymark(b[0]), b.cx, b.cy
            if not s_ or (round(x), round(y)) in used:
                continue
            pl = [a for a in TA if re.fullmatch(r"PL-\d+", a[0]) and 0 < a[2] - y < 200 and abs(a[1] - x) < 300]
            t_ = int(min(pl, key=lambda a: a[2] - y)[0][3:]) if pl else None
            for Lb, sx, sy in secs:
                if Lb not in secmark and 2700 <= y - sy < 4000 and -1700 < x - sx < 1700:
                    pairs2.append((math.hypot((x - sx) - 800, (y - sy) - 500), (round(x), round(y)), Lb, s_, t_))
        for d_, key, Lb, s_, t_ in sorted(pairs2):
            if key in used or Lb in secmark:
                continue
            used.add(key); secmark[Lb] = (s_, t_, d_, key)
        secmark = {k: v[:2] for k, v in secmark.items()}
        if not secmark and secs and not any(_dymark(a[0]) for a in TA):
            # 断面図はあるのに板マークが1つも書かれていない図面(26-16 WA2-1C-03 261124版)。読み込み後の案内で知らせる(2026-11-26 ユーザー指示)
            log.append(f"{dwg}: 板マークが無い")
            continue
        if not secmark and secs:   # 板マークの形の文字はあるが、どの断面図とも結び付かない(26-19 KN1-3C-01、26-16 WA2-1C-03 の胴縁の板 MCDD1)。
            # ダイアの板マークが無い図面と同じ案内に、その文字を添えて出す(2026-12-25)
            L.far_marks[dwg] = sorted({_dymark(a[0]) for a in TA if _dymark(a[0])})
            log.append(f"{dwg}: 板マークが無い")
            continue
        [TMAP.setdefault(m, t_) for m, t_ in secmark.values() if t_]
        view = [a for a in T if fx - 2000 < a[1] < fx + 12000]
        # 立面図のめっき抜き孔の高さ(部分めっきの柱。26-14 心斎橋 N棟4節 N4C-2・3・4・7: RFL より上の □-350 はめっき、下の □-700 はめっきでない)
        holes = [a[2] for a in view if re.search(r"(?:めっき|メッキ|ﾒｯｷ)抜き?孔", a[0])]
        # 板マークの付いた断面記号を高さ順に並べ、間隔が1500以上空いたところで階を分ける
        ml = [(y, s_) for y, s_ in letters if s_ in secmark]
        groups = []
        for it in ml:
            if groups and it[0] - groups[-1][-1][0] < 1500: groups[-1].append(it)
            else: groups.append([it])
        # 階のダイアの組を、取り合い(梁・○PL)のある区間だけの短管に分ける(取り合いの無い区間=長管をはさめば「-上」「-下」)
        bz, chain_all = _beam_zones(L.load(f), T, fx), _chain_col(T, fx, lx, [z for z in letters if z[1] in secmark and not _isinner(secmark[z[1]][0])])   # 内ダイアの記号は連なりの区切りでない(26-17 B2M1C-13 断面D)
        work, touched = [], set()   # touched: 短管が階の線にかかる階(その図面の中で)
        for zone0 in groups:
            nz = [z for z in zone0 if not _isinner(secmark[z[1]][0])]  # 内ダイア(OUDY・K65-32-19K)は短管を区切らない
            if len(nz) < 2:
                continue
            parts = _split_parts(nz, chain_all, bz, L.load(f), T, fx, lx=lx, dep6=not cstyle,
                                 pls=[secmark[s][1] or TMAP.get(secmark[s][0]) for y, s in nz])
            # 3つ以上に分かれた階(26-14 心斎橋 N1C-15: 2FL の上の小梁・2FL・下の小梁): 柱符号に「-上」等を付けず、
            #   階の基準(FL)にいちばん近い短管を「2F」、それより上を「2F上」、下を「2F下」に分ける(2026-11-26 ユーザー指示)
            # 「2F上」「2F下」の短管もシートは 2FL(表の名前は通し番号のまま、柱符号の右に「2F下-1」。2026-12-04 ユーザー指示)
            flx = {}   # 区間の番号 → (シートの階, 場所「2F下」等)

            def _fd(p, fy0):   # 区間と階ラベルの高さの離れ(区間の中なら0)
                return 0 if p[0][0] - 1 <= fy0 <= p[-1][0] + 1 else min(abs(fy0 - p[0][0]), abs(fy0 - p[-1][0]))

            def _base(f_):
                return f_[:-1] if f_.endswith("FL") else f_
            # 26-14 の書き方(断面記号の列が階ラベルより右)の図面は、区間2つでも同じ(N棟3節 N3C-14: G〜B が 5FL、J〜H が「5F上」。2026-12-09 ユーザー指示)
            if len(parts) >= 3 or (len(parts) == 2 and lx > fx):
                fy0, fl0 = min(fls, key=lambda f_: abs(f_[0] - zone0[-1][0]))
                dist = [_fd(p, fy0) for p in parts]
                mi = dist.index(min(dist))
                flx = {pi: (fl0, None if pi == mi else _base(fl0) + ("上" if pi > mi else "下")) for pi in range(len(parts))}
            else:
                # 階の線にかからない(階ラベルから1000以上離れた)短管: すぐ上の階の「○F下」(26-16 EA2-1C-09 の 2FL の下の梁2か所。2026-12-04 ユーザー指示)。
                #   区間2つで片方だけ階にかかるときは、もう片方を「○F下」に。ただし階ラベル「C2FL」の形(26-12)は今までどおり柱符号に「-上」「-下」
                #   (26-12 1節 1C-04 等の 594・306 の正解は「-下」。かからない側が階の線の近い図面も今までどおり)
                far = [min(_fd(p, fy0) for fy0, f_ in fls) >= 1000 for p in parts]
                touch = [min(_fd(p, fy0) for fy0, f_ in fls) < 500 for p in parts]
                if any(far) and (all(far) or (len(parts) == 2 and sum(touch) == 1 and not cstyle)):
                    for pi, p in enumerate(parts):
                        if not far[pi]:
                            fy0, fl0 = min(fls, key=lambda f_: _fd(p, f_[0]))
                            flx[pi] = (fl0, None)
                            continue
                        above = [f_ for f_ in fls if f_[0] > p[-1][0]]
                        if not above:
                            flx = {}
                            break
                        fl0 = min(above)[1]
                        flx[pi] = (fl0, _base(fl0) + "下", True)
            for p in parts:
                touched |= {f_ for fy0, f_ in fls if _fd(p, fy0) < 500}
            for pi, part in enumerate(parts):
                suf = "" if len(parts) == 1 or flx else ("上" if pi == len(parts) - 1 else ("下" if pi == 0 else "中"))
                work.append((part, [z for z in zone0 if part[0][0] - 1 <= z[0] <= part[-1][0] + 1], suf, flx.get(pi)))
        res0, phr_fl = len(res), None   # phr_fl: 塔屋の短管を入れた階(「P6FL」)。その図面のほかの短管も同じシートに
        for zone, allz, suf, flo in work:
            fy, fl = min(fls, key=lambda f_: abs(f_[0] - zone[-1][0]))
            pos = None
            if flo:
                fl, pos = flo[:2]
                if flo[2:] and fl not in touched:
                    # その図面に階の線にかかる短管が無い(26-16 EB3-2C-02: 3FL の F に板マークが無く、すぐ下の 300 が 3FL の短管)は今までどおり
                    pos = None; fl = min(fls, key=lambda f_: abs(f_[0] - zone[-1][0]))[1]
            # 塔屋の屋根の梁(符号「PHRG21G」等)の所の短管で、どの階ラベルからも 1000 以上離れていれば「PHRFL」
            #   (26-14 心斎橋 N棟5節: 階ラベルは RFL と P6FL だけで、RFL の約5100上の板の組が RFL に入っていた。2026-12-09 ユーザー指示)
            if (min(abs(fy_ - y_) for fy_, f_ in fls for y_, s_ in (zone[0], zone[-1])) >= 1000
                    and any(re.fullmatch(r"PHR[A-Z]*\d+[A-Z]*", a[0]) and zone[0][0] - 1000 < a[2] < zone[-1][0] + 1000 for a in T if fx - 2000 < a[1] < fx + 12000)):
                # 上に塔屋の階ラベル「P6FL」があれば、シートは「P6FL」・柱符号の右(S列)に「P6FL下-1」。その図面の RFL の短管も同じ「P6FL」のシートに
                #   (3つの表を1つのシートに。2026-12-09 ユーザー指示。階ラベル「P6FL」は FL_RE に入れていない=ほかの階の決まりは変えない)
                pfl = [(y_, s_) for s_, x_, y_, r_, h_ in T if re.fullmatch(r"P\d+FL", s_) and h_ >= 80 and abs(x_ - fx) < 500 and y_ > zone[-1][0]]
                if pfl:
                    fl = min(pfl)[1]; pos = fl + "下"; phr_fl = fl
                else:
                    fl, pos = "PHRFL", None
            (yl, sl), (yu, su) = zone[0], zone[-1]
            lo, lo_t = secmark[sl]; up, up_t = secmark[su]
            lo_t = lo_t or TMAP.get(lo); up_t = up_t or TMAP.get(up)
            mid = (yl + yu) / 2
            cands = sorted({float(a[0]) for a in view if _num(a[0]) and abs(a[3] - 1.57) < 0.05 and abs(a.by - mid) < 300})
            fin = din = None
            if up_t and lo_t:
                pairs = [(a, b) for a in cands for b in cands if abs(a - b - up_t - lo_t) < 0.6]
                if pairs:
                    fin, din = max(pairs)
                elif cands:  # D内々が書かれていない階: 仕上がりの連なりの列の数字(無ければ梁のせい+6、それも無ければ一番大きい数字)から板厚を引く
                    one = [c for c in chain_all if yl < c[0] < yu]   # 柱の全長(11093)を仕上がりにしない(3節 3C-10 等の7階)
                    # 梁のせい+6 にちょうど合う数字(26-14 心斎橋 N1C-12: 連なりが取れず、梁の横の 1420 を拾っていた。正しくは 1006=梁1000+6)
                    bfit = [c for c in cands if any(abs(c - d - 6) <= 1 for d in _beam_depths(T, fx, yl - 1500, yu + 1500))] if lx > fx else []   # 26-14 の書き方の図面だけ
                    fin = one[0][1] if len(one) == 1 else (max(bfit) if bfit else max(cands)); din = fin - up_t - lo_t
            if suf and len(zone) == 2 and up_t and lo_t:   # 上下に分けた短管(板2枚): 仕上がりはその区間の寸法(1節 1C-13 下=594)
                one = [c for c in chain_all if yl - 200 < c[0] < yu + 200]
                if len(one) == 1:
                    fin = one[0][1]; din = fin - up_t - lo_t
            if len(zone) == 2 and up_t and lo_t and fin:
                # 板2枚の短管で、連なりの境目が板の外面でないもの(26-14 N棟3節 N3C-14 5F下: 連なり 408 は C の下面〜B の下面)は、
                #   板の外面どうし(C の上面〜B の下面 440)を仕上がりにする。差が板厚に合うときだけ(2026-12-09 ユーザー指示 コラム長さ 373)
                one = [c for c in chain_all if yl - 200 < c[0] < yu + 200 and abs(c[1] - fin) < 0.6]
                fc_ = _plate_faces(L.load(f), one, [(lo, lo_t), (up, up_t)], fx) if len(one) == 1 else None
                if fc_:
                    outer = round(fc_[1][1] - fc_[0][0], 1)
                    if any(abs(outer - fin - th) < 0.6 for th in (lo_t, up_t)):
                        fin = outer; din = fin - up_t - lo_t
            # 短管のサイズ(2026-12-04 ユーザー指示): ①短管の中(文字か引き出し線の先が上下の板の間)の□表記 → ②無ければ直下の□表記。
            #   上の柱のサイズは見ない。コラム(□)の短管に梁の H・BH のサイズを書かない。
            #   板の高さは断面記号より 40〜100 下(全工事で測った)なので、短管の中 = 下の記号−120 〜 上の記号−30
            ldr0 = _leader_targets(L, f)
            sqs = _size_pick([a for a in view if a[0].startswith("□-")], ldr0, yl - SIZE_LO, yu - SIZE_UP, mid)
            # いちばん下の板のすぐ下の柱のサイズ(手配間違いの判定で、下の板に接する柱として見る)。
            #   26-17 北伊丹 D2M3C-18 4FL: 短管 □-550 の下の板 B(K600-40)は、下の柱 □-600x600x25 に合わせた板(□-550 に対して出寸法 55)。
            #   以前は短管の □-550 だけと比べて手配間違いの疑いと出していた(2026-12-08 ユーザー確認「下側のダイアフラムは正しい」)
            #   26-17 北伊丹 D1工区3節 D1M3C-01・02・07 4FL(2026-12-08 ユーザー「マークも手配もOK、出寸法が55になるだけ」): 下の柱 □-600 の表記は
            #   引き出し線の先が板より約3300下で、3000までしか探さず見つからなかった(-02)。柱でない □-100x100x3.2 を下の柱と読んでいた(-01・-07)。
            #   → 柱の太さの表記(外寸200以上)だけを、6000下まで探す
            cb = _size_pick([a for a in view if re.fullmatch(r"□-\d+(?:-\d+)?x.*", a[0]) and int(re.match(r"□-(\d+)", a[0]).group(1)) >= 200],
                            ldr0, yl - SIZE_LO - 80, yl - SIZE_LO - 80, yl - SIZE_LO - 80, below=COL_BELOW)
            col_below = _side(cb[0].replace("x", "*"), False) if cb else None
            # H形鋼の柱(26-14 心斎橋 N棟5節 塔屋の C21 H-300x300x10x15。2026-12-09 ユーザー指示「BH柱と同じ扱い」): 柱の符号「C21」のすぐ下の H 表記。
            #   梁の H 表記(符号「PHRG21G」等)・別の部材「CD21」の BH 表記は使わない
            colh = [a for a in view if re.fullmatch(r"H-\d+x\d+x[\d.]+x[\d.]+", a[0]) and any(
                re.fullmatch(r"C\d+", c[0]) and 50 < c[2] - a[2] < 200 and -400 < a[1] - c[1] < 400 for c in view)] if not sqs else []
            size = [sqs] if sqs else (colh or [a for a in view if a[0].startswith("BH-") and abs(a[2] - mid) < 1800])
            size_rec = min(size, key=lambda a: abs(a[2] - mid)) if size else None
            size = size_rec[0].replace("x", "*") if size else None
            # 上下の板の大きさが違い、その差に合うテーパーの表記(□-1000～900 なら差100)が近くにあれば、テーパーの柱(2026-11-26 ユーザー指摘、26-16 EB1-1C-03 等)。
            #   いちばん近い表記は上の板より上にある次の節の□-900 のことがあり、板が 1060角(□-1000 用)なのに□-900 の直線の柱にしていた
            if size and re.fullmatch(r"□-\d+\*\d+\*[\d.]+", size) and PDIM.get(lo) and PDIM.get(up) and PDIM[lo] - PDIM[up] > 1:
                tps = [a for a in view if abs(a[2] - mid) < 1800 and re.fullmatch(r"□-(\d+)-(\d+)x\d+-\d+x[\d.]+", a[0])
                       and abs(int(a[0][2:].split("-")[0]) - int(a[0][2:].split("-")[1].split("x")[0]) - (PDIM[lo] - PDIM[up])) < 1]
                if tps:
                    size_rec = min(tps, key=lambda a: abs(a[2] - mid))
                    size = size_rec[0].replace("x", "*")
            mat, mat_mark = material_of(L, f, T, size_rec) if size_rec and size.startswith("□") else (None, "")
            # BH柱: 柱のサイズ表記の列(立面の中央)にある、その階より下で一番近いBH表記を使う
            colbh = [a for a in view if re.fullmatch(r"BH-\d+x\d+x\d+x\d+", a[0]) and fx + 4500 < a[1] < fx + 7500 and a[2] < mid] if not colh else []
            bh = max(colbh, key=lambda a: a[2])[0].replace("x", "*") if colbh else None
            if not sqs and bh:
                size = bh
                rec = max(colbh, key=lambda a: a[2])
                mat, mat_mark = material_of(L, f, T, rec, BH_MATERIAL)   # BHも左の印(○Ｂ=SN490B)
            if colh:
                # 引き出し線の先が短管の中にある H 表記があれば、その表記のサイズと材質。印が無ければ凡例の「無印」= SS400
                #   (26-14 心斎橋 N棟5節 P6FL下: 別の立面図の H-300x300x10x15 が短管を指していて無印。柱の符号「C21」の下の表記は N□B=SN400B。
                #   2026-12-09 ユーザー指示「無印なので SS400」)
                hin = [a for a in view if re.fullmatch(r"H-\d+x\d+x[\d.]+x[\d.]+", a[0]) and (a[0], a[1], a[2]) in ldr0
                       and yl - SIZE_LO <= ldr0[(a[0], a[1], a[2])][1] <= yu - SIZE_UP]
                if hin:
                    size_rec = min(hin, key=lambda a: abs(ldr0[(a[0], a[1], a[2])][1] - mid))
                    size = size_rec[0].replace("x", "*")
                    mat, mat_mark = material_of(L, f, T, size_rec, BH_MATERIAL)
                    if mat_mark == "印なし":
                        mat, mat_mark = "SS400", "無印"
            if colh and not mat:
                mat, mat_mark = material_of(L, f, T, size_rec, BH_MATERIAL)
            if colh and up_t and lo_t and len(zone) == 2:
                # H形鋼の柱の板(PL-25 の四角で描いた通しの板)の外面どうしを立面図の線から(NT5C-1 の下の 446: 連なりの数字が列から 30 ずれ、
                #   梁の寸法 440・390 を仕上がりと内々に拾っていた。NT5C-3 は 695・645)
                _rl = [_plate_rect_near(L.load(f), y_, th_, fx) for (y_, s_), th_ in ((zone[0], lo_t), (zone[-1], up_t))]
                if all(_rl) and _rl[1][1] > _rl[0][0]:
                    fin = round(_rl[1][1] - _rl[0][0], 1); din = round(fin - up_t - lo_t, 1)
            if _is_hcol(size) and not mat:
                # BH柱で印が読めないとき(選んだ表記に印が無い・1階はBHをサイズ探しで見つけた): 柱と同じサイズの表記のうち、
                # 印のあるものを高さの近い順に見る(梁のBH表記は使わない。1節 1C-14・1C-24)
                for a in sorted([a for a in T if a[0].replace("x", "*") == size], key=lambda a: abs(a[2] - mid)):
                    m2 = material_of(L, f, T, a, BH_MATERIAL)
                    if m2[0]:
                        mat, mat_mark = m2
                        break
            Ln = None if din is None else (din - 10 if (size or '').startswith('□') else din)
            # 板が3枚以上の階: 仕上がりの寸法の連なり(下から)を区間に分け、区間ごとのサイズと長さを出す
            pls = [(secmark[s][0], secmark[s][1] or TMAP.get(secmark[s][0])) for y, s in zone]  # 下→上
            segs = [(size, Ln)]
            chainv = [fin]
            taper_top, seg_mats = False, None
            th_ng = []
            beam_spans = []
            main_by = main_m = None   # 主区間の決め方(D内々・梁+6・長い方・上から2番目)。推定は読み込み後の案内に出す
            if len(pls) > 2:
                # 仕上がりの連なりの列(数字のいちばん多い列)だけを使う(隣の列の「200」等を拾わない。1節 1階)
                chain = [c for c in chain_all if yl - 200 < c[0] < yu + 200]
                if len(chain) != len(pls) - 1:   # 上のダイアの外の区間まで拾ったとき(1節 1C-24・1C-25 2階)は、ダイアの間だけで取り直す
                    chain = [c for c in chain_all if yl - 80 < c[0] < yu]   # 区間の真ん中は必ず上のダイアの記号より下(1C-25 K)
                if len(chain) != len(pls) - 1:   # ダイアの間ごとの数字を隣の列からも探す(26-14 心斎橋 N1C-15 の 806・200)
                    chain = _gap_chain(T, chain_all, zone, fx, lx) or chain
                if len(chain) == len(pls) - 1 and all(t for m_, t in pls):
                    n = len(chain)
                    def inner(i):  # 区間 i の上下の板の内々
                        return chain[i][1] - pls[i][1] - pls[i + 1][1]
                    mains = [i for i in range(n) if any(_num(a[0]) and abs(float(a[0]) - inner(i)) < 0.6 and abs(a.by - chain[i][0]) < 40 for a in view)]
                    # D内々の書き込みが無いとき: 区間2つなら長い方(梁の取り合い。差が1割以内なら上。1節 1階・1C-01 2階・2節 BH柱の正解)、
                    # 3つ以上は上から2番目の区間
                    # 区間3つ以上も、梁のせい+6 にちょうど合う区間が1つだけならそれが主区間(26-16 3節 EA2-3C-09 261017 RF: 上の 396=H-390+6。
                    #   コラム長さ 328・364・158.1。以前は上から2番目の 410 を主区間にして 350・342・158.1。2026-12-04 ユーザー指摘)
                    main_by = "D内々" if mains else None
                    if not mains and n >= 2:   # 区間2つ: 梁のせい+6 にちょうど合う区間(その梁の取り合い)が主区間(1節 1C-02 1階 356=H-350+6 等)
                        fit = [i for i in range(n) if any(abs(chain[i][1] - (z1 - z0) - 6) <= 1 and abs(z0 - (chain[i][0] - chain[i][1] / 2)) < 300 for z0, z1 in bz)]
                        if not fit:   # 梁の範囲から決まらない図面(26-17 北伊丹: 梁の表記が階の線の上にあり、範囲が取れない)は、表記のある梁のせい+6 で
                            fit = [i for i in range(n) if any(abs(chain[i][1] - d - 6) <= 1 for d in _beam_depths(T, fx, yl - 1500, yu + 1500))]
                        if len(fit) == 1:
                            mains = fit
                            main_by = "梁+6"
                    m = mains[0] if mains else ((1 if chain[1][1] >= chain[0][1] * 0.9 else 0) if n == 2 else max(0, n - 2))
                    main_by = main_by or ("長い方" if n == 2 else "上から2番目")
                    main_m = m
                    segs = []
                    recs = []   # 区間ごとに選んだサイズの表記(上にテーパーが取り付く柱で区間ごとの材質を読む)
                    for i, (cy_, v) in enumerate(chain):
                        gap = inner(i) if i == m else (v - pls[i][1] if i < m else v - pls[i + 1][1])
                        # 柱のサイズ表記の列(階のサイズ表記と同じ横位置)のものだけ(別の部材の□表記を拾わない。1節 1C-03 2階)
                        # 引き出し線の先がこの区間の柱の高さを指すサイズ表記があればそれ(26-17 北伊丹 B2M1C-15: 文字が区間の真ん中から1400離れていた。2026-12-02 ユーザー指摘)
                        ldr = _leader_targets(L, f)
                        # 横位置は引き出し線の先で見る(B2M1C-01: 階のサイズ表記は柱の左、区間の表記は右に書いてある)
                        rk = None if size_rec is None else ldr.get((size_rec[0], size_rec[1], size_rec[2]))
                        # 区間も短管と同じ決め方: 区間の中(文字か引き出し線の先) → 無ければ直下。上は見ない(2026-12-04 ユーザー指示)
                        def _xok(a):
                            if size_rec is None:
                                return True
                            k_ = (a[0], a[1], a[2])
                            if k_ in ldr and rk:
                                return abs(ldr[k_][0] - rk[0]) < 1000
                            return abs(a[1] - size_rec[1]) < 1000
                        s1 = _size_pick([a for a in view if a[0].startswith("□-") and _xok(a)], ldr, cy_ - v / 2, cy_ + v / 2, cy_)
                        sz = [s1] if s1 else ([] if (size or "").startswith("□") else [a for a in view if a[0].startswith("BH-") and abs(a[2] - cy_) < 600])
                        # 角形の柱で区間の近くにサイズが無ければ階のサイズ(梁のBH表記を柱のサイズにしない。1節 1C-21)
                        rec_ = min(sz, key=lambda a: abs(a[2] - cy_)) if sz else None
                        recs.append(rec_)
                        sz = rec_[0].replace("x", "*") if sz else size
                        segs.append((sz, gap - 10 if (sz or "").startswith("□") else gap))
                    # テーパーのある階: D内々の区間がテーパー、下は大きい側・上は小さい側の角形
                    tp = [sz for sz, l_ in segs if sz and re.fullmatch(r"□-\d+-\d+\*\d+-\d+\*\d+", sz)]
                    # 上にテーパーが取り付く柱(26-17 北伊丹 D2M3C-06 4FL: 主区間 B〜D=□-600x600x25(806=NBH-800+6)の上の D〜E が
                    #   テーパー □-600-300、その上は □-300 の柱。2026-12-08 ユーザー指示): 区間ごとに選んだサイズ・材質をそのまま使い、
                    #   長さ・仕上がりは角形の柱と同じく板の面から出す。Excel の絵の寸法は上から2段目のダイアの天端を基準にする(taper_top)
                    tpi = [i for i, (sz, l_) in enumerate(segs) if sz and re.fullmatch(r"□-\d+-\d+\*\d+-\d+\*\d+", sz)]
                    taper_top = bool(tpi) and min(tpi) > m and all(re.fullmatch(r"□-\d+\*\d+\*[\d.]+", segs[i][0] or "") for i in range(min(tpi)))
                    if taper_top:
                        tp = []
                        seg_mats = [(material_of(L, f, T, r_)[0] if r_ else None) or mat for r_ in recs]
                    tp = tp or ([] if taper_top else [a[0].replace("x", "*") for a in view if re.fullmatch(r"□-\d+-\d+x\d+-\d+x\d+", a[0]) and yl - 300 < a[2] < yu + 1000])
                    if tp:
                        A, B, t_ = re.fullmatch(r"□-(\d+)-(\d+)\*\d+-\d+\*(\d+)", tp[0]).groups()
                        segs = [(tp[0] if i == m else (f"□-{A}*{A}*{t_}" if i < m else f"□-{B}*{B}*{t_}"),
                                 (inner(i) if i == m else (chain[i][1] - pls[i][1] if i < m else chain[i][1] - pls[i + 1][1])) - 10)
                                for i in range(n)]
                    if not (size or "").startswith("□") and bh:
                        segs = [(bh, l_ if (s_ or "").startswith("□") is False else l_ + 10) for s_, l_ in segs]
                    chainv = [v for y_, v in chain]
                    fin = sum(v for y_, v in chain)
                    th_ng = []   # 立面図で板マークと違う厚さで描いた板 [(板マーク, 描いた厚さ, 板マークの板厚)](D2M1C-15)
                    # 連なりの境目がダイアの外側の面でない図面(26-17 北伊丹: 上のダイア E の下面で区切る)は、線で見た内々と仕上がりにする
                    # 下の端も同じ(26-12 1節 1C-23 2階: 下の区間 247 → 279、仕上がり 2449 → 2481。2026-12-03 ユーザー指摘「再確認して」)。
                    #   絵の寸法は板厚とすき間から計算するので、連なりはいちばん下の数字に板厚を足すだけでよい
                    if not tp and _top_is_lower_face(L.load(f), chain[0][0] - chain[0][1] / 2, pls[0][1], fx, up=False):
                        segs[0] = (segs[0][0], segs[0][1] + pls[0][1]); fin += pls[0][1]; chainv[0] += pls[0][1]
                    if not tp and _top_is_lower_face(L.load(f), chain[-1][0] + chain[-1][1] / 2, pls[-1][1], fx):
                        segs[-1] = (segs[-1][0], segs[-1][1] + pls[-1][1]); fin += pls[-1][1]
                        # Excel の絵の寸法(いちばん上の板の上面〜途中の板の下面 = 連なりのその板から上の合計)が合うよう、
                        # 連なりを「板の下面〜次の板の下面、最後は上の板の上面まで」に直す(26-17 北伊丹 B2M1C-01: 808.4 → 876.4。2026-12-02 ユーザー指摘)
                        fc = _plate_faces(L.load(f), chain, pls, fx, th_ng)
                        if fc:
                            chainv = [round(fc[k + 1][0] - fc[k][0], 1) for k in range(len(fc) - 2)] + [round(fc[-1][1] - fc[-2][0], 1)]
                    # 連なりの境目が、主区間から見た外側の面でない図面(26-17 北伊丹 2節 D1M2C-11: 204・466 は D(K650-40)の下面で区切る。
                    #   主区間 B〜C の上は「下の板の上面〜上の板の上面」とみて D の板厚を引き、154・420 になっていた。正しくは 194・380。2026-12-07)は、
                    #   境目ごとの板の面を線で見分け(_plate_faces)、すき間を面から出す。見分けられなければ今までどおり
                    if not tp and all((s_ or "").startswith("□") for s_, l_ in segs):
                        fc = _plate_faces(L.load(f), chain, pls, fx, th_ng)
                        if fc:
                            gp = [round(fc[i + 1][0] - fc[i][1], 1) for i in range(n)]
                            if all(g > 0 for g in gp):
                                segs = [(s_, g - 10) for (s_, l_), g in zip(segs, gp)]
                                if taper_top:   # D2M3C-06: 連なり 900 は E(K300-16)の下面まで。仕上がりは B の下面〜E の上面 1722
                                    fin = round(fc[-1][1] - fc[0][0], 1)
                                    chainv = [round(fc[k + 1][0] - fc[k][0], 1) for k in range(len(fc) - 2)] + [round(fc[-1][1] - fc[-2][0], 1)]
                    if all((s_ or "").startswith("□") for s_, l_ in segs):
                        beam_spans = _beam_spans(L.load(f), T, chain, pls, fx)
                else:
                    segs = None
            # 内ダイア(26-17 北伊丹 K65-32-19K。2026-12-03 から OUDY(26-12)も)の高さ: Excel の絵で実際の位置に描き、いちばん上の板の上面からその下面までの寸法を書く
            #   [下の板の上面から内ダイアの下面まで, いちばん上の板の上面から内ダイアの下面まで, 内ダイアの上面から上の板の下面まで]
            #   (B2M1C-13: 371.5・1230.9・335.5。2026-12-02 ユーザー指示)。OUDY も同じ(26-12 1節 1C-01 2階: 300.5・984・193.5。2026-12-03 ユーザー指示「内ダイヤの寸法も入れて」)
            inner_at = []
            if any(_isinner(secmark[s][0]) for y, s in allz):
                ch2 = [c for c in chain_all if yl - 200 < c[0] < yu + 200]
                if len(ch2) != len(pls) - 1:   # 上のダイアの外の区間まで拾ったとき(B2M1C-13 の 378.6)は、ダイアの間だけで取り直す(上の短管の区間と同じ)
                    ch2 = [c for c in chain_all if yl - 80 < c[0] < yu]
                fc = _plate_faces(L.load(f), ch2, pls, fx) if len(ch2) == len(pls) - 1 else None
                for y, s in allz:
                    m_, t_ = secmark[s][0], secmark[s][1] or TMAP.get(secmark[s][0])
                    lo_y = _inner_face(L.load(f), y, t_, fx) if fc and t_ and _isinner(m_) else None
                    below = sum(1 for y2, _ in zone if y2 < y)
                    inner_at.append([round(lo_y - fc[below - 1][1], 1), round(fc[-1][1] - lo_y, 1), round(fc[below][0] - lo_y - t_, 1)]
                                    if lo_y is not None and 0 < below < len(fc) else None)
                inner_at = inner_at[::-1]
            res.append(dict(dwg=dwg, L=Ln, syms=[s + "-" + suf for s in syms] if suf else syms, qty=qty, fl=fl, pos=pos, fin=fin, din=din, size=size, mat=mat, mat_mark=mat_mark,
                            inner_at=inner_at, chain=chainv, plates=[(secmark[s][0], secmark[s][1] or TMAP.get(secmark[s][0])) for y, s in allz][::-1], segs=segs,
                            secs=sl + su, plate_secs=[s for y, s in allz][::-1], cands=cands, main_by=main_by, main_i=(len(segs) - 1 - main_m) if main_by else None, mid=round(mid), up=up, up_t=up_t, lo=lo, lo_t=lo_t,
                            col_below=col_below, **(dict(th_ng=th_ng) if th_ng else {}), **(dict(beam_spans=beam_spans) if beam_spans else {}),
                            **(dict(taper_top=True, seg_mats=seg_mats) if taper_top and segs else {}),
                            # 短管のすぐ上(1500 以内)とすぐ下の両方にめっき抜き孔がある短管は部分めっき(めっきの柱の途中の短管)も「メッキ製品」
                            #   (2026-12-09 ユーザー指示 N4C-2・3・4・7 の RF上 □-350。下の □-700 は上にしか孔が無いので含めない)
                            **(dict(plating=True) if plating or (any(yu < h_ < yu + 1500 for h_ in holes) and any(yl - 1600 < h_ < yl - 100 for h_ in holes)) else {})))
        if phr_fl:
            for b_ in res[res0:]:
                b_["fl"] = phr_fl
    return res, log


def _drawing(Z, full, sec, dwg):
    """図番(例 2C-01)の TDF。板の外形は A付きの断面図を優先(ローカル版の config.drawing(section=True))"""
    k = _key(full, dwg)
    return sec.get(k) or full.get(k)


def check(L, Z, full, sec, blocks, progress=None, DIM=None):
    """check.py と同じ(正解Excelとの照合は除く): 板ごとに断面図で外形を測る"""
    rows, seen = [], set()
    for k_, b in enumerate(blocks):
        if progress: progress("板の外形を測っています", k_, len(blocks), b["dwg"])
        if _is_hcol(b.get("size")):
            continue
        for m, t in b["plates"]:
            if (m, b["dwg"]) in seen: continue
            seen.add((m, b["dwg"]))
            r = plate.measure(L.load(_drawing(Z, full, sec, b["dwg"])), m, 650, (DIM or {}).get(m))
            dim = plate.summary(r) if r else None
            # 柱の外寸以下に測れたもの(柱の線をたどった。26-14 心斎橋の形の違う板 ADF4 等が 700)は測れなかったものとする
            cols = [int(x) for s_ in [b.get("size") or ""] + [g[0] or "" for g in (b.get("segs") or [])] for m2 in re.findall(r"□-(\d+)(?:-(\d+))?", s_) for x in m2 if x]   # テーパー「□-1000-900」は両方
            if dim and cols and not _isinner(m) and min(dim) <= min(cols) + 1:   # 内ダイアは柱より小さいので除く。テーパーは細い側と比べる
                dim = None
            if dim and cols and _isinner(m) and max(dim) >= min(cols) - 1:   # 内ダイアで柱の外寸以上に測れたもの(柱の線。26-17 B2M1C-13 K65-32-19K が 650)も測れなかったものとする
                dim = None
            secs_ = b.get("plate_secs") or []
            sec_ = secs_[[p[0] for p in b["plates"]].index(m)] if len(secs_) == len(b["plates"]) else ""
            # もう一方の線が柱の外形(柱の外寸の正方形)なら直し漏れではない(26-14 N棟4節 N4C-1 E断面: 700x700 は □-700 の柱。
            #   板 ADF22 760x760 は手配書どおり。2026-12-09 ユーザー承認)
            alt = r.get("alt") if r else None
            if alt and cols and any(abs(alt[0] - c_) <= 1 and abs(alt[1] - c_) <= 1 for c_ in cols):
                alt = None
            rows.append(dict(mark=m, dwg=b["dwg"], fl=b["fl"], sym=b["syms"][0] if b["syms"] else "", t_dwg=t, dim=dim,
                             **(dict(alt=alt, sec=sec_) if dim and alt else {})))
    return rows


def verify(blocks, checks, header, order_rows, setsu):
    """verify.py と同じ。戻り値 (板マークごとの結果, 板シートに出す手配書の行)"""
    use = collections.Counter()
    for b in blocks:
        q = sum(int(unicodedata.normalize("NFKC", s)[:-1]) for s in b["qty"]) if b["qty"] else 1
        for m, t in b["plates"]:
            use[m] += q
    meas = {}
    for c in checks:
        meas.setdefault(c["mark"], c)
    # この節の柱ダイアの行(以前の選び方。節の「1節【夢前】」は「1節」、工種「柱_通しDPL」もダイア(26-16))
    setsus = {setsu} if isinstance(setsu, str) else set(setsu)   # いくつかの節を一緒に読んだときは節の集まり
    this = lambda r: re.sub(r"【.*?】", "", r[9].replace(" ", "")) in setsus and ("ダイア" in r[10] or "DPL" in r[10].upper())
    # 図面で使う板は、節・工種を見ずに手配書の全部の行から「全く同じ切板」(板マーク・板厚・縦横・材質が同じ)を集める
    #   (次の節の注文で不足分を手配することがある。26-16 1節 ND18H: 77(1節)のほか 012(0節)・083(2節)・218(0-2節、工種「1006差替え_柱付き」)。
    #   2026-12-04 ユーザー指示)。同じ板マークで板厚・縦横・材質の違う行があれば、図面で測った板厚・形状に合う行だけ
    def _spec(r):
        try:
            return (float(r[15]), tuple(sorted([float(r[16]), float(r[17])])), r[14].strip())
        except (ValueError, IndexError):
            return None
    allr = [r for r in order_rows if len(r) > 18 and r[12]]
    bym = collections.defaultdict(list)
    for r in allr:
        if r[12] in use:
            bym[r[12]].append(r)
    pick = set()
    for m, rs in bym.items():
        specs = {_spec(r) for r in rs}
        c = meas.get(m)
        if len(specs) > 1 and c and c.get("t_dwg") and c.get("dim"):
            fit = [r for r in rs if _spec(r) and _spec(r)[0] == c["t_dwg"] and abs(_spec(r)[1][0] - min(c["dim"])) <= 1 and abs(_spec(r)[1][1] - max(c["dim"])) <= 1]
            rs = fit or rs
        pick |= {id(r) for r in rs}
    rows = [[r[0]] + r[3:] for r in allr if id(r) in pick or (r[12] not in use and this(r))]
    order = collections.defaultdict(lambda: dict(n=0, t=set(), ab=set(), gross=set(), net=set(), files=[], nos=[]))
    for r in rows:
        try:
            m, o = r[10], order[r[10]]
            o["n"] += int(float(r[16])); o["t"].add(float(r[13])); o["ab"].add(tuple(sorted([float(r[14]), float(r[15])])))
            o["gross"].add(float(r[20])); o["net"].add(float(r[18])); o["files"].append(f"{r[0][:9]}×{r[16]}")
            # 発注番号(ファイル名の「TLPLATE」の前。11-2-097A のような末尾の英字も含む)。照合シートの注文者を引くのに使う
            mo = re.match(r"(.+?)TLPLATE", r[0].upper()); o["nos"].append(mo.group(1).strip() if mo else r[0][:9])
        except (ValueError, IndexError):
            pass
    res = {}
    for m in sorted(set(use) | set(order)):
        c, o = meas.get(m), order.get(m)
        t_d = c and c["t_dwg"]; dim = c and c["dim"]
        calc = round(t_d * dim[0] * dim[1] * 7.85e-6, 1) if (t_d and dim) else None   # ①図面から計算(外接長方形=グロス)
        ng, kinds = [], []   # 判定の文と、食い違いの種類(照合シートで色を付けるセル): none/t/dim/n/w
        nf = lambda v: ("%g" % v) if isinstance(v, float) else str(v)
        jn = lambda a: "_".join(nf(v) for v in a)
        if not o: ng.append("手配書に無い"); kinds.append("none")
        # 手配書にあるが図面で使っていない板は問題にしない(大組図が未完成・別フォルダの図面・中止の板がありうる。ユーザー指示 2026-11-25)。
        # 図面にあるのに手配が無い・枚数が違うものは問題として出す
        unused = bool(o) and not use.get(m)
        if o and c and not unused:
            if len(o["t"]) > 1 or (t_d and t_d not in o["t"]): ng.append(f"板厚が違う(図面{nf(t_d)}・手配{jn(sorted(o['t']))})"); kinds.append("t")
            if dim and not any(abs(dim[0] - a) <= 1 and abs(dim[1] - b) <= 1 for a, b in o["ab"]):
                ng.append(f"形状が違う(図面{nf(dim[0])}x{nf(dim[1])}・手配{'_'.join(nf(a) + 'x' + nf(b) for a, b in sorted(o['ab']))})"); kinds.append("dim")
            # 手配の方が多い=ほかの図面の分(問題なし)。足りないときだけ問題(ユーザー指示 2026-11-26: 26-16 は WA1・WB2工区をまとめて手配)
            if use[m] > o["n"]: ng.append(f"枚数が足りない(図面{use[m]}・手配{o['n']}。{use[m] - o['n']}枚不足)"); kinds.append("n")
            if len(o["gross"]) > 1: ng.append(f"手配書のグロスが注文ごとに違う({jn(sorted(o['gross']))}kg)"); kinds.append("w")
            elif calc is not None and abs(calc - next(iter(o["gross"]))) > TOL: ng.append(f"重量が違う(図面から計算{nf(calc)}kg・手配書のグロス{nf(next(iter(o['gross'])))}kg)"); kinds.append("w")
        # ③短管リストの重量: 板厚・形状・重量が手配書と合えば手配書のグロス(枚数が足りないだけなら手配書のグロスを使う。2026-12-03 ユーザー指示)。
        #   それ以外は図面から計算した値(Excel で黄色)
        w_csv = bool(o) and not (set(kinds) - {"n"})
        res[m] = dict(t_dwg=t_d, dim=dim, calc=calc, use=use.get(m, 0),
                      t_csv=sorted(o["t"]) if o else None, ab=sorted(o["ab"]) if o else None, n=o["n"] if o else 0,
                      gross=sorted(o["gross"]) if o else None, net=sorted(o["net"]) if o else None, files=o["files"] if o else [], nos=o["nos"] if o else [],
                      ok=not ng, ng=ng, kinds=kinds, unused=unused, extra=(o["n"] - use[m]) if (o and use.get(m) and o["n"] > use[m]) else 0,
                      w_csv=w_csv, weight=(next(iter(o["gross"])) if w_csv else calc))
    return res, dict(header=["ファイル名"] + header[3:], rows=rows)


def _side(size, below):  # 板に接する角形の外寸
    m = re.fullmatch(r"□-(\d+)-(\d+)\*.*", size or "")
    if m: return int(m.group(1) if below else m.group(2))
    m = re.fullmatch(r"□-(\d+)\*.*", size or "")
    return int(m.group(1)) if m else None


def plate_size_ng(b, DIM):
    """板マークの数字(K650-36 の 650 = その板を使う角形の外寸)が、板に接する上下の角形の外寸のどちらとも合わない板(手配間違いの疑い)。
    26-17 北伊丹 2節 D1M2C-02: 上の2枚 E・F は上下とも □-600 なのに K650-36・K650-32(710x710 = □-650 用)。□-600 なら 660x660。
    650→600 の切り替わりの K650-50T は下が □-650 なので正しい(2026-12-08 ユーザー指摘「完全な手配間違い」)。
    戻り値: b["plates"](上→下)と同じ並びで、問題の無い板は None、問題の板は dict(mark, msize, cols, dim, expect)"""
    pl, segs = b.get("plates") or [], b.get("segs") or []
    out = [None] * len(pl)
    if not segs or not all((s_ or "").startswith("□") for s_, l_ in segs):
        return out
    outer = [i for i in range(len(pl) - 1, -1, -1) if not _isinner(pl[i][0])]   # 下→上の、pl の番号
    if len(outer) != len(segs) + 1:
        return out
    for k, i in enumerate(outer):
        m = re.match(r"[A-Z]+(\d{3,4})-\d", pl[i][0] or "")
        if not m:
            continue
        cols = [c for c in ([_side(segs[k - 1][0], False)] if k > 0 else []) + ([_side(segs[k][0], True)] if k < len(segs) else []) if c]
        ms = int(m.group(1))
        # いちばん下の板は、すぐ下の柱(b.col_below)に合わせた板でもよい(D2M3C-18 B: K600-40 は下の柱 □-600 用。2026-12-08 ユーザー確認)
        if not cols or ms in cols or (k == 0 and b.get("col_below") == ms):
            continue
        d = DIM.get(pl[i][0])
        dim = min(d) if d else None
        out[i] = dict(mark=pl[i][0], msize=ms, cols=sorted(set(cols)), dim=dim,
                      expect=(max(cols) + dim - ms) if dim else None)
    return out


def odd_plates(L, Z, full, sec, b, DIM):
    """draw_all.py の「PL形状注意」と同じ: 正方形でない板(手配書の縦≠横)と、その線画(SVG)。下→上の順"""
    plates, segs = b["plates"][::-1], b["segs"]
    odd = []
    for k, (m, t) in enumerate(plates):
        if m in DIM and DIM[m][0] != DIM[m][1] and m not in [o["mark"] for o in odd]:
            seg = segs[min(k, len(segs) - 1)] if k < len(segs) else segs[-1]
            col = _side(seg[0], k < len(segs))
            svg = None
            if col:
                r = plate.measure(L.load(_drawing(Z, full, sec, b["dwg"])), m, col, DIM.get(m))
                if r:
                    plate.write_svg(r, None); svg = r["svg"]
            odd.append(dict(mark=m, col=col, svg=svg))
    return odd


def bh_dia(b, DIM):
    """BH柱の板: 手配書の板の外形とBHの寸法から出寸法(フランジの先・フランジの外面)を出し、「ダイア出寸法注意」の絵(SVG)を作る。下→上の順"""
    m = re.fullmatch(r"(?:BH|H)-(\d+)\*(\d+)\*(\d+)\*(\d+)", b.get("size") or "")
    if not m:
        return []
    H, B, tw, tf = (int(v) for v in m.groups())
    out = []
    for mk, t in b["plates"][::-1]:
        if mk in DIM and mk not in [o["mark"] for o in out]:
            w, l = sorted(DIM[mk])
            ox, oy = (w - B) / 2, (l - H) / 2
            out.append(dict(mark=mk, ox=ox, oy=oy, svg=_bh_svg(w, l, H, B, tw, tf, ox, oy)))
    return out


def _bh_svg(w, l, H, B, tw, tf, ox, oy):
    """板(横 w・縦 l)の中にBH(フランジ幅 B が横、せい H が縦)。上に横の出寸法、左に縦の出寸法(提出済みExcelの絵と同じ向き)"""
    # 左下の X/Y の矢印は、左の寸法(下の出寸法の数字)より左・板の下の外に置く(重ならないように。2026-12-03 ユーザー指示)
    M, MB = 380, 230
    vx0, vx1, vy0, vy1 = -w / 2 - M, w / 2 + 80, -l / 2 - MB, l / 2 + 300
    W, Hh = vx1 - vx0, vy1 - vy0
    P = lambda x, y: (x - vx0, vy1 - y)
    fmt = lambda v: f"{v:.1f}".rstrip("0").rstrip(".")
    o = [f'<svg xmlns="http://www.w3.org/2000/svg" width="{W/10:.1f}mm" height="{Hh/10:.1f}mm" viewBox="0 0 {W:.1f} {Hh:.1f}">',
         f'<rect x="0" y="0" width="{W:.1f}" height="{Hh:.1f}" fill="white"/>',
         '<g stroke="black" stroke-width="6" fill="none">']
    def rect(x0, y0, x1, y1):
        (a, b), (c, d) = P(x0, y1), P(x1, y0)
        o.append(f'<rect x="{a:.1f}" y="{b:.1f}" width="{c-a:.1f}" height="{d-b:.1f}"/>')
    def line(x0, y0, x1, y1, sw=6):
        (a, b), (c, d) = P(x0, y0), P(x1, y1)
        o.append(f'<line x1="{a:.1f}" y1="{b:.1f}" x2="{c:.1f}" y2="{d:.1f}" stroke-width="{sw}"/>')
    rect(-w / 2, -l / 2, w / 2, l / 2)                       # 板
    rect(-B / 2, H / 2 - tf, B / 2, H / 2)                   # 上のフランジ
    rect(-B / 2, -H / 2, B / 2, -H / 2 + tf)                 # 下のフランジ
    rect(-tw / 2, -H / 2 + tf, tw / 2, H / 2 - tf)           # ウェブ
    line(-B / 2, -H / 2, B / 2, H / 2, 3); line(-B / 2, H / 2, B / 2, -H / 2, 3)   # 柱の印(×)
    line(-w / 2 + 40, 0, w / 2 - 40, 0, 3)                   # 中心線
    o.append('</g>')
    fs = 120
    def dim(x0, y0, x1, y1, txt, vert):
        (a, b), (c, d) = P(x0, y0), P(x1, y1)
        s = f'<line x1="{a:.1f}" y1="{b:.1f}" x2="{c:.1f}" y2="{d:.1f}" stroke="black" stroke-width="3"/>'
        for e, f in ((a, b), (c, d)):
            s += (f'<line x1="{e-25:.1f}" y1="{f:.1f}" x2="{e+25:.1f}" y2="{f:.1f}" stroke="black" stroke-width="3"/>' if vert else
                  f'<line x1="{e:.1f}" y1="{f-25:.1f}" x2="{e:.1f}" y2="{f+25:.1f}" stroke="black" stroke-width="3"/>')
        if vert:
            s += f'<text transform="translate({a-20:.1f},{(b+d)/2:.1f}) rotate(-90)" font-size="{fs}" font-family="MS Gothic" text-anchor="middle">{txt}</text>'
        else:
            s += f'<text x="{(a+c)/2:.1f}" y="{b-18:.1f}" font-size="{fs}" font-family="MS Gothic" text-anchor="middle">{txt}</text>'
        o.append(s)
    yd = l / 2 + 90
    dim(-w / 2, yd, -B / 2, yd, fmt(ox), False)
    dim(B / 2, yd, w / 2, yd, fmt(ox), False)
    xd = -w / 2 - 90
    dim(xd, H / 2, xd, l / 2, fmt(oy), True)
    dim(xd, -l / 2, xd, -H / 2, fmt(oy), True)
    # 原点: 左の寸法の数字(縦書き、x = 左端−110〜−230)より左、板の下端より110下。矢印の長さ160
    ox_, oy_ = P(-w / 2 - 270, -l / 2 - 110)
    L = 160
    o.append(f'<g stroke="black" stroke-width="4" fill="none"><polyline points="{ox_:.1f},{oy_-L:.1f} {ox_:.1f},{oy_:.1f} {ox_+L:.1f},{oy_:.1f}"/>'
             f'<polyline points="{ox_-18:.1f},{oy_-L+35:.1f} {ox_:.1f},{oy_-L:.1f} {ox_+18:.1f},{oy_-L+35:.1f}"/>'
             f'<polyline points="{ox_+L-35:.1f},{oy_-18:.1f} {ox_+L:.1f},{oy_:.1f} {ox_+L-35:.1f},{oy_+18:.1f}"/></g>')
    o.append(f'<text x="{ox_-60:.1f}" y="{oy_-L+60:.1f}" font-size="{fs}" font-family="MS Gothic">X</text>')
    o.append(f'<text x="{ox_+L+10:.1f}" y="{oy_+25:.1f}" font-size="{fs}" font-family="MS Gothic">Y</text>')
    o.append('</svg>')
    return "\n".join(o)


LEN_TOL = 0.5   # 同じ表にまとめる長さの違いの上限(mm)


def _near(a, b):
    """2つの柱の区間の長さ・仕上がりが、どれも LEN_TOL 以内の違いか(区間の無い柱はまったく同じときだけ)"""
    if not a["segs"] or not b["segs"]:
        return a["segs"] == b["segs"] and a["fin"] == b["fin"]
    if len(a["segs"]) != len(b["segs"]) or a["fin"] is None or b["fin"] is None:
        return False
    return abs(a["fin"] - b["fin"]) <= LEN_TOL and all(abs(x[1] - y[1]) <= LEN_TOL for x, y in zip(a["segs"], b["segs"]))


def group_floors(blocks):
    """階ごとに、値(サイズ・長さ・板・仕上がり)が同じ柱を1つの表にまとめる(提出済みExcelと同じまとめ方。長さは LEN_TOL 以内の違いまで同じとみる)。
    表の並びは、最初の柱の図番の順"""
    floors = collections.OrderedDict()
    for b in sorted(blocks, key=lambda b: (b["fl"], b["dwg"])):
        # 寸法の連なり(chain)は比べない: 長さ・板が同じなら同じ表(1節 1C-18・1C-21 は連なりの書き方だけ違う。正解は1つの表)
        # 「2F下」等の短管は同じ 2FL のシートで別の表(2026-12-04 ユーザー指示)。同じ形の 2F下 が2か所あれば1つの表に2台
        # 長さ(区間・仕上がり)が 0.5 以内の違いなら同じ表(2026-12-04 ユーザー指示「まとめて」。26-16 3節 EA1-3C-01 の 300.2・1306.2 と
        #   EA1-3C-07 の 300.1・1306.1)。表に書く長さは先に出た柱(図番の若い方)のもの
        segs = b["segs"]
        # 場所つきの短管(2F上・2F下等)どうしは、上・下が違っても同じ形なら1つの表(S列は「2F上-1」「2F下-1」。2026-12-08 ユーザー指示 26-14 N1C-15 の 346)。
        #   場所の無い(階の線にかかる)短管とは分けたまま
        #   めっきの製品は、めっきでない柱と別の表(2026-12-08)
        shape = json.dumps([[s for s, _ in segs] if segs else segs, b["plates"], b["size"], b.get("mat"), bool(b.get("pos"))]
                           + (["めっき"] if b.get("plating") else [])
                           + ([b["seg_mats"]] if b.get("seg_mats") else []), ensure_ascii=False)
        fl = floors.setdefault(b["fl"], collections.OrderedDict())
        key = next((k_ for k_, g_ in fl.items() if g_["shape"] == shape and _near(g_["block"], b)), None)
        if key is None:
            key = json.dumps([shape, segs, b["fin"]], ensure_ascii=False)
        g = fl.setdefault(key, dict(block=b, members=[], shape=shape))
        for s in b["syms"]:
            g["members"].append(dict(sym=s, dwg=b["dwg"], pos=b.get("pos"), y=b.get("mid")))   # y: 「2F下-1」の番号を上から付けるため
    return {fl: list(gs.values()) for fl, gs in floors.items()}


def koji_of(T):
    """図面の表題欄の工事名(Excel の工事名をアプリの工事名と選べるようにする。2026-11-26 ユーザー指示)。読めなければ None
    ① 「…工事」で終わる大きな文字(26-12「合同会社桜島開発（仮称）OSAKA SAKURAJIMA RESORT新築工事」)
    ② 1文字ずつ書いた見出し「工」「事」の右下の大きな文字(26-16 阪和の表題欄「ITMO1 DC1-1」)"""
    c = [s for s, x, y, r, h in T if h >= 100 and len(s) >= 6 and s.endswith("工事") and "工事名" not in s]
    # 2行に分けて書いた工事名(26-14 心斎橋:「（仮称）心斎橋スクエア建替えプロジェクト」の下の行に「新築工事」)は、上の行とつなぐ
    for s, x, y, r, h in T:
        if h >= 100 and 2 <= len(s) < 6 and s.endswith("工事") and "工事名" not in s:
            up = [a for a in T if a[4] >= 100 and len(a[0]) >= 4 and 0 < a[2] - y < 300 and x - 3000 < a[1] < x + 200 and "工事" not in a[0]]
            if up:
                c.append(min(up, key=lambda a: a[2] - y)[0] + s)
    if c:
        return max(c, key=len)
    for s0, kx, ky, *_ in T:
        if s0 != "工" or not any(s == "事" and 0 < x - kx < 200 and abs(y - ky) < 5 for s, x, y, r, h in T):
            continue
        if any(s == "番" and 0 < x - kx < 400 and abs(y - ky) < 5 for s, x, y, r, h in T):   # 「工事番号」の欄は使わない(26-14)
            continue
        v = [(s, x, y, h) for s, x, y, r, h in T if h >= 120 and len(s) >= 3 and 0 < x - kx < 3000 and -600 < y - ky < 0]
        if v:
            return min(v, key=lambda a: (-a[3], ky - a[2]))[0]
    return None


def _grid(T):
    """立面図の見出しの通り芯(大きい文字の CY○・CX○ が3つ並んだ真ん中 = この柱の通り)。読めなければ None"""
    out = {}
    for p in ("CY", "CX"):
        g = sorted((x, s) for s, x, y, r, h in T if re.fullmatch(p + r"\d+", s) and h >= 110)
        out[p] = g[1][1][2:] if len(g) == 3 else None
    return out


def cautions(L, full, blocks, ver):
    """読み込み後の案内に出す注意(図面の書き間違いの可能性)。戻り値 [(見出し, 本文)]"""
    out = []
    # 柱符号: 同じ符号が別の図面にある(3節 3C-08 と 3C-11 が両方 3CY4CX2)。通り芯と合わない図面は書き間違いの候補
    where = collections.defaultdict(set)
    for b in blocks:
        for s in b["syms"]:
            where[re.sub(r"-[上下中]$", "", s)].add(b["dwg"])   # 「-上」「-下」だけ外す(「1C-X17Y5」の形の符号は そのまま。26-16)
    for sym, dwgs in sorted(where.items()):
        if len(dwgs) < 2:
            continue
        lines = [f"柱符号 {sym} が {len(dwgs)} 枚の図面({'・'.join(sorted(dwgs))})に書かれています。同じ柱が2本あるのか、どれかの図面の符号の書き間違いかを確認してください。"]
        m = re.search(r"Y(\d+)C?X(\d+)", sym)
        for d in sorted(dwgs):
            no = _key(full, d)
            g = _grid(L.texts(full[no])) if no in full else {}
            if m and g.get("CY") and g.get("CX") and (g["CY"], g["CX"]) != m.groups():
                fix = sym[:m.start(1)] + g["CY"] + sym[m.end(1):m.start(2)] + g["CX"] + sym[m.end(2):]
                lines.append(f"  {d}: 見出しの通り芯は CY{g['CY']}・CX{g['CX']} です。符号は {fix} の書き間違いかもしれません。")
        lines.append("  (Excel は図面に書かれた符号のまま作っています。同じ表に「2台」とまとまっていることがあります)")
        out.append(("図面間違いの可能性(柱符号)", "\n".join(lines)))
    # 切板マーク: 手配書で同じ板(板厚・縦横)の2つのマークが、図面では片方が多く・片方が同じ枚数だけ少ない(3節 ODY99H と ODY45H)
    cnt = {m: v for m, v in ver.items() if v.get("n") and v.get("use") and v["use"] != v["n"] and v.get("t_csv") and v.get("ab")}
    for a, va in sorted(cnt.items()):
        for b_, vb in sorted(cnt.items()):
            d = va["use"] - va["n"]
            if a == b_ or d <= 0 or vb["n"] - vb["use"] != d or va["t_csv"] != vb["t_csv"] or va["ab"] != vb["ab"]:
                continue
            t_, (x_, y_) = va["t_csv"][0], va["ab"][0]
            lines = [f"{a}(図面 {va['use']}枚/手配 {va['n']}枚)と {b_}(図面 {vb['use']}枚/手配 {vb['n']}枚)は、手配書では同じ板(PL-{t_:g} {x_:g}×{y_:g})です。",
                     f"図面の {a} のうち {d} 枚は、{b_} の書き間違いかもしれません。A付きの断面図の板マークを確認してください。",
                     f"  {a} を使っている所:"]
            for bl in sorted(blocks, key=lambda x: (x["dwg"], x["fl"])):
                secs = bl.get("plate_secs") or [""] * len(bl["plates"])
                hit = [sc for (m_, _), sc in zip(bl["plates"], secs) if m_ == a]
                if hit:
                    mix = any(m_ == b_ for m_, _ in bl["plates"])
                    lines.append(f"    {bl['dwg']} {bl['fl']} {'・'.join(bl['syms'])} 断面 {'・'.join(hit)}" + (f"  ← 同じ柱に {b_} もあり。特に確認を" if mix else ""))
            lines.append("  (重量は手配書で同じ板なので変わりません)")
            out.append(("切板マーク記入間違いの可能性", "\n".join(lines)))
    # 主区間(両側の板厚を引く区間)を、D内々の書き込みも梁のせい+6 も無く、位置だけで決めた短管(2026-12-04 ユーザー指示。
    #   26-16 3節 EA2-3C-09 で上から2番目を主区間にしてコラム長さを間違えた)。コラム長さの確認を促す
    gs = [b for b in sorted(blocks, key=lambda x: (x["fl"], x["dwg"])) if b.get("main_by") in ("長い方", "上から2番目")]
    if gs:
        lines = ["次の短管は、図面に D内々 の書き込みが無く、梁のせい+6 に合う区間も無いため、両側の板厚を引く区間(主区間)を位置で決めました。",
                 "コラム長さが正しいか、図面の取り合い(梁・プレートの付く区間)と比べて確認してください。"]
        for b in gs:
            ch = list(b["chain"])[::-1]   # 上から
            mi = b["main_i"]
            how = "区間2つのうち長い方" if b["main_by"] == "長い方" else "上から2番目の区間"
            pos = "(" + b["pos"] + ")" if b.get("pos") else ""
            lines.append(f"  {b['dwg']} {b['fl']}{pos} {'・'.join(b['syms'])}: 寸法(上から) {'・'.join(f'{v:g}' for v in ch)} の {ch[mi]:g} を主区間({how})"
                         f"  → コラム長さ(上から) {'・'.join(f'{l_:g}' for s_, l_ in b['segs'][::-1])}")
        out.append(("コラム長さの確認(主区間を推定)", "\n".join(lines)))
    # 立面図で板を板マークと違う厚さで描いた柱(26-17 北伊丹 D2M1C-15 2FL: D の K650-28 を 25 で描いている。2026-12-08 ユーザー指示)。
    #   コラム長さ・仕上がりは、連なりの境目を描いた板の面とし、板厚は板マークの数字で出している
    gs = [b for b in sorted(blocks, key=lambda x: (x["fl"], x["dwg"])) if b.get("th_ng")]
    if gs:
        lines = ["次の柱は、立面図の板の厚さが板マーク(断面図)の板厚と違います。図面を確認してください。",
                 "コラム長さ・仕上がりは、寸法の連なりを描かれた板の面までとし、板厚は板マークの数字で計算しています。"]
        for b in gs:
            pos = "(" + b["pos"] + ")" if b.get("pos") else ""
            secs = dict(zip([m_ for m_, t_ in b["plates"]], b.get("plate_secs") or []))
            for m_, drawn, th in b["th_ng"]:
                sc = f" 断面{secs[m_]}" if secs.get(m_) else ""
                lines.append(f"  {b['dwg']} {b['fl']}{pos} {'・'.join(b['syms'])}{sc}: {m_} は板厚 {th:g} ですが、立面図では {drawn:g} で描かれています"
                             f"  → コラム長さ(上から) {'・'.join(f'{l_:g}' for s_, l_ in b['segs'][::-1])}・仕上がり {b['fin']:g}")
        out.append(("図面間違いの可能性(板の厚さ)", "\n".join(lines)))
    return out


def run(files, orders_csv, setsu=None, progress=None):
    """progress(段階, 何番目, 全体の数, 図番) … 進み具合を画面に出すため(省略可)"""
    Z, full, sec, skipped, dup = _index(files)
    # 節: 図番の頭ごとに「WA1-1C」→「1C」→1節、「N1C」(26-14 心斎橋 N棟)→1節。いくつかの節を一緒に読んだときは「1〜3節」(続かなければ「1・3節」)
    nums = sorted({int(_ms.group(1)) for h in Z.split("・") for _ms in [re.search(r"(\d+)C$", h.split("-")[-1])] if _ms})
    setsus = {f"{n}節" for n in nums}
    if not setsu:
        setsu = ("" if not nums else f"{nums[0]}節" if len(nums) == 1 else
                 f"{nums[0]}〜{nums[-1]}節" if nums == list(range(nums[0], nums[-1] + 1)) else "・".join(map(str, nums)) + "節")
    else:
        setsus = {setsu}
    header, order_rows = _orders(orders_csv)
    L = _Loader(files)
    blocks, log = extract(L, Z, full, sec, order_rows, progress)
    DIM = {}
    for r in order_rows:
        if len(r) > 17 and _isdia(r[12]):
            try: DIM.setdefault(r[12], (float(r[16]), float(r[17])))
            except ValueError: pass
    checks = check(L, Z, full, sec, blocks, progress, DIM)
    nf = lambda v: "%g" % v
    shape_ng = [f"{c['fl']} {c['dwg']} {c['sym']}" + (f" {c['sec']}断面" if c.get("sec") else "") +
                f": 板マーク {c['mark']} の断面図に、{nf(c['alt'][0])}x{nf(c['alt'][1])} の線と、手配書と同じ {nf(c['dim'][0])}x{nf(c['dim'][1])} の外形の線の両方が描かれています。"
                f"手配書と同じ形の外形を使いました(図面の直し漏れの可能性)" for c in checks if c.get("alt")]
    ver, plate_rows = verify(blocks, checks, header, order_rows, setsus)
    # 板マークの数字と柱の外寸が合わない板(手配間違いの疑い): 短管リスト・照合・案内に出す
    size_ng = []
    for b in blocks:
        b["plate_ng"] = plate_size_ng(b, DIM)
        secs = b.get("plate_secs") or []
        for i, ng in enumerate(b["plate_ng"]):
            if ng:
                sec_ = secs[i] if i < len(secs) and len(secs) == len(b["plates"]) else ""
                size_ng.append(dict(ng, dwg=b["dwg"], fl=b["fl"], syms=b["syms"], sec=sec_))
    for ng in size_ng:
        v = ver.get(ng["mark"])
        if v is not None:
            txt = (f"□-{ng['msize']} 用の板が □-{'・'.join(str(c) for c in ng['cols'])} の柱に({ng['dwg']}" + (f" {ng['sec']}" if ng["sec"] else "") + ")。マークor手配の間違い")
            if txt not in v["ng"]:
                v["ng"].append(txt); v["kinds"].append("col"); v["ok"] = False
    floors = group_floors(blocks)
    allg = [g for gs in floors.values() for g in gs]
    for k_, g in enumerate(allg):
        if progress: progress("板の絵を作っています", k_, len(allg), g["block"]["dwg"])
        isbh = _is_hcol(g["block"].get("size"))
        g["odd"] = odd_plates(L, Z, full, sec, g["block"], DIM) if g["block"]["segs"] and not isbh else []
        g["bhdia"] = bh_dia(g["block"], DIM) if isbh else []
    seam, ndir, seam_txt = {}, {}, {}   # 図番 → シーム方向・北の向き(大組図ごと)・文字で読んだシームの側
    for g in allg:
        for mb in g["members"]:
            d = mb["dwg"]
            if d not in seam:
                no = _key(full, d)
                try:
                    seam[d] = seam_of(L, full[no]) if no in full else None
                except Exception:
                    seam[d] = None
                try:
                    ndir[d] = north_tip(L.load(full[no]), L.texts(full[no])) if no in full else None
                except Exception:
                    ndir[d] = None
    # 階ごとの北の向き(Excel の O1:O2 の方位記号。2026-11-26 ユーザー指示)。その階の大組図でいちばん多い向き
    north = {}
    for fl, gs in floors.items():
        c = collections.Counter(round(ndir[m["dwg"]], 1) for g in gs for m in g["members"] if ndir.get(m["dwg"]) is not None)
        north[fl] = c.most_common(1)[0][0] if c else None
    # 平面図の印で読めなかった図面は、「シーム」の文字が柱の断面のどちら側かで読む(26-17 北伊丹)。北は階でいちばん多い向き
    #   (図面1枚ごとの方位記号は読み違えることがある。26-17 B2M3C-03 は 247.5° と読んでいた)。
    #   平面図の印で1枚でも読めた工事(26-12・26-16・26-14)は使わない(26-12 1節 1C-01 は印が読めず空欄が正しいが、文字では「東南東面」になる)
    for fl, gs in (floors.items() if not any(seam.values()) else []):
        for g in gs:
            for m in g["members"]:
                d = m["dwg"]
                if seam.get(d) is None and d not in seam_txt:
                    no = _key(full, d)
                    try:
                        seam_txt[d] = seam_text_sides(L, full[no]) if no in full else []
                    except Exception:
                        seam_txt[d] = []
                    seam[d] = seam_name(seam_txt[d], north[fl] if north[fl] is not None else ndir.get(d))
    bh = sorted({(b["fl"], s) for b in blocks if _is_hcol(b.get("size")) for s in b["syms"]})
    # 材質の印を読めなかった柱(□のみ)
    mat_ng = [f"{b['fl']} {s}: 印「{b.get('mat_mark') or '?'}」" for b in sorted(blocks, key=lambda b: (b["fl"], b["dwg"]))
              if ((b.get("size") or "").startswith("□") or _is_hcol(b.get("size"))) and not b.get("mat") for s in b["syms"]]
    try:
        caution = cautions(L, full, blocks, ver)
    except Exception as e:   # 注意の作成に失敗しても、表とExcelは出す
        caution = [("注意の確認ができませんでした", str(e))]
    if shape_ng:
        caution.insert(0, ("図面間違いの可能性(板の形)", "\n".join(shape_ng + ["  図面の板の形を確かめてください"])))
    if size_ng:   # 板マークの数字(□-650 用)と柱の外寸(□-600)が合わない板(2026-12-08 ユーザー指示「アプリでも指摘」)
        caution.insert(0, ("板マークが柱のサイズと合わない(マークor手配の間違い)", "\n".join(
            [f"{ng['fl']} {ng['dwg']} {','.join(ng['syms'])}" + (f" {ng['sec']}断面" if ng["sec"] else "") +
             f": 板マーク {ng['mark']} は □-{ng['msize']} 用" + (f"({ng['dim']:g}x{ng['dim']:g})" if ng["dim"] else "") +
             f"ですが、この板の上下の柱は □-{'・'.join(str(c) for c in ng['cols'])} です" +
             (f"(□-{max(ng['cols'])} なら {ng['expect']:g}x{ng['expect']:g})。" if ng["expect"] else "。") for ng in size_ng] +
            ["  板マークの書き間違いか切板の手配間違いです(正しいマークで手配済みのこともあります)。板マークと切板の手配を確かめてください。短管リストの板の行と照合シートにも書いています"])))
    nomark = [s.split(":")[0] for s in log if s.endswith(": 板マークが無い")]
    if nomark:   # 板マークが書かれていない図面は短管を作れない(2026-11-26 ユーザー指示: その旨を記載する)
        caution.insert(0, ("板マークが書かれていない図面", "\n".join(
            [f"{d}: 断面図に板マーク(切板の符号)が見つかりません。この図面の短管は Excel に入っていません。" +
             (f"\n  (「{'・'.join(L.far_marks[d])}」は板マークに似た文字ですが、断面図と結び付かないため使っていません)" if d in L.far_marks else "") for d in nomark] +
            ["  (ダイアフラムの無い部材(柱脚だけの柱など)なら問題ありません。\n   最新の図面で板マークが外されていることがあるので、「旧」「旧図」フォルダの同じ図面も確かめてください。\n   書き漏れなら、記入してから読み込み直してください)"])))
    if L.name_ng:
        caution.insert(0, ("図番・柱符号の確認", "\n".join(L.name_ng + ["  図面の表の製品名とファイル名を確かめてください"])))
    if skipped:   # 選んだのに読まなかったTDF(別の節の図面・大組図のファイル名の形でないもの)。黙って外さない(2026-11-26 ユーザー指示)
        caution.insert(0, ("読まなかったファイル", "\n".join(
            [f"次の {len(skipped)} 個のTDFは、図番の頭が節の形(1C・N1C 等)でないか、大組図のファイル名の形でないため読んでいません。"] +
            [f"  {n}" for n in skipped])))
    if dup:   # 同じ図番のファイルを2つ以上選んだとき。黙って外さない
        caution.insert(0, ("同じ図番のファイルが2つ以上あります", "\n".join(
            ["同じ図番の図面は1つだけ使います。違う方を使いたいときは「リセット」して、使う図面だけを選んでください。"] +
            [f"  {b_} を使い、{a_} は使っていません。" for a_, b_ in dup])))
    kc = collections.Counter()   # 図面の表題欄の工事名(図面でいちばん多いもの)
    for f in full.values():
        try:
            k = koji_of(L.texts(f))
        except Exception:
            k = None
        if k:
            kc[k] += 1
    koji_dwg = kc.most_common(1)[0][0] if kc else None
    return dict(koji_dwg=koji_dwg, seam=seam, north=north, mat_ng=mat_ng, cautions=caution, zuban=Z, setsu=setsu, files=dict(full=full, sec=sec), log=log, blocks=blocks, checks=checks,
                verify=ver, plate_rows=plate_rows, floors=floors, bh=[f"{fl} {s}" for fl, s in bh],
                orders=len(order_rows))


def run_json(files_json, orders_csv, setsu="", progress=None):
    """Pyodide から呼ぶ入口(引数・戻り値とも JSON の文字)。progress は JavaScript の関数"""
    return json.dumps(run(json.loads(files_json), orders_csv, setsu or None, progress), ensure_ascii=False)
