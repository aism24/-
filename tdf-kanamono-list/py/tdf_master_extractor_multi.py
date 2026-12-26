"""実寸法師(.tdf)から製品マスタ情報を抽出するロジックのうち、「1製品に複数
マークが並び、設計符号・サイズを共有する」パターン専用の検出コード。

2026-09-14、小梁(1B系)図面の実機解析で確立。既存の`tdf_master_extractor.py`
(「1マーク=1製品」の大梁パターン、EA1-1G系等で検証済み)には一切手を
加えず、こちらは完全に別コードとして追加する。1つのファイル内に両方の
パターンが混在することがあるため(例: EA1-1B-06)、呼び出し側で両方の
関数を実行して結果をマージすることを想定している。

前提となる図面構造:
  - マークX座標・本数(N台)セルのX座標が完全に一致する行同士を、1つの
    共有テーブルとみなす(隣接する別テーブルはX座標が異なるため混ざらない)。
  - 設計符号・サイズはテーブル内で1回だけ描画され、そのY座標は
    「テーブル内の最大Y・最小Yの中間点((最大Y+最小Y)/2)」に一致する
    (2026-09-14、EA1-1B-01[2行]・EA1-1B-02[3行]・EA1-1B-06[4行]の
    3パターンで検証: いずれも計算値と実測値が完全一致)。
  - ×印で削除された行は、マークセル・本数セルの矩形範囲に対角線が交差する
    斜め線ペア(同じ矩形の対角線同士)が重なっている。これを検出して
    除外する(2026-09-14、EA1-1B-06の-7行[ref0=220069891の斜め線2組]で確認)。
"""
from __future__ import annotations

import math
import re

import tdf_master_extractor as ex
import tdf_binary as tb

_MARK_NUM_PATTERN = re.compile(r"-(\d+)([A-Za-z]?)$")


def mark_sort_key(mark_text: str | None):
    """マーク文字列末尾の「-番号」を数値として昇順に並べるためのキー
    (2026-09-14、共有テーブル内の並び順がY座標の描画順になってしまい、
    -2の次に-1が来る逆順になる不具合を修正)。呼び出し側(extract_to_excel.py
    等)でも、ex.find_product_rows()由来の行とexm由来の行が混在する行を
    最終的に並べ直す際にこのキーを使うこと(片方の関数だけで昇順にしても、
    もう片方の関数が見つけた同じグループの行と混ざると順序が崩れるため)。

    キーは常に (数値, 文字列)。「-番号」の無いマークは数値を -1 にして、番号つきのマークより
    前に並べる(番号の無いマークどうしは今までどおり文字列の順)。以前は番号の無いマークを
    (文字列,) としていたため、同じ接頭辞に「-1」「-2」のマークと番号の無いマーク(26-16 の
    外階段 EA2-K2G-01 の 2G-Y4X22-1・2G-Y4X22・2G-Y4X22-2)が並ぶと、数値と文字列を比べて
    TypeError で止まっていた。"""
    if not mark_text:
        return (-1, "")
    m = _MARK_NUM_PATTERN.search(mark_text)
    if not m:
        return (-1, mark_text)
    return (int(m.group(1)), m.group(2))


def mark_prefix(mark_text: str | None) -> str:
    """マーク文字列から末尾の「-番号」を除いた接頭辞を返す
    (例: "EA12-1B34-4"→"EA12-1B34")。同じ接頭辞を持つマークは、物理的に
    どの表(列・段)に描かれているかに関係なく1つの製品とみなし、番号の
    昇順で並べるために使う(2026-09-14、EA1-1B-06でB34マークが複数の表に
    分かれて描かれていても、全体としては番号順に並べたいという指示)。"""
    if not mark_text:
        return mark_text or ""
    m = _MARK_NUM_PATTERN.search(mark_text)
    if not m:
        return mark_text
    return mark_text[:m.start()]


_AXIS_ALIGN_TOL_DEG = 5.0
_XMARK_CORNER_TOL = 2.0
_FLAT_XMARK_MIN_SIDE = 50.0  # 寝た×印とみなす範囲の、短いほうの辺の下限(表の1行の高さは240)
_SHARED_CODE_Y_TOL = 2.0

# 継手候補の探索閾値の最低保証値。実測データ(95ファイル)で、短い製品
# (300〜1500mm程度)の実在する継手候補までの距離が最大2908.5だったため、
# 余裕を見て3000を採用する(2026-09-14)。
JOINT_MIN_THRESHOLD = 3000.0

# 柱マーク除外(_has_nearby_duplicate)を適用する製品長さの下限。これ未満の
# 製品は、自己参照する左右の継手候補(同じテキストが左右の長丸に描かれる
# ケース)同士が1000mm(NEARBY_DUP_RANGE)以内に収まってしまう恐れがあり、
# 適用すると両方とも誤って除外されるリスクがあるため対象外とする
# (2026-09-15、ユーザー指摘)。
SHORT_PRODUCT_THRESHOLD = 2000.0

# 継手の長丸の向き(2つの円弧中心を結ぶ角度)と梁の向きの許容差。梁が斜めで
# なければ継手は必ず水平、斜めなら必ず梁と同じ角度に描かれる(2026-10-29、
# ユーザー指示)。縦の柱材の継手(S3G-13のPD175WA、90°)やブレースの継手
# (NRG-18のBRJ65、約59°)を除外する。
JOINT_ANGLE_TOL_DEG = 1.0


SHARED_JOINT_GAP = 1000.0  # 1つの継手の記号を左右の梁で共用するとみなす、端どうしの距離の上限


def _angle_diff(a: float, b: float) -> float:
    """向き(0〜180°)どうしの差。"""
    d = abs(a - b) % 180.0
    return min(d, 180.0 - d)


# 継手のある梁の端には、継手のボルトが梁せいの範囲内に描かれる。端からこの距離
# 以内(梁の内側・外側とも)にボルトの記号があるかを見る(2026-10-30、S4B-26)。
BOLT_REACH = 800.0
# 間柱の継手の長丸と、その間柱の縦書きの名前の距離の上限(2CG102-S1 は623)
POST_NAME_REACH = 1000.0


def _bolt_marks(tdf: tb.TdfData) -> list[tuple[float, float]]:
    """ボルトの記号(短い線2本以上が互いの中点で交わるもの。十字・×・*)の位置。
    梁が傾いて描かれると記号も傾くため、線の向きは問わない。"""
    mids: dict[tuple, list] = {}
    for ln in tdf.lines:
        if 3.0 <= ln.length <= 50.0:
            key = (round((ln.x1 + ln.x2) / 2), round((ln.y1 + ln.y2) / 2))
            mids.setdefault(key, []).append(math.atan2(ln.y2 - ln.y1, ln.x2 - ln.x1) % math.pi)
    return [k for k, angs in mids.items()
            if any(0.3 < abs(a - b) < math.pi - 0.3 for a in angs for b in angs)]


def _is_axis_aligned(ln: tb.LineRecord) -> bool:
    ang = math.degrees(math.atan2(ln.y2 - ln.y1, ln.x2 - ln.x1)) % 180
    return ang < _AXIS_ALIGN_TOL_DEG or ang > 180 - _AXIS_ALIGN_TOL_DEG or abs(ang - 90) < _AXIS_ALIGN_TOL_DEG


def _close(p: tuple[float, float], q: tuple[float, float], tol: float) -> bool:
    return abs(p[0] - q[0]) < tol and abs(p[1] - q[1]) < tol


def _forms_x_cross(a: tb.LineRecord, b: tb.LineRecord, tol: float = _XMARK_CORNER_TOL):
    """2本の斜め線が、同じ矩形の対角線同士(=X字)を成すかどうか。"""
    corner1 = (a.x1, a.y2)
    corner2 = (a.x2, a.y1)
    b_pts = [(b.x1, b.y1), (b.x2, b.y2)]
    if (_close(b_pts[0], corner1, tol) and _close(b_pts[1], corner2, tol)) or \
       (_close(b_pts[0], corner2, tol) and _close(b_pts[1], corner1, tol)):
        x0, x1 = sorted((a.x1, a.x2))
        y0, y1 = sorted((a.y1, a.y2))
        return (x0, x1, y0, y1)
    return None


def _flat_x_marks(tdf: tb.TdfData) -> list[tuple[float, float, float, float]]:
    """製品の表の1行全体(マークから台数まで)に、幅いっぱいに引かれた細長い×印の範囲。

    高さ240・幅約4000の行では線の傾きが約3.4°しか無く、水平な線として find_x_marks の対象から
    外れていた(2026-12-26、26-16 の EA1-PHB-13 の EA11-PHb1z-20。消した行と、書き直した行の両方が出ていた)。
    緩い勾配の梁の線と取り違えないよう、範囲の中に「N台」の文字があるものだけを×印とする。"""
    flat = [ln for ln in tdf.lines if _is_axis_aligned(ln)
            and min(abs(ln.x1 - ln.x2), abs(ln.y1 - ln.y2)) >= _FLAT_XMARK_MIN_SIDE]
    if len(flat) < 2:
        return []
    counts = [r for r in tdf.texts if tb.is_dai_cell(tdf.resolve_text(r) or "")]
    boxes = []
    for i, a in enumerate(flat):
        for b in flat[i + 1:]:
            box = _forms_x_cross(a, b)
            if box is not None and any(_point_in_any_box(r.cx, r.cy, [box]) for r in counts):
                boxes.append(box)
    return boxes


def find_x_marks(tdf: tb.TdfData) -> list[tuple[float, float, float, float]]:
    """ファイル内の全ての×印(削除マーク)の矩形範囲(x0,x1,y0,y1)を求める。

    斜めの線を前から順に見て、まだ組になっていない後ろの線のうち最初に X 字を成す
    ものと組にする。以前は後ろの線をすべて総当たりで比べていたが(1ファイルで約90万回、
    抽出時間の6〜8割)、X 字の相手の始点は自分の矩形の角から _XMARK_CORNER_TOL 未満に
    あるので、始点を _XMARK_CORNER_TOL 四方の升目で引ける表にし、角の周りの升目の
    線だけを比べる。組になる線とその順番は総当たりと同じ(2026-11-09)。

    梁モード・柱モードとも1ファイルで2回呼ぶので、結果は tdf に覚えておく。"""
    cached = getattr(tdf, "_x_marks_cache", None)
    if cached is not None:
        return cached
    tol = _XMARK_CORNER_TOL
    diag = [ln for ln in tdf.lines if not _is_axis_aligned(ln)]
    grid: dict[tuple[int, int], list[int]] = {}
    for j, ln in enumerate(diag):
        grid.setdefault((math.floor(ln.x1 / tol), math.floor(ln.y1 / tol)), []).append(j)
    boxes = []
    used = set()
    for i, a in enumerate(diag):
        if a.offset in used:
            continue
        best = None
        for cx, cy in ((a.x1, a.y2), (a.x2, a.y1)):
            gx, gy = math.floor(cx / tol), math.floor(cy / tol)
            for dx in (-1, 0, 1):
                for dy in (-1, 0, 1):
                    for j in grid.get((gx + dx, gy + dy), ()):
                        if (j > i and (best is None or j < best) and diag[j].offset not in used
                                and _forms_x_cross(a, diag[j]) is not None):
                            best = j
        if best is not None:
            boxes.append(_forms_x_cross(a, diag[best]))
            used.add(a.offset)
            used.add(diag[best].offset)
    boxes += _flat_x_marks(tdf)
    tdf._x_marks_cache = boxes
    return boxes


def _point_in_any_box(x: float, y: float, boxes: list[tuple[float, float, float, float]]) -> bool:
    for x0, x1, y0, y1 in boxes:
        if x0 <= x <= x1 and y0 <= y <= y1:
            return True
    return False


def filter_deleted_rows(tdf: tb.TdfData, rows: list) -> list:
    """マーク・本数セルのどちらかが×印(削除マーク)の矩形範囲内にある行を
    除外する。`find_product_rows_shared_group`は自分が拾った行に対しては
    既にこのチェックを行っているが、`tdf_master_extractor.find_product_rows`
    (1マーク=1製品パターン、設計符号・サイズが自分の行にインラインで
    描かれているケース)には削除マークのチェックが元々無いため、行の
    出どころに関わらず全行に対してここでまとめてチェックする
    (2026-09-14、EA1-1B-08のEA12-1TB489-2[×印済み]がex.find_product_rows
    経由で素通りしていた不具合を修正)。"""
    x_marks = find_x_marks(tdf)
    if not x_marks:
        return rows
    return [
        r for r in rows
        if not (_point_in_any_box(r.x_mark, r.y, x_marks) or _point_in_any_box(r.x_next, r.y, x_marks))
    ]


def _find_shared_code_size(tdf: tb.TdfData, x_min: float, x_max: float, y_lo: float, y_hi: float):
    # x_min・x_max = 製品マークの列の右端・本数の列の左端、y_lo・y_hi = 行の文字の縦の中央の範囲
    # (2026-12-22 から実際の文字の箱で測る。以前は記録の座標)
    """テーブルの行のY範囲[y_lo, y_hi]内にある共有設計符号+サイズを探す。

    2026-09-14当初は「(最大Y+最小Y)/2」の1点だけを探していたが、EA2-1B-03
    (阪和ではなく鳥取EA2現場)の列1(-1,-2,-5,-6)で、ラベルが4行全体の中間点
    ではなく先頭2行(-1,-2)の中間点にだけ描かれ、-5/-6専用のラベルは存在しない
    (同じ設計として省略されている)ケースが見つかった。中間点1点への一致
    ではなくグループの行が実際に描かれているY範囲全体を探索するよう緩和する
    (範囲を絞るx_min/x_maxは元々そのグループ専用の列幅のため、他グループの
    ラベルを誤って拾うリスクは低い)。"""
    same_line = [
        r for r in tdf.texts
        if r.rot == 0 and x_min < r.cx < x_max
        and y_lo - _SHARED_CODE_Y_TOL <= r.cy <= y_hi + _SHARED_CODE_Y_TOL
        and tdf.resolve_text(r)
    ]
    same_line.sort(key=lambda r: r.cx)
    if len(same_line) < 2:
        return None, None
    size_rec, code_rec = same_line[-1], same_line[-2]
    size_text = tdf.resolve_text(size_rec)
    if not ex._looks_like_size(size_text):
        return None, None
    return tdf.resolve_text(code_rec), size_text


def find_product_rows_shared_group(
    tdf: tb.TdfData, existing_positions: set[tuple[float, float]] | None = None,
) -> list[ex.ProductRow]:
    """「マーク+本数」だけが行ごとに並び、設計符号・サイズを複数行で共有する
    テーブルパターンを検出する。`existing_positions`には
    `tdf_master_extractor.find_product_rows()`で既に拾われたdaiセルの
    (round(x,1), round(y,1))座標を渡すと、二重集計を避けられる。
    """
    existing_positions = existing_positions or set()
    x_marks = find_x_marks(tdf)

    dai_cells = []
    for r in tdf.texts:
        if r.rot != 0:
            continue
        text = tdf.resolve_text(r)
        if text and tb.is_dai_cell(text):
            if ex.dai_key(r) in existing_positions:
                continue
            dai_cells.append(r)

    # 各daiセルについて、同じ行(ex.SAME_ROW_Y_TOLERANCE・X<dai.x)のテキストを
    # 集める。3つ以上あり末尾がサイズらしい場合は「1マーク=1製品」パターンで
    # 既に処理済みのはずなので、ここでは対象にしない(念のためのガード)。
    candidates = []
    for dai in dai_cells:
        same_row = [
            r for r in tdf.texts
            if r.rot == 0 and tb.same_row(r, dai, ex.SAME_ROW_Y_TOLERANCE) and r.cx < dai.cx and tdf.resolve_text(r)
        ]
        same_row.sort(key=lambda r: r.cx)
        if len(same_row) >= 3 and ex._looks_like_size(tdf.resolve_text(same_row[-1])):
            continue
        if not same_row:
            continue
        mark_rec = same_row[-1]
        candidates.append((mark_rec, dai))

    # マークX・本数Xがほぼぴったり一致する行同士を同一テーブルとしてグループ化
    #
    # 注意(2026-09-14): 同じマーク文字列が2箇所に出現することがある
    # (例: EA2-1B-03のEA21-1B35A-5/6は、列1[元の位置]と列3[詳細図の凡例
    # テーブル]の両方に描かれている)。これは「列1の記載を列3に移設した」
    # という設計変更を示す表現で、移設元(列1側)には×印(削除マーク)が
    # 描かれ、移設先(列3側)には描かれていない。ここで文字列の重複を
    # 理由に一方を機械的に除外することはしない。×印が付いている側は
    # 後段の`filter_deleted_rows`/このグループ内の削除チェックで自然に
    # 除外され、×印が無い側(=現在有効な記載)だけが残る。KEY PLAN上の
    # 位置マーカーとの重複(TB577・b2等、どちらも×印は無い)でも、
    # 本体/参照どちらの座標がテーブルの実データとして扱われるべきかは
    # 常に「dai(本数)セルと正しく対になっているか」で決まるため、
    # 文字列の重複だけで除外する判断はしない方が安全。
    # 同じ列 = 製品マークどうし・本数どうしが左・中央・右のどれかでそろう(2026-12-22 から実際の文字の箱。
    # 以前は記録の座標が0.1まで同じもの。表の文字は列ごとに同じ基準で書かれるので、ふつうは同じ結果)
    groups: dict[int, list[tuple]] = {}
    heads: list[tuple] = []
    for mark_rec, dai in candidates:
        for gi, (m0, d0) in enumerate(heads):
            if tb.same_col(mark_rec, m0, 0.1) and tb.same_col(dai, d0, 0.1):
                break
        else:
            gi = len(heads)
            heads.append((mark_rec, dai))
        groups.setdefault(gi, []).append((mark_rec, dai))

    rows: list[ex.ProductRow] = []
    for _key, members in groups.items():
        # 同じ(マークX,本数X)でも、繰り返しテンプレートにより全く別の
        # フレーム(離れたY位置)にある表が同じ列位置を再利用していることが
        # ある(2026-09-14、EA2-1B-06で、Y3位置のフレーム[-3,-4,-5,-10,
        # -11,-12]とY8位置のフレーム[-17,-18]が同じ列位置になり、1つの
        # 巨大なグループ[Y範囲8500mm超]として誤って統合されて共有ラベルの
        # 検索に失敗し、8マークが丸ごと欠落していた不具合)。Yが大きく
        # 離れている(目安3000mm以上、通常の行間隔240前後に対して十分大きい
        # 閾値)メンバー同士は別の表とみなして分割し、それぞれ独立に
        # 共有設計符号・サイズを探す。
        members_by_y = sorted(members, key=lambda item: item[1].cy)
        clusters: list[list[tuple]] = [[members_by_y[0]]]
        for item in members_by_y[1:]:
            if item[1].cy - clusters[-1][-1][1].cy > 3000.0:
                clusters.append([item])
            else:
                clusters[-1].append(item)

        for cluster in clusters:
            # クラスタキーはグルーピング用に丸めた値なので、検索範囲には
            # 必ず実際の(丸めていない)座標を使う。丸めた値をそのまま使うと、
            # ごくわずかな丸め誤差で本数セル自身が検索範囲に入り込み、
            # 「N台」が末尾(サイズの位置)に来て設計符号・サイズの検出に
            # 失敗することがある(2026-09-14、EA1-1B-08のEA12-1TB489-1が
            # この理由で丸ごと欠落していた不具合を修正)。
            mark_x = max(m.right for m, _dai in cluster)
            dai_x = min(d.left for _mark, d in cluster)
            ys = [dai.cy for _mark, dai in cluster]
            design_code, size_text = _find_shared_code_size(tdf, mark_x, dai_x, min(ys), max(ys))
            if design_code is None:
                continue  # 共有セルが見つからない=未知のパターン。既存挙動どおり無視する

            cluster_sorted = sorted(cluster, key=lambda item: mark_sort_key(tdf.resolve_text(item[0])))
            for mark_rec, dai in cluster_sorted:
                if _point_in_any_box(mark_rec.cx, mark_rec.cy, x_marks) or _point_in_any_box(dai.cx, dai.cy, x_marks):
                    continue  # ×印で削除された行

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

                rows.append(ex.ProductRow(
                    mark=tdf.resolve_text(mark_rec), design_code=design_code, size=size_text,
                    count=tdf.resolve_text(dai), weight=weight_text,
                    x_mark=mark_rec.left, x_next=dai.cx, y=dai.top,
                ))

    rows.sort(key=lambda r: r.x_mark)
    return rows


# ---------------------------------------------------------------------------
# 「継手」の判定(小梁系専用: プレフィックスに頼らない版)
# ---------------------------------------------------------------------------

def _find_reference_line_endpoints(tdf: tb.TdfData, x_min: float, x_max: float, y_ref: float,
                                    y_max: float | None, length_value: float):
    """`determine_length`が採用した長さと一致する直線のうち、行の`y_ref`に
    最も近いものを実際の部材線とみなし、その左右端点の(x, y)座標を返す。

    同じ長さの直線が(別の位置の取付ピッチ・偶然の一致等で)複数見つかる
    ことがあるため、単純な最初の一致ではなくY方向の近さで選ぶ
    (2026-09-14、WA1-1B-03のEA21-1TB788-1/2/3で、無関係な遠いY位置に
    たまたま同じ長さの直線[取付ピッチ等の繰り返し]があり、そのX位置に
    近いという理由だけで別グループの継手候補[TB441]を誤って右継手として
    採用してしまっていた不具合を受けて追加。継手候補は部材の実際の端点の
    近くに描かれるという前提に立ち、以降の距離判定はX方向だけでなく
    実際の端点からの2次元距離で行う)。

    一致する直線が見つからない場合はNoneを返す(呼び出し側はマーク/本数
    セル自身の座標を使う既存の方式にフォールバックする)。
    """
    best = None
    best_dist = None
    for ln in tdf.lines:
        mid_x = (ln.x1 + ln.x2) / 2
        if not (x_min <= mid_x <= x_max and ln.y1 > y_ref and ln.y2 > y_ref
                and (y_max is None or (ln.y1 < y_max and ln.y2 < y_max))):
            continue
        if abs(ln.length - length_value) >= 0.5:
            continue
        mid_y = (ln.y1 + ln.y2) / 2
        dist = abs(mid_y - y_ref)
        if best_dist is None or dist < best_dist:
            best_dist = dist
            best = ln
    if best is None:
        return None
    if best.x1 <= best.x2:
        return (best.x1, best.y1), (best.x2, best.y2)
    return (best.x2, best.y2), (best.x1, best.y1)


# 長丸候補の周囲(上下左右1000mm以内)に同じ(部分一致含む)テキストが
# 別途(円で囲まれていない形で)描かれている場合、柱マーク等の単なる
# 参照ラベルとみなして継手候補から除外する(2026-09-15、大梁の`P441`
# 柱マーク混入で確立したロジックを小梁にも適用)。
#
# 数値のみ(寸法値等)・1文字のみ(断面記号"A"/"B"等)のテキストは
# 比較対象から除外する。前者は寸法値がコード名の数字部分に偶然部分一致
# してしまうため(例: "441"が"TB441"に部分一致)、後者は断面記号の
# 1文字が偶然コード名の末尾と一致してしまうため(例: "A"が"B60A"に、
# "B"が"TB441"に部分一致してしまい、小梁47ファイル基準で6行の誤爆が
# 発生したことで判明)。
NEARBY_DUP_RANGE = 1000.0
# 断面図の継手の長丸の中心から、その下に書かれたサイズの文字までの高さの上限(26-12 の 3B-19 で 344)
SECTION_JOINT_SIZE_DROP = 400.0
PLATE_LABEL_RISE = 300.0  # 板の寸法の文字から、その下の継手の長丸までの縦の距離
# 寸法の行の見出しに書かれた板(GPL-9 等)の文字と、その上の継手の長丸の中心との高さの上限(26-12 の 6B-80 で 125)
PLATE_ROW_JOINT_DROP = 250.0
PLATE_LABEL = re.compile(r"[0-9]*G?PL-[0-9]")


def _is_design_code(text: str | None) -> bool:
    """英字と数字の両方を含む設計符号らしい文字か(寸法値・サイズ・板の表記は除く)。"""
    s = (text or "").strip()
    return bool(re.fullmatch(r"[A-Za-z0-9]+(?:-[0-9]+)?", s) and re.search(r"[A-Za-z]", s) and re.search(r"[0-9]", s))


def _plate_row_span(tdf: tb.TdfData, mx: float, my: float) -> tuple | None:
    """継手の長丸のすぐ下に板の文字(GPL-9 等)があり、その文字の下線が寸法の行につながって
    いれば、その寸法の行の (左端, 右端)。無ければ None。

    梁の途中に付く板の位置を示す寸法の行の端に、板の名前とその板の継手の記号を
    見出しとして書くことがある(2026-12-25、26-12 の 6B-80 の 6HSb19M-1)。
    """
    for rec in tdf.texts:
        if not (0 < my - rec.cy <= PLATE_ROW_JOINT_DROP and rec.left <= mx <= rec.right):
            continue
        if not PLATE_LABEL.match((tdf.resolve_text(rec) or "").strip()):
            continue
        height = my - rec.cy  # 下線は、文字から見て長丸と反対の側の、長丸までの高さより近い所にある
        flat = [(min(ln.x1, ln.x2), max(ln.x1, ln.x2), ln.y1) for ln in tdf.lines
                if abs(ln.y1 - ln.y2) <= 0.5 and 0 < rec.cy - ln.y1 < height]
        for a, b, y in flat:
            if not a - 0.6 <= rec.cx <= b + 0.6:
                continue
            row = [(s, e) for s, e, y2 in flat if abs(y2 - y) <= 0.5]
            grown = True
            while grown:
                grown = False
                for s, e in row:
                    if s <= b + 0.6 and e >= a - 0.6 and (s < a - 0.01 or e > b + 0.01):
                        a, b, grown = min(a, s), max(b, e), True
            return a, b
    return None


def _has_nearby_duplicate(tdf: tb.TdfData, mx: float, my: float, text: str,
                           own_marks: frozenset[str] = frozenset(),
                           section_joints: tuple | list = ()) -> bool:
    # 文字の位置は箱の中央(2026-12-22 から実際の文字の箱。以前は記録の座標)
    for rec in tdf.texts:
        if abs(rec.cx - mx) < 3 and abs(rec.cy - my) < 3:
            continue  # 長丸内の自分自身は除く
        if abs(rec.cx - mx) > NEARBY_DUP_RANGE or abs(rec.cy - my) > NEARBY_DUP_RANGE:
            continue
        other = tdf.resolve_text(rec)
        if not other:
            continue
        other_s = other.strip()
        if other_s.isdigit():
            continue  # 寸法値等の純粋な数値は比較対象外
        if len(other_s) < 2:
            continue  # 断面記号等の1文字ラベルは偶然の部分一致を起こすため対象外
        if other_s in own_marks:
            # 製品マーク自体(例: "WB32-1B582-1")は設計符号("B582")を部分
            # 文字列として含むのが通常の命名なので、近傍重複判定の比較対象
            # から除外する(2026-09-15、WB3-1B-08のWB32-1B582-1で確認:
            # 自己参照の左継手候補"B582"の近く[914mm]に自分自身のマーク
            # ラベル"WB32-1B582-1"があり、これを柱マークと誤認して左継手が
            # 空欄になっていた。柱マーク[P441等]は`rows`のマーク一覧には
            # 現れないため、この除外を加えても柱マーク除外の効果は失われない)。
            continue
        if any(m in other_s for m in own_marks):
            # 製品マークを含む注記(例: "（EB32-RTB441-4梁取付）")も同じ理由で
            # 比較対象外(2026-10-30、26-16 EB3-RB-11・RB-04で確認: 継手の長丸の
            # 近くにこの注記があり、柱マークと誤認して継手が空欄になっていた)。
            continue
        if other == text and any(abs(rec.cx - jx) < 3 and abs(rec.cy - jy) < 3 for jx, jy in section_joints):
            # 同じ名前でも、断面図の継手の記号(長丸の下に設計符号・サイズ)は、
            # 柱マークではない(2026-12-25、26-12 の 3B-19 の 3Sb596-21。右継手 BJ596 が、隣の断面図の
            # BJ596 と近いために消えていた。ユーザー確認: 右継手は BJ596)。
            continue
        if other == text or text in other or other in text:
            return True
        # 継手候補側に「J」が挿入されただけで、それ以外の文字は並び替えても
        # 完全に一致する場合も柱マーク混入とみなす(2026-09-15、大梁側
        # `extract_to_excel.py`のEA1-RG-13実例[`zPJ482`/`P482z`]で追加した
        # ロジックを小梁側にも同期)。
        if "J" in text and sorted(text.replace("J", "")) == sorted(other_s):
            return True
    return False


def assign_joints_batch(tdf: tb.TdfData, rows: list, tier_info: dict, lengths: dict,
                        member_ends: dict | None = None, joint_axes: dict | None = None,
                        member_depths: dict | None = None) -> dict:
    """長丸(スタジアム形状)に囲まれたテキストは全て継手マークの一種である、
    という前提に立つ(2026-09-14、ユーザー確認: 大梁の`GJ`のような専用の
    文字列プレフィックスは無く、小梁では`TB441`や`TB489`等、設計符号と
    同じ文字列がそのまま継手マークとしても使われる)。GJプレフィックスの
    代わりに位置(距離・段のY範囲)だけで判定する。

    ファイル内の行をまとめて渡し、「同じグループ(=同じ(x_mark,x_next)を
    持つ行の集まり。共有テーブルなら複数行、単独行なら1行)」単位で
    継手候補を割り当てる。1つの継手候補は1グループにしか属さない
    (早い者勝ちではなく、複数グループが同じ候補を欲しがった場合は本当に
    距離が近い方が獲得する)。グループ内では候補を共有する(共有テーブルの
    継手は1つしか描かれないため)。

    2026-09-14、EA1-1B-09のEA12-1B34-51(独立グループ)が、実際には別の
    グループ(EA12-1TB489-2)によりふさわしい継手候補をX距離だけで見て
    誤って奪ってしまう不具合と、1グループが複数の候補で「勝利」した際に
    距離を無視して辞書の反復順で上書きされてしまう不具合の両方を修正して
    確立した。

    2026-09-15追加: 柱マーク(`P441`等)除外(`_has_nearby_duplicate`)。
    大梁側で先に見つかった不具合(柱マークが長丸で囲まれ、継手候補として
    誤って混入する)は小梁でも起こり得るため、同じ除外条件をこちらにも
    適用した(小梁47ファイル基準では柱マーク混入は未発見だが、将来的な
    横展開に備えた予防的措置)。

    `tier_info`(id(row) -> (段ラベル, y_max))・`lengths`(id(row) -> 長さ)は
    呼び出し側で計算済みのものを渡すこと。`joint_axes`(id(row) -> 斜め梁の
    角度)に無い行は普通梁(継手は水平)とみなす。`member_depths`(id(row) -> 梁せい)
    がある行は、梁と同じ向きの長丸を、その端にボルトがあるときだけ継手にする。
    戻り値は id(row) -> (left, right)。
    """
    raw_groups: dict[tuple, list] = {}
    for r in rows:
        key = (round(r.x_mark, 1), round(r.x_next, 1))
        raw_groups.setdefault(key, []).append(r)

    # 同じ列位置(x_mark, x_next)でも、繰り返しテンプレートにより全く別の
    # 段(離れたY位置)の製品が同じ列位置を再利用していることがある
    # (2026-09-14、WA2-1B-10のEA22-1TB489-1[1段]とEA22-1TB441-7[2段]、
    # WA2-1B-01のWA21-1B34-16[1段]とWA21-1B34-26[2段]で確認。列だけで
    # グループ化すると、本来別々の製品なのに継手の結果が強制的に同じに
    # なってしまっていた)。`find_product_rows_shared_group`の表検出と
    # 同様に、Yが大きく離れている(目安3000mm以上)メンバー同士は別の
    # グループとして分割する。
    groups: dict[tuple, list] = {}
    for key, members in raw_groups.items():
        members_by_y = sorted(members, key=lambda r: r.y)
        clusters: list[list] = [[members_by_y[0]]]
        for r in members_by_y[1:]:
            if r.y - clusters[-1][-1].y > 3000.0:
                clusters.append([r])
            else:
                clusters[-1].append(r)
        for i, cluster in enumerate(clusters):
            groups[(key, i)] = cluster

    candidates_raw = []
    cand_angle: dict[tuple, float] = {}
    cand_text_pos: dict[tuple, tuple] = {}  # 近傍重複の判定で自分自身を除くための文字の位置
    for cap in ex._find_stadium_capsules_no_size(tdf):
        ax, ay, bx, by, _r = cap
        mx, my = (ax + bx) / 2, (ay + by) / 2
        # 長丸の中央に書かれた文字(文字の箱の中央が長丸の中央。2026-12-22 から実際の文字の箱。以前は記録の座標)
        near = [rec for rec in tdf.texts if abs(rec.cx - mx) < 3 and abs(rec.cy - my) < 3]
        if not near:
            # 継手名が長丸の中心から少しずれて書かれていることがある(2026-11-04、
            # 26-12 の 1B-47。左の長丸の VJNV3ｇ が中心から8ずれていて、左継手が
            # 空欄になっていた)。中心に文字が無いときだけ、長丸の中に入っている文字を使う。
            near = list(ex.texts_in_capsule(tdf, cap))
        for rec in near:
            t = tdf.resolve_text(rec)
            if t:
                candidates_raw.append((mx, my, t))
                cand_angle[(mx, my, t)] = math.degrees(math.atan2(by - ay, bx - ax)) % 180.0
                if abs(rec.cx - mx) >= 3 or abs(rec.cy - my) >= 3:
                    cand_text_pos[(mx, my, t)] = (rec.cx, rec.cy)

    # 梁の端を回して描いた詳細図の上の継手は、梁が水平でもその詳細図の角度で
    # 傾く(2026-10-29、N2G-22・N3G-24・NRG-20のNGW80、約13〜19°)。その詳細図
    # には梁のサイズの文字が同じ角度で書かれているため、長丸と同じ角度の
    # サイズの文字があれば、その角度も梁の向きとして認める(製品マークの文字は
    # N3G-24で「2CG3W-N5ND-L」と書き間違えられており根拠にできない)。
    sizes = {r.size for r in rows if r.size}
    size_angles: dict[str, list[float]] = {}
    for rec in tdf.texts:
        t = tdf.resolve_text(rec)
        if t in sizes:
            size_angles.setdefault(t, []).append(math.degrees(rec.rot or 0.0) % 180.0)
    own_marks = frozenset(r.mark for r in rows)
    bolt_marks = _bolt_marks(tdf) if member_depths else []

    # 長丸のすぐ下(長丸の高さ程度の範囲)に部材のサイズの文字があるものは、そのサイズの
    # 部材の継手。行のサイズと違えば、梁に取り付く別の部材の継手として使わない
    # (2026-11-09、26-12 の 2B-85 の 2Sb20N-3。右端の BJ20N-1 の下に、取り付く
    # HSb19M の H-194x150x6x9 が書かれている。ユーザー確認: 右継手は無し)。
    other_size_caps: dict[tuple, str] = {}
    size_texts = []
    size_recs = []
    for rec in tdf.texts:
        st = tdf.resolve_text(rec)
        if st and ex.SIZE_PATTERN.match(st):
            size_recs.append(rec)
            size_texts.append((rec.left, rec.cy, st))  # 書き出し(箱の左端)・縦の中央(2026-12-22 から)
    for mx, my, t in candidates_raw:
        below = [(my - sy, st) for sx, sy, st in size_texts
                 if 0 < my - sy <= 250 and abs(sx - mx) <= 250]
        if below:
            other_size_caps[(mx, my, t)] = min(below)[1]
    # 梁の端には、取り付く親梁の断面図が貼ってあることがある(端部が合っているかの確認用。ユーザー説明)。
    # その継手の記号は、長丸の下に設計符号・サイズの順に3段で書かれる。梁自身の継手は長丸だけか、
    # 長丸とサイズ(BWSJ496 の下の引出線など)なので、設計符号の段があるものだけを断面図の継手とみなし、
    # 継手の候補にしない(2026-12-25、26-12 の 3B-19・4B-16・5B-17)。
    section_joints = set()
    for mx, my, t in candidates_raw:
        for sz in size_recs:
            drop = my - sz.cy
            # 設計符号・サイズは、長丸の上に書かれることもある。サイズのすぐ下に、もっと近い別の長丸があれば、
            # そちらの継手の文字なので使わない(2026-12-26、26-14 の S5B-01 の 5SB150W-S2。梁の下に付く柱の継手
            # ESPJ1 の ESP1・□-150x150x9 が、梁の継手 BJ150W のものとみなされていた)
            if any(0 < sz.cy - y2 < drop and sz.left <= x2 <= sz.right for x2, y2, _t2 in candidates_raw):
                continue
            if 0 < drop <= SECTION_JOINT_SIZE_DROP and sz.left <= mx <= sz.right and any(
                    sz.cy < rec.cy < my and my - rec.cy > drop * 0.15 and rec.cy - sz.cy > drop * 0.15
                    and rec.left <= mx <= rec.right and abs(rec.cx - mx) <= (rec.right - rec.left) / 2
                    and _is_design_code(tdf.resolve_text(rec)) for rec in tdf.texts):
                section_joints.add((mx, my, t))
                break
    # 長丸の下に山形鋼(2L-65x65x6 等)のサイズが書かれた継手は、梁に取り付く筋かいの継手。同じ名前の長丸が
    # サイズ無しで別の場所にも描かれるため、名前で覚えて、山形鋼でない行には使わない(同じ 2CG102-S1 の VJ65w)。
    angle_recs = [rec for rec in tdf.texts if re.match(r"^[0-9]*L-[0-9]", tdf.resolve_text(rec) or "")]
    angle_joints = {t for mx, my, t in candidates_raw for a in angle_recs
                    if 0 < my - a.cy <= SECTION_JOINT_SIZE_DROP and a.left <= mx <= a.right}
    # 梁の端の上に立つ間柱の継手も、梁の端のすぐ上に描かれる(2026-12-25、S2G-13 の 2CG102-S1。左端に立つ
    # SP175WAX の継手 PD175WA が左継手になっていた。3階の同じ梁の正解は左継手無し)。間柱の名前は縦書きで
    # 柱のそばに書かれ、英字のすぐ後ろに継手と同じ番号(175WA)が付く。縦書きの寸法(1000 等)は名前ではない
    # (SRG-01 の右継手 SGW100 が、度切りの寸法 1000 のために消えていた)。番号が行の設計符号に無く、長丸が梁の天端より
    # 上にあるときだけ除く(下の scan)。梁自身の継手も天端より上に書かれることがあるため、位置だけでは決めない。
    post_names = [(rec.cx, rec.cy, tdf.resolve_text(rec) or "") for rec in tdf.texts
                  if abs(math.degrees(rec.rot or 0.0) % 180.0 - 90.0) <= JOINT_ANGLE_TOL_DEG]
    post_joints = set()
    for mx, my, t in candidates_raw:
        m = re.search(r"[0-9]{2,}[A-Za-z0-9]*$", t.strip())
        if m and not any(m.group(0) in (r.design_code or "") for r in rows) and any(
                re.match(r"[A-Za-z]+" + re.escape(m.group(0)) + r"(?![0-9])", name) and abs(x - mx) <= POST_NAME_REACH
                and abs(y - my) <= POST_NAME_REACH for x, y, name in post_names):
            post_joints.add((mx, my, t))
    # 梁の端から端までの寸法の行の見出しに、板の名前と一緒に書かれた継手は、梁の途中に付く板の
    # 継手で、梁の端の継手ではない(下の scan で、行が梁の全長にわたるときだけ除く)。
    plate_rows = {c: span for c in candidates_raw if (span := _plate_row_span(tdf, c[0], c[1]))}
    # 長丸のすぐ上に板の寸法(PL-9x80x200 等)が引出線で書かれた継手は、その板(梁を上から吊る金具など)の
    # 継手で、梁の端の継手ではない(2026-12-26、26-16 WA2-2B-15 の WA22-2B150-101。4か所の吊り金具の
    # B150P が左右の継手になっていた。ユーザー確認: 左右とも空欄。3階・R階の吊り梁も同じ書き方)。
    plate_recs = [rec for rec in tdf.texts if re.match(r"^PL-[0-9.]+x[0-9]", (tdf.resolve_text(rec) or "").strip())]
    plate_joints = {(mx, my, t) for mx, my, t in candidates_raw for p in plate_recs
                    if 0 < p.cy - my <= PLATE_LABEL_RISE and p.left <= mx <= p.right}
    section_joint_pos = [cand_text_pos.get(c, c[:2]) for c in section_joints]
    # 柱マーク除外(_has_nearby_duplicate)は製品長さがSHORT_PRODUCT_THRESHOLD
    # 以上の場合にのみ適用する。製品が短いと、自己参照する左右の継手候補
    # (同じテキストが左右の長丸に描かれるケース)同士が1000mm以内に収まり、
    # お互いを「近傍重複」とみなして両方消えてしまう恐れがあるため
    # (2026-09-15、ユーザー指摘)。事前に候補ごとの判定結果をキャッシュし、
    # 短い製品の場合はこのキャッシュを参照しない(=除外条件を適用しない)。
    dup_flags = {
        (mx, my, t): _has_nearby_duplicate(tdf, *cand_text_pos.get((mx, my, t), (mx, my)), t, own_marks,
                                           section_joint_pos)
        for mx, my, t in candidates_raw
    }

    # (候補位置, テキスト, 側) ごとに、最も近いグループ(と距離)を記録する
    claims: dict[tuple, tuple] = {}
    group_ends: dict[tuple, tuple] = {}  # グループ → 梁の線から求めた両端の位置
    for key, members in groups.items():
        member_lengths = [lengths[id(r)] for r in members if lengths.get(id(r)) is not None]
        if not member_lengths:
            continue
        length_value = max(member_lengths)
        main_axis_deg = 0.0
        theta = -math.radians(main_axis_deg)

        def rotate(x, y, theta=theta):
            xr = x * math.cos(theta) - y * math.sin(theta)
            yr = x * math.sin(theta) + y * math.cos(theta)
            return xr, yr

        # 長さに比例した閾値だけでは、極端に短い製品(300〜1500mm程度)で
        # 閾値が小さくなりすぎて、実在する継手候補(自分の設計符号と同じ
        # テキスト)まで届かないことがある。継手マークは製品の物理的な
        # 位置からほぼ一定の距離(実測で最大2908.5程度)に描かれるため、
        # 最低保証の閾値を設ける。グループ単位の相互排他により、閾値を
        # 広げても無関係な候補(別の設計符号のテキスト)を誤って奪う
        # リスクは無い(2026-09-14、EA1-1B-09のEA12-1B34-51・
        # EA12-1B29-52/53で確認)。
        threshold = max(length_value * 0.6, JOINT_MIN_THRESHOLD)
        apply_dup_exclusion = length_value >= SHORT_PRODUCT_THRESHOLD
        for r in members:
            _tier_label, y_max = tier_info.get(id(r), (None, None))
            row_length = lengths.get(id(r))
            # フランジから求めた梁の実際の両端(梁せいの中央。tdf_app._flange_member)が
            # あればそれを基準にする。無ければ長さと同じ長さの線の端点を探す。
            line_endpoints = (member_ends or {}).get(id(r))
            if line_endpoints is None and row_length is not None:
                line_endpoints = _find_reference_line_endpoints(
                    tdf, r.x_mark, r.x_next, r.y, y_max, row_length,
                )
            if line_endpoints is not None:
                # 実際の部材線の左右端点を基準に、2次元距離(X・Yとも)で
                # 判定する。これにより、X方向だけ近いが実際にはY方向に
                # 大きく離れた(=別の部材の)候補を誤って採用しなくなる。
                (lx, ly), (rx, ry) = line_endpoints
                left_ref, right_ref = (lx, ly), (rx, ry)
                use_2d = True
            else:
                # 部材線が見つからない場合は既存方式(マーク/本数セル自身の
                # X座標、Yは考慮しない)にフォールバックする。
                x_mark_r, _ = rotate(r.x_mark, r.y)
                x_next_r, _ = rotate(r.x_next, r.y)
                left_ref, right_ref = (x_mark_r, None), (x_next_r, None)
                use_2d = False
            # 腰折れ梁は左右の梁の向きが違うので、向きを複数渡す(tdf_app._bent_partner)
            r_axes = (joint_axes or {}).get(id(r), 0.0)
            r_axes = list(r_axes) if isinstance(r_axes, (list, tuple)) else [r_axes]
            allowed_angles = r_axes + size_angles.get(r.size, [])

            # 梁の端に別の部材が取り付き、その部材の継手が梁と同じ向きの長丸で近くに
            # 描かれることがある(2026-10-30、S4B-26の4CSB700A-S3。梁の左端の下に吊り
            # 下がる部材T175WMXPGの継手TPG175WMが左継手になっていた。ユーザー確認:
            # 左継手は無し)。梁の継手なら、その端の梁せいの範囲内にボルトが描かれる
            # ため、ボルトの無い端には梁と同じ向きの長丸を使わない。梁の端を回して
            # 描いた詳細図の上の継手(N2G-22等のNGW80)は、ボルトも詳細図の側に描かれる
            # ため、この判定は梁と向きが違う長丸にはかけない。梁の端はフランジから求めたもの
            # (member_ends)で、梁せいが分かるときだけ判定する。
            def above_beam(x, y, r=r):
                """梁の天端より上か(梁の両端と梁せいが分かる、縦でない梁だけ)。"""
                d, e = (member_depths or {}).get(id(r)), (member_ends or {}).get(id(r))
                if not d or e is None:
                    return False
                (x0, y0), (x1, y1) = sorted(e)
                n = math.hypot(x1 - x0, y1 - y0)
                return n > 0 and x1 - x0 > n * 0.7 and (-(x - x0) * (y1 - y0) + (y - y0) * (x1 - x0)) / n > d / 2

            bolt_ok = {"left": True, "right": True}
            r_depth = (member_depths or {}).get(id(r))
            r_ends = (member_ends or {}).get(id(r))
            if r_ends is not None:
                group_ends.setdefault(key, r_ends)
            if r_depth and r_ends is not None:
                (lx, ly), (rx, ry) = r_ends
                span = math.hypot(rx - lx, ry - ly)
                if span > 0:
                    vx, vy = (rx - lx) / span, (ry - ly) / span
                    for side, (ex_, ey_) in (("left", (lx, ly)), ("right", (rx, ry))):
                        bolt_ok[side] = any(
                            abs((qx - ex_) * vx + (qy - ey_) * vy) <= BOLT_REACH
                            and abs(-(qx - ex_) * vy + (qy - ey_) * vx) <= r_depth / 2
                            for qx, qy in bolt_marks)
                    # 両端ともボルトが描かれていない梁は、この判定の根拠が無いので
                    # かけない(2026-11-09、26-16 EB3-EVM1B-04 の角形鋼管 EB□100。
                    # ボルトの記号が無く、正解の継手 EB□100 が両方とも空になっていた)。
                    if not any(bolt_ok.values()):
                        bolt_ok = {"left": True, "right": True}

            def scan(two_d):
                found = False
                for mx, my, t in candidates_raw:
                    if my <= r.y or (y_max is not None and my >= y_max):
                        continue
                    if (mx, my, t) in section_joints or (mx, my, t) in plate_joints:
                        continue
                    row = plate_rows.get((mx, my, t))
                    if (row and use_2d and row[0] <= min(left_ref[0], right_ref[0]) + 1.0
                            and row[1] >= max(left_ref[0], right_ref[0]) - 1.0):
                        continue
                    if t in angle_joints and not re.match(r"^[0-9]*L-", r.size or ""):
                        continue
                    if (mx, my, t) in other_size_caps and other_size_caps[(mx, my, t)] != r.size:
                        continue
                    if all(_angle_diff(cand_angle[(mx, my, t)], a) > JOINT_ANGLE_TOL_DEG
                           for a in allowed_angles):
                        continue
                    if apply_dup_exclusion and dup_flags[(mx, my, t)]:
                        continue
                    xr, yr = rotate(mx, my)
                    parallel = any(_angle_diff(cand_angle[(mx, my, t)], a) <= JOINT_ANGLE_TOL_DEG for a in r_axes)
                    for side, ref in (("left", left_ref), ("right", right_ref)):
                        if parallel and not bolt_ok[side]:
                            continue
                        if (mx, my, t) in post_joints and above_beam(mx, my):
                            continue
                        if two_d:
                            dist = math.hypot(mx - ref[0], my - ref[1])
                        elif use_2d:
                            dist = abs(mx - ref[0])
                        else:
                            dist = abs(xr - ref[0])
                        if dist > threshold:
                            continue
                        found = True
                        cand_key = (round(mx, 2), round(my, 2), t, side)
                        cur = claims.get(cand_key)
                        if cur is None or dist < cur[0]:
                            claims[cand_key] = (dist, key)
                return found

            # 部材線の端点が見つかっても、その線が図の上部の寸法線だけで継手の
            # 位置から遠い場合(2次元距離では1つも届かない)に限り、X方向だけの
            # 距離で再度探す。
            if not scan(use_2d) and use_2d:
                scan(False)

    # 1つのグループが複数の候補で「勝利」することがある(グループ側で他に
    # 競合が無ければ、距離に関係なく全部勝ってしまうため)。各グループ・
    # 各サイドにつき、実際に採用するのは距離が最小の1つだけにする。
    # ただし1つの長丸(位置)を同じグループの左右の両方に使うことはしない
    # (2026-10-29、N2G-22の2CG3W/2CG4/2CG5Kで確認。短い製品は最低保証の
    # 閾値[JOINT_MIN_THRESHOLD]が長さより大きく、片側にしか無い継手が
    # 反対側にも届いてしまっていた)。近い側にだけ割り当て、遠い側は次点の
    # 別の長丸を使う(無ければ空欄)。
    per_group_side: dict[tuple, list] = {}
    for (mx, my, t, side), (dist, key) in claims.items():
        per_group_side.setdefault((key, side), []).append((dist, t, (mx, my)))
    for lst in per_group_side.values():
        lst.sort(key=lambda c: c[0])

    group_result: dict[tuple, list] = {}
    chosen: dict[tuple, tuple] = {}  # (グループ, 側) → 採用した (距離, 継手名, 長丸の位置)
    for key in {k for (k, _s) in per_group_side}:
        left_list = per_group_side.get((key, "left"), [])
        right_list = per_group_side.get((key, "right"), [])
        left = left_list[0] if left_list else None
        right = right_list[0] if right_list else None
        if left is not None and right is not None and left[2] == right[2]:
            if left[0] <= right[0]:
                right = next((c for c in right_list if c[2] != left[2]), None)
            else:
                left = next((c for c in left_list if c[2] != right[2]), None)
        group_result[key] = [left[1] if left else None, right[1] if right else None]
        for side, c in (("left", left), ("right", right)):
            if c is not None:
                chosen[(key, side)] = c

    # 隣の製品の端の継手を、反対側の端の継手として拾わない(2026-12-26、26-14 の NM3B-08。
    # 3HB150WK-N1 の右端には継手の記号が無く、約2,400離れた隣の N2 の左継手を拾っていた)。
    # 同じ長丸を2つの製品が使い、その2つの端どうしが離れているときは、近いほうだけのものとする。
    # 端どうしが近いとき(1つの記号を左右の梁で共用して書く図面)は両方で使う。
    for (ka, side_a), ca in chosen.items():
        kb_side = "right" if side_a == "left" else "left"
        for (kb, side_b), cb in chosen.items():
            if side_b != kb_side or kb == ka or ca[2] != cb[2] or ca[0] <= cb[0]:
                continue
            # 同じ1本の部材を2つの製品が拾っているときは、隣の製品とは言えないので判定しない
            if (ka not in group_ends or kb not in group_ends
                    or group_ends[ka] == group_ends[kb]):
                continue
            pa = group_ends[ka][0 if side_a == "left" else 1]
            pb = group_ends[kb][0 if side_b == "left" else 1]
            if math.hypot(pa[0] - pb[0], pa[1] - pb[1]) > SHARED_JOINT_GAP:
                group_result[ka][0 if side_a == "left" else 1] = None

    row_result = {}
    for key, members in groups.items():
        left, right = group_result.get(key, (None, None))
        for r in members:
            row_result[id(r)] = (left, right)
    return row_result
