// 抽出結果のExcelを作る。シートは「単重」「裏当て」と、サイズごとに1枚。
// ExcelJS を引数で受け取る(ブラウザでもNodeでも同じに動かすため)。

const FONT = 'Yu Gothic UI';
const NAVY = 'FF1F3864', BLUE = 'FF2F5597', PALE = 'FFD9E1F2';
// コアは緑、シャフトは黄。項目の行は明細と同じ薄い色に黒文字。明細は1行ごとに2つの薄さを交互に付ける
const PARTS = [
  { part: 'ｺｱ', name: 'コア', head: 'FFDDEED3', rows: ['FFDDEED3', 'FFF3F9EF'], subtotal: 'FFA9D08E' },
  { part: 'ｼｬﾌﾄ', name: 'シャフト', head: 'FFFFF2C4', rows: ['FFFFF2C4', 'FFFFFBEB'], subtotal: 'FFFFD966' },
];
const TALL = 24;              // 項目の行と、間をあける行の高さ
const LINE = { style: 'thin', color: { argb: 'FFBFBFBF' } };
const BOX = { top: LINE, left: LINE, bottom: LINE, right: LINE };
const INT = '#,##0', DEC = '#,##0.00';

// サイズ別シートの列。並べ替える時はここを直す
const COLUMNS = [
  { key: 'drawingNo', title: '図番', width: 21 },
  { key: 'fb25', title: '9*25', width: 6, align: 'center', sum: INT },
  { key: 'fb50', title: '9*50', width: 6, align: 'center', sum: INT },
  { key: 'part', title: '部位区分', width: 9, align: 'center' },
  { key: 'x', title: 'X', width: 6, align: 'center' },
  { key: 'y', title: 'Y', width: 6, align: 'center' },
  { key: 'member', title: '部材名', width: 9, align: 'center' },
  { key: 'section', title: '節', width: 5, align: 'center' },
  { key: 'floor', title: '階', width: 7, align: 'center' },
  { key: 'partName', title: '部位名', width: 8, align: 'center' },
  { key: 'column', title: '柱名', width: 13 },
  { key: 'product', title: '製品名', width: 22 },
  { key: 'material', title: '材質', width: 9, align: 'center' },
  { key: 'size', title: 'サイズ', width: 16 },
  { key: 'unitWeight', title: '単重', width: 8, align: 'right', format: INT },
  { key: 'drawn', title: '詳細長さ', width: 10, align: 'right', format: INT, sum: INT },
  { key: 'gap', title: 'G', width: 5, align: 'center' },
  { key: 'length', title: '切断長さ', width: 10, align: 'right', format: INT, sum: INT },
  { key: 'count', title: '台数', width: 6, align: 'center', sum: INT },
  { key: 'mark', title: 'ｱｲﾏｰｸ', width: 8, align: 'center' },
  { key: 'bevel', title: '開先', width: 6, align: 'center' },
  { key: 'weight', title: '重量', width: 12, align: 'right', format: DEC, sum: DEC },
  { key: 'note', title: '備考', width: 34 },
];
const letter = n => (n > 26 ? String.fromCharCode(64 + Math.floor((n - 1) / 26)) : '') + String.fromCharCode(65 + (n - 1) % 26);
const COL = Object.fromEntries(COLUMNS.map((c, i) => [c.key, letter(i + 1)]));

function put(cell, value, { bold = false, color, fill, align, format, border = true, size = 9, wrap = false } = {}) {
  cell.value = value ?? null;
  cell.font = { name: FONT, size, bold, ...(color && { color: { argb: color } }) };
  cell.alignment = { vertical: 'middle', horizontal: align ?? 'left', wrapText: wrap };
  if (fill) cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: fill } };
  if (format) cell.numFmt = format;
  if (border) cell.border = BOX;
}
const head = (cell, text, fill = BLUE, color = 'FFFFFFFF') => put(cell, text, { bold: true, color, fill, align: 'center', wrap: true });
const title = (ws, text, note) => {
  put(ws.getCell('A1'), text, { bold: true, color: NAVY, size: 13, border: false });
  put(ws.getCell('A2'), note, { color: 'FF595959', border: false });
};
// 数式には計算した値も入れておく(開く前のプレビューやスマホでも数字が見えるように)
const calc = (formula, result) => ({ formula, result });
const sum = (rows, f) => rows.reduce((a, r) => a + (f(r) ?? 0), 0);
const page = (ws, rows) => {
  ws.pageSetup = { paperSize: 9, orientation: 'landscape', fitToPage: true, fitToWidth: 1, fitToHeight: 0, printTitlesRow: rows };
};

// 斜めに切るコラムは両側の長さが違う。長さの欄は長い方、重量は両側の平均で出す
const longSide = r => r.sides?.reduce((a, b) => (b.length > a.length ? b : a));
const drawnOf = r => (r.sides ? Math.round(longSide(r).drawn) : r.drawn);
const meanOf = r => (r.sides ? r.sides.reduce((a, s) => a + s.length, 0) / r.sides.length : r.length);
const weightOf = r => meanOf(r) / 1000 * r.unitWeight;
const noteOf = r => [
  ...(r.sides ? [`斜め切り：${r.sides.map(s => `${s.side}側${s.length}`).join('／')}`] : []),
  ...r.notes.filter(n => n !== '斜め切り'),
].join('、');

// 1本分の、式を使わない列の値
const valuesOf = r => ({ ...r, count: 1, note: noteOf(r), drawn: drawnOf(r) });

// 明細を、見出し1行と1本1行の表にする(スプシに写すため)。並びはExcelと同じ
export function toRows(list) {
  const rows = list.sheets.flatMap(s => s.blocks.flatMap(b => b.rows));
  return [COLUMNS.map(c => c.title), ...rows.map(r => {
    const value = { ...valuesOf(r), weight: Math.round(weightOf(r) * 100) / 100 };
    return COLUMNS.map(c => value[c.key] ?? '');
  })];
}

// list: buildList の結果、name: 題名に付ける工事や棟の名前、linkOf(row): 図番のリンク先
export async function buildWorkbook(ExcelJS, list, { name, linkOf }) {
  const wb = new ExcelJS.Workbook();
  const weights = wb.addWorksheet('単重');
  const backing = wb.addWorksheet('裏当て');
  const lines = list.sheets.flatMap(s => s.blocks.map(b => ({ ...b, size: s.size })));   // 材質とサイズの組
  lines.forEach((l, i) => { l.weightRow = 5 + i; });
  const lastWeight = 4 + lines.length;

  for (const sheet of list.sheets) {
    const ws = wb.addWorksheet(sheet.size);
    title(ws, `${name} コラム切開明細【${sheet.size}】`, '※コア → シャフトの順。それぞれ下の節から、長い順。ｱｲﾏｰｸは、つながる下の柱が「1」、上の柱が「1A」。');
    COLUMNS.forEach((c, i) => { ws.getColumn(i + 1).width = c.width; });
    const totals = { fb25: r => r.fb25, fb50: r => r.fb50, drawn: drawnOf, length: r => r.length, count: () => 1, weight: weightOf };
    const totalRow = (n, label, fill, rows, formula) => COLUMNS.forEach((c, i) => put(ws.getCell(n, i + 1),
      i === 0 ? label : c.sum ? calc(formula(COL[c.key]), sum(rows, totals[c.key])) : null,
      { bold: true, fill, align: c.align, format: c.sum }));
    const gap = () => { ws.getRow(at++).height = TALL; };

    let at = 4;
    const allSubtotals = [];
    for (const block of sheet.blocks) {
      const line = lines.find(l => l.size === sheet.size && l.material === block.material);
      line.ranges = [];
      const subtotals = [];
      for (const p of PARTS) {
        const rows = block.rows.filter(r => r.part === p.part);
        if (!rows.length) continue;
        if (allSubtotals.length) gap();                      // コアとシャフト、材質の変わり目は1行あける
        COLUMNS.forEach((c, i) => head(ws.getCell(at, i + 1), c.title, p.head, 'FF000000'));
        ws.getRow(at++).height = TALL;
        ws.mergeCells(at, 1, at, COLUMNS.length);
        put(ws.getCell(at++, 1), `■ 材質：${block.material}　／　サイズ：${sheet.size}　／　${p.name}`, { bold: true, color: 'FFFFFFFF', fill: NAVY, size: 10 });
        const from = at;
        for (const r of rows) {
          const n = at++;
          const value = {
            ...valuesOf(r),
            unitWeight: calc(`単重!$C$${line.weightRow}`, r.unitWeight),
            length: calc(`${COL.drawn}${n}-${COL.gap}${n}`, r.length),
            weight: calc(`${r.sides ? `(${r.sides.map(s => s.length).join('+')})/${r.sides.length}` : `${COL.length}${n}`}/1000*${COL.unitWeight}${n}*${COL.count}${n}`, weightOf(r)),
          };
          COLUMNS.forEach((c, i) => put(ws.getCell(n, i + 1), value[c.key], { align: c.align, format: c.format, fill: p.rows[(n - from) % 2] }));
          const link = linkOf?.(r);
          if (link) {
            const cell = ws.getCell(n, 1);
            cell.value = { text: r.drawingNo, hyperlink: link };
            cell.font = { name: FONT, size: 9, underline: true, color: { argb: 'FF0563C1' } };
          }
        }
        const to = at - 1;
        line.ranges.push([from - 1, to]);      // 明細が1行だけだと空欄でSUMPRODUCTがエラーになるので、上の見出し行から数える
        subtotals.push(at);
        allSubtotals.push(at);
        totalRow(at++, `${block.material} ${p.name} 小計`, p.subtotal, rows, c => `SUM(${c}${from}:${c}${to})`);
      }
      line.subtotals = subtotals;
    }
    const everything = sheet.blocks.flatMap(b => b.rows);
    put(ws.getCell(`${COL.size}3`), 'シート合計：', { bold: true, align: 'right', border: false });
    for (const key of ['drawn', 'length', 'count', 'weight']) {
      const c = COLUMNS.find(x => x.key === key);
      put(ws.getCell(`${COL[key]}3`), calc(allSubtotals.map(n => `${COL[key]}${n}`).join('+'), sum(everything, totals[key])),
        { bold: true, align: c.align, format: c.sum, border: false });
    }
    ws.views = [{ state: 'frozen', xSplit: 1, ySplit: 4 }];
    page(ws, '1:4');
  }

  const total = (l, key) => l.subtotals.map(n => `'${l.size}'!${COL[key]}${n}`).join('+');
  const range = (l, [from, to], key) => `'${l.size}'!$${COL[key]}$${from}:$${COL[key]}$${to}`;

  // ---- 単重 ----
  title(weights, `${name} コラム単重表・サイズ別集計`, '※単重（C列）を書き換えると、各サイズ別シートの単重・重量も変わります。');
  [['材質', 12], ['サイズ', 20], ['単重 (kg/m)', 14], ['本数', 11], ['詳細長さ合計 (mm)', 18], ['切断長さ合計 (mm)', 18], ['重量合計 (kg)', 16], ['重量合計 (t)', 14]]
    .forEach(([text, width], i) => { weights.getColumn(i + 1).width = width; head(weights.getCell(4, i + 1), text); });
  weights.getRow(4).height = 24;
  const totals = [0, 0, 0, 0];
  for (const l of lines) {
    const n = l.weightRow;
    const v = [l.rows.length, sum(l.rows, drawnOf), sum(l.rows, r => r.length), sum(l.rows, weightOf)];
    v.forEach((x, i) => { totals[i] += x; });
    put(weights.getCell(n, 1), l.material, { align: 'center' });
    put(weights.getCell(n, 2), l.size);
    put(weights.getCell(n, 3), l.unitWeight, { align: 'right', format: INT });
    ['count', 'drawn', 'length', 'weight'].forEach((key, i) =>
      put(weights.getCell(n, 4 + i), calc(total(l, key), v[i]), { align: 'right', format: key === 'weight' ? DEC : INT }));
    put(weights.getCell(n, 8), calc(`G${n}/1000`, v[3] / 1000), { align: 'right', format: '#,##0.000' });
  }
  const wt = lastWeight + 1;
  ['合計', null, null, ...['D', 'E', 'F', 'G', 'H'].map((c, i) => calc(`SUM(${c}5:${c}${lastWeight})`, i < 4 ? totals[i] : totals[3] / 1000))]
    .forEach((v, i) => put(weights.getCell(wt, i + 1), v, { bold: true, fill: PALE, align: i < 3 ? 'center' : 'right', format: i === 7 ? '#,##0.000' : i === 6 ? DEC : INT }));
  weights.views = [{ state: 'frozen', ySplit: 4 }];
  page(weights, '1:4');

  // ---- 裏当て ----
  title(backing, `${name} 裏当て 数量集計表`, '※各サイズ別シートの 9*25・9*50 の本数 × 台数 を集計しています。');
  put(backing.getCell('A4'), '■ サイズ別', { bold: true, color: NAVY, size: 10, border: false });
  [['材質', 12], ['サイズ', 20], ['コラム本数', 11], ['9*25', 10], ['9*50', 10], ['合計', 10]]
    .forEach(([text, width], i) => { backing.getColumn(i + 1).width = width; head(backing.getCell(5, i + 1), text); });
  const product = (l, key, section) => l.ranges.map(at =>
    `SUMPRODUCT(${section ? `(${range(l, at, 'section')}="${section}")*1,` : ''}${range(l, at, key)},${range(l, at, 'count')})`).join('+');
  const count = (rows, key, section) => sum(rows.filter(r => !section || r.section === section), r => r[key]);
  let n = 6;
  const start = n;
  for (const l of lines) {
    const a = count(l.rows, 'fb25'), b = count(l.rows, 'fb50');
    [calc(`単重!A${l.weightRow}`, l.material), calc(`単重!B${l.weightRow}`, l.size), calc(total(l, 'count'), l.rows.length),
      calc(product(l, 'fb25'), a), calc(product(l, 'fb50'), b), calc(`D${n}+E${n}`, a + b)]
      .forEach((v, i) => put(backing.getCell(n, i + 1), v, { align: i === 0 ? 'center' : i === 1 ? 'left' : 'right', format: i > 1 ? INT : undefined }));
    n++;
  }
  const all = lines.flatMap(l => l.rows);
  const grand = [all.length, count(all, 'fb25'), count(all, 'fb50')];
  ['合計', null, ...['C', 'D', 'E', 'F'].map((c, i) => calc(`SUM(${c}${start}:${c}${n - 1})`, i < 3 ? grand[i] : grand[1] + grand[2]))]
    .forEach((v, i) => put(backing.getCell(n, i + 1), v, { bold: true, fill: PALE, align: i < 2 ? 'center' : 'right', format: INT }));

  n += 2;
  const sections = [...new Set(all.map(r => r.section))].sort((a, b) => parseInt(a, 10) - parseInt(b, 10));
  put(backing.getCell(n, 1), '■ 節別', { bold: true, color: NAVY, size: 10, border: false });
  const top = n + 1, sub = n + 2, first = n + 3;
  [['材質', 1], ['サイズ', 2]].forEach(([text, c]) => {
    head(backing.getCell(top, c), text);
    head(backing.getCell(sub, c), null);
    backing.mergeCells(top, c, sub, c);
  });
  [...sections, '合計'].forEach((s, i) => {
    const c = 3 + i * 2;
    head(backing.getCell(top, c), s);
    head(backing.getCell(top, c + 1), null);
    backing.mergeCells(top, c, top, c + 1);
    head(backing.getCell(sub, c), '9*25');
    head(backing.getCell(sub, c + 1), '9*50');
    for (const k of [c, c + 1]) if (k > 6) backing.getColumn(k).width = 10;
  });
  const lastCol = 2 + (sections.length + 1) * 2;
  lines.forEach((l, k) => {
    const row = first + k;
    put(backing.getCell(row, 1), calc(`単重!A${l.weightRow}`, l.material), { align: 'center' });
    put(backing.getCell(row, 2), calc(`単重!B${l.weightRow}`, l.size));
    ['fb25', 'fb50'].forEach((key, j) => {
      sections.forEach((s, i) => put(backing.getCell(row, 3 + i * 2 + j), calc(product(l, key, s), count(l.rows, key, s)), { align: 'right', format: INT }));
      put(backing.getCell(row, lastCol - 1 + j), calc(sections.map((_, i) => `${letter(3 + i * 2 + j)}${row}`).join('+'), count(l.rows, key)), { bold: true, align: 'right', format: INT });
    });
  });
  const end = first + lines.length;
  for (let c = 1; c <= lastCol; c++) {
    const key = c % 2 ? 'fb25' : 'fb50';
    const s = sections[Math.floor((c - 3) / 2)];
    put(backing.getCell(end, c), c === 1 ? '合計' : c === 2 ? null : calc(`SUM(${letter(c)}${first}:${letter(c)}${end - 1})`, count(all, key, s)),
      { bold: true, fill: PALE, align: c < 3 ? 'center' : 'right', format: INT });
  }
  page(backing, '1:2');
  return wb;
}

// チェックの結果のExcel。tables は { name(シート名), title, rows } の配列
export async function buildCheckWorkbook(ExcelJS, tables, { name, linkOf }) {
  const wb = new ExcelJS.Workbook();
  const columns = [['図番', 21, 'drawingNo'], ['製品名', 26, 'product'], ['フロア', 9, 'floor'], ['サイズ', 22, 'size'], ['長さ', 13, 'length'], ['備考', 90, 'note']];
  for (const t of tables) {
    const ws = wb.addWorksheet(t.name);
    title(ws, `${name} コラム切開明細チェック【${t.title}】`, `${t.rows.length}件　※長さは切断長さ。図面から読んだ値（図面に無いものは注文書の値）。`);
    columns.forEach(([text, width], i) => { ws.getColumn(i + 1).width = width; head(ws.getCell(4, i + 1), text); });
    ws.getRow(4).height = TALL;
    t.rows.forEach((r, k) => {
      columns.forEach(([, , key], i) => {
        const v = r[key];
        put(ws.getCell(5 + k, i + 1), key === 'length' && /^\d+$/.test(v) ? Number(v) : v, { align: key === 'floor' ? 'center' : key === 'length' ? 'right' : 'left', format: key === 'length' ? INT : undefined, wrap: key === 'note' });
      });
      if (r.fileName) {
        const cell = ws.getCell(5 + k, 1);
        cell.value = { text: r.drawingNo, hyperlink: linkOf(r) };
        cell.font = { name: FONT, size: 9, underline: true, color: { argb: 'FF0563C1' } };
      }
    });
    ws.views = [{ state: 'frozen', ySplit: 4 }];
    page(ws, '1:4');
  }
  return wb;
}
