// 図面から抽出した部材と、注文書の行を比べる。画面にもNodeにも頼らない。
// 階や部位の書き方は注文書ごとに違うので、同じ柱の中で、まずサイズと詳細長さが同じものを組にする。

const plain = s => String(s ?? '').normalize('NFKC').replace(/\s+/g, '').toUpperCase();
const columnKey = s => plain(s).replace(/\(1\)|\(下\)/, '下').replace(/\(2\)|\(上\)/, '上').replace(/-/g, '');
const orderColumn = r => r.product.slice(0, r.product.lastIndexOf('-') + 1 || undefined);
const zoneless = key => key.replace(/^[A-Z]+\d*M(?=\d+C)/, '');        // 工区の頭(D1M4C3H → 4C3H)
const kindOf = part => (/^コア/.test(plain(part)) ? 'ｺｱ' : /^シャフト/.test(plain(part)) ? 'ｼｬﾌﾄ' : '');
const levelOf = r => plain(r.floor).replace(/階/, 'F') + plain(r.partName ?? r.part);

// 「BCP-700x32」「BCP1000~900*40」「□-700x700x32」「□-1000~900x32」「□-750-650x750-650x32」を、下の幅・上の幅・板厚にそろえる
export function sizeKey(size) {
  const n = plain(size).match(/\d+(\.\d+)?/g)?.map(Number) ?? [];
  const wall = n.at(-1), widths = n.slice(0, -1);
  return widths.length ? `${Math.max(...widths)}/${Math.min(...widths)}/${wall}` : plain(size);
}

const drawnOf = r => Math.round(r.drawn);
const lengthsOf = r => (r.sides ? r.sides.map(s => s.length) : [r.length, r.length2]).filter(v => v !== null && v !== undefined).sort((a, b) => a - b);

// 戻り値は { pairs:[{ app, order, size, drawn, length(それぞれ違えば true), kind }], blank(長さがまだ空欄の組), appOnly, orderOnly, noColumnInOrder, noColumnInApp }
export function compareOrder(appRows, orderRows) {
  const group = (rows, keyOf) => Map.groupBy(rows, keyOf);
  const apps = group(appRows, r => columnKey(r.column));
  const orders = group(orderRows, r => columnKey(orderColumn(r)));
  // 工区の頭だけが違う柱は、相手が1つに決まるときに同じ柱とみなす
  const spare = group([...orders.keys()].filter(k => !apps.has(k)), zoneless);
  const appSpare = group([...apps.keys()].filter(k => !orders.has(k)), zoneless);
  for (const [short, keys] of appSpare) {
    const other = spare.get(short);
    if (keys.length === 1 && other?.length === 1) { orders.set(keys[0], orders.get(other[0])); orders.delete(other[0]); }
  }

  const out = { pairs: [], blank: [], appOnly: [], orderOnly: [], noColumnInOrder: [], noColumnInApp: [] };
  for (const [key, rows] of orders) if (!apps.has(key)) out.noColumnInApp.push(...rows);
  for (const [key, rows] of apps) {
    if (!orders.has(key)) { out.noColumnInOrder.push(...rows); continue; }
    const left = new Set(rows), rest = new Set(orders.get(key));
    const take = (test, to = out.pairs) => {
      for (const order of rest) {
        const app = [...left].find(a => test(a, order));
        if (!app) continue;
        left.delete(app); rest.delete(order);
        const [a, b] = [lengthsOf(app), lengthsOf(order)];
        to.push({
          app, order,
          size: sizeKey(app.size) !== sizeKey(order.size),
          drawn: order.drawn !== null && drawnOf(app) !== drawnOf(order),
          length: b.length > 0 && String(a) !== String(b),
          kind: kindOf(app.part) !== kindOf(order.part),
        });
      }
    };
    const filled = o => o.drawn !== null;
    const sameSize = (a, o) => sizeKey(a.size) === sizeKey(o.size);
    const sameKind = (a, o) => kindOf(a.part) === kindOf(o.part);
    const sameName = (a, o) => levelOf(a) === levelOf(o);
    const sameDrawn = (a, o) => filled(o) && drawnOf(a) === drawnOf(o);
    take((a, o) => sameDrawn(a, o) && sameSize(a, o) && sameName(a, o));
    take((a, o) => sameDrawn(a, o) && sameSize(a, o) && sameKind(a, o));
    take((a, o) => sameDrawn(a, o) && sameSize(a, o));
    take((a, o) => sameDrawn(a, o) && sameName(a, o));                       // サイズが違う
    take((a, o) => filled(o) && sameSize(a, o) && sameName(a, o));          // 長さが違う
    // 長さが空欄の行は手がかりが少ないので、材質も同じものを先に組にする
    const sameMaterial = (a, o) => plain(a.material) === plain(o.material);
    take((a, o) => !filled(o) && sameMaterial(a, o) && sameSize(a, o) && sameName(a, o), out.blank);
    take((a, o) => !filled(o) && sameMaterial(a, o) && sameSize(a, o) && sameKind(a, o), out.blank);
    take((a, o) => !filled(o) && sameMaterial(a, o) && sameSize(a, o), out.blank);
    take((a, o) => !filled(o) && sameSize(a, o) && sameName(a, o), out.blank);
    take((a, o) => !filled(o) && sameSize(a, o) && sameKind(a, o), out.blank);
    take((a, o) => !filled(o) && sameSize(a, o), out.blank);
    take((a, o) => !filled(o) && sameKind(a, o) && levelOf(a).replace(/\d+$/, '') === levelOf(o).replace(/\d+$/, ''));   // 長さは空欄で、サイズが違う
    take((a, o) => filled(o) && sameSize(a, o) && sameKind(a, o) && Math.abs(a.drawn - o.drawn) <= 30);
    out.appOnly.push(...left);
    out.orderOnly.push(...rest);
  }
  return out;
}

// 照合の結果を、画面とExcelに出す行にする。main=食い違い、cut=切断長さだけの違い
export function checkRows(result) {
  const at = o => (o.file ? `「${o.file}」の${o.row}行目` : `注文書の${o.row}行目`);
  const line = (app, order, note) => ({
    drawingNo: app?.drawingNo ?? '', fileName: app?.fileName ?? '', product: app?.product ?? order.product,
    floor: app?.floor ?? order.floor, size: app?.size ?? order.size,
    length: lengthsOf(app ?? order).join('／'), note,
  });
  const main = [], cut = [];
  let sameButName = 0;
  for (const p of result.pairs) {
    const { app, order } = p;
    const notes = [];
    if (p.size) notes.push(`サイズが違う：図面 ${app.size}、注文書 ${order.size}`);
    if (p.drawn) notes.push(`詳細長さが違う：図面 ${drawnOf(app)}、注文書 ${order.drawn}`);
    if (notes.length) main.push(line(app, order, `${notes.join('、')}（${at(order)}）`));
    else if (p.length) cut.push(line(app, order, `図面 ${lengthsOf(app).join('／')}（${app.part}・${app.gap}を引く）、注文書 ${lengthsOf(order).join('／')}（${order.part || '部位名なし'}・Gは${order.gap ?? '空欄'}）（${at(order)}）`));
    else if (p.kind) sameButName++;
  }
  for (const a of result.appOnly) main.push(line(a, null, `注文書に無い（詳細長さ ${drawnOf(a)}）`));
  for (const a of result.noColumnInOrder) main.push(line(a, null, `注文書に柱ごと無い（詳細長さ ${drawnOf(a)}）`));
  for (const o of result.orderOnly) main.push(line(null, o, `図面に無い（${at(o)}、詳細長さ ${o.drawn ?? '空欄'}）`));
  const byDrawing = (a, b) => (a.drawingNo === '') - (b.drawingNo === '') || a.drawingNo.localeCompare(b.drawingNo, 'ja', { numeric: true }) || a.product.localeCompare(b.product, 'ja', { numeric: true });
  return { main: main.sort(byDrawing), cut: cut.sort(byDrawing), sameButName, blank: result.blank.length, notLoaded: result.noColumnInApp };
}
