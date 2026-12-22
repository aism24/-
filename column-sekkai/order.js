// 注文書(切開明細のExcel)を読む。画面にもNodeにも頼らない。ExcelJS は引数で渡す。

const plain = s => String(s ?? '').normalize('NFKC').replace(/\s+/g, '');
const HEAD_ROWS = 15;                                    // 見出しの行を探す範囲
const NEEDED = ['材質', 'サイズ', '詳細長さ', 'G', '台数'];  // この見出しがそろった表を明細とみなす

// セルの中身。数式は計算の結果、書式の分かれた文字はつないだ文字にする
function valueOf(cell) {
  let v = cell.value;
  if (v && typeof v === 'object' && !(v instanceof Date)) {
    v = 'result' in v ? v.result : v.richText ? v.richText.map(t => t.text).join('') : v.text ?? null;
    if (v && typeof v === 'object' && !(v instanceof Date)) v = null;   // #N/A など
  }
  return v ?? null;
}
const textOf = cell => {
  const v = valueOf(cell);
  return v === null || v instanceof Date ? '' : String(v).trim();
};
const numberOf = cell => {
  const v = valueOf(cell);
  return typeof v === 'number' ? v : null;
};

function readSheet(ws) {
  let head = null, top = 0;
  for (let r = 1; r <= Math.min(HEAD_ROWS, ws.rowCount) && !head; r++) {
    const names = [];
    ws.getRow(r).eachCell((cell, c) => { names[c] = plain(textOf(cell)); });
    if (NEEDED.every(n => names.includes(n))) { head = names; top = r; }
  }
  if (!head) return null;
  const first = name => head.indexOf(name);
  const at = {
    product: first('製品名'), column: first('柱名'), section: first('節'), floor: first('階'),
    part: head.findIndex((h, c) => c > first('階') && /^部位名2?$/.test(h)),   // 番号の付いた部位名は「階」の右。左の「部位名」は区分だけ
    material: first('材質'), size: first('サイズ'), drawn: first('詳細長さ'), gap: first('G'),
  };
  at.length = at.gap + 1;                                // 切断長さの見出しは「長さ」「切断長さ」と揺れるが、いつも G の右
  at.length2 = first('台数') > at.length + 1 ? at.length + 1 : -1;   // 斜め切りの反対側
  const rows = [];
  let unnamed = 0;                                       // 製品名の列があるのに、製品名の無い行(下書きなど)。比べない
  for (let r = top + 1; r <= ws.rowCount; r++) {
    const row = ws.getRow(r);
    const text = key => (at[key] > 0 ? textOf(row.getCell(at[key])) : '');
    const number = key => (at[key] > 0 ? numberOf(row.getCell(at[key])) : null);
    const size = text('size'), column = text('column');
    const floor = text('floor'), part = text('part');
    if (!/^BC[PR]/.test(plain(size))) continue;          // 小計・空き行・途中にもう一度ある見出し
    // 製品名の列が無い注文書は、柱名と階と部位名から作る(柱名の欄に製品名が全部入っている行もある)
    const product = at.product > 0 ? text('product') : /-/.test(column) ? column : column && `${column}-${floor}${part}`;
    if (!product) { unnamed++; continue; }
    const length = number('length');
    rows.push({
      row: r, product, column, section: text('section'), floor, part, material: text('material'), size,
      drawn: number('drawn'), gap: number('gap'), length: length > 0 ? length : null, length2: number('length2'),
    });
  }
  return rows.length ? { name: ws.name, rows, unnamed, filled: rows.filter(r => r.drawn !== null).length } : null;
}

// 戻り値は明細のあるシート。明細の行が多い順、同じなら詳細長さの入った行が多い順で、先頭がふつう比べるシート
export async function readOrder(ExcelJS, buffer) {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(buffer);
  return wb.worksheets.map(readSheet).filter(Boolean)
    .sort((a, b) => b.rows.length - a.rows.length || b.filled - a.filled);
}
