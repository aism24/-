// 柱詳細図1枚から、コラム(角形鋼管)の 図番・製品名・サイズ・長さ を出す。
//
// 決まりは、すべて実際の図面とユーザーの説明で確かめたもの。
// 決まりに無い形が出てきたら、推測で埋めずに warnings に入れて知らせる。

import { readTdf } from './tdf.js';

// 壁の線のレイヤは、レイヤ名では決めない。図面ごとに、線と文字から役目を決める(learnRoles)
let WALL = {};

const CORE_GAP = 10;        // コアの長さ = 板の間 - 10(絞り管も、斜めの線ではなく板の間から引く)
const SHAFT_GAP = 6;        // シャフトは、板に付く側ごとに 6 引く(両方なら12)

const TOUCH = 1;            // 同じ位置とみなす差(mm)
const BEVEL = 45;           // 内側の線は開先のぶん端がずれる
const HIDDEN = 150;   // 外側の線が途中で終わっていてよい長さ
const MAX_PLATE = 150;      // 板(ダイアフラム・柱脚の板)の厚さの上限
const MAX_WALL = 60;        // コラムの板厚の上限

const PART = { 'コア': 'ｺｱ', 'シャフト': 'ｼｬﾌﾄ' };
const near = (a, b, d = TOUCH) => Math.abs(a - b) <= d;
const round1 = v => Math.round(v * 10) / 10;

// core: 共通の抽出(tdf-core の tdf_column)の結果。動かせなかったときは null
export function extractColumn(buffer, fileName, core = null) {
  const drawing = readTdf(buffer);
  const warnings = [];
  const warn = message => { if (!warnings.includes(message)) warnings.push(message); };
  const result = { fileName, drawingNo: '', column: '', rows: [], warnings, skipped: '' };

  WALL = learnRoles(drawing);
  // 下線の無いサイズの文字は、その幅の柱の線が図面にあるときだけ知らせる(シャッター下地の □-100 などは柱ではない)
  const noUnder = [];
  const labels = readLabels(drawing, m => (/の下線が見つかりません$/.test(m) ? noUnder.push(m) : warn(m)));
  if (!labels.length) {
    result.skipped = 'コラム(□)のサイズ表記が無い図面';
    return result;
  }
  if (!core) result.coreFailed = true;               // 画面で1回だけ知らせる
  const { drawingNo, column, columns } = chooseTitle(core, drawing.texts, fileName, warn);
  result.drawingNo = drawingNo;
  result.column = column;

  const walls = readWalls(drawing.lines);
  for (const m of noUnder) {
    const width = +(m.match(/□-(\d+)/)?.[1] ?? 0);
    const drawn = walls.some(a => walls.some(b => near(b.x - a.x, width, 1) && Math.min(a.y2, b.y2) - Math.max(a.y1, b.y1) > 50));
    if (drawn) warn(m);
  }
  if (!walls.length) {
    warn('この図面のレイヤの使い方は未確認のため、コラムの線を読めません');
    return result;
  }
  const plates = readPlates(drawing);

  const pieces = buildPieces(labels, walls, plates, drawing, warn);
  if (!pieces.length) return result;
  namePieces(pieces, addRoofFloor(readFloors(drawing.texts, pieces, warn), pieces, drawing.lines, drawing.texts), warn, drawing.texts);
  readSlantedEnds(pieces, drawing, warn);

  const widest = Math.max(...pieces.map(p => p.width));
  const members = readMembers(drawing.texts, columns);
  const named = pieces.some(p => p.member);          // サイズの上に部材名が書かれた図面
  if (!members.main && !named) warn('部材名(C1・C102 など)を読めません');
  if (members.missing && !named) warn(`部材の表に柱名が抜けています。KEY PLAN の柱名(${members.missing})の部材名 ${members.main} を使いました`);
  // 上に乗る細い柱の部材名が図面に別に書かれていなければ、下と同じ部材名(1本の柱に部材名1つの工事がある)
  const upper = members.upper || members.main;

  // 部材名がシャフトにだけ書かれた図面では、コアはすぐ下のシャフトと同じ部材名にする
  if (named) {
    let below = '';
    for (const p of pieces) {
      if (p.kind === 'シャフト') below = p.member;
      else p.member ||= below;
    }
    // いちばん下の部材に名前が無い図面では、すぐ上のシャフトと同じ
    for (const p of pieces) {
      if (p.member) break;
      p.member = pieces.find(q => q.member)?.member ?? '';
    }
    if (pieces.some(p => !p.member)) warn('部材名を読めない部材があります');
  }

  for (const p of pieces) {
    const drawn = Math.round(p.y2 - p.y1);
    const length = !p.sides ? drawn - p.gap
      : p.sides.length ? Math.max(...p.sides.map(s => s.length)) : NaN;   // 斜め切りは長い方。両側は sides に入れる
    const row = {
      drawingNo, product: p.name && column ? `${column}-${p.name}` : '', size: p.size, length,
      drawn, gap: p.gap, sides: p.sides ?? null,
      part: PART[p.kind], floor: p.floor ?? '', partName: p.name ? p.name.slice(p.floor.length) : '',
      column, member: p.member || (p.width === widest ? members.main : upper),
      width: p.width, topWidth: p.topWidth || p.width, wall: p.wall, material: p.material, top: p.top, bottom: p.bottom, notes: p.notes,
    };
    for (const [key, label] of [['drawingNo', '図番'], ['product', '製品名'], ['size', 'サイズ'], ['length', '長さ']]) {
      if (!row[key] || Number.isNaN(row[key])) warn(`${label}を読めません(下から${round1(p.y1 - pieces[0].y1)}の位置)`);
    }
    for (const c of columns.length ? columns : ['']) {
      result.rows.push({ ...row, column: c, product: p.name && c ? `${c}-${p.name}` : '' });
    }
  }
  const seen = new Set();
  for (const r of result.rows) {
    if (r.product && seen.has(r.product)) warn(`製品名が重複しています: ${r.product}`);
    seen.add(r.product);
  }
  return result;
}

// ---- レイヤの役目を図面から決める ----------------------------------------------
// レイヤ名は作業者によって違うので使わない。
//  1. □表記の引き出し線の先にある、表記の幅だけ離れた平行な縦線の組(内側に板厚の線)を、レイヤごとに探す
//  2. 現場継手に付いている組の線のレイヤ = この図面のシャフトのレイヤ(現場継手に付くのは必ずシャフト)
//  3. シャフトの表記が書かれた文字のレイヤ = シャフトの文字のレイヤ
//  4. ほかの組の線のレイヤは、そこを指す表記がシャフトの文字のレイヤなら「変更」(表記で決める)、そうでなければコア
function learnRoles(drawing) {
  const save = WALL;
  WALL = {};
  const quiet = () => {};
  const labels = readLabels(drawing, quiet, true);
  const lines = drawing.lines;
  const ups = lines.filter(l => near(l.x1, l.x2, 0.5) && Math.abs(l.y2 - l.y1) >= 50)
    .map(l => ({ layer: l.layer.toUpperCase(), x: (l.x1 + l.x2) / 2, y1: Math.min(l.y1, l.y2), y2: Math.max(l.y1, l.y2) }));
  const byLayer = {};
  for (const w of ups) (byLayer[w.layer] ??= []).push(w);
  const plates = readPlates(drawing);
  const all = ups.map(w => ({ ...w, kind: '' })).sort((a, b) => a.x - b.x);
  const hits = [];                                     // { layer, textLayer, joint, member }
  for (const [layer, list] of Object.entries(byLayer)) {
    const walls = list.map(w => ({ ...w, kind: layer })).sort((a, b) => a.x - b.x);
    for (const label of labels) {
      for (const p of pairWalls(walls, label.width)) {
        if (!label.tips.some(t => t.x >= p.x1 - 5 && t.x <= p.x2 + 5 && t.y >= p.y1 - 2 && t.y <= p.y2 + 2)) continue;
        if (!drawnWalls(p, all).length) continue;
        const cov = q => q.x1 <= p.x1 + TOUCH && q.x2 >= p.x2 - TOUCH;
        const plate = y => plates.some(q => cov(q) && (near(q.y2, y) || near(q.y1, y)));
        const joint = y => drawing.texts.some(t => /^z?CJ\d/.test(t.text) && near(t.cy, y, 1000) && t.cx > p.x1 - 1500 && t.cx < p.x2 + 1500);
        const b = plate(p.y1) ? '板' : joint(p.y1) ? '継' : '', t = plate(p.y2) ? '板' : joint(p.y2) ? '継' : '';
        if (!b || !t) continue;
        hits.push({ layer, textLayer: label.textLayer, joint: b === '継' || t === '継', member: !!label.member, x1: p.x1, x2: p.x2, y1: p.y1, y2: p.y2 });
      }
    }
  }
  const shaft = new Set(hits.filter(h => h.joint).map(h => h.layer));
  // シャフトの線と同じ位置に重ねて描かれた別のレイヤの組(柱脚の十文字の補強板など)はコアに数えない
  const onShaft = h => hits.some(s => shaft.has(s.layer) && near(s.x1, h.x1) && near(s.x2, h.x2) && near(s.y1, h.y1) && near(s.y2, h.y2));
  // シャフト以外のレイヤ: そこを指す表記の多くに部材名(シャフトの書き方)があれば、描き直しなどのレイヤとみて
  // 部材ごとに表記で決める(変更)。そうでなければコアのレイヤ
  const roles = {};
  const tally = {};
  const overlay = new Set();
  for (const h of hits) {
    if (shaft.has(h.layer)) { roles[h.layer] = 'シャフト'; continue; }
    if (onShaft(h)) { overlay.add(h.layer); continue; }
    const t = (tally[h.layer] ??= { named: 0, plain: 0 });
    if (h.member) t.named++; else t.plain++;
  }
  for (const [layer, t] of Object.entries(tally)) roles[layer] = t.named > t.plain ? '変更' : 'コア';
  // 表記の文字のレイヤ: シャフトだけを指すもの・コアだけを指すものだけ手がかりにする(両方を指すものは使わない)
  const textOf = role => new Set(hits.filter(h => roles[h.layer] === role).map(h => h.textLayer));
  const st = textOf('シャフト'), ct = textOf('コア');
  roles.$text = {};
  roles.$overlay = [...overlay].filter(l => !roles[l]);
  for (const t of st) if (!ct.has(t)) roles.$text[t] = 'シャフト';
  for (const t of ct) if (!st.has(t)) roles.$text[t] = 'コア';
  WALL = save;
  return roles;
}

// ---- 図番と柱名 ------------------------------------------------------------
// 共通の抽出(tdf-core)が読んだ図番と製品名を使う。番号の桁だけは、ファイル名の書き方に合わせる(図面 K4B-1C-1、ファイル K4B-1C-01)。
// readTitle は、共通の抽出に切り替える前(2026-12-24 まで)の読み方。違いを知らせるためと、共通の抽出で読めないときのために残している。
// 消さないこと: 部材の表に柱名が無い図面(共通の抽出では0行)を KEY PLAN から補うのと、ファイル名との違いのお知らせに使っている
function chooseTitle(core, texts, fileName, warn) {
  const notes = [];
  const before = readTitle(texts, fileName, (text, unread = false) => notes.push({ text, unread }));
  before.columns ??= before.column ? [before.column] : [];
  const rows = (core ?? []).filter(r => /^□/.test(r['サイズ'] ?? ''));     // コラムの製品だけ
  const coreNo = matchDigits(rows[0]?.['図番'] ?? '', fileName);
  const coreColumns = [...new Set(rows.map(r => r['製品マーク']).filter(Boolean))].sort((a, b) => a.localeCompare(b, 'ja', { numeric: true }));

  const drawingNo = coreNo || before.drawingNo;
  const columns = coreColumns.length ? coreColumns : before.columns;
  // ファイル名と図面の食い違いは、いつも知らせる。「読めなかった」(unread)だけは、共通の抽出で読めていれば要らない
  const read = coreNo && coreColumns.length;
  notes.filter(n => !(n.unread && read)).forEach(n => warn(n.text));
  if (core) {
    const compare = (label, now, old) => {
      if (!now && old) warn(`${label}を共通の抽出で読めません。以前の読み方の ${old} を使いました`);
      else if (now && old && now !== old) warn(`${label}が、以前の読み方(${old})と違います。共通の抽出の ${now} を使いました`);
    };
    compare('図番', coreNo, before.drawingNo);
    compare('製品名', coreColumns.join('・'), before.columns.join('・'));
  }
  return { drawingNo, column: columns[0] ?? '', columns };
}

function matchDigits(no, fileName) {
  const inName = fileName.replace(/^.*[\\/]/, '').normalize('NFKC').match(/^[^(\s]*-\d+[A-Z]?(?=[(\s.]|$)/)?.[0];
  const short = s => s.replace(/-0*(\d+)([A-Z]?)$/, '-$1$2');
  return inName && short(no).endsWith(short(inName)) ? short(no).slice(0, -short(inName).length) + inName : no;
}

// ファイル名「S2C-01(2CS1SA)下.tdf」を手がかりに、図面に書かれた文字の方を使う
function readTitle(texts, fileName, warn) {
  const stem = fileName.replace(/^.*[\\/]/, '').replace(/\.tdf$/i, '').normalize('NFKC');
  const m = stem.match(/^([^(\s]+)\s*\(([^)]*)\)\s*([上下]?)/);
  // 頭は英字で始まる英数字(EA1、K4B、K3Ab、N1 など)
  const dated = stem.match(/^((?:[A-Z][A-Za-z0-9]*-)*\d+C-\d+[A-Z]?)(?:\([^)]*\))?(?:\s+\d{6})?$/);
  if (dated && !(m && /\dC/.test(m[2]))) return readPlanTitle(texts, dated[1], warn);
  if (!m) {
    warn('ファイル名が「図番(柱名)」の形ではありません', true);
    return { drawingNo: '', column: '' };
  }
  const written = new Set(texts.map(t => t.text.normalize('NFKC')));
  const [, no, base, side] = m;
  // 図番の番号の桁数がファイル名と図面で違う書き方(ファイル B1M1C-01、図面 B1M1C-001)も同じ図番とみる
  const digits = n => n.replace(/-0*(\d+)([A-Z]?)$/, '-$1$2');
  const noWritten = written.has(no) || [...written].some(t => /-\d+[A-Z]?$/.test(t) && digits(t) === digits(no));
  if (!noWritten) warn(`図番 ${no} が図面の中に見つかりません`);

  // 図面に「上」「下」付きで書かれていれば、その名前を使う
  const stemName = base.replace(/[上下]$/, '');
  const names = ['下', '上', ''].map(s => stemName + s).filter(n => written.has(n));
  const wanted = stemName + (side || base.slice(stemName.length));
  let column = names.includes(wanted) ? wanted : '';
  if (!column && names.length === 1) column = names[0];
  // ファイル名には通りだけ(9H)、図面には図番の頭を付けた柱名(B1M1C9H)を書く図面
  if (!column) {
    const head = no.replace(/-[^-]*$/, '');
    const full = ['下', '上', ''].map(s => head + stemName + s).filter(n => written.has(n));
    const want = head + wanted;
    column = full.includes(want) ? want : full.length === 1 ? full[0] : '';
  }
  if (!column) {
    // ファイル名と違う名前が図面に1つだけ書かれていれば、図面の方を使って知らせる
    const marks = [...new Set(texts.filter(t => /^\d+C[A-Z]{1,2}\d\w*[上下]?$/.test(t.text)).map(t => t.text))];
    if (marks.length === 1) {
      column = marks[0];
      warn(`柱名がファイル名(${wanted})と図面(${column})で違います。図面の柱名を使いました`);
    } else {
      warn(`柱名 ${wanted} が図面の中に見つかりません`);
    }
  }
  return { drawingNo: noWritten ? no : '', column };
}

// ファイル名が「図番　日付」の図面。柱名(1CCY1CX0・1C-X17Y6 など)は図面に書かれたものを読む
function readPlanTitle(texts, no, warn) {
  // 番号の桁数がファイル名と図面で違う書き方(ファイル K4B-1C-01、図面 K4B-1C-1)も同じ図番とみる
  const digits = n => n.replace(/-0*(\d+)([A-Z]?)$/, '-$1$2');
  let written = texts.some(t => { const s = t.text.normalize('NFKC'); return s === no || (/-\d+[A-Z]?$/.test(s) && digits(s) === digits(no)); });
  // 図面の図番の頭に、ファイル名に無い英字が付く書き方(ファイル N1-1C-01、図面 KN1-1C-1)。図面の図番を使い、番号はファイル名の桁にする
  if (!written) {
    const longer = [...new Set(texts.map(t => t.text.normalize('NFKC'))
      .filter(s => /^[A-Z][A-Za-z0-9]*-(?:[A-Za-z0-9]+-)*\d+C-\d+[A-Z]?$/.test(s) && digits(s).length > digits(no).length && digits(s).endsWith(digits(no))))];
    if (longer.length === 1) {
      const fixed = longer[0].slice(0, digits(longer[0]).length - digits(no).length) + no;
      warn(`図番がファイル名(${no})と図面(${longer[0]})で違います。図面の図番(${fixed})を使いました`);
      no = fixed;
      written = true;
    }
  }
  if (!written) warn(`図番 ${no} が図面の中に見つかりません`);
  const marks = list => [...new Set(list.map(t => t.text).filter(t => /^\d+C-?[A-Z]+\d+[A-Z]?[A-Z]+\d+[A-Z]?[上下]?$/.test(t)))];
  const names = marks(texts);
  // 同じ形の柱が何本かあるときは、部材の表に「1C-X17Y3 … １台」と1行ずつ並ぶ
  const listed = names.filter(n => texts.some(t => t.text === n
    && texts.some(c => /^\d+台$/.test(c.text.normalize('NFKC')) && near(c.cy, t.cy, 5) && c.x > t.x && c.x - t.x < 2500)));
  const columns = listed.length ? listed.sort((a, b) => a.localeCompare(b, 'ja', { numeric: true })) : names.length === 1 ? names : [];
  if (!columns.length) warn(`柱名が決まりません(${names.join('・') || 'なし'})`, true);
  if (listed.length && listed.length !== names.length) warn(`図面の柱名(${names.join('・')})と、部材の表の柱名(${listed.join('・')})が違います`);
  return { drawingNo: written ? no : '', column: columns[0] ?? '', columns };
}

// 部材名。キープランで柱名のすぐ横(同じ高さ)に書かれたものがその柱、それ以外に1つだけあれば上に乗る細い柱
function readMembers(texts, columns = []) {
  const marks = texts.filter(t => /^C\d+[A-Z]*$/.test(t.text));
  const isColumn = t => /^\d+C-?[A-Z0-9]+/.test(t.text) || columns.includes(t.text);
  const named = m => texts.some(t => t !== m && isColumn(t) && near(t.cy, m.cy, 30) && Math.abs(t.x - m.x) < 1500);
  const main = new Set(marks.filter(named).map(t => t.text));
  // 部材の表で柱名が抜けた行(部材名と「1台」だけ KN1-3C-01 の C2V)は、KEY PLAN の柱名の行とする(ユーザー決定 2026-12-19)
  let missing = '';
  if (!main.size && columns.length === 1) {
    const rows = marks.filter(m => texts.some(t => /^\d+台$/.test(t.text) && near(t.cy, m.cy, 30) && t.x > m.x && t.x - m.x < 1500));
    if (new Set(rows.map(t => t.text)).size === 1) { main.add(rows[0].text); missing = columns[0]; }
  }
  const upper = new Set(marks.map(t => t.text).filter(m => !main.has(m)));
  const only = set => (set.size === 1 ? [...set][0] : '');
  return { main: only(main), upper: only(upper), missing };
}

// ---- サイズの文字と引き出し線 ----------------------------------------------
function readLabels({ texts, lines, circles }, warn) {
  const labels = [];
  const materials = readMaterialLegend(texts);
  const flats = lines.filter(l => Math.hypot(l.x2 - l.x1, l.y2 - l.y1) > 300);
  // その幅の柱の線(同じ幅だけ離れた柱の縦線の組)が図面にあるか
  const walls = readWalls(lines);
  const drawnWidth = width => walls.some(a => walls.some(b => near(b.x - a.x, width, 1) && Math.min(a.y2, b.y2) - Math.max(a.y1, b.y1) > 50));

  // 組立箱形(B.BOX-650x650x40x40)は角形鋼管ではないので部材にしない。指す区間だけ覚えて、抜けとして知らせない
  const boxTips = [];
  labels.boxTips = boxTips;
  for (const t of texts) {
    const box = t.text.normalize('NFKC').match(/^B\.?BOX-(\d+)x(\d+)x(\d+(?:\.\d+)?)x/);
    if (!t.text.startsWith('□-') && !box) continue;
    const size = t.text.replace(/[×ｘ]/g, 'x').replace(/^□-(\d+)[～〜~](\d+)x/, '□-$1-$2x$1-$2x');     // 「□-1000～900x32」も絞り管
    const tube = size.match(/^□-(\d+)-(\d+)x(\d+)-(\d+)x(\d+(?:\.\d+)?)$/);   // 絞り管(下の大きさ-上の大きさ)
    const m = box ? [size, box[1], box[1], box[3]] : tube && tube[1] === tube[3] && tube[2] === tube[4] ? [size, tube[1], tube[1], tube[5]]
      : size.match(/^□-(\d+)x(?:(\d+)x)?(\d+(?:\.\d+)?)$/);
    // 縦横の違う角形鋼管(胴縁受けの □-200x100x3.2 など)は柱ではない。その幅の柱の線も無ければ知らせない
    if (m && m[2] && m[1] !== m[2] && !drawnWidth(+m[1]) && !drawnWidth(+m[2])) continue;
    if (!m || (m[2] && m[1] !== m[2])) {
      warn(`「${t.text}」の読み方は未確認です`);
      continue;
    }
    // 文字の向きに合わせた座標(u:文字の並ぶ方向、v:その上方向)
    const cos = Math.cos(t.angle), sin = Math.sin(t.angle);
    const u = (x, y) => (x - t.x) * cos + (y - t.y) * sin;
    const v = (x, y) => -(x - t.x) * sin + (y - t.y) * cos;

    // 文字のすぐ下の下線
    let under = null;
    // 下線はふつう文字と同じレイヤ。無ければほかのレイヤの線も見る(B2M3C-11 は文字と下線のレイヤが違う)
    // ほかのレイヤの線は、その幅の柱の線が図面にあるときだけ(胴縁受けの □-100 などは柱ではない)
    for (const sameLayer of drawnWidth(+m[1]) ? [true, false] : [true]) for (const l of under ? [] : flats) {
      const v1 = v(l.x1, l.y1), v2 = v(l.x2, l.y2);
      if (!near(v1, v2) || v1 > 5 || v1 < -50) continue;
      const u1 = u(l.x1, l.y1), u2 = u(l.x2, l.y2);
      if (Math.min(u1, u2) > 20 || Math.max(u1, u2) < 200) continue;
      if (sameLayer && l.layer !== t.layer) continue;
      if (!under || v1 > under.v) under = { line: l, v: v1, from: Math.min(u1, u2) };
    }
    if (!under) {
      warn(`「${t.text}」の下線が見つかりません`);
      continue;
    }

    // 材質記号の文字は下線の左端から少しはみ出して書かれることがある(D1M3C-12 の「P」は5はみ出す)。文字の間は約90なので30まで
    const once = new Set();                            // 同じ文字が重ねて書かれた図面がある
    const symbol = texts
      .filter(c => c.text.length === 1 && near(v(c.x, c.y), 0, 30) && u(c.x, c.y) < 0 && u(c.x, c.y) >= under.from - 30)
      .sort((a, b) => u(a.x, a.y) - u(b.x, b.y))
      .filter(c => { const key = `${c.text}${Math.round(c.x)}/${Math.round(c.y)}`; return !once.has(key) && once.add(key); })
      .map(c => c.text).join('').normalize('NFKC');      // 全角の記号(「PＢ」)も半角にそろえる
    const mark = texts.find(c => c.text === 'P' && near(v(c.x, c.y), 0, 30) && u(c.x, c.y) < 0 && u(c.x, c.y) >= under.from - 30);
    const ringed = mark && circles.some(c => Math.hypot(c.x - mark.cx, c.y - mark.cy) < c.r && c.r < 120);
    const material = materials.get(symbol) ?? (symbol === 'P' && ringed ? ringLegend(texts, lines) : '');
    if (!material && !box) warn(`「${t.text}」の材質記号「${symbol}」が図面の凡例にありません`);

    // 下線に付いている線は全部引き出し線。1つのサイズから何本出ていてもよい
    const tips = [];
    const uline = under.line;
    const onUnder = (x, y) => {
      const w = u(x, y);
      const a = u(uline.x1, uline.y1), b = u(uline.x2, uline.y2);
      return near(v(x, y), under.v, 2) && w >= Math.min(a, b) - 2 && w <= Math.max(a, b) + 2;
    };
    for (const l of lines) {
      if (l === uline) continue;
      const s = onUnder(l.x1, l.y1), e = onUnder(l.x2, l.y2);
      if (s === e) continue;
      const tip = s ? { x: l.x2, y: l.y2 } : { x: l.x1, y: l.y1 };
      if (!tips.some(p => near(p.x, tip.x) && near(p.y, tip.y))) tips.push(tip);
    }
    if (box) {
      boxTips.push(...tips);
      continue;
    }
    // 部材名(1Cc36 など)がすぐ上に書かれているのはシャフト。コアの表記には無い
    const isMember = c => /^(B?\d+|R|PH)C[a-z]?\d+[A-Z]?$/.test(c.text);
    const above = texts.find(c => isMember(c) && near(u(c.x, c.y), 0, 250) && near(v(c.x, c.y), 105, 25))
      // 引き出し線の下側に書いた図面もある。すぐ下に別のサイズがあれば、そちらの部材名
      ?? texts.find(c => isMember(c) && c.layer === t.layer && near(u(c.x, c.y), 0, 250) && near(v(c.x, c.y), -125, 25)
        && !texts.some(o => o !== t && o.text.startsWith('□-') && near(u(o.x, o.y), u(c.x, c.y), 250) && near(v(c.x, c.y) - v(o.x, o.y), 105, 25)));
    labels.push({
      size, width: +m[1], topWidth: tube ? +tube[2] : 0, wall: +m[3], material, tips, used: 0,
      member: above?.text ?? '', kind: above ? 'シャフト' : WALL.$text?.[t.layer.toUpperCase()] ?? '', textLayer: t.layer.toUpperCase(),
    });
  }
  return labels;
}

// 凡例の記号が線で描かれた図面。丸で囲んだPのBCPを探す(ひし形で囲んだPは別の材質)
function ringLegend(texts, lines) {
  const ringed = texts.filter(t => /^BCP\d+$/.test(t.text)).filter(t => {
    const box = lines.filter(l => l.x1 < t.x && l.x1 > t.x - 420 && near(l.y1, t.cy, 70) && near(l.y2, t.cy, 70));
    if (!box.length) return false;
    // 中心から同じ距離に端のある短い線が円になっている
    const ends = box.map(l => [l.x1, l.y1]);
    const cx = (Math.min(...ends.map(e => e[0])) + Math.max(...box.map(l => Math.max(l.x1, l.x2)))) / 2;
    const on = box.filter(l => near(Math.hypot(l.x1 - cx, l.y1 - t.cy), 60, 4) && Math.hypot(l.x2 - l.x1, l.y2 - l.y1) < 20);
    return on.length >= 24;
  });
  return ringed.length === 1 ? ringed[0].text : '';
}

// 図面の枠にある「BCP325 … P」の並びから、記号と材質の対応を読む
function readMaterialLegend(texts) {
  const legend = new Map();
  for (const t of texts) {
    const name = t.text.normalize('NFKC');
    if (!/^(BC[PR]|TMCP)\d+[A-Z]?$/.test(name)) continue;
    // 記号は材質名の右。1文字ずつ並べて書いた記号(「P」「B」)も、続いている文字はつなげて読む
    // 「P印」の「印」のような英字でない文字は記号に入れない
    const row = texts.filter(c => /^[A-Z]{1,2}$/.test(c.text.normalize('NFKC')) && near(c.cy, t.cy, 20) && c.x > t.x).sort((a, b) => a.x - b.x);
    const chars = [];
    for (const c of row) {
      if (!chars.length ? c.x - t.x >= 700 : c.x - chars[chars.length - 1].x > 150) break;
      chars.push(c);
    }
    const mark = chars.map(c => c.text).join('');
    if (mark) legend.set(mark.normalize('NFKC'), name);
  }
  return legend;
}

// ---- 壁の線 ----------------------------------------------------------------
function readWalls(lines) {
  const walls = [];
  for (const l of lines) {
    const kind = WALL[l.layer.toUpperCase()] ?? '';
    if (!kind || !near(l.x1, l.x2, 0.5) || Math.abs(l.y2 - l.y1) < 50) continue;
    walls.push({ kind, x: (l.x1 + l.x2) / 2, y1: Math.min(l.y1, l.y2), y2: Math.max(l.y1, l.y2) });
  }
  return walls.sort((a, b) => a.x - b.x);
}

// 絞り管。左右の外側の線が、下は width、上は topWidth の離れになる
function taperPairs(lines, width, topWidth) {
  const slants = lines.filter(l => Math.abs(l.y2 - l.y1) > 50 && !near(l.x1, l.x2, 0.5))
    .map(l => (l.y1 < l.y2 ? { x1: l.x1, y1: l.y1, x2: l.x2, y2: l.y2 } : { x1: l.x2, y1: l.y2, x2: l.x1, y2: l.y1 }));
  const pairs = [];
  for (const a of slants) {
    for (const b of slants) {
      if (!near(b.x1 - a.x1, width) || !near(b.x2 - a.x2, topWidth) || !near(a.y1, b.y1) || !near(a.y2, b.y2)) continue;
      const walls = slants.filter(w => near(w.y1, a.y1) && near(w.y2, a.y2) && w.x1 > a.x1 + 4 && w.x1 < a.x1 + MAX_WALL
        && near(w.x1 - a.x1, w.x2 - a.x2, 1)).map(w => round1(w.x1 - a.x1));
      pairs.push({ kind: 'コア', width, topWidth, x1: a.x1, x2: b.x1, y1: a.y1, y2: a.y2, drawn: walls, slope: round1(Math.hypot(a.x2 - a.x1, a.y2 - a.y1)) });
    }
  }
  return pairs;
}

// ---- 板(ダイアフラム・柱脚の板) --------------------------------------------
// ふつうは1本の折れ線の四角。線4本で描かれた図面もある
function readPlates({ lines, polys }) {
  const thin = h => h >= 5 && h <= MAX_PLATE;
  const plates = polys.filter(p => thin(p.y2 - p.y1));
  // 1本の横線が途中で切れて2本以上に描かれていても、一直線につながっていれば1本とみる(K4A-3C-14 の板の上の線)
  const pieces = lines.filter(l => near(l.y1, l.y2, 0.1) && Math.abs(l.x2 - l.x1) > 1)
    .map(l => ({ x1: Math.min(l.x1, l.x2), x2: Math.max(l.x1, l.x2), y: l.y1 })).sort((a, b) => a.y - b.y || a.x1 - b.x1);
  const joined = [];
  for (const p of pieces) {
    const last = joined.find(j => near(j.y, p.y, 0.1) && near(j.x2, p.x1, 0.1));
    if (last) last.x2 = Math.max(last.x2, p.x2);
    else joined.push({ ...p });
  }
  const flats = [...pieces, ...joined.filter(j => !pieces.some(p => near(p.y, j.y, 0.1) && near(p.x1, j.x1, 0.1) && near(p.x2, j.x2, 0.1)))]
    .filter(f => f.x2 - f.x1 > 200);
  const sides = lines.filter(l => near(l.x1, l.x2, 0.1) && thin(Math.abs(l.y2 - l.y1)))
    .map(l => ({ x: l.x1, y1: Math.min(l.y1, l.y2), y2: Math.max(l.y1, l.y2) }));
  const closed = (x, y1, y2) => sides.some(s => near(s.x, x, 0.1) && near(s.y1, y1, 0.1) && near(s.y2, y2, 0.1));
  const open = [];
  for (const a of flats) {
    for (const b of flats) {
      if (!thin(b.y - a.y) || !near(a.x1, b.x1, 0.1) || !near(a.x2, b.x2, 0.1)) continue;
      const plate = { x1: a.x1, x2: a.x2, y1: a.y, y2: b.y };
      if (closed(a.x1, a.y, b.y) && closed(a.x2, a.y, b.y)) plates.push(plate);
      else open.push(plate);
    }
  }
  // 端の線が抜けた板。もう片方の図に同じ高さの板があれば使う
  plates.push(...open.filter(o => plates.some(p => near(p.y1, o.y1, 0.1) && near(p.y2, o.y2, 0.1) && (p.x1 > o.x2 || p.x2 < o.x1))));
  // 上か下の線が、寸法の線など長い1本と重なって描かれた板。左右の線と残りの1本がそろっていれば板とみなす
  for (const a of flats) {
    for (const s of sides) {
      if (!near(s.x, a.x1, 0.1) || !(near(s.y1, a.y, 0.1) || near(s.y2, a.y, 0.1)) || !closed(a.x2, s.y1, s.y2)) continue;
      const other = near(s.y1, a.y, 0.1) ? s.y2 : s.y1;
      if (plates.some(p => near(p.x1, a.x1, 0.1) && near(p.x2, a.x2, 0.1) && near(p.y1, s.y1, 0.1) && near(p.y2, s.y2, 0.1))) continue;
      if (flats.some(f => near(f.y, other, 0.1) && f.x1 <= a.x1 && f.x2 >= a.x2)) plates.push({ x1: a.x1, x2: a.x2, y1: s.y1, y2: s.y2 });
    }
  }
  return plates;
}

// 左右で組になる壁(幅 width、上下の端が同じ)
function pairWalls(walls, width, pick) {
  const pairs = [];
  for (let left of walls) {
    for (let right of walls) {
      if (right.x < left.x + width - TOUCH) continue;
      if (right.x > left.x + width + TOUCH) break;
      if (left.kind !== right.kind) continue;
      let shifted = 0;
      if (!near(left.y1, right.y1) || !near(left.y2, right.y2)) {
        // 左右の外側の線が、同じ長さのまま上下にずれて描かれたもの(K3Ab-1C-08 の右の線が19上)。
        // どちらの位置が正しいかは pick(寸法・もう一方の立面・板)で決める。決まらなければ組まない
        const d = right.y1 - left.y1;
        if (!pick || !near(right.y2 - left.y2, d) || Math.abs(d) > 30 || Math.abs(d) < 2) continue;
        const end = pick([left, right], left.x, right.x);
        if (!end) continue;
        shifted = Math.round(Math.abs(d));
        left = { ...left, y1: end.y1, y2: end.y2 };
        right = { ...right, y1: end.y1, y2: end.y2 };
      }
      if (pairs.some(p => p.kind === left.kind && near(p.x1, left.x) && near(p.y1, left.y1) && near(p.y2, left.y2))) continue;
      pairs.push({ kind: left.kind, width, x1: left.x, x2: right.x, ...fullHeight(left, right, walls), ...(shifted ? { shifted } : {}) });
    }
  }
  return pairs;
}

// 部材の上下の端。開先が斜めに描かれた所や、手前の板に隠れた所では、外側の線が途中で終わる。
// 左右の同じ位置にある内側の線の方が長ければ、その端が部材の本当の端
function fullHeight(left, right, walls) {
  const end = { y1: left.y1, y2: left.y2 };
  const reach = w => w.kind === left.kind && w.y1 <= left.y1 + TOUCH && w.y2 >= left.y2 - TOUCH
    && left.y1 - w.y1 < HIDDEN && w.y2 - left.y2 < HIDDEN;
  for (const a of walls) {
    const t = a.x - left.x;
    if (t < 5 || t > MAX_WALL || !reach(a)) continue;
    if (!walls.some(b => reach(b) && near(right.x - b.x, t, 0.5) && near(a.y1, b.y1) && near(a.y2, b.y2))) continue;
    end.y1 = Math.min(end.y1, a.y1);
    end.y2 = Math.max(end.y2, a.y2);
  }
  return end;
}

// 外側の線のすぐ内側にある線から、板厚を読む
function drawnWalls(pair, walls) {
  const inside = walls.filter(w => near(w.y1, pair.y1, BEVEL) && near(w.y2, pair.y2, BEVEL));
  const found = new Set();
  for (const w of inside) {
    const t = w.x - pair.x1;
    if (t < 5 || t > MAX_WALL) continue;
    if (inside.some(o => near(pair.x2 - o.x, t, 0.5))) found.add(round1(t));
  }
  return [...found];
}

// ---- 部材の組み立て --------------------------------------------------------
function buildPieces(labels, walls, plates, { texts, lines, circles, polys }, warn) {
  // 外側の線が途中で途切れて描かれたもの(小さい板が付く所 K4B-2C-06 の左の線 2572.6〜2762.6)。
  // 途切れ(または継ぎ目)が300以内で、そこに板が無く、すぐ内側(板厚の分)の線がその間を通って上下へ100以上続いていれば1本につなぐ
  {
    const verticals = lines.filter(l => near(l.x1, l.x2, 0.5)).map(l => ({ x: l.x1, y1: Math.min(l.y1, l.y2), y2: Math.max(l.y1, l.y2) }));
    // 板は柱の反対側の線まで届く(柱の中に少し入り込む小さい板の箱 PL-6 は板ではない)
    const others = (x, y) => walls.filter(o => Math.abs(o.x - x) >= 200 && Math.abs(o.x - x) <= 1500 && o.y1 <= y + 1 && o.y2 >= y - 1).map(o => o.x);
    const covers = (a, b, x, y) => a <= x - 5 && b >= x + 5 && others(x, y).some(ox => a <= ox + 1 && b >= ox - 1);
    const crossed = (x, y) => plates.some(p => y >= p.y1 - 1 && y <= p.y2 + 1 && covers(p.x1, p.x2, x, y))
      || lines.some(l => near(l.y1, l.y2, 0.5) && near(l.y1, y, 1) && covers(Math.min(l.x1, l.x2), Math.max(l.x1, l.x2), x, y));
    const joined = [];
    for (const w of [...walls].sort((a, b) => a.kind.localeCompare(b.kind) || a.x - b.x || a.y1 - b.y1)) {
      const prev = joined[joined.length - 1];
      const gap = prev && prev.kind === w.kind && near(prev.x, w.x, 0.5) ? w.y1 - prev.y2 : -Infinity;
      if (gap >= -TOUCH && gap <= 300 && !crossed(w.x, prev.y2) && !crossed(w.x, w.y1)
        && verticals.some(v => Math.abs(v.x - w.x) >= 5 && Math.abs(v.x - w.x) <= MAX_WALL && v.y1 <= prev.y2 - 100 && v.y2 >= w.y1 + 100)) {
        joined[joined.length - 1] = { ...prev, y2: Math.max(prev.y2, w.y2) };
      } else joined.push(w);
    }
    walls = joined.sort((a, b) => a.x - b.x);
  }
  // 板を突き抜けて1本で描かれた外側の線(K4A-2C-18 の右の線 669.6〜1225.6 が板 819.6〜844.6 を通る)。
  // 板で切った片方の長さが、柱から離れた寸法線とそろうときだけ板の所で切る(ユーザー決定: 両立面と左の寸法線で見比べる)
  {
    const dims = lines.filter(l => near(l.x1, l.x2, 0.5) && Math.abs(l.y2 - l.y1) > 50).map(l => ({ x: l.x1, y1: Math.min(l.y1, l.y2), y2: Math.max(l.y1, l.y2) }));
    const dimFor = (x, y1, y2) => dims.some(v => (v.x < x - 2000 || v.x > x + 2000) && near(v.y1, y1, 0.5) && near(v.y2, y2, 0.5));
    const split = [];
    for (const w of walls) {
      const plate = plates.find(p => p.x1 <= w.x + TOUCH && p.x2 >= w.x - TOUCH && p.y2 - p.y1 < 100 && p.y1 > w.y1 + 50 && p.y2 < w.y2 - 50
        && (dimFor(w.x, w.y1, p.y1) || dimFor(w.x, p.y2, w.y2))
        // すぐ内側(板厚の分)の線が、板の下の面で終わり、板の上の面から始まっている
        && dims.some(v => Math.abs(v.x - w.x) >= 5 && Math.abs(v.x - w.x) <= MAX_WALL && near(v.y2, p.y1, 0.5) && v.y1 < p.y1 - 50)
        && dims.some(v => Math.abs(v.x - w.x) >= 5 && Math.abs(v.x - w.x) <= MAX_WALL && near(v.y1, p.y2, 0.5) && v.y2 > p.y2 + 50));
      if (plate) {
        split.push({ ...w, y2: plate.y1 }, { ...w, y1: plate.y2 });
        warn(`柱の外の線が板(厚さ${Math.round(plate.y2 - plate.y1)})を突き抜けて描かれています。寸法と内側の線に合わせて板の所で切りました`);   // ユーザー決定 2026-12-19
      }
      else split.push(w);
    }
    walls = split.sort((a, b) => a.x - b.x);
  }
  const covers = (plate, pair, side) => {
    const in1 = pair.topWidth && side === 'top' ? (pair.width - pair.topWidth) / 2 : 0;
    return plate.x1 <= pair.x1 + in1 + TOUCH && plate.x2 >= pair.x2 - in1 - TOUCH;
  };
  const plateAt = (pair, side) => plates.find(p =>
    covers(p, pair, side) && (side === 'bottom' ? near(p.y2, pair.y1) : near(p.y1, pair.y2)));
  const jointAt = (pair, y) => texts.some(t =>
    /^z?CJ\d/.test(t.text) && near(t.cy, y, 1000) && t.cx > pair.x1 - 1500 && t.cx < pair.x2 + 1500);
  // 柱脚の金物(板の四角ではなく、柱の下端を横線で閉じ、その下に柱より幅の広い形が付く)。板と同じに扱う
  const flatLines = lines.filter(l => near(l.y1, l.y2, 0.5));
  const footAt = pair => flatLines.some(l => near(l.y1, pair.y1, 1) && Math.min(l.x1, l.x2) <= pair.x1 + 40 && Math.max(l.x1, l.x2) >= pair.x2 - 40)
    && flatLines.some(l => l.y1 < pair.y1 - 20 && l.y1 > pair.y1 - 200
      && Math.min(l.x1, l.x2) <= pair.x1 - 50 && Math.max(l.x1, l.x2) >= pair.x2 + 50);
  // 柱の線が、板も継手の線も無く、左右に長く通る高さの線で終わる上端(K4B-1C-12 の 2Fｼｬﾌﾄ 1407)。現場継手とする(ユーザー決定 2026-12-18)
  // 下端も同じ(K4A-2C-14 の 2Fｼｬﾌﾄ 5750、ユーザー決定 2026-12-18)
  const levelAt = (pair, y) => flatLines.some(l => near(l.y1, y, 1) && Math.min(l.x1, l.x2) <= pair.x1 - 300 && Math.max(l.x1, l.x2) >= pair.x2 + 300);
  const finish = pair => {
    pair.bottom = plateAt(pair, 'bottom') ? '板' : jointAt(pair, pair.y1) ? '現場継手' : footAt(pair) ? '板' : levelAt(pair, pair.y1) ? '現場継手' : '';
    pair.top = plateAt(pair, 'top') ? '板' : jointAt(pair, pair.y2) || levelAt(pair, pair.y2) ? '現場継手' : '';
    return pair;
  };

  const widths = [...new Set(labels.map(l => l.width))];
  const tapers = [...new Set(labels.filter(l => l.topWidth).map(l => `${l.width}-${l.topWidth}`))].map(t => t.split('-').map(Number));
  const any = lines.filter(l => near(l.x1, l.x2, 0.5) && Math.abs(l.y2 - l.y1) > 50)
    .map(l => ({ kind: '別', x: l.x1, y1: Math.min(l.y1, l.y2), y2: Math.max(l.y1, l.y2) })).sort((a, b) => a.x - b.x);
  // 開先の斜めの線。外側の線の端から斜めに内側の線(隠れ線として別のレイヤのこともある)の端へつながっていれば、
  // 内側の線の端が部材の本当の端
  const slants = lines.filter(l => !near(l.x1, l.x2, 0.5) && !near(l.y1, l.y2, 0.5) && Math.abs(l.y2 - l.y1) < 60);
  const joins = (x, y, ix, iy) => slants.some(l => (near(l.x1, x, 0.5) && near(l.y1, y, 0.5) && near(l.x2, ix, 0.5) && near(l.y2, iy, 0.5))
    || (near(l.x2, x, 0.5) && near(l.y2, y, 0.5) && near(l.x1, ix, 0.5) && near(l.y1, iy, 0.5)));
  const bevel = pair => {
    for (const side of ['y1', 'y2']) {
      const out = side === 'y1' ? -1 : 1;
      for (const a of any) {
        const t = a.x - pair.x1;
        if (t < 5 || t > MAX_WALL) continue;
        const y = a[side];
        if ((y - pair[side]) * out <= 0.5 || (y - pair[side]) * out > t) continue;
        const b = any.find(w => near(pair.x2 - w.x, t, 0.5) && near(w[side], y, 0.5));
        if (b && joins(pair.x1, pair[side], a.x, y) && joins(pair.x2, pair[side], b.x, y)) { pair[side] = y; break; }
      }
    }
    return pair;
  };
  // 左右の線がずれているとき、正しい方の位置。ユーザーの説明: 左の寸法と、X-X・Y-Y のもう一方の立面で確かめ合える
  const vlines = lines.filter(l => near(l.x1, l.x2, 0.5) && Math.abs(l.y2 - l.y1) > 200).map(l => ({ x: l.x1, y1: Math.min(l.y1, l.y2), y2: Math.max(l.y1, l.y2) }));
  const pickEnd = (cands, x1, x2) => {
    const score = c => {
      const away = v => v.x < x1 - 300 || v.x > x2 + 300;
      const dim = vlines.some(v => away(v) && near(v.y1, c.y1, 0.5) && near(v.y2, c.y2, 0.5)) ? 1 : 0;              // 寸法線
      const view = walls.some(w => away(w) && w.y2 - w.y1 > 200 && (near(w.y1, c.y1, 0.5) || near(w.y2, c.y2, 0.5))) ? 1 : 0;  // もう一方の立面
      const plate = plates.some(p => p.x1 <= x1 + TOUCH && p.x2 >= x2 - TOUCH && (near(p.y2, c.y1) || near(p.y1, c.y2))) ? 1 : 0;
      return dim + view + plate;
    };
    const [a, b] = cands.map(score);
    return a === b ? null : a > b ? cands[0] : cands[1];
  };
  // 柱の線が板に重なって描かれたもの(K4A-2C-08 の左の立面は板の下の面から。右の立面と左の寸法は板の上の面から 709)。
  // X-X・Y-Y の両方の立面と左の寸法線を見比べ、板の面で区切った長さの方が合うときだけ区切る(ユーザー決定 2026-12-19)
  const checks = c => {
    const away = v => v.x < c.x1 - 300 || v.x > c.x2 + 300;
    return vlines.filter(v => away(v) && near(v.y1, c.y1, 0.5) && near(v.y2, c.y2, 0.5)).length > 0 ? 1 : 0;
  };
  const viewOf = c => walls.some(w => (w.x < c.x1 - 300 || w.x > c.x2 + 300) && near(w.y1, c.y1, 0.5) && near(w.y2, c.y2, 0.5)) ? 1 : 0;
  const offPlate = pair => {
    for (const side of ['y1', 'y2']) {
      const plate = plates.find(q => q.x1 <= pair.x1 + TOUCH && q.x2 >= pair.x2 - TOUCH && q.y2 - q.y1 < 100
        && (side === 'y1' ? near(q.y1, pair.y1) && q.y2 < pair.y2 : near(q.y2, pair.y2) && q.y1 > pair.y1));
      if (!plate) continue;
      const cut = { ...pair, [side]: side === 'y1' ? plate.y2 : plate.y1 };
      const now = checks(pair) + viewOf(pair), fixed = checks(cut) + viewOf(cut);
      if (fixed > now) {
        warn(`柱の線が板(厚さ${Math.round(plate.y2 - plate.y1)})に重なって描かれています。もう一方の立面や寸法と合う長さ${Math.round(cut.y2 - cut.y1)}を使いました`);
        Object.assign(pair, cut);
      }
    }
    return pair;
  };
  const all = [...widths.flatMap(w => pairWalls(walls, w, pickEnd).map(offPlate).map(bevel)), ...tapers.flatMap(([w, t]) => taperPairs(lines, w, t))].map(finish);
  const pairs = all.filter(p => p.bottom && p.top);
  const inside = (tip, p) => tip.x >= p.x1 - 5 && tip.x <= p.x2 + 5 && tip.y >= p.y1 - 2 && tip.y <= p.y2 + 2;
  for (const p of pairs) if (p.shifted && labels.some(l => l.tips.some(t => inside(t, p))))
    warn(`柱の左右の線が${p.shifted}ずれて描かれています。寸法やもう一方の立面と合う位置(長さ${Math.round(p.y2 - p.y1)})を使いました`);

  // 柱の線がほかのレイヤに描かれた部材。引き出し線の先に部材の線が無いときだけ、
  // 全部のレイヤから、幅も板厚もサイズの表記と合う線を探す
  const strays = label => {
    const long = any.filter(w => w.y2 - w.y1 > 200);
    return pairWalls(long, label.width).map(finish).filter(p => p.bottom && p.top && drawnWalls(p, long).some(t => near(t, label.wall, 0.5)))
      .map(p => ({ ...p, kind: label.kind || 'シャフト', drawn: drawnWalls(p, long) }));
  };

  // 引き出し線の先にある部材へ、サイズを結び付ける
  const pieces = [];
  const same = (a, b) => near(a.y1, b.y1) && near(a.y2, b.y2);
  for (const label of labels) {
    for (const tip of label.tips) {
      const hits = pairs.filter(p => p.width === label.width && (p.topWidth ?? 0) === label.topWidth
        && (p.kind !== '変更' || drawnWalls(p, walls).some(t => near(t, label.wall, 0.5)))
        && inside(tip, p));
      if (!hits.length && !label.topWidth && !all.some(p => inside(tip, p))) {
        hits.push(...strays(label).filter(p => inside(tip, p)));
        if (hits.length) warn(`「${label.size}」の部材が、柱のレイヤではない線で描かれています`);
      }
      if (!hits.length) {
        if (all.some(p => p.width === label.width && inside(tip, p))) warn(`「${label.size}」の引き出し線の先の部材は、上か下の端が決まりません`);
        continue;
      }
      // 引き出し線の先に部材の線が重なっているときは、サイズの書き方(コア・シャフト)と同じものを先に選ぶ
      const unlike = p => (label.kind && p.kind !== '変更' && p.kind !== label.kind ? 1 : 0);
      hits.sort((a, b) => unlike(a) - unlike(b) || (a.y2 - a.y1) - (b.y2 - b.y1) || (a.kind === '変更') - (b.kind === '変更'));
      let hit = hits[0];
      if (hit.kind === '変更') {
        // 日付のレイヤに描き直された部材は、サイズの書き方でコアかシャフトかを決める
        if (!label.kind) warn(`描き直された部材がコアかシャフトか決まりません(${label.size})`);
        hit = { ...hit, kind: label.kind || 'シャフト' };
      } else if (hit.kind !== label.kind && label.member) {
        hit = { ...hit, doubt: true };                   // 線ではコア、文字ではシャフト。取合いで決める
      }
      // 同じ範囲がコアの線とシャフトの線の両方で描かれていても、サイズの書き方で決まれば知らせない(B2M1C-02 の柱の下端)
      if (!label.kind && hits.some(h => h.kind !== '変更' && h.kind !== hit.kind && same(h, hit))) warn(`コアかシャフトか決まらない部材があります(${label.size})`);
      label.used++;
      const old = pieces.find(p => same(p, hit));
      if (!old) {
        pieces.push({ ...hit, size: label.size, wall: label.wall, material: label.material, member: label.member, notes: [] });
      } else if (old.size !== label.size || old.material !== label.material) {
        warn(`同じ部材に ${old.material} ${old.size} と ${label.material} ${label.size} が書かれています。どちらが正しいか確認してください`);
      }
    }
    // 引き出し線の無い文字(柱名の表の上に書いた見出しなど、EM4C-22)は部材を指していないので知らせない
    if (!label.used && label.tips.length) warn(`「${label.size}」の引き出し線の先に部材が見つかりません`);
  }
  if (!pieces.length) return pieces;
  pieces.sort((a, b) => a.y1 - b.y1);

  // 板厚は、引き出し線のある部材と同じく全部のレイヤの線から読む(KN3B-1C-10 の 145.5 は内側の線が柱のレイヤでない)
  fillUnlabelled(pieces, pairs, [...walls, ...any], warn, labels.boxTips);

  // コアかシャフトかは、取合い(仕口)があるかどうかで決まる。ブレースのガセットだけが付くものはシャフト
  // 線のレイヤがシャフトでも、板に挟まれて横に仕口が描かれていればコア
  const bolts = boltMarks(lines, circles);
  const beams = beamLayers(pairs, lines);
  const joined = p => hasBracket(p, pairs, lines) || hasBeamSide(p, pairs, lines, bolts, polys, beams);
  for (const p of pieces) {
    // 手前の梁の断面も取合いあり(K4A-2C-04 の516)
    if (p.kind === 'シャフト' && p.bottom === '板' && p.top === '板' && (hasBracket(p, pairs, lines) || hasBeamSide(p, pairs, lines, bolts, polys, beams, true)
      // 横の梁の上下のフランジが部材の上端と下端にそろい、梁の端(継手の板など)の縦線が上下のフランジをつなぐもの
    // (梁のせい＝部材。K4B-2C-03 の 486 は BH-600 の梁が左右に付き、継手の板が梁と別のレイヤ)
      || hasBeamSide(p, pairs, lines, bolts, polys, beams, 'whole'))) p.kind = 'コア';
    // 線ではコア、文字ではシャフトの部材。仕口が無ければシャフト。現場継手に付くものもシャフト
    if (p.kind === 'コア' && p.doubt) {
      const between = p.bottom === '板' && p.top === '板';
      if (!between || !joined(p)) p.kind = 'シャフト';
    // 線でコアと描いても、取合いの無いものはシャフト(梁より上の 808・4380 など)。
    // 板どうしが近いもの(300未満)は梁の中の区切りなのでコアのまま
    } else if (p.kind === 'コア' && !p.topWidth && p.y2 - p.y1 >= 300 && !joined(p)) p.kind = 'シャフト';
  }
  // 線ではシャフトでも、板どうしが近い(300未満)もので、となりのコアと同じ梁のせいの中にあるものはコア(K4A-1C-06 の140)
  for (let i = 0; i < pieces.length; i++) {
    const p = pieces[i], lo = pieces[i - 1], hi = pieces[i + 1];
    if (p.kind === 'シャフト' && p.bottom === '板' && p.top === '板' && p.y2 - p.y1 < 300 && (lo?.kind === 'コア' || hi?.kind === 'コア')
      && hasBeamSide({ ...p, span: { y1: lo?.kind === 'コア' ? lo.y1 : p.y1, y2: hi?.kind === 'コア' ? hi.y2 : p.y2 } }, pairs, lines, bolts, polys, beams, 'within')) p.kind = 'コア';
  }
  // 板どうしが近い(300未満)コアでも、上下ともシャフトにはさまれて取合いの無いものはシャフト(K4A-1C-17 の169)
  for (let i = 0; i < pieces.length; i++) {
    const p = pieces[i], lo = pieces[i - 1], hi = pieces[i + 1];
    if (p.kind === 'コア' && !p.topWidth && p.y2 - p.y1 < 300 && lo?.kind === 'シャフト' && hi?.kind === 'シャフト' && !joined(p)) p.kind = 'シャフト';
  }

  for (let i = 1; i < pieces.length; i++) {
    const lower = pieces[i - 1], upper = pieces[i];
    // 間に組立箱形(B.BOX)がある区間は、角形鋼管の切開明細に載せないので知らせない
    const boxed = labels.boxTips?.some(t => t.y > lower.y2 && t.y < upper.y1 && t.x > Math.min(lower.x1, lower.x2) - 1 && t.x < Math.max(lower.x1, lower.x2) + 1);
    if (!boxed && !plates.some(p => covers(p, lower, 'top') && near(p.y1, lower.y2) && near(p.y2, upper.y1))) {
      warn(`部材の間に抜けがあります(下から${round1(lower.y2 - pieces[0].y1)}〜${round1(upper.y1 - pieces[0].y1)})`);
    }
  }
  for (const p of pieces) {
    // 板厚の線(内側の線)は隠れ線として別のレイヤに描く図面もある。柱の線に無ければ全部の線から探す
    let drawn = p.drawn ?? drawnWalls(p, walls);
    if (!drawn.length) drawn = drawnWalls(p, any);
    if (!drawn.some(t => near(t, p.wall, 0.5))) {
      if (p.unlabelled && drawn.length === 1) {
        warn(`引き出し線の無い部材の板厚は、決まりでは${p.wall}、図面の線では${drawn[0]}です。線の板厚を使いました`);
        p.wall = drawn[0];
        p.size = `□-${p.width}x${p.width}x${p.wall}`;
      } else {
        warn(`${p.size} の板厚が図面の線(${drawn.join('・') || '読めない'})と合いません`);
      }
    }
    p.gap = p.kind === 'コア' ? CORE_GAP
      : SHAFT_GAP * ((p.bottom === '板') + (p.top === '板'));
    if (p.kind === 'コア' && (p.bottom !== '板' || p.top !== '板')) warn('板に挟まれていないコアの長さの決まりは未確認です');
    if (p.kind === 'シャフト' && p.gap === 0) warn('上下とも現場継手のシャフトの長さの決まりは未確認です');
  }
  return pieces;
}

// 部材の横に仕口があるか。仕口の先端の縦線が、どちらかの図で部材の高さの半分以上にかかっているかを見る。
// 仕口の線はレイヤ名では決めない。縦線の上下の端から、同じレイヤの横線(フランジ)が柱の面の近くまで戻っているものだけを仕口とみる
function hasBracket(piece, pairs, lines) {
  const views = [piece, ...pairs.filter(q => q.width === piece.width && near(q.y1, piece.y1) && near(q.y2, piece.y2))];
  // 横線(勾配のある梁のフランジのように少し傾いたものも含む)。高さは縦線の位置で測る
  // 梁の線はコアの面に重なって描かれ、コアのレイヤとして学ぶことがある(梁外形線)。除くのはシャフトのレイヤだけ
  const column = l => WALL[l.layer.toUpperCase()] === 'シャフト';
  const flats = lines.filter(l => Math.abs(l.y2 - l.y1) <= Math.abs(l.x2 - l.x1) * 0.05 && Math.abs(l.x2 - l.x1) > 0 && !column(l));
  const yAt = (f, x) => f.y1 + (f.y2 - f.y1) * (Math.min(Math.max(x, Math.min(f.x1, f.x2)), Math.max(f.x1, f.x2)) - f.x1) / (f.x2 - f.x1);
  return lines.some(l => {
    if (column(l) || !near(l.x1, l.x2)) return false;
    const y1 = Math.min(l.y1, l.y2), y2 = Math.max(l.y1, l.y2);
    const overlap = Math.min(y2, piece.y2) - Math.max(y1, piece.y1);
    if (overlap < (piece.y2 - piece.y1) / 2) return false;
    // 上下のフランジがそろう仕口は部材の高さの半分以上、片方だけ見える仕口は4分の3以上にかかるもの
    const most = overlap >= (piece.y2 - piece.y1) * 0.75;
    // 仕口は部材の上から下まで続く。途中で終わる線(寸法の線など)は仕口ではない
    if (y2 < piece.y2 - 400 || y1 > piece.y1 + 400) return false;
    // 柱の中の補強の板(十文字のリブ)は上下の板の間にぴったり収まる。仕口の端の線はフランジの厚みぶん上下へ出る
    if (near(y1, piece.y1, 1) && near(y2, piece.y2, 1)) return false;
    // 角から角へ斜めの線が2本交わる細い四角(幅200以下の×印)は、断面で見た板(K3Ab-3C-05 の 544 の横の PL-16 は幅125)。仕口ではない
    const at = (x, y, px, py) => near(x, px, 2) && near(y, py, 2);
    const ends = d => [[d.x1, d.y1, d.x2, d.y2], [d.x2, d.y2, d.x1, d.y1]];
    const diagonal = (ya, yb) => lines.some(d => ends(d).some(([ax, ay, bx, by]) => at(ax, ay, l.x1, ya) && near(by, yb, 2) && Math.abs(bx - l.x1) > 20 && Math.abs(bx - l.x1) <= 200
      && lines.some(e => ends(e).some(([cx, cy, ex, ey]) => at(cx, cy, l.x1, yb) && at(ex, ey, bx, ya)))));
    if (diagonal(y1, y2)) return false;
    return views.some(v => {
      const away = Math.max(v.x1 - l.x1, l.x1 - v.x2);
      if (away < 20 || away > 1500) return false;
      const face = l.x1 < v.x1 ? v.x1 : v.x2;
      // 縦線の端から出る横線。柱の方へ出るもの(途中に柱脚の板などがあって柱の面まで届かないこともある)か、
      // 柱から離れる方へ出るもの
      const dir = l.x1 < face ? 1 : -1;
      const spans = f => {
        if (f.layer !== l.layer) return false;
        const a = Math.min(f.x1, f.x2), b = Math.max(f.x1, f.x2);
        // 柱の中まで通る線(柱脚の十文字補強の板など)は仕口のフランジではない
        // 柱から離れる向きの横線は、小梁を添え板でつなぐ所(梁の端が柱から少し離れている)
        const toward = dir > 0 ? near(a, l.x1, 3) && b - l.x1 >= Math.min(100, away / 2) && b <= face + 5
          : near(b, l.x1, 3) && l.x1 - a >= Math.min(100, away / 2) && a >= face - 5;
        const outward = dir > 0 ? near(b, l.x1, 10) && l.x1 - a >= 100 : near(a, l.x1, 10) && b - l.x1 >= 100;
        return toward || outward;
      };
      // フランジには厚みがある。端の横線と、厚みぶん離れた平行な横線の2本がそろうものだけ(寸法の引出線は1本)
      // 縦線が梁のウェブの端(フランジの内側で止まる)のときは、フランジは縦線の端より少し外(60以内)にある
      const flange = (y, out) => flats.some(f => (yAt(f, l.x1) - y) * out >= -3 && (yAt(f, l.x1) - y) * out <= 60 && spans(f)
        && flats.some(g => g !== f && spans(g) && Math.abs(yAt(g, l.x1) - yAt(f, l.x1)) >= 6 && Math.abs(yAt(g, l.x1) - yAt(f, l.x1)) <= 60));
      const lo = flange(y1, -1), hi = flange(y2, 1);
      return (lo && hi) || (most && (lo || hi));
    });
  });
}

// ボルトの印(小さな十字・×・小さな円)の位置。1枚の図面で1回だけ集める
function boltMarks(lines, circles) {
  const cell = new Map(), key = (x, y) => Math.round(x / 4) + ',' + Math.round(y / 4);
  const marks = [];
  for (const l of lines) {
    const dx = l.x2 - l.x1, dy = l.y2 - l.y1, d = Math.hypot(dx, dy);
    if (d < 8 || d > 80) continue;
    const mx = (l.x1 + l.x2) / 2, my = (l.y1 + l.y2) / 2;
    for (let i = -1; i <= 1; i++) for (let j = -1; j <= 1; j++) {
      const k = (Math.round(mx / 4) + i) + ',' + (Math.round(my / 4) + j);
      for (const o of cell.get(k) ?? []) {
        if (Math.abs(o.mx - mx) > 3 || Math.abs(o.my - my) > 3) continue;
        if (Math.abs((o.dx * dx + o.dy * dy) / o.d / d) < 0.2) marks.push([mx, my]);
      }
    }
    const k = key(mx, my);
    if (!cell.has(k)) cell.set(k, []);
    cell.get(k).push({ mx, my, dx, dy, d });
  }
  for (const c of circles ?? []) if (c.r >= 4 && c.r <= 30) marks.push([c.x, c.y]);
  return marks;
}

// 横に梁が取り付くか(仕口の別の描き方)。どれか1つがあれば取り付くとみる
//  ・梁の上下のフランジ(厚み分の2本線)が柱の面から外へ出て、2枚とも部材の高さに収まる
//  ・部材の上端の高さに梁のフランジが出ている(下フランジを描かない図面がある B1M1C-06)
//  ・柱の面から400までに、縦横に並ぶボルト(梁の継手板)がある
// 高さが1500を超える部材は梁のせいより長いので、これでは取り付くとみない
function hasBeamSide(piece, pairs, lines, bolts, polys = [], beams = new Set(), frontOnly = false) {
  const views = [piece, ...pairs.filter(q => q.width === piece.width && near(q.y1, piece.y1) && near(q.y2, piece.y2))];
  const flats = lines.filter(l => WALL[l.layer.toUpperCase()] !== 'シャフト' && Math.abs(l.y2 - l.y1) <= 2);
  const lap = (a, b) => Math.min(a.hi, b.hi) - Math.max(a.lo, b.lo) >= 100;
  const grid = m => {
    const u = [];
    for (const [x, y] of m) if (!u.some(([a, b]) => Math.abs(a - x) <= 3 && Math.abs(b - y) <= 3)) u.push([x, y]);
    const rows = k => {
      const g = [];
      for (const q of u) { const h = g.find(h => Math.abs(h.v - q[k]) <= 3); h ? h.n++ : g.push({ v: q[k], n: 1 }); }
      return g.filter(h => h.n >= 2).length;
    };
    return u.length >= 4 && rows(0) >= 2 && rows(1) >= 2;
  };
  if (piece.y2 - piece.y1 > 1500) return false;                     // 梁のせいより長いもの
  const braces = hasBrace(piece, views, lines);
  const onBrace = (x, y) => braces.some(l => {
    const ux = l.x2 - l.x1, uy = l.y2 - l.y1, len = Math.hypot(ux, uy);
    const t = ((x - l.x1) * ux + (y - l.y1) * uy) / len;
    return Math.abs((x - l.x1) * uy - (y - l.y1) * ux) / len <= 500 && t >= -1500 && t <= len + 1500;
  });
  // 手前(奥行き方向)の梁の断面。柱の幅の中に、下のフランジ・ウェブ・上のフランジが同じ線の仲間でそろうH形
  // (ガセットを横から見た形と上の梁の下フランジが重なるだけのものは、仲間がそろわない D2M2C-01 の821)
  // 取合いの判定を足すとき(frontOnly)は、ブレースと同じ線の仲間のH形は数えない。ブレース(V25-2H など)を端から見た形(K3Ab-3C-06 の544)
  const braceLayers = new Set(frontOnly ? braces.map(l => l.layer) : []);
  const beamLayer = layer => beams.has(layer) && !braceLayers.has(layer);
  const frontBeam = v => {
    const inside = lines.filter(l => Math.min(l.x1, l.x2) >= v.x1 - 5 && Math.max(l.x1, l.x2) <= v.x2 + 5 && WALL[l.layer.toUpperCase()] !== 'シャフト');
    const hs = inside.filter(l => Math.abs(l.y2 - l.y1) <= 1 && Math.abs(l.x2 - l.x1) >= 100);
    const ws = inside.filter(l => Math.abs(l.x2 - l.x1) <= 1);
    // 長方形の図形で描いたフランジ・ウェブ
    const rects = polys.filter(r => Math.min(r.x1, r.x2) >= v.x1 - 5 && Math.max(r.x1, r.x2) <= v.x2 + 5 && WALL[r.layer.toUpperCase()] !== 'シャフト')
      .map(r => ({ layer: r.layer, x1: Math.min(r.x1, r.x2), x2: Math.max(r.x1, r.x2), y1: Math.min(r.y1, r.y2), y2: Math.max(r.y1, r.y2) }));
    // 手前の梁のフランジは柱の幅より狭い(柱の板は柱の幅いっぱい)
    const flangeRects = (lo, hi) => rects.filter(r => r.x2 - r.x1 >= 100 && r.x2 - r.x1 <= (v.x2 - v.x1) - 100 && r.y2 - r.y1 >= 6 && r.y2 - r.y1 <= 60 && ((r.y1 >= lo && r.y1 <= hi) || (r.y2 >= lo && r.y2 <= hi)));
    const plates = (lo, hi) => hs.flatMap(a => hs.filter(b => b.layer === a.layer && b.y1 - a.y1 >= 6 && b.y1 - a.y1 <= 60
      && Math.min(Math.max(a.x1, a.x2), Math.max(b.x1, b.x2)) - Math.max(Math.min(a.x1, a.x2), Math.min(b.x1, b.x2)) >= 100
      && ((a.y1 >= lo && a.y1 <= hi) || (b.y1 >= lo && b.y1 <= hi))).map(b => ({ layer: a.layer, y1: a.y1, y2: b.y1 })));
    const bot = [...plates(piece.y1 - 60, piece.y1 + 20), ...flangeRects(piece.y1 - 60, piece.y1 + 20)];
    const top = [...plates(piece.y2 - 20, piece.y2 + 60), ...flangeRects(piece.y2 - 20, piece.y2 + 60)];
    // 上のフランジだけ描く図面もある。フランジの下側にウェブ(柱の面より内側の縦線か、ウェブの厚みの短い横線)が付けば、部材に付く梁
    // (フランジの上側にウェブが付くのは上の梁の下フランジ D2M2C-01 の821)
    const webBelow = t => inside.some(l => l.layer === t.layer && (
      (Math.abs(l.x2 - l.x1) <= 1 && l.x1 > v.x1 + 10 && l.x1 < v.x2 - 10 && near(Math.max(l.y1, l.y2), t.y1, 3) && Math.abs(l.y2 - l.y1) >= 10)
      || (Math.abs(l.y2 - l.y1) <= 1 && near(l.y1, t.y1, 1) && Math.abs(l.x2 - l.x1) >= 5 && Math.abs(l.x2 - l.x1) <= 60)))
      || rects.some(r => r.layer === t.layer && r.x2 - r.x1 >= 5 && r.x2 - r.x1 <= 60 && r.x1 > v.x1 + 10 && r.x2 < v.x2 - 10 && near(r.y2, t.y1, 3) && r.y2 - r.y1 >= 0);
    if (top.some(t => beamLayer(t.layer) && webBelow(t))) return true;
    return bot.some(b => top.some(t => t.layer === b.layer && beamLayer(b.layer) && (ws.some(w => w.layer === b.layer
      && near(Math.min(w.y1, w.y2), b.y2, 5) && near(Math.max(w.y1, w.y2), t.y1, 5))
      || rects.some(r => r.layer === b.layer && r.x2 - r.x1 <= 60 && near(r.y1, b.y2, 5) && near(r.y2, t.y1, 5)))));
  };
  if (frontOnly === true) return views.some(v => frontBeam(v));     // 手前の梁の断面だけを見る(線がシャフトのレイヤの部材)
  return views.some(v => [[v.x1, -1], [v.x2, 1]].some(([fx, dir]) => {
    // ブレースの線の近く(延長線から500以内)のボルトはブレースのガセットのものとみて数えない(D2M2C-01 の821)
    if (!frontOnly && grid(bolts.filter(([x, y]) => (x - fx) * dir > 0 && (x - fx) * dir < 400 && y > piece.y1 && y < piece.y2 && !onBrace(x, y)))) return true;
    const at = x => (x - fx) * dir >= -10 && (x - fx) * dir <= 60;   // 板の張り出し分まで
    const outs = flats.flatMap(l => {
      const [a, b] = at(l.x1) ? [l.x1, l.x2] : at(l.x2) ? [l.x2, l.x1] : [null, null];
      return a !== null && (b - a) * dir >= 100 ? [{ y: l.y1, layer: l.layer, lo: Math.min(a, b), hi: Math.max(a, b) }] : [];
    });
    const thick = o => outs.some(q => q.layer === o.layer && Math.abs(q.y - o.y) >= 6 && Math.abs(q.y - o.y) <= 60 && lap(o, q));
    const flanges = outs.filter(o => o.y >= piece.y1 - 60 && o.y <= piece.y2 + 60 && thick(o));
    // 部材の上端に梁の上フランジがあり、その下(150〜1500)に同じ梁の下フランジがあるもの(梁が部材から下へ付く N3C-13)
    // 上の梁の下フランジが上端に来るだけのもの(その上にもう1枚)は数えない(D2M2C-01 の821)
    // ブレースの付く部材で、梁の線の仲間でない短い帯は、ブレースのガセット(PL-19)の板で梁ではない(K4A-1C-12 の597)
    // (梁の線の仲間が図面から読めないときは見分けない N3C-13)
    // (ブレースの線が読めない図面もあるので、梁の線の仲間が分かれば仲間でない帯は数えない K4A-1C-13 の597)
    const gusset = o => onBrace(dir > 0 ? o.hi : o.lo, o.y) || (beams.size > 0 && !beams.has(o.layer));
    const hangs = flanges.some(o => o.y >= piece.y2 - 40 && !gusset(o)
      && outs.some(q => q.layer === o.layer && o.y - q.y >= 150 && o.y - q.y <= 1500 && thick(q) && lap(o, q)));
    // 1本の梁のせいの中に入る部材(梁の上下のフランジが部材の上と下の外にある。K4A-1C-06 の140)
    // span は、部材ととなりのコアを合わせた範囲。梁の上下のフランジがその範囲の上と下にそろう
    if (frontOnly === 'whole') {
      const ends = (q, o) => lines.some(l => Math.abs(l.x2 - l.x1) <= 1 && (l.x1 - fx) * dir >= 20 && (l.x1 - fx) * dir <= 1500
        && Math.min(l.y1, l.y2) <= q.y + 10 && Math.max(l.y1, l.y2) >= o.y - 10 && Math.min(l.y1, l.y2) >= q.y - 300 && Math.max(l.y1, l.y2) <= o.y + 300
        && Math.min(o.hi, q.hi) >= Math.min(l.x1, fx + dir * 1500) - 5 && Math.max(o.lo, q.lo) <= Math.max(l.x1, fx + dir * 1500) + 5 && (dir > 0 ? Math.max(o.lo, q.lo) <= l.x1 + 5 : Math.min(o.hi, q.hi) >= l.x1 - 5));
      return outs.some(o => !gusset(o) && near(o.y, piece.y2, 60) && o.y >= piece.y2 - 40 && thick(o)
        && outs.some(q => q.layer === o.layer && !gusset(q) && q.y <= piece.y1 + 40 && q.y >= piece.y1 - 60 && thick(q) && lap(o, q) && ends(q, o)));
    }
    if (frontOnly === 'within') {
      const { y1, y2 } = piece.span ?? piece;
      return outs.some(o => !gusset(o) && o.y >= y2 - 40 && o.y <= y2 + 60 && thick(o)
        && outs.some(q => q.layer === o.layer && !gusset(q) && q.y <= y1 + 40 && q.y >= y1 - 60 && o.y - q.y <= 1500 && thick(q) && lap(o, q)));
    }
    return hangs || frontBeam(v)
      || flanges.some(a => flanges.some(b => b.layer === a.layer && b.y - a.y >= 150 && lap(a, b)));
  }));
}

// 梁を描く線の仲間(レイヤ)。図面ごとに、柱の面から外へ出るフランジ(厚み分の平行な2本線)に使われているもの
// 手前の梁の断面と、ブレースのガセットを横から見た形(同じT形)を見分けるのに使う(B1M2C-06 の806と B2M1C-01 の808)
function beamLayers(pairs, lines) {
  const flats = lines.filter(l => WALL[l.layer.toUpperCase()] !== 'シャフト' && Math.abs(l.y2 - l.y1) <= 2 && Math.abs(l.x2 - l.x1) >= 100);
  const found = new Set();
  for (const v of pairs) for (const [fx, dir] of [[v.x1, -1], [v.x2, 1]]) {
    const at = x => (x - fx) * dir >= -10 && (x - fx) * dir <= 60;
    // 梁は長く描く(継手やガセットの板は短い)
    const outs = flats.filter(l => (at(l.x1) && (l.x2 - l.x1) * dir >= 700) || (at(l.x2) && (l.x1 - l.x2) * dir >= 700));
    for (const a of outs) if (outs.some(b => b.layer === a.layer && Math.abs(b.y1 - a.y1) >= 6 && Math.abs(b.y1 - a.y1) <= 60)) found.add(a.layer);
  }
  return found;
}

// ブレース(平行な長い斜めの2本線)が部材の高さで柱の近くを通るか。そのブレースの線を返す
function hasBrace(piece, views, lines) {
  const diag = lines.filter(l => {
    const dx = Math.abs(l.x2 - l.x1), dy = Math.abs(l.y2 - l.y1);
    return Math.hypot(dx, dy) >= 800 && dy >= dx * 0.3 && dy <= dx * 3.5 && WALL[l.layer.toUpperCase()] !== 'シャフト';
  });
  const close = l => views.some(v => {
    for (let k = 0; k <= 20; k++) {
      const x = l.x1 + (l.x2 - l.x1) * k / 20, y = l.y1 + (l.y2 - l.y1) * k / 20;
      if (y >= piece.y1 && y <= piece.y2 && x > v.x1 - 1500 && x < v.x2 + 1500) return true;
    }
    return false;
  });
  return diag.filter(close).filter(a => diag.some(b => {
    if (a === b) return false;
    const ux = a.x2 - a.x1, uy = a.y2 - a.y1, la = Math.hypot(ux, uy);
    const vx = b.x2 - b.x1, vy = b.y2 - b.y1, lb = Math.hypot(vx, vy);
    if (Math.abs(ux * vy - uy * vx) / la / lb > 0.03) return false;          // 平行
    const dist = Math.abs((b.x1 - a.x1) * uy - (b.y1 - a.y1) * ux) / la;     // 2本の間
    if (dist < 50 || dist > 800) return false;
    const t = [(b.x1 - a.x1) * ux + (b.y1 - a.y1) * uy, (b.x2 - a.x1) * ux + (b.y2 - a.y1) * uy].map(v => v / la);
    return Math.min(la, Math.max(...t)) - Math.max(0, Math.min(...t)) >= 500;  // 500以上並ぶ
  }));
}

// 部材の外側の面に切板(ブレースの取付板など)が付いているか。小さい受けや吊りピースは取合いに数えないので、
// 面に沿う縦線が部材の高さの4分の1以上あるものだけを見る
function hasGusset(piece, pairs, lines) {
  const views = [piece, ...pairs.filter(q => q.width === piece.width && near(q.y1, piece.y1) && near(q.y2, piece.y2))];
  return lines.some(l => !WALL[l.layer.toUpperCase()] && near(l.x1, l.x2, 1)
    && Math.abs(l.y2 - l.y1) >= (piece.y2 - piece.y1) / 4
    && Math.min(l.y1, l.y2) > piece.y1 - 5 && Math.max(l.y1, l.y2) < piece.y2 + 5
    && views.some(v => near(l.x1, v.x1, 3) || near(l.x1, v.x2, 3)));
}

// 引き出し線が無い部材(図面NG)
//  1. 上下のコラムの大きさが同じ → 直下の板厚
//  2. 上下のコラムの大きさが違う → 形状を見て同じ幅のもの
function fillUnlabelled(pieces, pairs, walls, warn, boxTips = []) {
  const inUse = p => pieces.some(q => p.y1 < q.y2 - TOUCH && p.y2 > q.y1 + TOUCH);
  const sameView = p => pieces.some(q => near((p.x1 + p.x2) / 2, (q.x1 + q.x2) / 2, 2));
  // コラムは2つの図のどちらでも同じ幅に見える。片方だけ幅が違うものはH形鋼
  const bothViews = p => pairs.some(q => q.width === p.width && near(q.y1, p.y1) && near(q.y2, p.y2) && Math.abs(q.x1 - p.x1) > p.width);
  const isTube = p => bothViews(p) && pairs.filter(q => near(q.y1, p.y1) && near(q.y2, p.y2) && q.width === p.width)
    .every(q => drawnWalls(q, walls).length > 0);
  const rest = pairs.filter(p => sameView(p) && isTube(p))
    .sort((a, b) => (a.y2 - a.y1) - (b.y2 - b.y1));
  // 組立箱形(B.BOX)の引き出し線の先と、そこから板1枚をはさんで続く区間は補わない(B.BOX は載せない K4B-1C-32)
  const box = rest.filter(p => boxTips.some(t => t.x >= p.x1 - 5 && t.x <= p.x2 + 5 && t.y >= p.y1 - 2 && t.y <= p.y2 + 2));
  for (let grown = true; grown;) {
    grown = false;
    for (const p of rest) {
      if (box.includes(p) || inUse(p)) continue;
      if (box.some(b => near((b.x1 + b.x2) / 2, (p.x1 + p.x2) / 2, 2) && (Math.abs(p.y1 - b.y2) <= MAX_PLATE || Math.abs(b.y1 - p.y2) <= MAX_PLATE))) { box.push(p); grown = true; }
    }
  }
  for (const b of box) rest.splice(rest.indexOf(b), 1);
  // つながっている所(板1枚をはさんで隣)から順に足す
  for (let added = true; added;) {
    added = false;
    for (const p of rest) {
      if (inUse(p)) continue;
      const below = pieces.filter(q => q.y2 <= p.y1 + TOUCH).pop();
      const above = pieces.find(q => q.y1 >= p.y2 - TOUCH);
      const touches = (below && p.y1 - below.y2 <= MAX_PLATE) || (above && above.y1 - p.y2 <= MAX_PLATE);
      if (!touches) continue;
      // 引き出し線の無いコラムのサイズと材質(ユーザー決定 2026-12-18)
      // 上下のサイズと材質が同じならそれを使う。違えば下のコラムに合わせる。下が無ければ上
      const near1 = q => q && (q === below ? p.y1 - q.y2 : q.y1 - p.y2) <= MAX_PLATE;
      const source = near1(below) ? below : above;
      pieces.push({
        ...p, unlabelled: true, wall: source.wall, size: source.size, material: source.material,
        notes: ['図面NG：引き出し線なし'],
      });
      pieces.sort((a, b) => a.y1 - b.y1);
      added = true;
      break;
    }
  }
  for (const p of pieces) if (p.unlabelled) warn(`引き出し線の無い部材があります(${p.size}、図面の寸法${Math.round(p.y2 - p.y1)})`);
}

// ---- 斜めに切るコラム ------------------------------------------------------
// 柱が傾いていて継手が斜めのコラムは、向かい合う2面で長さが違う。
// 片方の図では水平に見えるので、もう片方の図の傾いた壁の線から2面の長さを読む。
function readSlantedEnds(pieces, { lines, texts }, warn) {
  const shafts = lines.filter(l => WALL[l.layer.toUpperCase()] === 'シャフト');
  const slants = shafts.map(l => ({ width: Math.abs(l.x2 - l.x1), rise: Math.abs(l.y2 - l.y1), y: (l.y1 + l.y2) / 2 }))
    .filter(l => l.rise > 5 && l.rise < l.width / 2);
  const leaning = shafts.filter(l => !near(l.x1, l.x2, 5) && Math.abs(l.y2 - l.y1) > Math.abs(l.x2 - l.x1) * 2)
    .map(l => {
      const [low, high] = l.y1 < l.y2 ? [[l.x1, l.y1], [l.x2, l.y2]] : [[l.x2, l.y2], [l.x1, l.y1]];
      const length = Math.hypot(high[0] - low[0], high[1] - low[1]);
      return { low, high, length, ux: (high[0] - low[0]) / length, uy: (high[1] - low[1]) / length };
    });

  for (const p of pieces) {
    if (p.kind !== 'シャフト') continue;
    const atEnd = y => slants.some(l => l.width > p.width * 0.85 && l.width < p.width + 5 && near(l.y, y, 30));
    const cutLow = atEnd(p.y1), cutHigh = atEnd(p.y2);
    if (!cutLow && !cutHigh) continue;
    p.notes.push('斜め切り');
    p.sides = [];                                      // 読めない時は長さを空にして知らせる

    // 外側の2本: 平行で、離れがコラムの大きさと同じ
    const ends = (y, end, cut) => near(y, end, cut ? p.width / 2 : 2);
    const walls = leaning.filter(l => ends(l.low[1], p.y1, cutLow) && ends(l.high[1], p.y2, cutHigh));
    let faces = null;
    for (const a of walls) {
      for (const b of walls) {
        if (b.low[0] <= a.low[0] || Math.abs(a.ux * b.uy - a.uy * b.ux) > 0.001) continue;
        const apart = Math.abs((b.low[0] - a.low[0]) * a.uy - (b.low[1] - a.low[1]) * a.ux);
        if (near(apart, p.width)) faces = [a, b];
      }
    }
    if (!faces) {
      warn(`${p.name} は斜めに切るコラムですが、両側の長さを読めません`);
      continue;
    }
    const names = sideNames(texts, faces, p);
    if (!names) warn(`${p.name} は斜めに切るコラムですが、どちらが南・北か読めません`);
    faces.forEach((f, i) => {
      const drawn = round1(f.length);
      if (!texts.some(t => near(Number(t.text), drawn, 0.11))) {
        warn(`${p.name} の斜めの面の寸法${drawn}が、図面の数字に見つかりません`);
      }
      p.sides.push({ side: names ? names[i] : ['左', '右'][i], drawn, length: Math.round(drawn) - p.gap });
    });
  }
}

// 図の下にある通り名(左から SA・SB)を、キープランの通り名と方角に当てて、左右がどの方角かを決める
function sideNames(texts, faces, piece) {
  const compass = Object.fromEntries(['北', '南', '東', '西'].map(d => [d, texts.filter(t => t.text === d)]));
  if (Object.values(compass).some(list => list.length !== 1)) return null;
  const left = Math.min(...faces.flatMap(f => [f.low[0], f.high[0]])) - piece.width;
  const right = Math.max(...faces.flatMap(f => [f.low[0], f.high[0]])) + piece.width;
  const grids = texts.filter(t => /^[A-Z][A-Z0-9]{1,2}$/.test(t.text));
  // キープランの目印は「KEY PLAN」の題の文字。無ければ方角(北・南…)の文字
  const title = texts.find(t => /^KEY\s*PLAN$/i.test(t.text.normalize('NFKC').trim()));
  const center = title ?? { cx: (compass['北'][0].cx + compass['南'][0].cx) / 2, cy: (compass['東'][0].cy + compass['西'][0].cy) / 2 };
  // 通り名は丸の中央に書かれ、1本目と2本目で文字の高さが違うことがある(S0C-01 は 120 と 90)ので、文字の中央で比べる
  const under = grids.filter(t => t.cy < piece.y1 && t.cx > left && t.cx < right).sort((a, b) => b.cy - a.cy);
  for (const a of under) {
    const b = under.find(t => near(t.cy, a.cy, 5) && t.cx > a.cx);
    if (!b) continue;
    // キープランの通り名は、その目印のいちばん近くに書かれたもの
    const plan = n => grids.filter(t => t.text === n && !under.includes(t))
      .sort((p, q) => Math.hypot(p.cx - center.cx, p.cy - center.cy) - Math.hypot(q.cx - center.cx, q.cy - center.cy)).slice(0, 1);
    const [pa, pb] = [plan(a.text), plan(b.text)];
    if (pa.length !== 1 || pb.length !== 1) continue;
    const dx = pb[0].cx - pa[0].cx, dy = pb[0].cy - pa[0].cy;
    const toward = (from, to) => dx * (compass[to][0].cx - compass[from][0].cx) + dy * (compass[to][0].cy - compass[from][0].cy);
    const ns = toward('南', '北'), ew = toward('西', '東');
    if (Math.abs(ns) > Math.abs(ew) * 3) return ns > 0 ? ['南', '北'] : ['北', '南'];
    if (Math.abs(ew) > Math.abs(ns) * 3) return ew > 0 ? ['西', '東'] : ['東', '西'];
  }
  return null;
}

// ---- 階 --------------------------------------------------------------------
// 柱の左にある「1FL・2FL…」の列を使う(右側の別の図の階は使わない)
function readFloors(texts, pieces, warn) {
  const left = Math.min(...pieces.map(p => p.x1));
  const all = texts.filter(t => /^[A-Z]{0,3}\d*FL$/.test(t.text) && t.x < left);
  if (!all.length) return [];
  const x = Math.min(...all.map(t => t.x));
  const floors = all.filter(t => near(t.x, x, 500))
    .map(t => ({ name: t.text.replace(/L$/, ''), y: t.y })).sort((a, b) => a.y - b.y);
  return dropBuilding(floors, texts, warn);
}

// いちばん上の部材が梁のコアで、上に細い柱が乗り、その近くにも上にも階の文字が無い図面(K4A-3C-14 は「4FL」だけ)。
// そのコアの階は RF とする(ユーザー決定 2026-12-18。下のシャフトは 4Fｼｬﾌﾄ1・2)
function addRoofFloor(floors, pieces, lines, texts = []) {
  const top = pieces[pieces.length - 1];
  if (!floors.length || top.kind !== 'コア' || top.top !== '板') return floors;
  // RF が下に書かれていれば、その上は塔屋(EM4C-22 は PH)
  if (floors.some(f => /^R/.test(f.name))) return floors;
  // いちばん上の階の文字より上に、名前の無い階の線(柱を横切って左の寸法の所まで通る横線)があり、
  // いちばん上のコアがその線より下(300以上)・いちばん上の階より上にあれば、そのコアは RF(K3Ab-3C-02 の 4FL の 3300 上、ユーザー決定 2026-12-19)。
  // 線がコアのすぐ上(K3Ab-2C-02 は 36 上)なら、その線はそのコアの梁の高さなので RF にしない
  const highest = floors[floors.length - 1];
  const unnamed = lines.some(l => near(l.y1, l.y2, 0.5) && l.y1 > highest.y + 1000 && l.y1 >= top.y2 + 300 && l.y1 < top.y2 + 3000
    && Math.min(l.x1, l.x2) < top.x1 - 2000 && Math.max(l.x1, l.x2) > top.x2
    && !texts.some(t => /FL$/.test(t.text) && Math.abs(t.y - l.y1) < 300));
  if (unnamed && top.y1 > highest.y) return [...floors, { name: 'RF', y: (top.y1 + top.y2) / 2 }].sort((a, b) => a.y - b.y);
  if (floors.some(f => f.y >= top.y1 - 1500)) return floors;
  const ups = lines.filter(l => near(l.x1, l.x2, 0.5) && Math.abs(l.y2 - l.y1) > 200)
    .map(l => ({ x: l.x1, y1: Math.min(l.y1, l.y2) })).filter(w => w.x > top.x1 + 5 && w.x < top.x2 - 5 && w.y1 > top.y2 && w.y1 < top.y2 + 600);
  const thin = ups.some(a => ups.some(b => b.x - a.x >= 100 && near(a.y1, b.y1, 1)));
  // 同じ太さの柱が上に続くもの(柱の外側の線が上にもある)は除く。
  // 短い線(KN1-3C-01 の上の細い柱のベースプレートまわりの 100)は柱ではない
  const same = lines.some(l => near(l.x1, l.x2, 0.5) && near(l.x1, top.x1, 1) && Math.abs(l.y2 - l.y1) > 200 && Math.min(l.y1, l.y2) > top.y2 && Math.min(l.y1, l.y2) < top.y2 + 600);
  // 上に何も描かれていない(柱の幅の中に縦の線が中心線の1本以下)ものも柱の頭(K4A-3C-07、ユーザー決定 2026-12-18)
  const empty = new Set(ups.map(w => Math.round(w.x))).size <= 1;
  if (!(thin || empty) || same) return floors;
  return [...floors, { name: 'RF', y: (top.y1 + top.y2) / 2 }].sort((a, b) => a.y - b.y);
}

// 階の頭に棟の名前が付く図面(C棟の C1FL・CB1FL・CRFL)は、棟の名前を外す。
// 棟の名前は図面の枠の「C棟」から読む
function dropBuilding(floors, texts, warn) {
  const names = new Set(texts.flatMap(t => (t.text.normalize('NFKC').match(/(?:^|[^A-Z])([A-Z])棟/) ?? []).slice(1)));
  const building = [...names].find(n => floors.every(f => f.name.startsWith(n) && f.name.length > 2));
  if (!building) return floors;
  if (building === 'B' && floors.every(f => /^B\d+F$/.test(f.name))) {
    // B棟の1階か地下1階か。上に行くほど数字が増えればB棟の階
    const numbers = floors.map(f => +f.name.slice(1, -1));
    if (numbers.length < 2) {
      warn(`「${floors[0].name}L」がB棟の階か地下の階か決まりません`);
      return floors;
    }
    if (numbers[0] > numbers[1]) return floors;
  }
  return floors.map(f => ({ ...f, name: f.name.slice(1) }));
}

const floorBelow = name => {
  const m = name.match(/^(\d+)F$/);
  return m && +m[1] > 1 ? `${+m[1] - 1}F` : '';
};

function namePieces(pieces, floors, warn, texts = []) {
  // 屋上より上の細い柱(塔屋)の階。図面に PH で始まる梁の名前(PHRG1 など)があれば PH、無ければ R1F(どちらの書き方の工事もある)
  const top = texts.some(t => /^PH[A-Z]/.test(t.text.normalize('NFKC').trim())) ? 'PH' : 'R1F';
  if (!floors.length) {
    warn('階の文字が見つかりません');
    return;
  }
  // 板だけをはさんで続くコアを、ひとまとまりにする。柱の大きさが変わっても続けて番号を振る(D1M1C-02 の 2Fｺｱ1〜3)
  const groups = [];
  pieces.forEach((p, i) => {
    if (p.kind !== 'コア') return;
    const last = groups[groups.length - 1];
    if (last && last.to === i - 1) last.to = i;
    else groups.push({ from: i, to: i });
  });

  const widest = Math.max(...pieces.map(p => p.width));
  for (const g of groups) {
    g.y1 = pieces[g.from].y1;
    g.y2 = pieces[g.to].y2;
    g.away = f => Math.max(g.y1 - f.y, f.y - g.y2, 0);
    g.floor = floors.reduce((a, b) => (g.away(b) < g.away(a) ? b : a));
    g.thin = pieces[g.from].width < widest;
  }
  // 同じ階のまとまりのうち、階の線にいちばん近いものが梁の付くコア
  for (const floor of floors) {
    const here = groups.filter(g => g.floor === floor);
    if (!here.length) continue;
    const main = here.reduce((a, b) => (b.away(floor) < a.away(floor) ? b : a));
    for (const g of here) {
      if (g === main) g.label = floor.name;
      else if (g.y1 > main.y2) g.label = g.thin && floor.name === 'RF' ? top : `${floor.name}上`;
      else g.label = `${floor.name}下`;
      g.main = g === main;
      g.beside = main;
    }
  }
  // 同じ名前になるまとまりが2つ以上(シャフトをはさんで離れたコア、K4A-2C-17 の 4F下ｺｱ 336・296)も、まとめて下から番号を振る
  for (const g of groups) {
    const same = groups.filter(o => o.label === g.label);
    const count = same.reduce((n, o) => n + o.to - o.from + 1, 0);
    let n = same.slice(0, same.indexOf(g)).reduce((k, o) => k + o.to - o.from + 1, 0);
    for (let i = g.from; i <= g.to; i++) {
      pieces[i].floor = g.label;
      pieces[i].name = `${g.label}ｺｱ${count > 1 ? ++n : ''}`;
    }
  }

  pieces.forEach((p, i) => {
    if (p.kind !== 'シャフト') return;
    const below = groups.filter(g => g.to < i).pop();
    const above = groups.find(g => g.from > i);
    const lines = above ? floors.filter(f => f.name === above.floor.name).map(f => f.y) : [];
    let floor;
    if (below && above && below.floor === above.floor && above.label !== top) {
      floor = (below.main ? above : below).label;            // 梁の付くコアと、離れたコアの間
    } else if (below) {
      floor = below.floor.name;
    } else if (above && p.bottom !== '板' && lines.length && p.y1 > Math.max(...lines)) {
      floor = above.floor.name;                              // 上のコアと同じ階の線より上から始まる
    } else if (above) {
      floor = floorBelow(above.floor.name);
      const index = floors.findIndex(f => f.name === above.floor.name);      // 同じ階の文字が2つある図面がある
      const written = index > 0 ? floors[index - 1].name : '';
      if (written && written !== floor) floor = written;     // 図面に書かれた階を優先
      if (!written && floor) p.notes.push(`図面に${floor}Lの文字なし`);
      // 柱脚の板の上。シャフトが上のコアの階の線をまたぎ、半分より多くがその線より上にあれば、その階
      // (K3Ab-1C-29 の 1Fｼｬﾌﾄ 2893 は 1FL の 370 下から。ユーザー決定 2026-12-19)。0節の柱(0C)は階の線をまたがないので 1F下
      if (!floor && p.bottom === '板') floor = lines.some(y => y > p.y1 && p.y2 - y > (p.y2 - p.y1) / 2) ? above.floor.name : `${above.floor.name}下`;
      if (!floor) warn(`${above.floor.name}の1つ下の階が決まりません`);
    } else {
      const inside = floors.filter(f => f.y >= p.y1 && f.y <= p.y2);
      const under = floors.filter(f => f.y < p.y1).pop();
      if (inside.length === 1) floor = inside[0].name;       // コアの無い柱は、通っている階
      // 階の線が通らないものは、すぐ下の階(K3Ab-2C-09 の B.BOX の下の 2Fｼｬﾌﾄ 3900、ユーザー決定 2026-12-19)
      else if (!inside.length && under) floor = under.name;
      else warn('コアの無い柱の階が決まりません');
    }
    // 下にコアの無いシャフトは、長さの半分より多くがある階(その FL から上の FL まで)の名前
    // (K4A-2C-07 の 3FL より下の 3408・764、K3Ab-2C-01 の 6050 は 2F。ユーザー決定 2026-12-19)
    if (!below && floor && !/[上下]$/.test(floor)) {
      const span = f => { const next = floors.find(g => g.y > f.y + 1); return Math.min(p.y2, next ? next.y : Infinity) - Math.max(p.y1, f.y); };
      const most = floors.find(f => span(f) > (p.y2 - p.y1) / 2);
      // 下の階へ直すときだけ。コアのすぐ下のシャフト(K4A-2C-15 の 925 は 3F のコアの下で 2F)はそのまま
      const order = name => floors.findIndex(f => f.name === name);
      if (most && order(most.name) >= 0 && order(floor) >= 0 && order(most.name) < order(floor)) floor = most.name;
    }
    if (floor) {
      p.floor = floor;
      p.name = `${floor}ｼｬﾌﾄ`;
    }
  });

  // 同じ名前のシャフトは、板をはさんで続いても、コアをはさんでも、まとめて下から番号を付ける(K5-2C-01 の 3F上ｼｬﾌﾄ1〜3)
  const shaftNames = new Set(pieces.filter(p => p.kind === 'シャフト' && p.name).map(p => p.name));
  for (const name of shaftNames) {
    const twins = pieces.filter(q => q.kind === 'シャフト' && q.name === name);
    if (twins.length > 1) twins.forEach((q, n) => { q.name += n + 1; });
  }
}
