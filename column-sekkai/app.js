// 画面の動き。図面を選ぶのは files.js、抽出は worker.js(extract.js)、並びは list.js、Excelは excel.js。
// チェックは、注文書を読むのが order.js、図面と比べるのが check.js。

import { scanFolder, olderCopies, looksLikeOrders, findOrders } from './files.js';
import { buildList } from './list.js';
import { buildWorkbook, buildCheckWorkbook, toRows } from './excel.js';
import { readOrder } from './order.js';
import { compareOrder, checkRows } from './check.js';

// GAS(gas/Code.gs)をデプロイしたウェブアプリのURL
const GAS_URL = 'https://script.google.com/macros/s/AKfycbxbsRpxO8f40PPknxoNolOvcWVG7spZypO335a3m8opBz8Zaz8p76mMVnHPIIkZ3a0CSA/exec';
const EXCELJS_URL = 'https://cdnjs.cloudflare.com/ajax/libs/exceljs/4.4.0/exceljs.min.js';
const ORDER = ['本社', '夢前', '鳥取'];      // サーバーのボタンの並び
const LS_KEY = 'column-kirihiraki:last';
const LS_SETTINGS = 'column-kirihiraki:settings';

const state = {
  factory: '', koji: null, kojiList: [], servers: [],
  server: null, root: null,      // 選んだサーバーと、その「①進行中工事」
  orders: null,                  // 注文書 { from, files:[{ name, modified, sheets, use(比べるシートの番号。-1は使わない) }], message }
  checking: false,               // チェックの結果を出しているか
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
  if (state.koji?.no !== koji.no) Object.assign(state, { orders: null, checking: false });
  state.koji = koji;
  localStorage.setItem(LS_KEY, JSON.stringify({ koji: koji.no, factory: state.factory }));
  $('koji-label').textContent = `${state.factory}工場 / ${koji.no} ${koji.name}`;
  $('start-modal').classList.add('hidden');
  document.body.classList.add('app-started');
  record('start');
  render();
  if (!state.orders) loadOrders();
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
async function extract(buffer, name) {
  const core = await readCore(buffer.slice(0), name);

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
    workers[id % workers.length].postMessage({ id, buffer, name, core }, [buffer]);
  });
}

// 図番と製品名は、共通の抽出(py/ = tdf-core/ の写し)で読む。動かせないときは null を返し、画面の「確認が必要なこと」で知らせる
const PYODIDE_URL = 'https://cdn.jsdelivr.net/pyodide/v0.26.4/full/';
const PY_FILES = ['tdf_binary.py', 'tdf_master_extractor.py', 'tdf_master_extractor_multi.py', 'tdf_app.py', 'tdf_column.py'];
const PY_VER = '6d9a9575f6';   // tdf-core の中身から決まる版。sync.js が書く
const coreJobs = new Map();
let corePromise = null, coreFailed = false, nextCore = 0;
function loadCore() {
  corePromise ??= new Promise((resolve, reject) => {
    const w = new Worker(`py-worker.js?v=${PY_VER}`);
    const stop = message => {
      w.terminate();
      coreFailed = true;             // 次に取り込むときに、もう一度読み込む
      coreJobs.forEach(j => j.reject(new Error(message)));
      coreJobs.clear();
      reject(new Error(message));
    };
    w.onmessage = ({ data }) => {
      if (data.type === 'ready') resolve(w);
      else if (data.type === 'failed') stop(data.message);
      else {
        const job = coreJobs.get(data.id);
        coreJobs.delete(data.id);
        if (data.type === 'error') job.reject(new Error(data.message)); else job.resolve(data.rows);
      }
    };
    w.onerror = () => stop('共通の抽出の部品を動かせません');
    w.postMessage({ type: 'init', url: PYODIDE_URL, files: PY_FILES, ver: PY_VER });
  });
  return corePromise;
}
async function readCore(buffer, name) {
  try {
    const w = await loadCore();
    return await new Promise((resolve, reject) => {
      const id = nextCore++;
      coreJobs.set(id, { resolve, reject });
      w.postMessage({ type: 'run', id, buffer, name }, [buffer]);
    });
  } catch { return null; }
}
loadCore().catch(() => {});          // 部品(約5MB)は、画面を開いたときから裏で読んでおく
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
    if (coreFailed) { corePromise = null; coreFailed = false; }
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
  const failed = used.filter(e => e.result.coreFailed).length;
  if (failed) checks.unshift({ name: '', text: `図番と製品名の共通の抽出を動かせず、${failed}枚は以前の読み方で読みました。通信を確かめて、フォルダを選び直してください` });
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
  $('btn-check').disabled = true;
  renderOrders();
  if (!state.entries.size) {
    current = null;
    $('check').innerHTML = '';
    $('btn-excel').disabled = true;
    $('result').innerHTML = `<div class="empty-msg">${state.server ? '②で柱詳細図フォルダを選んでください。<br>下の階層のTDFも全部読みます。' : '①でサーバーを選んでください。'}</div>`;
    return;
  }
  current = summarize();
  $('btn-excel').disabled = !current.used.length;
  $('result').innerHTML = folderTable(current.entries) + (current.used.length ? sizeTable(current.used, current.list) : '') + checkTable(current.checks);
  $('btn-check').disabled = !current.used.length || !orderRows().length;
  renderCheck();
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
  state.checking = false;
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

async function save(wb, kind) {
  const buffer = await wb.xlsx.writeBuffer();
  const now = new Date(Date.now() - new Date().getTimezoneOffset() * 60000).toISOString();
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([buffer], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }));
  a.download = `${state.koji.no}_${state.koji.name}_${kind}_${now.slice(0, 10).replace(/-/g, '')}_${now.slice(11, 16).replace(':', '')}.xlsx`.replace(/[\\/:*?"<>|]/g, '');
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 10000);
}

$('btn-excel').addEventListener('click', async () => {
  const { no, name } = state.koji;
  busy('Excelを作っています…');
  try {
    const wb = await buildWorkbook(await loadExcelJS(), current.list, { name: `${no} ${name}`, linkOf: r => excelLink(r.fileName) });
    await save(wb, 'コラム切開明細');
    record('download', { rows: toRows(current.list) });
  } catch (e) {
    toast(`Excelを作れませんでした: ${e.message}`, true);
    return;
  } finally { idle(); }
  await ask('Excelをダウンロードしました', '図番をクリックすると、実寸法師で図面が開きます。\n注意１　原本を開くので注意してください。\n注意２　図面の差し替えや移動があると、リンクが切れます。', '閉じる');
});

// ---- 注文書(切開明細のExcel) ------------------------------------------------------
// 「注文番号」フォルダは最初の1回だけ選び、ブラウザが覚える。読んだものはドライブにも写し、
// フォルダを読めないとき(社外など)は、その写しを使う
const ORDERS_KEY = 'orders';
const LS_SENT = 'column-kirihiraki:sent';

async function getOrdersRoot(forcePick) {
  const saved = forcePick ? null : await recall(ORDERS_KEY);
  if (saved) {
    try {
      if (await within(saved.queryPermission({ mode: 'read' })) === 'granted' || await saved.requestPermission({ mode: 'read' }) === 'granted') return saved;
    } catch { /* つながらない。写しを使う */ }
    return null;
  }
  if (!await ask('「注文番号」フォルダを選びます', '次の画面で、注文書のある「注文番号」フォルダを選んでください（通常は最初の1回だけです）。\n選ばないときは、ドライブにある写しを使います。', '選ぶ', '写しを使う')) return null;
  for (;;) {
    const dir = await pickDirectory({ id: 'orders' });
    if (!dir) return null;
    if (await looksLikeOrders(dir)) {
      await remember(ORDERS_KEY, dir);
      return dir;
    }
    if (!await ask('「注文番号」フォルダではないようです', `選んだ「${dir.name}」の中に、工事番号で始まるフォルダがありません。`, '選び直す', 'やめる')) return null;
  }
}
const toBase64 = buffer => new Promise((resolve, reject) => {
  const r = new FileReader();
  r.onload = () => resolve(r.result.slice(r.result.indexOf(',') + 1));
  r.onerror = () => reject(r.error);
  r.readAsDataURL(new Blob([buffer]));
});
const fromBase64 = text => Uint8Array.from(atob(text), c => c.charCodeAt(0)).buffer;

// 前に写したものと同じなら送らない。写せなくてもチェックは続けられる
async function copyToDrive(no, files) {
  const sent = JSON.parse(localStorage.getItem(LS_SENT) ?? '{}');
  const mark = JSON.stringify(files.map(f => [f.name, f.modified]));
  if (sent[no] === mark) return;
  const body = { action: 'saveOrders', koji: no, files: await Promise.all(files.map(async f => ({ name: f.name, modified: f.modified, data: await toBase64(f.buffer) }))) };
  const answer = await (await fetch(GAS_URL, { method: 'POST', body: JSON.stringify(body) })).json();
  if (answer.status === 'error') throw new Error(answer.message);
  localStorage.setItem(LS_SENT, JSON.stringify({ ...sent, [no]: mark }));
}
async function readFromServer(no, forcePick) {
  const root = await getOrdersRoot(forcePick);
  if (!root) return [];
  busy('注文書を読んでいます…');
  const handles = await within(findOrders(root, no));
  return Promise.all(handles.map(async h => {
    const file = await h.getFile();
    return { name: h.name, modified: file.lastModified, buffer: await file.arrayBuffer() };
  }));
}
async function readFromDrive(no) {
  busy('ドライブの写しを読んでいます…');
  const answer = await (await fetch(`${GAS_URL}?action=orders&koji=${encodeURIComponent(no)}`)).json();
  if (answer.status === 'error') throw new Error(answer.message);
  return answer.files.map(f => ({ name: f.name, modified: f.modified, buffer: fromBase64(f.data) }));
}

async function loadOrders(forcePick) {
  const { no } = state.koji;
  const orders = { from: 'サーバー', files: [], message: '' };
  try {
    let files = [];
    try { files = await readFromServer(no, forcePick); }
    catch (e) { orders.message = `「注文番号」フォルダを読めませんでした（${e.message === 'timeout' ? 'つながりません' : e.message}）。`; }
    if (files.length) copyToDrive(no, files).catch(e => toast(`注文書をドライブに写せませんでした: ${e.message}`, true));
    else {
      orders.from = 'ドライブの写し';
      files = await readFromDrive(no);
    }
    if (files.length) {
      busy('注文書を読んでいます…');
      const ExcelJS = await loadExcelJS();
      for (const { name, modified, buffer } of files.sort((a, b) => a.name.localeCompare(b.name, 'ja', { numeric: true }))) {
        try {
          const sheets = await readOrder(ExcelJS, buffer);
          orders.files.push({ name, modified, sheets, use: sheets.length ? 0 : -1 });
        } catch (e) { orders.files.push({ name, modified, sheets: [], use: -1, error: e.message }); }
      }
    }
  } catch (e) { orders.message += `注文書を読めませんでした（${e.message}）。`; }
  finally { idle(); }
  if (state.koji.no !== no) return;                 // 読んでいる間に工事を変えた
  state.orders = orders;
  render();
}

// 比べる行。注文書が2つ以上あれば、行にファイル名を付けて全部まとめる
function orderRows() {
  const files = (state.orders?.files ?? []).filter(f => f.use >= 0);
  return files.flatMap(f => f.sheets[f.use].rows.map(r => ({ ...r, file: files.length > 1 ? f.name : '' })));
}

function renderOrders() {
  if (!state.koji || !state.orders) { $('orders').innerHTML = ''; return; }
  const { from, files, message } = state.orders;
  const time = ms => (ms ? new Date(ms).toLocaleString('ja-JP', { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }) : '');
  const choice = (f, i) => (f.error ? `読めませんでした（${esc(f.error)}）` : !f.sheets.length ? '明細のシートがありません'
    : `<select data-order="${i}" aria-label="比べるシート">${f.sheets.map((s, k) => `<option value="${k}"${k === f.use ? ' selected' : ''}>${esc(s.name)}（${s.rows.length}行）</option>`).join('')}<option value="-1"${f.use < 0 ? ' selected' : ''}>比べない</option></select>`);
  const unnamed = f => (f.use >= 0 && f.sheets[f.use].unnamed ? `製品名の無い${f.sheets[f.use].unnamed}行は比べません` : '');
  $('orders').innerHTML = `<div class="card"><div class="list-bar"><h2>比べる注文書${files.length ? `（${esc(from)}）` : ''}</h2>
    <button type="button" class="header-btn" id="orders-reload">最新に更新</button><button type="button" class="header-btn" id="orders-repick">「注文番号」フォルダを選び直す</button></div>
    ${message ? `<p class="lead">${esc(message)}</p>` : ''}
    ${files.length ? `<table><thead><tr><th>ファイル名</th><th>更新日時</th><th>比べるシート</th><th>備考</th></tr></thead>
      <tbody>${files.map((f, i) => `<tr><td class="path">${esc(f.name)}</td><td>${time(f.modified)}</td><td>${choice(f, i)}</td><td>${unnamed(f)}</td></tr>`).join('')}</tbody></table>`
    : '<p>この工事の注文書が、サーバーにもドライブにも見つかりません。</p>'}</div>`;
}
$('orders').addEventListener('click', e => {
  if (e.target.id === 'orders-reload') loadOrders();
  if (e.target.id === 'orders-repick') loadOrders(true);
});
$('orders').addEventListener('change', e => {
  state.orders.files[e.target.dataset.order].use = Number(e.target.value);
  render();
});

// ---- チェック ---------------------------------------------------------------------
let checked = null;
function renderCheck() {
  const orders = orderRows();
  if (!state.checking || !current?.used.length || !orders.length) { checked = null; $('check').innerHTML = ''; return; }
  checked = checkRows(compareOrder(current.list.sheets.flatMap(s => s.blocks.flatMap(b => b.rows)), orders));
  const { main, cut, sameButName, blank, notLoaded } = checked;
  const table = rows => `<div class="scroll"><table><thead><tr><th>図番</th><th>製品名</th><th>フロア</th><th>サイズ</th><th class="num">長さ</th><th>備考</th></tr></thead><tbody>${rows.map(r =>
    `<tr><td>${r.fileName ? `<a href="${esc(jissunUrl(r.fileName))}">${esc(r.drawingNo)}</a>` : ''}</td><td>${esc(r.product)}</td><td>${esc(r.floor)}</td><td>${esc(r.size)}</td><td class="num">${esc(r.length)}</td><td>${esc(r.note)}</td></tr>`).join('')}</tbody></table></div>`;
  const button = '<button type="button" class="header-action-btn excel check-excel">📥 Excelダウンロード</button>';
  const columns = [...new Set(notLoaded.map(r => r.product.slice(0, r.product.lastIndexOf('-') + 1 || undefined).replace(/-$/, '')))];
  const info = [
    blank && `注文書の長さが空欄の${blank}行は、サイズと本数だけを比べました。`,
    sameButName && `コアとシャフトの呼び方だけが違う${sameButName}本は、寸法が同じなので載せていません。`,
    columns.length && `<details><summary>取り込んだ図面に無い柱が、注文書に${columns.length}本（${notLoaded.length}行）あります。</summary><div>${columns.map(esc).join('、')}</div></details>`,
  ].filter(Boolean);
  $('check').innerHTML = `<div class="card ng"><div class="list-bar"><h2>注文書との食い違い（${main.length}件）</h2>${main.length || cut.length ? button : ''}</div>
      ${main.length ? table(main) : '<p>サイズ・詳細長さ・本数の食い違いはありません。</p>'}${info.length ? `<ul style="margin-top:8px">${info.map(t => `<li>${t}</li>`).join('')}</ul>` : ''}</div>
    ${cut.length ? `<div class="card cut"><div class="list-bar"><h2>切断長さだけが違うもの（${cut.length}件）</h2>${button}</div><p class="lead">サイズと詳細長さは同じで、引く数だけが違います。</p>${table(cut)}</div>` : ''}`;
}
$('btn-check').addEventListener('click', () => {
  state.checking = true;
  renderCheck();
  $('check').scrollIntoView({ behavior: 'smooth' });
});
$('check').addEventListener('click', async e => {
  if (!e.target.classList.contains('check-excel')) return;
  busy('Excelを作っています…');
  try {
    const tables = [{ name: '食い違い', title: '食い違い', rows: checked.main }, { name: '切断長さだけ', title: '切断長さだけが違うもの', rows: checked.cut }];
    await save(await buildCheckWorkbook(await loadExcelJS(), tables, { name: `${state.koji.no} ${state.koji.name}`, linkOf: r => excelLink(r.fileName) }), 'コラム切開明細チェック');
  } catch (err) { toast(`Excelを作れませんでした: ${err.message}`, true); }
  finally { idle(); }
});

loadSettings();
render();
