"""出荷リスト(Excel)の塗装日を読み書きする。import.py と write.py から使う。

大元は「ﾃﾞｰﾀ」シートのA列(A3=塗装日)。製品は 図番+製品マーク で見分ける。
書くときは、Excelの中の該当するマスだけを書き換え、ほかの部分は元のまま写す(計算式・書式・印刷設定を壊さないため)。
"""
import collections
import datetime as dt
import re
import unicodedata
import zipfile
from xml.sax.saxutils import escape

import openpyxl

DATA, HEAD = 'ﾃﾞｰﾀ', '塗装日'
EPOCH = dt.datetime(1899, 12, 30)
DAY = re.compile(r'\d{4}/\d\d/\d\d')
nfkc = lambda s: unicodedata.normalize('NFKC', '' if s is None else str(s)).strip()
is_list = lambda name: name.startswith('リスト【') and '原紙' not in name


def text(v):
    if v is None:
        return ''
    if isinstance(v, dt.datetime):
        return f'{v:%Y/%m/%d}'
    return str(v).strip()


def number(v, digits):
    return str(round(v, digits)) if isinstance(v, (int, float)) else ''


def columns(row, names, where):
    """見出しの名前 → 列。同じ名前が2つあるときは左"""
    at = {}
    for i, v in enumerate(row):
        at.setdefault(nfkc(v), i)
    missing = [n for n in names if n not in at]
    if missing:
        raise RuntimeError(f'{where}に見出しがありません: {"、".join(missing)}')
    return at


def some(items, n=10):
    return '、'.join(items[:n]) + (f' ほか{len(items) - n}件' if len(items) > n else '')


def read_book(path):
    """製品(辞書)の一覧、製品ごとの「リスト」シートの行、気づいた点"""
    wb = openpyxl.load_workbook(path, read_only=True, data_only=True)
    try:
        sheet = lambda name: list(wb[name].iter_rows(values_only=True))
        notes = []
        rows = sheet('建方')          # 建方日は「建方」の「日付」だけを使う(ほかのシートには古い日付が残ることがある)
        at = columns(rows[1], ['ブロック', '日付'], '「建方」シート')
        dates = {}
        for r in rows[2:]:
            if r[at['ブロック']] is not None:
                dates.setdefault(text(r[at['ブロック']]), text(r[at['日付']]))

        rows = sheet(DATA)
        at = columns(rows[2], ['ブロック', '部位', '加工先', '図番', '製品マーク', 'サイズ', '長さ', '本数', '重量', '塗装', '形状', '節/フロア'], f'「{DATA}」シート')
        head = nfkc(rows[2][0])
        if head not in ('', HEAD):
            raise RuntimeError(f'「{DATA}」のA3が「{head}」になっています。塗装日の列として使えません')
        products, same = [], collections.defaultdict(list)
        for i, r in enumerate(rows[3:], 4):
            if r[at['製品マーク']] is None:
                continue
            g = lambda n: r[at[n]] if at[n] < len(r) else None
            zu, mark, block = text(g('図番')), text(g('製品マーク')), text(g('ブロック'))
            p = dict(row=i, setsu=text(g('節/フロア')), block=block, date=dates.get(block, ''), part=text(g('部位')), plant=text(g('加工先')),
                     zu=zu, mark=mark, size=text(g('サイズ')), len=number(g('長さ'), 3), n=text(g('本数')), weight=number(g('重量'), 4),
                     kind=text(g('塗装')), shape=text(g('形状')), made='', a=text(r[0]) if head else '', rows=[])
            same[(zu, mark)].append(p)
            # 図番も製品マークも同じ製品は、上から順に #2、#3 を付けて別の製品として扱う
            n = len(same[(zu, mark)])
            p['key'] = f'{zu}|{mark}' + (f'#{n}' if n > 1 else '')
            products.append(p)
        if not products:
            raise RuntimeError(f'「{DATA}」シートに製品がありません')

        unsure = []
        for name in filter(is_list, wb.sheetnames):
            rows = sheet(name)
            if len(rows) < 4:
                continue
            at = columns(rows[2], ['図番', '製品名', '加工', '塗装'], f'「{name}」')
            paint = [i for i, v in enumerate(rows[2]) if nfkc(v) == '塗装']
            block_at = [i for i, v in enumerate(rows[2]) if nfkc(v) == 'ブロック']
            if len(paint) < 2:
                raise RuntimeError(f'「{name}」に塗装日の列がありません')
            here = collections.defaultdict(list)
            for i, r in enumerate(rows[3:], 4):
                if r[at['製品名']] is not None:
                    here[(text(r[at['図番']]), text(r[at['製品名']]))].append((i, r))
            for k, found in here.items():
                owners = same.get(k, [])
                for j, (i, r) in enumerate(found):
                    if not owners:
                        break
                    if len(owners) == 1:
                        p = owners[0]
                    elif len(found) == len(owners):
                        p = owners[j]
                    else:             # 同じ製品が複数あり、行の数が合わないときは、ブロックで1つに決まる場合だけ使う
                        fit = [o for o in owners if block_at and o['block'] == text(r[block_at[0]])]
                        if len(fit) != 1:
                            unsure.append(f'{k[1]}(「{name}」{i}行目)')
                            continue
                        p = fit[0]
                    p['rows'].append(dict(sheet=name, row=i, col=paint[1], value=text(r[paint[1]])))
                    made = text(r[at['加工']])
                    if not p['made'] and re.match(r'\d', made):
                        p['made'] = made

        # 今の塗装の状態。A列にあればそれ、無ければ「リスト」シートの塗装の列
        odd, differ = [], []
        for p in products:
            values = []
            for v in [p['a']] + [r['value'] for r in p['rows']]:
                if v and not v.startswith('#') and v not in values:
                    if v in ('×', '済') or DAY.fullmatch(v):
                        values.append(v)
                    else:
                        odd.append(f'{p["mark"]}「{v}」')
            p['paint'] = values[0] if values else ''
            if len(values) > 1:
                differ.append(f'{p["mark"]}({"・".join(values)})')
        twice = [f'{k[1]}(図番{k[0]}・{len(v)}件)' for k, v in same.items() if len(v) > 1]
        for title, items in (('図番も製品マークも同じ製品', twice), ('「リスト」シートに無い製品', [f'{p["mark"]}(図番{p["zu"]})' for p in products if not p['rows']]),
                             ('どの製品の行か決められない行(読み書きしない)', unsure), ('塗装日がシートによって違う製品(先に書いた値を使用)', differ),
                             ('塗装の列が日付・済・×のどれでもない製品(未塗装として扱う)', odd), ('建方日の無いブロック', sorted({p['block'] for p in products if not p['date']}))):
            if items:
                notes.append(f'{title} {len(items)}件: {some(items)}')
        return products, notes
    finally:
        wb.close()


# ---- 書き込み ----
CELL = re.compile(r'<c r="([A-Z]+)(\d+)"([^>]*?)(?:/>|>(.*?)</c>)', re.S)
ROW = re.compile(r'(<row r="(\d+)"[^>]*?)(?:/>|>(.*?)</row>)', re.S)


def letter(i):
    s = ''
    i += 1
    while i:
        i, r = divmod(i - 1, 26)
        s = chr(65 + r) + s
    return s


def order(col):
    return len(col), col


class Styles:
    """元のマスの書式を写し、表示形式だけ m/d にした書式を足す"""
    def __init__(self, xml):
        self.xml, self.made = xml, {}
        m = re.search(r'<cellXfs count="\d+">(.*?)</cellXfs>', xml, re.S)
        self.xfs = re.findall(r'<xf [^>]*?/>|<xf [^>]*?[^/]>.*?</xf>', m[1], re.S)
        self.old = len(self.xfs)
        if f'count="{self.old}"' not in m[0][:40]:
            raise RuntimeError('書式の一覧を読めません')
        fmt = {f: i for i, f in re.findall(r'<numFmt numFmtId="(\d+)" formatCode="([^"]*)"', xml)}
        self.fmt = fmt.get('m/d;@') or fmt.get('m/d')
        if not self.fmt:
            raise RuntimeError('「m/d」の表示形式が見つかりません')

    def day(self, base):
        if f'numFmtId="{self.fmt}"' in self.xfs[base].split('>')[0]:
            return base
        if base not in self.made:
            xf = re.sub(r'numFmtId="\d+"', f'numFmtId="{self.fmt}"', self.xfs[base], count=1)
            xf = re.sub(r' applyNumberFormat="\d"', '', xf).replace('<xf ', '<xf applyNumberFormat="1" ', 1)
            self.xfs.append(xf)
            self.made[base] = len(self.xfs) - 1
        return self.made[base]

    def result(self):
        if len(self.xfs) == self.old:
            return self.xml
        body = f'<cellXfs count="{len(self.xfs)}">' + ''.join(self.xfs) + '</cellXfs>'
        return re.sub(r'<cellXfs count="\d+">.*?</cellXfs>', lambda m: body, self.xml, count=1, flags=re.S)


def edit_sheet(xml, wants, styles, formulas):
    """wants = {行: [(列の文字, 値, 書式を借りる列)]}。計算式の入ったマスには書かず、formulas に数える"""
    def one(m):
        todo = wants.get(int(m[2]))
        if not todo:
            return m[0]
        cells = {c[1]: c for c in CELL.finditer(m[3] or '')}
        out = {k: c[0] for k, c in cells.items()}
        for col, value, base in todo:
            now = cells.get(col)
            if now and '<f' in (now[4] or ''):
                formulas.append(f'{col}{m[2]}')
                continue
            src = now if now and base == col else cells.get(base)
            s = re.search(r'\bs="(\d+)"', src[3]) if src else None
            s = int(s[1]) if s else 0
            if value != HEAD:
                s = styles.day(s)
            if not value:
                out[col] = f'<c r="{col}{m[2]}" s="{s}"/>'
            elif DAY.fullmatch(value):
                out[col] = f'<c r="{col}{m[2]}" s="{s}"><v>{(dt.datetime.strptime(value, "%Y/%m/%d") - EPOCH).days}</v></c>'
            else:
                out[col] = f'<c r="{col}{m[2]}" s="{s}" t="inlineStr"><is><t>{escape(value)}</t></is></c>'
        return m[1] + '>' + ''.join(out[k] for k in sorted(out, key=order)) + '</row>'
    return ROW.sub(one, xml)


def widen(xml):
    """A列を、日付が入る幅にする"""
    m = re.search(r'<col min="1" max="(\d+)"[^>]*/>', xml)
    if not m:
        new = '<col min="1" max="1" width="6.625" customWidth="1"/>'
        return xml.replace('<cols>', '<cols>' + new, 1) if '<cols>' in xml else xml.replace('<sheetData>', f'<cols>{new}</cols><sheetData>', 1)
    width = re.search(r' width="([\d.]+)"', m[0])
    if width and float(width[1]) >= 6:
        return xml
    first = re.sub(r' (?:width|customWidth|bestFit)="[^"]*"', '', m[0]).replace(f'max="{m[1]}"', 'max="1"').replace('/>', ' width="6.625" customWidth="1"/>')
    rest = m[0].replace('min="1"', 'min="2"', 1) if m[1] != '1' else ''
    return xml.replace(m[0], first + rest, 1)


def write_book(src, dst, changes):
    """changes = {製品のキー: 日付・×・未(=未塗装に戻す)}。src は読むだけで、dst に新しく書く。

    A列が空の製品には、今「リスト」シートにある塗装日・済・×も写す。「リスト」シートは changes の製品だけ書く。
    """
    products, notes = read_book(src)
    known = {p['key'] for p in products}
    gone = [k for k in changes if k not in known]
    wants = collections.defaultdict(lambda: collections.defaultdict(list))
    wants[DATA][3].append(('A', HEAD, 'B'))
    count = collections.Counter()
    for p in products:
        change = changes.get(p['key'])
        value = p['paint'] if change is None else '' if change == '未' else change
        if value != p['a']:
            wants[DATA][p['row']].append(('A', value, 'C'))
            count['A列'] += 1
        if change is None:
            continue
        for r in p['rows']:
            if r['value'] != value:
                col = letter(r['col'])
                wants[r['sheet']][r['row']].append((col, value, col))
                count['リストの行'] += 1

    with zipfile.ZipFile(src) as z:
        rel = dict(re.findall(r'<Relationship Id="([^"]+)"[^>]*?Target="([^"]+)"', z.read('xl/_rels/workbook.xml.rels').decode('utf-8')))
        rel.update({i: t for t, i in re.findall(r'<Relationship [^>]*?Target="([^"]+)"[^>]*? Id="([^"]+)"', z.read('xl/_rels/workbook.xml.rels').decode('utf-8'))})
        parts = {}
        for tag in re.findall(r'<sheet [^>]*>', z.read('xl/workbook.xml').decode('utf-8')):
            name = re.search(r' name="([^"]*)"', tag)[1].replace('&lt;', '<').replace('&gt;', '>').replace('&quot;', '"').replace('&amp;', '&')
            target = rel[re.search(r' r:id="([^"]*)"', tag)[1]]
            parts[name] = target.lstrip('/') if target.startswith('/') else 'xl/' + target
        styles, formulas, new = Styles(z.read('xl/styles.xml').decode('utf-8')), [], {}
        for name, rows in wants.items():
            here = []
            xml = edit_sheet(z.read(parts[name]).decode('utf-8'), rows, styles, here)
            new[parts[name]] = widen(xml) if name == DATA else xml
            formulas += [f'「{name}」{c}' for c in here]
        new['xl/styles.xml'] = styles.result()
        with zipfile.ZipFile(dst, 'w', zipfile.ZIP_DEFLATED) as out:
            for info in z.infolist():
                out.writestr(info, new[info.filename].encode('utf-8') if info.filename in new else z.read(info), compress_type=zipfile.ZIP_DEFLATED)

    # 書いたものを読み直して、思ったとおりかを確かめる
    again = {p['key']: p for p in read_book(dst)[0]}
    wrong = [p['mark'] for p in products
             if again[p['key']]['a'] != (p['paint'] if changes.get(p['key']) is None else '' if changes[p['key']] == '未' else changes[p['key']])]
    if len(again) != len(products) or wrong:
        raise RuntimeError(f'書いた結果が合いません: {some(wrong)}')
    if formulas:
        notes.append(f'計算式が入っているため書かなかったマス {len(formulas)}件: {some(formulas)}')
    if gone:
        notes.append(f'記録はあるが、出荷リストに無い製品 {len(gone)}件: {some([k.replace("|", " ") for k in gone])}')
    return count, notes
