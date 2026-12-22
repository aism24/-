// 画面の動き。図面を選ぶのは files.js、抽出は worker.js(extract.js)、並びは list.js、Excelは excel.js。

import { scanFolder, olderCopies } from './files.js';
import { buildList } from './list.js';
import { buildWorkbook, toRows } from './excel.js';

// GAS(gas/Code.gs)をデプロイしたウェブアプリのURL
const GAS_URL = 'https://script.google.com/macros/s/AKfycbxbsRpxO8f40PPknxoNolOvcWVG7spZypO335a3m8opBz8Zaz8p76mMVnHPIIkZ3a0CSA/exec';
const EXCELJS_URL = 'https://cdnjs.cloudflare.com/ajax/libs/exceljs/4.4.0/exceljs.min.js';
const ORDER = ['本社', '夢前', '鳥取'];      // サーバーのボタンの並び
const LS_KEY = 'column-kirihiraki:last';
const LS_SETTINGS = 'column-kirihiraki:settings';

const state = {
  factory: '', koji: null, kojiList: [], servers: [],
  server: null, root: null,      // 選んだサーバーと、その「①進行中工事」
  entries: new Map(),            // 図面の道 → { segs, row(表の行のフォルダ), name, modified, skip, error, result }
};

// ---- 共通 ----------------------------------------------------------------------
const $ = id => document.getElementById(id);
const esc = s => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
let toastTimer;
function toast(message, error) {
  $('toast').textContent = message;
  $('toast').className = error ? 'show error' : 'show';
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { $('toast').className = ''; }, 4000);
}
function busy(message, ratio) {
  $('status-text').textContent = message;
  $('status-progress').hidden = ratio === undefined;
  if (ratio !== undefined) $('status-bar').style.width = $('status-pct').textContent = `${Math.round(ratio * 100)}%`;
  $('status-overlay').classList.add('open');
}
const idle = () => $('status-overlay').classList.remove('open');
// お知らせと確認。cancel を渡すと2つのボタンになり、ok を押したときだけ true
function ask(title, body, ok = 'OK', cancel = '') {
  return new Promise(resolve => {
    $('notice-title').textContent = title;
    $('notice-body').textContent = body;
    $('notice-ok').textContent = ok;
    $('notice-cancel').textContent = cancel;
    $('notice-cancel').style.display = cancel ? '' : 'none';
    $('notice-modal').classList.add('open');
    const done = v => { $('notice-modal').classList.remove('open'); resolve(v); };
    $('notice-ok').onclick = () => done(true);
    $('notice-cancel').onclick = () => done(false);
    $('notice-ok').focus();
  });
}

// ---- 起動画面(工場・工事) --------------------------------------------------------
const updateStart = () => { $('start-btn').disabled = !(state.factory && $('koji-select').value); };
const factoryButtons = [...document.querySelectorAll('.factory-btn')];
function chooseFactory(name) {
  state.factory = name;
  factoryButtons.forEach(b => b.classList.toggle('selected', b.dataset.factory === name));
  $('factory-btns').classList.add('has-selection');
  updateStart();
}
factoryButtons.forEach(b => b.addEventListener('click', () => chooseFactory(b.dataset.factory)));
$('koji-select').addEventListener('change', updateStart);

async function fetchSettings() {
  const res = await fetch(`${GAS_URL}?action=settings`);
  if (!res.ok) throw new Error(`通信エラー ${res.status}`);
  const s = await res.json();
  if (s.status === 'error') throw new Error(s.message);
  return { koji: s.koji, servers: s.servers };
}
function applySettings({ koji, servers }) {
  const last = JSON.parse(localStorage.getItem(LS_KEY) ?? '{}');
  const chosen = $('koji-select').value || last.koji;
  state.kojiList = koji;
  // 選び終わったサーバーがあるときは、同じ名前のものを使い続ける
  state.servers = servers.map(s => (s.name === state.server?.name ? state.server : s))
    .sort((a, b) => ORDER.indexOf(a.name) - ORDER.indexOf(b.name));
  $('koji-select').innerHTML = '<option value="" disabled selected>選択してください</option>'
    + koji.map(k => `<option value="${esc(k.no)}">${esc(k.no)}　${esc(k.name)}</option>`).join('');
  if (koji.some(k => k.no === chosen)) $('koji-select').value = chosen;
  if (!state.factory && last.factory) chooseFactory(last.factory);
  updateStart();
  renderServers();
}
// GASの返事は数秒かかるので、前回の一覧があれば先に出し、届いたら置き換える
async function loadSettings() {
  const saved = localStorage.getItem(LS_SETTINGS);
  if (saved) applySettings(JSON.parse(saved));
  try {
    const settings = await fetchSettings();
    const text = JSON.stringify(settings);
    if (text !== saved) applySettings(settings);
    localStorage.setItem(LS_SETTINGS, text);
  } catch (e) {
    if (saved) return;
    $('koji-select').innerHTML = '<option value="" disabled selected>工事リストを読めませんでした</option>';
    $('koji-msg').textContent = e.message;
  }
}
// 使った記録。画面には何も出さない(失敗しても作業は続けられる)
function record(action, more) {
  fetch(GAS_URL, { method: 'POST', body: JSON.stringify({ action, name: state.koji.name, factory: state.factory, ...more }) }).catch(() => {});
}
$('start-btn').addEventListener('click', async () => {
  const koji = state.kojiList.find(k => k.no === $('koji-select').value);
  if (state.koji && state.koji.no !== koji.no && state.entries.size) {
    if (!await ask('工事を変えます', `${state.koji.no} ${state.koji.name} で取り込んだ図面を、表から全部外します。`, '変える', 'やめる')) return;
    state.entries.clear();
  }
  state.koji = koji;
  localStorage.setItem(LS_KEY, JSON.stringify({ koji: koji.no, factory: state.factory }));
  $('koji-label').textContent = `${state.factory}工場 / ${koji.no} ${koji.name}`;
  $('start-modal').classList.add('hidden');
  document.body.classList.add('app-started');
  record('start');
  render();
});
$('btn-change').addEventListener('click', () => $('start-modal').classList.remove('hidden'));
$('start-cancel-btn').addEventListener('click', () => {
  $('koji-select').value = state.koji.no;
  $('start-modal').classList.add('hidden');
});

// ---- サーバーの「①進行中工事」(最初の1回だけ選んで、ブラウザに覚える) ----------------
const db = new Promise((resolve, reject) => {
  const r = indexedDB.open('column-kirihiraki', 1);
  r.onupgradeneeded = () => r.result.createObjectStore('kv');
  r.onsuccess = () => resolve(r.result);
  r.onerror = () => reject(r.error);
});
async function store(mode, run) {
  const os = (await db).transaction('kv', mode).objectStore('kv');
  return new Promise((resolve, reject) => {
    const q = run(os);
    q.onsuccess = () => resolve(q.result);
    q.onerror = () => reject(q.error);
  });
}
const recall = key => store('readonly', s => s.get(key));
const remember = (key, value) => store('readwrite', s => s.put(value, key));

// サーバーにつながらないとフォルダの確認が返らないことがあるので、10秒で待つのをやめる
const WAIT = 10000;
const within = p => Promise.race([p, new Promise((_, no) => setTimeout(() => no(new Error('timeout')), WAIT))]);

// 「①進行中工事」の直下にある目印ファイル「_○○サーバー…」で、どのサーバーかを確かめる
async function readMarks(dir) {
  const marks = [];
  for await (const e of dir.values()) {
    const m = e.kind === 'file' && e.name.normalize('NFKC').match(/^_(.+?)サーバー/);
    if (m) marks.push(m[1]);
  }
  return marks;
}

async function getRoot(server, forcePick) {
  const key = `root:${server.name}`;
  const saved = forcePick ? null : await recall(key);
  if (saved) {
    try {
      const allowed = await within(saved.queryPermission({ mode: 'read' })) === 'granted'
        || await saved.requestPermission({ mode: 'read' }) === 'granted';
      if (!allowed) return null;
      if ((await within(readMarks(saved))).includes(server.name)) return saved;
    } catch { /* 下で選び直してもらう */ }
  }
  await ask(`${server.name}サーバーの「①進行中工事」を選びます`,
    `${saved ? '覚えていたフォルダを確かめられませんでした。\n' : ''}次の画面で、${server.name}サーバーの「①進行中工事」フォルダを選んでください（通常は最初の1回だけです）。\n${server.path}`);
  for (;;) {
    const dir = await pickDirectory({ id: `root${ORDER.indexOf(server.name)}` });
    if (!dir) return null;
    let marks = [];
    try { marks = await within(readMarks(dir)); } catch { /* 目印なしと同じ */ }
    if (marks.includes(server.name)) {
      await remember(key, dir);
      return dir;
    }
    if (!await ask('サーバーを確かめられません',
      `選んだ「${dir.name}」には、${server.name}サーバーの目印ファイル（「_${server.name}サーバー」で始まるファイル）がありません。「①進行中工事」フォルダを選び直してください。`, '選び直す', 'やめる')) return null;
  }
}
async function pickDirectory(options) {
  if (!window.showDirectoryPicker) {
    await ask('このブラウザでは使えません', 'フォルダを選べるのは、ChromeかEdgeだけです。');
    return null;
  }
  try { return await window.showDirectoryPicker({ mode: 'read', ...options }); }
  catch (e) {
    if (e.name !== 'AbortError') toast(`フォルダを選ぶ画面を開けませんでした: ${e.message}`, true);
    return null;
  }
}

async function selectServer(server, forcePick) {
  const root = await getRoot(server, forcePick);
  if (root) Object.assign(state, { server, root });
  render();
}
$('repick-root').addEventListener('click', () => selectServer(state.server, true));

function renderServers() {
  $('server-btns').replaceChildren(...state.servers.map(server => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'big-btn server' + (state.server === server ? ' selected' : '');
    b.textContent = `① ${server.name}サーバー`;
    b.disabled = !!state.server && state.server !== server;
    b.addEventListener('click', async () => {
      if (state.server) return;
      b.disabled = true;
      b.textContent = `${server.name}サーバーを確認中…`;
      await selectServer(server);
    });
    return b;
  }));
  $('repick-root').style.display = state.server ? '' : 'none';
  $('btn-folder').disabled = !state.server;
}

// ---- 図面の取り込み ---------------------------------------------------------------
// 抽出は重いので、いくつかの Worker に分けて同時に進める
const workers = [];
const jobs = new Map();
let nextJob = 0;
function extract(buffer, name) {
  if (!workers.length) {
    const count = Math.max(1, Math.min(4, (navigator.hardwareConcurrency || 2) - 1));
    for (let i = 0; i < count; i++) {
      const w = new Worker('worker.js', { type: 'module' });
      w.onmessage = ({ data }) => {
        const job = jobs.get(data.id);
        jobs.delete(data.id);
        if (data.error) job.reject(new Error(data.error)); else job.resolve(data.result);
      };
      w.onerror = () => { for (const [id, j] of jobs) { jobs.delete(id); j.reject(new Error('抽出の部品を動かせません')); } };
      workers.push(w);
    }
  }
  return new Promise((resolve, reject) => {
    const id = nextJob++;
    jobs.set(id, { resolve, reject });
    workers[id % workers.length].postMessage({ id, buffer, name }, [buffer]);
  });
}
async function eachOf(items, atOnce, run) {
  let next = 0;
  await Promise.all(Array.from({ length: atOnce }, async () => { while (next < items.length) await run(items[next++]); }));
}

async function importFolder() {
  const picked = await pickDirectory({ id: 'columns', startIn: state.root });
  if (!picked) return;
  const rel = await state.root.resolve(picked);
  if (!rel) {
    await ask('「①進行中工事」の外のフォルダです', `「${picked.name}」は、${state.server.name}サーバーの「①進行中工事」の中にありません。図番のリンクを付けられないため、取り込めません。`);
    return;
  }
  if (!rel.length) {
    await ask('フォルダの選び直し', '「①進行中工事」の全体は取り込めません。工事の柱詳細図フォルダを選んでください。');
    return;
  }
  if (!rel[0].normalize('NFKC').startsWith(state.koji.no)
    && !await ask('工事が違うかもしれません', `選んだ工事は「${state.koji.no} ${state.koji.name}」ですが、フォルダは「${rel[0]}」の中にあります。取り込みますか？`, '取り込む', 'やめる')) return;

  try {
    busy('TDFを探しています…');
    const found = await scanFolder(picked, rel);
    if (!found.length) {
      idle();
      await ask('TDFがありません', `「${picked.name}」と、その下のフォルダにTDFがありませんでした。`);
      return;
    }
    const reading = found.filter(f => !f.skip);
    let done = 0;
    busy('図面を読んでいます…', 0);
    await eachOf(reading, 8, async f => {
      try {
        const file = await f.handle.getFile();
        f.modified = file.lastModified;
        f.result = await extract(await file.arrayBuffer(), f.name);
      } catch (e) { f.error = e.message; }
      busy(`図面を読んでいます…（${++done}／${reading.length}枚）`, done / reading.length);
    });
    // 同じフォルダを選び直したときは、前の分を今の中身に置き換える
    const inside = segs => rel.every((s, i) => segs[i] === s);
    for (const [key, e] of state.entries) if (inside(e.segs)) state.entries.delete(key);
    for (const { segs, row, name, modified = 0, skip, error, result } of found) {
      state.entries.set([state.server.path, ...segs, name].join('\\'), { segs, row, name, modified, skip, error, result });
    }
  } catch (e) {
    toast(`フォルダを読めませんでした: ${e.message}`, true);
  } finally { idle(); }
  render();
}
$('btn-folder').addEventListener('click', importFolder);

// 取り込んだ図面を、使うものと使わないもの(理由つき)に分けて、一覧にする
function summarize() {
  const entries = [...state.entries].map(([path, e]) => ({ path, ...e }))
    .sort((a, b) => a.segs.join('\\').localeCompare(b.segs.join('\\')) || a.name.localeCompare(b.name));
  const older = olderCopies(entries.filter(e => e.result?.rows.length));
  const checks = [];
  const used = [];
  for (const e of entries) {
    e.reason = e.skip || (e.error ? '読めなかった図面' : e.result.skipped ? 'コラムの無い図面' : older.has(e) ? '同じ図面の古い方' : '');
    if (e.error) checks.push({ entry: e, name: e.name, text: `読めませんでした（${e.error}）` });
    if (e.reason) continue;
    if (!e.result.rows.length) e.reason = 'コラムを読めなかった図面';
    else used.push(e);
    const warnings = e.result.warnings.length || e.result.rows.length ? e.result.warnings : ['コラムを読めませんでした'];
    warnings.forEach(text => checks.push({ entry: e, name: e.result.drawingNo || e.name, text }));
  }
  // 並びに使うのはファイル名でなく場所。違うフォルダの同じ名前の図面を取り違えないため
  const list = buildList(used.map(e => ({ ...e.result, fileName: e.path })));
  new Set(list.warnings).forEach(text => checks.push({ name: '', text }));
  const products = new Map();
  for (const e of used) for (const r of e.result.rows) {
    if (!r.product) continue;
    if (!products.has(r.product)) products.set(r.product, new Set());
    products.get(r.product).add(r.drawingNo);
  }
  for (const [product, drawings] of products) {
    if (drawings.size > 1) checks.push({ name: '', text: `製品名 ${product} が、違う図面にあります: ${[...drawings].join('、')}` });
  }
  return { entries, used, list, checks };
}

// ---- 表 -------------------------------------------------------------------------
// 図番のクリックで実寸法師を開く(jissun:// は各PCの設定で動く)
const jissunUrl = path => 'jissun://' + path.replace(/^\\+/, '').split('\\').map(encodeURIComponent).join('/');

function folderTable(entries) {
  const folders = Map.groupBy(entries, e => e.row.join('\\'));
  // どのフォルダにも共通する上の階層は、表の上に1回だけ出す
  const [first, ...others] = [...folders.values()].map(f => f[0].row);
  let common = 0;
  while (common < first.length - 1 && others.every(s => s[common] === first[common] && common < s.length - 1)) common++;
  const rows = [...folders].sort(([a], [b]) => a.localeCompare(b, 'ja', { numeric: true })).map(([dir, files]) => {
    const unused = Map.groupBy(files.filter(f => f.reason), f => f.reason);
    const notes = [...unused].map(([reason, fs]) =>
      `<details><summary>${esc(reason)}　${fs.length}枚</summary><div>${fs.map(f => esc([...f.segs.slice(f.row.length), f.name].join(' ＞ '))).sort().join('<br>')}</div></details>`).join('');
    return `<tr><td class="act"><input type="checkbox" class="pick" value="${esc(dir)}" aria-label="このフォルダを選ぶ"></td>
      <td class="path">${esc(files[0].row.slice(common).join(' ＞ '))}</td><td class="num">${files.filter(f => !f.reason).length}枚</td>
      <td>${notes}</td><td class="act"><button type="button" class="rm-btn" data-dir="${esc(dir)}">外す</button></td></tr>`;
  });
  return `<div class="card"><div class="list-bar"><h2>取り込んだフォルダ</h2><button type="button" class="rm-btn" id="rm-picked" disabled>選んだフォルダをまとめて外す</button></div>
    ${common ? `<p class="lead">場所：${esc(first.slice(0, common).join(' ＞ '))}</p>` : ''}
    <table><thead><tr><th class="act"><input type="checkbox" id="pick-all" aria-label="全部のフォルダを選ぶ"></th><th>フォルダ名</th><th class="num">取り込んだTDF</th><th>備考（取り込まなかったTDF）</th><th></th></tr></thead>
    <tbody>${rows.join('')}</tbody></table></div>`;
}
function sizeTable(used, list) {
  const line = (material, size, rows, cls = '') => {
    const core = rows.filter(r => r.part === 'ｺｱ').length;
    return `<tr class="${cls}"><td>${esc(material)}</td><td>${esc(size)}</td><td class="num">${core}</td><td class="num">${rows.length - core}</td><td class="num">${rows.length}</td></tr>`;
  };
  const blocks = list.sheets.flatMap(s => s.blocks.map(b => ({ size: s.size, ...b })));
  return `<div class="card"><h2>読み取ったコラム（図面 ${used.length}枚）</h2>
    <table><thead><tr><th>材質</th><th>サイズ</th><th class="num">コア</th><th class="num">シャフト</th><th class="num">合計（本）</th></tr></thead>
    <tbody>${blocks.map(b => line(b.material, b.size, b.rows)).join('')}${line('合計', '', blocks.flatMap(b => b.rows), 'total')}</tbody></table></div>`;
}
function checkTable(checks) {
  if (!checks.length) return '';
  const name = c => (c.entry ? `<a href="${esc(jissunUrl(c.entry.path))}">${esc(c.name)}</a>` : '');
  return `<div class="card check"><h2>確認が必要なこと（${checks.length}件）</h2><p class="lead">図面から決まりどおりに読めなかった所です。Excelの内容を図面で確かめてください。</p>
    <div class="scroll"><table><thead><tr><th>図番</th><th>内容</th></tr></thead>
    <tbody>${checks.map(c => `<tr><td>${name(c)}</td><td>${esc(c.text)}</td></tr>`).join('')}</tbody></table></div></div>`;
}

let current = null;       // いま画面に出ている結果。Excelはこれから作る
function render() {
  renderServers();
  $('btn-reset').disabled = !state.server && !state.entries.size;
  if (!state.entries.size) {
    current = null;
    $('btn-excel').disabled = true;
    $('result').innerHTML = `<div class="empty-msg">${state.server ? '②で柱詳細図フォルダを選んでください。<br>下の階層のTDFも全部読みます。' : '①でサーバーを選んでください。'}</div>`;
    return;
  }
  current = summarize();
  $('btn-excel').disabled = !current.used.length;
  $('result').innerHTML = folderTable(current.entries) + (current.used.length ? sizeTable(current.used, current.list) : '') + checkTable(current.checks);
}

function removeFolders(dirs) {
  for (const [key, e] of state.entries) if (dirs.includes(e.row.join('\\'))) state.entries.delete(key);
  render();
}
const picks = () => [...document.querySelectorAll('.pick')];
$('result').addEventListener('click', async e => {
  if (e.target.dataset.dir) removeFolders([e.target.dataset.dir]);
  if (e.target.id === 'rm-picked') {
    const dirs = picks().filter(c => c.checked).map(c => c.value);
    if (await ask('まとめて外します', `選んだ${dirs.length}個のフォルダを、表から外します。サーバーの図面は消えません。`, '外す', 'やめる')) removeFolders(dirs);
  }
});
$('result').addEventListener('change', e => {
  if (e.target.id === 'pick-all') picks().forEach(c => { c.checked = e.target.checked; });
  const all = picks(), on = all.filter(c => c.checked).length;
  $('pick-all').checked = on === all.length;
  $('rm-picked').disabled = !on;
});
$('btn-reset').addEventListener('click', async () => {
  if (state.entries.size && !await ask('リセットします', '取り込んだ図面を表から全部外し、サーバーの選択も戻します。サーバーの図面は消えません。', 'リセット', 'やめる')) return;
  state.entries.clear();
  state.server = state.root = null;
  render();
});

// ---- Excel ----------------------------------------------------------------------
let exceljs;
const loadExcelJS = () => (exceljs ??= new Promise((resolve, reject) => {
  const s = document.createElement('script');
  s.src = EXCELJS_URL;
  s.onload = () => resolve(window.ExcelJS);
  s.onerror = () => { exceljs = null; reject(new Error('Excelを作る部品を読み込めませんでした')); };
  document.head.append(s);
}));
// 「#」はそのままだとリンクの途中の区切りになる
const excelLink = path => 'file:///' + path.replace(/#/g, '%23');

$('btn-excel').addEventListener('click', async () => {
  const { no, name } = state.koji;
  busy('Excelを作っています…');
  try {
    const wb = await buildWorkbook(await loadExcelJS(), current.list, { name: `${no} ${name}`, linkOf: r => excelLink(r.fileName) });
    const buffer = await wb.xlsx.writeBuffer();
    const now = new Date(Date.now() - new Date().getTimezoneOffset() * 60000).toISOString();
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([buffer], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }));
    a.download = `${no}_${name}_コラム切開明細_${now.slice(0, 10).replace(/-/g, '')}_${now.slice(11, 16).replace(':', '')}.xlsx`.replace(/[\\/:*?"<>|]/g, '');
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 10000);
    record('download', { rows: toRows(current.list) });
  } catch (e) {
    toast(`Excelを作れませんでした: ${e.message}`, true);
    return;
  } finally { idle(); }
  await ask('Excelをダウンロードしました', '図番をクリックすると、実寸法師で図面が開きます。\n注意１　原本を開くので注意してください。\n注意２　図面の差し替えや移動があると、リンクが切れます。', '閉じる');
});

loadSettings();
render();
