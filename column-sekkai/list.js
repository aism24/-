// 抽出した部材を、切開明細の並びにして、裏当て・開先・ｱｲﾏｰｸ・単重を付ける。

const BACKING = {                 // 裏当て(FB)の本数と開先。端の形で決まる
  core: { fb25: 4, fb50: null, bevel: '両側' },
  plates: { fb25: 4, fb50: null, bevel: '両側' },        // 上下とも板
  lowerJoint: { fb25: 2, fb50: null, bevel: '両側' },    // 下が現場継手
  upperJoint: { fb25: 2, fb50: 2, bevel: '片側' },       // 上が現場継手
};

const CORNER = { BCP: 3.5, BCR: 2.5 };                   // 外側の角の丸み(板厚の何倍か)
const STEEL = 7.85e-3;

export function unitWeight(material, width, wall) {
  const k = CORNER[material.slice(0, 3)];
  if (!k) return null;
  const R = k * wall, r = R - wall;
  return Math.round((4 * wall * (width - 2 * R) + Math.PI * (R * R - r * r)) * STEEL);
}

// 柱名から節と通りを読む。1CS4SC(S4通り・SC通り)、1CCY1CX0(CY1通り・CX0通り)、B1M1C9H(9通り・H通り)の書き方がある。
// 片方だけに X か Y が付いていれば、もう片方は残りの向き(1CA3Y27 は X=A3・Y=Y27)
function splitColumn(column) {
  const two = column.match(/^(\d+)C-?([A-Z]+\d+[A-Z]??)([A-Z]+\d+[A-Z]?)([上下]?)$/);
  const [a, b] = two ? [two[2], two[3]].map(g => g.match(/^[A-Z]*?([XY])\d/)?.[1]) : [];
  const m = a !== b && a !== 'Y' && b !== 'X' ? two : a !== b ? [two[0], two[1], two[3], two[2], two[4]]
    : column.match(/^(\d+)C([A-Z]+\d+)([A-Z]+)([上下]?)$/)
    ?? column.match(/^[A-Z]*\d*M(\d+)C(\d+)([A-Z]+)([上下]?)$/);   // B1M1C9H(工区B1・1節・9通り・H通り)
  return m ? { tier: +m[1], x: m[2], y: m[3], step: { 下: 0, '': 0, 上: 1 }[m[4]] } : null;
}

// results: extractColumn の結果の配列
export function buildList(results) {
  const warnings = [];
  const items = results.flatMap(res => res.rows.map(row => {
    const at = splitColumn(row.column);
    if (!at) warnings.push(`${row.drawingNo}: 柱名「${row.column}」から節・X・Yを読めません`);
    const weight = unitWeight(row.material, (row.width + row.topWidth) / 2, row.wall);   // 絞り管は上下の大きさの平均
    if (weight === null) warnings.push(`${row.drawingNo}: 材質「${row.material}」の単重の決まりは未確認です`);
    const kind = row.part === 'ｺｱ' ? 'core'
      : row.top === '現場継手' ? 'upperJoint' : row.bottom === '現場継手' ? 'lowerJoint' : 'plates';
    return {
      ...row, fileName: res.fileName, at, section: at ? `${at.tier}C` : '', x: at?.x ?? '', y: at?.y ?? '',
      unitWeight: weight, ...BACKING[kind], mark: '', notes: [...row.notes],
    };
  }));

  // 現場でつなぐ上下の柱を組にする。同じ通りで、節・下上の順に次の柱が相手
  const columns = new Map();
  for (const i of items) {
    if (!i.at) continue;
    const key = `${i.x}|${i.y}`;
    if (!columns.has(key)) columns.set(key, new Map());
    const order = i.at.tier * 2 + i.at.step;
    const stack = columns.get(key);
    if (!stack.has(order)) stack.set(order, []);
    stack.get(order).push(i);
  }
  for (const stack of columns.values()) {
    const orders = [...stack.keys()].sort((a, b) => a - b);
    orders.forEach((order, n) => {
      const lower = stack.get(order).find(i => i.top === '現場継手');
      const next = stack.get(orders[n + 1]) ?? [];
      const upper = next.find(i => i.bottom === '現場継手');
      if (lower && upper) {
        lower.upper = upper;
        upper.lower = lower;
        if (lower.width !== upper.width) warnings.push(`${lower.product} と ${upper.product} は現場でつなぎますが、大きさが違います`);
      }
    });
  }
  for (const i of items) {
    if (i.top === '現場継手' && !i.upper) i.notes.push('つながる上のコラムなし');
    if (i.bottom === '現場継手' && !i.lower) {
      i.notes.push('つながる下のコラムなし');
      warnings.push(`${i.product} とつながる下の柱が見つかりません`);
    }
  }

  // サイズごとのシート。大きい順、厚い順
  const sheets = new Map();
  for (const i of items) {
    if (!sheets.has(i.size)) sheets.set(i.size, []);
    sheets.get(i.size).push(i);
  }
  const ordered = [...sheets.values()].sort((a, b) => b[0].width - a[0].width || b[0].wall - a[0].wall);

  // コア→シャフト、下の節から、長い順。つながる2本が同じシートにあれば上下に並べる
  const inSheet = (a, b) => a && b && a.size === b.size && a.material === b.material;
  const tier = i => i.at?.tier ?? 99;
  const compare = (a, b) => (a.part === b.part ? 0 : a.part === 'ｺｱ' ? -1 : 1)
    || tier(a) - tier(b) || total(b) - total(a)
    || a.floor.localeCompare(b.floor, 'ja') || a.drawingNo.localeCompare(b.drawingNo, 'ja', { numeric: true })
    || a.partName.localeCompare(b.partName, 'ja');
  const total = i => i.drawn + (inSheet(i, i.upper) ? i.upper.drawn : 0);
  const result = ordered.map(rows => {
    const materials = [...new Set(rows.map(r => r.material))].sort();
    return {
      size: rows[0].size,
      blocks: materials.map(material => ({
        material,
        unitWeight: rows.find(r => r.material === material).unitWeight,
        rows: rows.filter(r => r.material === material && !inSheet(r, r.lower)).sort(compare)
          .flatMap(r => {
            const chain = [r];
            while (inSheet(chain.at(-1), chain.at(-1).upper)) chain.push(chain.at(-1).upper);
            return chain;
          }),
      })),
    };
  });

  // ｱｲﾏｰｸは全シート通しの番号。下の柱が「1」、その上につながる柱が「1A」
  let n = 0;
  for (const sheet of result) for (const block of sheet.blocks) for (const row of block.rows) {
    if (row.top !== '現場継手') continue;
    row.mark = String(++n);
    if (row.upper) row.upper.mark = `${n}A`;
  }
  return { sheets: result, warnings };
}
