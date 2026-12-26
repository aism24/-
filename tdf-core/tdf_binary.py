"""実寸法師(.tdf)バイナリの低レベルパーサー。

tdfファイルはオフセットベースの可変長レコード形式。本モジュールは以下の4種類の
要素を読み取り専用で解析する(書き込みは一切行わない)。

1. テキスト要素: マーカー「00 N (2*N) 00」(Nはテキストの機能種別、1〜63)で検出。
   ヘッダー52バイト([pre_field:4][X,Y,H,W,rot:各8]*5[pad:4][id_field:4])の後に
   マーカー(4)+val1,val2(4*2)+文字列(cp932)が続く。
   同じ文字列が図面内に複数回現れることがあり、実体をもつ「本体」と、本体の
   id_fieldを指すだけで自分では文字列を持たない「参照」に分かれる。参照も位置・高さ・
   文字幅・角度・基準の位置は自分の記録の値を使う(写し元と違う角度で置かれることが多い)。
   X,Y は文字の基準の位置(9つから選べる。種類は記録の11バイト前の1バイト)。
   使う側は実際の文字の箱(_set_box: left・right・bottom・top・cx・cy・ox・oy)で位置を測る
   (2026-12-22。以前は X,Y を文字の左下として扱っていた)。

2. 直線要素: サイズヘッダー0x80000038(56バイト)、val=1、その後
   [ref:4]*3 + [x1,y1,x2,y2: double]*4。

3. 円弧要素: 「中心+半径」レコード(サイズ0x80000030=48バイト、val=2、
   [ref:4]*4 + [cx,cy,r: double]*3)の直後に、「開始角・終了角」レコード
   (サイズ0x80000020=32バイト、[cx?][val][ref] + [a1,a2: double(rad)]*2、
   実際の角度値はレコード先頭+16バイト目から)が続く。

4. 折れ線要素(2026-11-06 追加): サイズヘッダー 0x80000000 | (28 + 16*点数)、val=16、
   [ref:4]*3 + 点数:4 + [x,y: double]*点数。四角のベースプレート等が1つの折れ線で
   描かれる(26-12 の 1P-17)。直線の一覧には加えず、TdfData.polylines に別に持つ。

これらの構造は2026-09realistic実機データの解析で判明したもので、正式仕様書は無い。
"""
from __future__ import annotations

import functools
import math
import re
import struct
import unicodedata
from dataclasses import dataclass, field

HEADER_LEN = 52

_SIZE_LINE = -2147483592       # 0x80000038 = 56
_SIZE_ARC_CENTER = -2147483600  # 0x80000030 = 48
_SIZE_ARC_ANGLE = -2147483616   # 0x80000020 = 32
_PAT_LINE = struct.pack("<i", _SIZE_LINE)
_PAT_ARC_CENTER = struct.pack("<i", _SIZE_ARC_CENTER)
_LINE_STRUCT = struct.Struct("<2i12x4d")
_PAT_VAL16 = struct.pack("<i", 16)

DAI_PATTERN = re.compile(r"^[0-9]+台$")

# 直線・円弧の座標として読む値の上限(壊れた値を除くため)。当初1,000,000だったが、
# N2B-40〜42等(26-14 N棟の小梁、23ファイル)はx=1,000,000を超える位置に描かれており、
# 線と長丸がほぼすべて捨てられていた(2026-10-29)。上げても1,000,000以下の図面の
# 読み取り結果は変わらないことを確認済み。
_COORD_LIMIT = 10_000_000


@dataclass
class TextRecord:
    x: float
    y: float
    h: float
    w: float
    rot: float
    id_field: int
    text: str | None
    anchor: int = -1  # 基準の位置の1バイト(記録の11バイト前)。読めないときは -1


@dataclass
class LineRecord:
    offset: int
    ref0: int
    x1: float
    y1: float
    x2: float
    y2: float

    @functools.cached_property
    def length(self) -> float:
        return math.hypot(self.x2 - self.x1, self.y2 - self.y1)


@dataclass
class ArcRecord:
    offset: int
    cx: float
    cy: float
    r: float
    a1: float | None  # 開始角(ラジアン)


@dataclass
class TdfData:
    texts: list[TextRecord] = field(default_factory=list)
    lines: list[LineRecord] = field(default_factory=list)
    arcs: list[ArcRecord] = field(default_factory=list)
    polylines: list = field(default_factory=list)  # [(offset, [(x, y), ...]), ...]
    body_text_by_id: dict[int, str] = field(default_factory=dict)
    raw: bytes = b""  # ファイルの中身(短管リストの板の外形で、円弧の角度を読むのに使う)

    @functools.cached_property
    def flagged_texts(self) -> list:
        """印の付いた文字(マーカーの先頭が 00 でない「XX N 2N 00」。26-16 WA2 の切板符号 M900-50H は 60 08 10 00)。
        texts とは別に持ち、使う側(短管リスト)が必要なものだけ拾う。使うときに初めて読む。要素は TextTuple。"""
        return _flagged_texts(self.raw)

    def resolve_text(self, rec: TextRecord) -> str | None:
        if rec.text is not None:
            return rec.text
        return self.body_text_by_id.get(rec.id_field)


def _occurrences(data: bytes, pat: bytes, end: int):
    """data の中で pat が始まる位置(end 未満)を、重なりも含めて前から順に返す。
    1バイトずつ Python で比べる代わりに bytes.find で探す(2026-11-09。結果は同じ)。"""
    i = data.find(pat)
    while i != -1 and i < end:
        yield i
        i = data.find(pat, i + 1)


def _find_all_text_markers(data: bytes) -> list[int]:
    """「00 N (2*N) 00」(N は 1〜63)の位置を小さい順に返す。
    以前は N ごとにファイル全体を探していた(63回)。1回の正規表現の走査で、重なりも含めて
    同じ位置を同じ順番で返す(2026-11-16)。"""
    return _markers(_TEXT_MARKER_RE, data)


def _markers(rx, data: bytes) -> list[int]:
    return [i for i in (m.start() for m in rx.finditer(data)) if data[i + 2] == 2 * data[i + 1]]


_TEXT_MARKER_RE = re.compile(rb"\x00(?=[\x01-\x3f][\x02-\x7e]\x00)")
_TEXT_MARKER_FLAG_RE = re.compile(rb"[\x01-\xff](?=[\x01-\x3f][\x02-\x7e]\x00)")


def _anchor(data: bytes, rec_start: int) -> int:
    """文字の基準の位置の種類(_set_box の説明の値)。読めないときは -1。

    置き場所は2通りある。
      1. 記録の11バイト前(その前の1バイトが 1〈ふつうの文字〉か 5〈寸法の文字〉)
      2. 1の場所に番地が入っている記録(2026-12-26、26-16 EB3-1B-16)。番地 + 4 が、文字のすぐ後ろにある
         20バイトの記録(14 00 00 80 / 00 00 54 00)の先頭で、その 8バイト目が 1 か 5、9バイト目が種類。
         以前はこの記録を左下の基準とみなしていたので、文字が1行の高さぶん上にずれて、×印で消した行の
         下の行まで消された行とみなし、製品マークを1つ落としていた"""
    if rec_start < 12:
        return -1
    if data[rec_start - 12] in (1, 5):
        a = data[rec_start - 11]
    else:
        a = -1
    if rec_start >= 20 and data[rec_start - 20:rec_start - 12] == b"\x4c\x00\x00\x80\x08\x00\x00\x00":
        p = struct.unpack_from("<I", data, rec_start - 12)[0] + 4
        if data[p:p + 8] == b"\x14\x00\x00\x80\x00\x00\x54\x00" and data[p + 8:p + 9] in (b"\x01", b"\x05"):
            return data[p + 9]
    return a


def _parse_texts(data: bytes, markers: list[int] | None = None) -> list[TextRecord]:
    records = []
    for idx in _find_all_text_markers(data) if markers is None else markers:
        rec_start = idx - HEADER_LEN
        if rec_start < 0:
            continue
        try:
            x, y, h, w, rot = struct.unpack_from("<5d", data, rec_start + 4)
            id_field = struct.unpack_from("<I", data, rec_start + 48)[0]
            val1, _val2 = struct.unpack_from("<2i", data, idx + 4)
        except struct.error:
            continue

        text = None
        text_len = val1 - 8
        text_start = idx + 12
        if 0 < text_len <= 200 and text_start + text_len <= len(data):
            raw = data[text_start:text_start + text_len]
            nul = raw.find(b"\x00")
            if nul != -1:
                raw = raw[:nul]
            if raw:
                try:
                    text = raw.decode("cp932")
                except UnicodeDecodeError:
                    text = None

        anchor = _anchor(data, rec_start)
        records.append(TextRecord(x, y, h, w, rot, id_field, text, anchor))
    return records


def _parse_lines(data: bytes) -> list[LineRecord]:
    lines = []
    for i in _occurrences(data, _PAT_LINE, len(data) - 56):
        val, ref0, x1, y1, x2, y2 = _LINE_STRUCT.unpack_from(data, i + 4)
        if val == 1:
            if (-_COORD_LIMIT < x1 < _COORD_LIMIT and -_COORD_LIMIT < y1 < _COORD_LIMIT
                    and -_COORD_LIMIT < x2 < _COORD_LIMIT and -_COORD_LIMIT < y2 < _COORD_LIMIT):
                lines.append(LineRecord(i, ref0, x1, y1, x2, y2))
    return lines


def _parse_arcs(data: bytes) -> list[ArcRecord]:
    n = len(data)
    arcs = []
    for i in _occurrences(data, _PAT_ARC_CENTER, n - 48):
        val = struct.unpack_from("<i", data, i + 4)[0]
        if val == 2:
            try:
                cx, cy, r = struct.unpack_from("<3d", data, i + 24)
            except struct.error:
                continue
            if cx == cx and cy == cy and r == r and 0 < r < 1000 and abs(cx) < _COORD_LIMIT and abs(cy) < _COORD_LIMIT:
                a1 = None
                angle_off = i + 48
                if angle_off + 32 <= n:
                    size2 = struct.unpack_from("<i", data, angle_off)[0]
                    if size2 == _SIZE_ARC_ANGLE:
                        try:
                            a1, _a2 = struct.unpack_from("<2d", data, angle_off + 16)
                        except struct.error:
                            a1 = None
                arcs.append(ArcRecord(i, cx, cy, r, a1))
    return arcs


def _parse_polylines(data: bytes) -> list:
    """折れ線要素(モジュールの説明の4)。戻り値: [(オフセット, [(x, y), ...]), ...]"""
    n = len(data)
    out = []
    nxt = 0  # 読み取った折れ線の中は探さない(以前の i += size と同じ)
    # 4バイト目からの「16」(val)を探し、その4バイト前をレコードの先頭とする
    for j in _occurrences(data, _PAT_VAL16, n - 24):
        i = j - 4
        if i < nxt:
            continue
        size_raw = struct.unpack_from("<i", data, i)[0]
        if size_raw < 0 and (size_raw & 0x7FFFFFFF) >= 60:
            size = size_raw & 0x7FFFFFFF
            cnt = struct.unpack_from("<i", data, i + 24)[0]
            if 2 <= cnt <= 1000 and size == 28 + 16 * cnt and i + 28 + 16 * cnt <= n:
                pts = [struct.unpack_from("<2d", data, i + 28 + 16 * k) for k in range(cnt)]
                if all(v == v and abs(v) < _COORD_LIMIT for pt in pts for v in pt):
                    out.append((i, pts))
                    nxt = i + size
    return out


def _set_box(r: TextRecord, text: str | None) -> None:
    """文字の実際の箱を r に入れる(2026-12-22)。

    実寸法師は文字の基準の位置を9つ(左上・上中央・右上・左中央・中央・右中央・左下・下中央・右下)
    から選べ、記録の x・y はその基準の位置。基準の種類は記録の11バイト前の1バイト(anchor。その前の
    1バイトが 1〈ふつうの文字〉か 5〈寸法の文字〉のとき)で、横 = (値>>4)&3: 0左・1中央・2右、
    縦 = 値>>6: 0下・1中・2上。それ以外の値・読めないときは左下とみなす。
    文字の幅 = 2 × 文字幅の値(記録の +28 = w)× 文字数(全角も同じ。値がおかしいときだけ 高さ×0.7×文字数)。
    角度は参照の文字も自分の記録の値(写し元の角度ではない。寸法線と照合して確認)。
    tdf-kanamono-list/extract.js の textBox と同じ計算。
      ox, oy = 実際の文字の左下(回転前の文字の書き始め)、cx, cy = 箱の中央、
      left, right, bottom, top = 箱の範囲(回転も入れる)、width = 文字の幅、hx・vy = 基準の横・縦
    """
    a = r.anchor
    ok = a >= 0 and (a & 15) == 0 and ((a >> 4) & 3) < 3 and (a >> 6) < 3
    r.hx = (a >> 4) & 3 if ok else 0
    r.vy = a >> 6 if ok else 0
    n = len(text) if text else 0
    r.width = 2 * r.w * n if 0 < r.w < 2 * r.h else r.h * 0.7 * n
    cs, sn = math.cos(r.rot), math.sin(r.rot)
    u0, v0 = -r.hx * r.width / 2, -r.vy * r.h / 2
    pts = [(r.x + u * cs - v * sn, r.y + u * sn + v * cs)
           for u, v in ((u0, v0), (u0 + r.width, v0), (u0, v0 + r.h), (u0 + r.width, v0 + r.h))]
    r.ox, r.oy = pts[0]
    xs = [p[0] for p in pts]
    ys = [p[1] for p in pts]
    r.left, r.right, r.bottom, r.top = min(xs), max(xs), min(ys), max(ys)
    r.cx, r.cy = (r.left + r.right) / 2, (r.bottom + r.top) / 2


class TextTuple(tuple):
    """(文字, x, y, 角度, 高さ) のタプル。x, y は実際の文字の左下(ox, oy。記録の座標ではない)。
    実際の文字の箱を属性(left・right・bottom・top・cx・cy・ox・oy・bx・by)でも持つ(2026-12-22、短管リスト)。"""


def text_tuple(r: TextRecord, text: str, rot: float | None = None) -> TextTuple:
    t = TextTuple((text, r.ox, r.oy, r.rot if rot is None else rot, r.h))
    for k in ("left", "right", "bottom", "top", "cx", "cy", "ox", "oy", "width", "hx", "vy"):
        setattr(t, k, getattr(r, k))
    # bx, by = 文字の下の辺の真ん中(文字の向きで見た下中央。寸法の数字はふつうこの位置で寸法線に接する)
    t.bx, t.by = r.ox + math.cos(r.rot) * r.width / 2, r.oy + math.sin(r.rot) * r.width / 2
    return t


def _flagged_texts(raw: bytes) -> list:
    """印の付いた文字(座標・高さがまともで、文字を持つか、印の付いた本体を指す参照)"""
    fl = [r for r in _parse_texts(raw, _markers(_TEXT_MARKER_FLAG_RE, raw))
          if all(math.isfinite(v) for v in (r.x, r.y, r.h)) and abs(r.x) < 1e8 and abs(r.y) < 1e8 and 10 < r.h < 1000]
    body = {}
    for r in fl:
        if r.text is not None and r.text.isprintable():
            body.setdefault(r.id_field, r.text)
    out, seen = [], set()
    for r in fl:
        if r.text is not None and not r.text.isprintable():
            continue
        # 角度は参照の文字も自分の記録の値(2026-12-22 から。以前は写し元の角度)
        t = r.text if r.text is not None else body.get(r.id_field)
        if not t:
            continue
        _set_box(r, t)
        key = (t, round(r.ox, 1), round(r.oy, 1))
        if key not in seen:
            seen.add(key)
            out.append(text_tuple(r, t))
    return out


def load(path: str, raw: bytes | None = None) -> TdfData:
    """tdfファイルを読み取り専用で解析する。raw = 読み込み済みの中身(あれば読み直さない)"""
    if raw is None:
        with open(path, "rb") as f:
            raw = f.read()

    texts = _parse_texts(raw)
    lines = _parse_lines(raw)
    arcs = _parse_arcs(raw)
    polylines = _parse_polylines(raw)

    body_text_by_id: dict[int, str] = {}
    for r in texts:
        if r.text is not None:
            body_text_by_id.setdefault(r.id_field, r.text)

    tdf = TdfData(
        texts=texts, lines=lines, arcs=arcs, polylines=polylines,
        body_text_by_id=body_text_by_id, raw=raw,
    )
    for r in texts:
        _set_box(r, tdf.resolve_text(r))
    # 同じ文字が同じ位置・同じ向きに2つ重ねて書かれているときは1つにする(2026-11-20、26-17 D2ML-01。
    # 図面全体が同じ位置に2回重ねて描かれていて、製品マークの行が2つずつになり、製品マークが取れなかった)
    seen = set()
    uniq = []
    for r in texts:
        # 位置は実際の文字の書き始め(左下)、角度は参照の文字も自分の記録の値(2026-12-22 から。以前は記録の座標・写し元の角度)
        key = (tdf.resolve_text(r), round(r.ox, 1), round(r.oy, 1), round(r.rot, 4))
        if key in seen:
            continue
        seen.add(key)
        uniq.append(r)
    tdf.texts = uniq
    return tdf


def same_row(a: TextRecord, b: TextRecord, tol: float) -> bool:
    """2つの文字が同じ行か(表のセル)。文字の高さが同じ(差5%以内)で、実際の箱の上端か下端の差が
    tol 未満(2026-12-22)。表の文字は上の基準(左上・上中央)で書かれることが多いが、基準の種類が違っても
    同じ行と分かるように箱で比べる。表の1行の文字は同じ高さで書かれる。高さの違う文字を許すと、表の横に
    書かれた注記(「シャッター下地有り」「スリーブ有り」〈高さ84〉、方角の「南」〈120〉)が、表の行〈135〉と
    中央や上端だけがたまたまそろって同じ行に入り、製品マーク・設計符号・サイズが1つずつずれた
    (26-17 B2M4B-05・D1M2B-14・EMRB-47・48)。"""
    if abs(a.h - b.h) > 0.05 * max(a.h, b.h):
        return False
    return abs(a.top - b.top) < tol or abs(a.bottom - b.bottom) < tol


def same_col(a: TextRecord, b: TextRecord, tol: float) -> bool:
    """2つの文字が同じ列か(表のセル)。左ぞろえ・中央ぞろえ・右ぞろえのどれかで、差が tol 未満(2026-12-22)。"""
    return abs(a.left - b.left) < tol or abs(a.cx - b.cx) < tol or abs(a.right - b.right) < tol


def is_dai_cell(text: str | None) -> bool:
    """「N台」形式のセルかどうか(全角/半角ゆれを吸収)。"""
    if not text:
        return False
    # 前後の空白は無視する(2026-11-13、26-17 B2M4B-05 の B2M4TH489-5A。本数が「 1台」と
    # 先頭に空白付きで書かれていて、行ごと抜けていた)
    normalized = unicodedata.normalize("NFKC", text).strip()
    return bool(DAI_PATTERN.match(normalized))


def _one_char_apart(a: str, b: str) -> bool:
    """1文字の違い(1文字多い・少ない・別の文字)だけか。"""
    if len(a) == len(b):
        return sum(x != y for x, y in zip(a, b)) == 1
    if len(a) < len(b):
        a, b = b, a
    return len(a) == len(b) + 1 and any(a[:i] + a[i + 1:] == b for i in range(len(a)))


def mark_doubts(tdf: TdfData, marks: list[str], drawing_number: str | None) -> dict[str, str]:
    """製品表の製品マークのうち、同じ図面の別の所(キープラン・断面図など)では違う書き方になっている
    ものを {製品マーク: 別の書き方} で返す(図面の書き間違いの可能性。マークは書き換えない)。

    製品表が「…-3BB29-61」、キープランと断面図が「…-3B29-61」の図面があった(2026-12-26)。
    次のすべてに当てはまるものだけ。となりの番号の製品(-61 と -62)を間違いとしないため、
    最後の「-」の後ろの番号は同じものに限る。
      ・製品マークが製品表の1か所にしか書かれていない(ほかにも同じ書き方があれば疑わない)
      ・1文字だけ違う文字があり、それはこの図面のほかの製品のマークでも、図番でもない"""
    def norm(s):
        return unicodedata.normalize("NFKC", s or "").replace(" ", "")

    own = {norm(m) for m in marks} - {""}
    count: dict[str, int] = {}
    for rec in tdf.texts:
        s = norm(tdf.resolve_text(rec))
        count[s] = count.get(s, 0) + 1
    by_tail: dict[str, list[str]] = {}
    for s in count:
        if "-" in s and s not in own and s != norm(drawing_number):
            by_tail.setdefault(s.rsplit("-", 1)[1], []).append(s)
    out: dict[str, str] = {}
    for m in marks:
        n = norm(m)
        if "-" not in n or count.get(n, 0) > 1:
            continue
        found = [s for s in by_tail.get(n.rsplit("-", 1)[1], []) if _one_char_apart(n, s)]
        if found:
            out[m] = max(found, key=lambda s: (count[s], s))
    return out


def add_mark_doubts(tdf: TdfData, rows: list[dict]) -> list[dict]:
    """mark_doubts に当たった行にだけ「マークの確認」(別の書き方)を付ける。"""
    if rows:
        doubts = mark_doubts(tdf, [r["製品マーク"] or "" for r in rows], rows[0]["図番"])
        for r in rows:
            if r["製品マーク"] in doubts:
                r["マークの確認"] = doubts[r["製品マーク"]]
    return rows
