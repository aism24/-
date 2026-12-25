// 大組図から短管リスト作成 — 画面の動き。図面の読み取りは py/tankan_core.py(Pyodide)、Excel は excel.js。
// 工場・工事の選択、サーバーの「①進行中工事」、TDF の選び方は tdf-kanamono-list と同じ。
'use strict';

// GAS のウェブアプリ URL(スプレッドシート「短管リスト」の gas/Code.gs をデプロイしたもの)
const GAS_URL = 'https://script.google.com/macros/s/AKfycbziB1nE6QDN_ADEwtrSo6o3WE06uqIgvRLdpQ1JJqhY35Vj_Btk7TIJ_xvpkw1zfHYHTQ/exec';
const PYODIDE_URL = 'https://cdn.jsdelivr.net/pyodide/v0.26.4/full/pyodide.js';   // tdf-master-web と同じ版
const CORE_VER = '80912791db';   // tdf-core の写しの版。node tdf-core/sync.js が書き換える
const PY_FILES = ['tdf_binary.py', 'tdf_master_extractor.py', 'tdf_master_extractor_multi.py', 'tdf_column.py', 'plate.py', 'tankan_core.py'], PY_VER = '20261225c-' + CORE_VER;
const LS_KEY = 'jissun-tankan-list:last';
const LS_SETTINGS = 'jissun-tankan-list:settings';

const state = {
  factory: '', kojiNo: '', kojiName: '',
  kojiList: [], servers: [],
  server: null, root: null,     // ① で決めたサーバーと、その「①進行中工事」
  started: false,
  files: [],                    // {file, path}  path = TDF のあるフォルダ(サーバーのパス。リンク用。分からなければ '')
  res: null,                    // tankan_core.run の結果
  orders: null,                 // 注文書キャッシュ {name, updated, csv}
};

// ---------- 共通 ----------
const $ = id => document.getElementById(id);
function esc(s) { return String(s === null || s === undefined ? '' : s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])); }
function toast(msg, type) {
  const t = $('toast'); t.textContent = msg; t.className = 'show' + (type === 'error' ? ' error' : '');
  clearTimeout(toast._t); toast._t = setTimeout(() => { t.className = ''; }, 4000);
}
function busy(msg, ratio) {
  $('status-text').textContent = msg || '処理中…';
  const has = typeof ratio === 'number';
  $('status-progress').hidden = !has;
  if (has) { const pc = Math.max(0, Math.min(100, Math.round(ratio * 100))); $('status-bar').style.width = pc + '%'; $('status-pct').textContent = pc + '%'; }
  $('status-overlay').classList.add('open');
}
function idle() { $('status-overlay').classList.remove('open'); }
// 図面の読み取り・Excel の作成の間は、新しい図面を受け付けない(ドロップは暗い画面の上からでも届き、読み取りが2つ同時に走っていた)
function working() {
  if (!$('status-overlay').classList.contains('open')) return false;
  toast('処理が終わってから、もう一度図面を選んでください', 'error');
  return true;
}
// エラーの文。Python のエラーは長い記録の最後の行だけを出す(全文はコンソールに)
function errText(e) {
  const s = String(e && e.message || e);
  if (!/^Traceback/m.test(s)) return s;
  console.error(s);
  return s.trim().split('\n').pop().replace(/^ValueError: /, '');
}
// download: 渡すと OK の横に「このテキストをダウンロードする」ボタンを出す(押すと download() を呼ぶ。案内は閉じない)
function notice(title, body, lines, download) {
  return new Promise(resolve => {
    $('notice-title').textContent = title; $('notice-body').textContent = body;
    $('notice-modal').querySelector('.dialog').classList.toggle('lines', !!lines);
    const dl = $('notice-dl');
    dl.style.display = download ? '' : 'none';
    dl.onclick = download ? async () => {
      dl.disabled = true;
      try { await download(); } catch (e) { toast('ダウンロードできませんでした: ' + (e && e.message || e), 'error'); } finally { dl.disabled = false; }
    } : null;
    const m = $('notice-modal');
    m.classList.add('open');
    const close = () => { m.classList.remove('open'); m.onpointerdown = m.onclick = null; dl.style.display = 'none'; dl.onclick = null; resolve(); };
    $('notice-ok').onclick = close;
    // 案内の外(暗い所)をクリックしても閉じる(OK と同じ。2026-12-04 ユーザー指示)。
    //   押した所と離した所が両方とも外のときだけ(本文の文字を選ぶつもりで外まで引いたときは閉じない)
    let downOut = false;
    m.onpointerdown = e => { downOut = e.target === m; };
    m.onclick = e => { if (downOut && e.target === m) close(); downOut = false; };
  });
}
// 案内の文を Excel(1行=1行。【…】の見出しは太字)にして保存する
async function downloadNoticeExcel(title, body) {
  await TankanExcel.prepare();   // ExcelJS を読み込む(図面を読むときに読み込み済みのことが多い)
  const wb = new window.ExcelJS.Workbook();
  wb.creator = ''; wb.title = title;
  const ws = wb.addWorksheet(title.slice(0, 31));
  ws.getColumn(1).width = 120;
  const font = { name: 'ＭＳ ゴシック', size: 10 };   // 等幅(字下げの並びを崩さない)
  const d = new Date(), p2 = n => String(n).padStart(2, '0');
  const when = `${d.getFullYear()}/${p2(d.getMonth() + 1)}/${p2(d.getDate())} ${p2(d.getHours())}:${p2(d.getMinutes())}`;
  const setsu = state.res ? state.res.setsu : '';
  const head = ws.addRow([`${title}  ${state.kojiNo} ${state.kojiName} ${setsu}  (${when})`]);
  head.getCell(1).font = { ...font, size: 12, bold: true };
  ws.addRow([]);
  body.split('\n').forEach(line => {
    const r = ws.addRow([line]);
    r.getCell(1).font = /^【.*】$/.test(line) ? { ...font, bold: true } : { ...font };
  });
  const buf = await wb.xlsx.writeBuffer();
  const blob = new Blob([buf], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
  const stamp = `${d.getFullYear()}${p2(d.getMonth() + 1)}${p2(d.getDate())}_${p2(d.getHours())}${p2(d.getMinutes())}`;
  const a = document.createElement('a'); a.href = URL.createObjectURL(blob);
  a.download = `${title}_${state.kojiNo}_${setsu}_${stamp}.xlsx`; a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 10000);
}
function confirm2(title, body, okLabel, cancelLabel) {
  return new Promise(resolve => {
    $('notice-title').textContent = title; $('notice-body').textContent = body;
    $('notice-ok').textContent = okLabel; $('notice-cancel').textContent = cancelLabel; $('notice-cancel').style.display = '';
    $('notice-modal').classList.add('open');
    $('notice-modal').onpointerdown = $('notice-modal').onclick = null;   // どちらかを選ぶ案内は、外をクリックしても閉じない
    const done = v => { $('notice-modal').classList.remove('open'); $('notice-ok').textContent = 'OK'; $('notice-cancel').style.display = 'none'; resolve(v); };
    $('notice-ok').onclick = () => done(true); $('notice-cancel').onclick = () => done(false);
  });
}
async function apiGet(params) {
  const q = Object.entries(params).map(([k, v]) => k + '=' + encodeURIComponent(v)).join('&');
  const r = await fetch(GAS_URL + '?' + q);
  const j = await r.json(); if (j.status !== 'success') throw new Error(j.message || 'GASエラー'); return j;
}
// 記録は画面に何も出さない(成功・失敗とも)。docs/know-how/usage-log-hidden-check.md
function apiPostQuiet(payload) {
  try { fetch(GAS_URL, { method: 'POST', headers: { 'Content-Type': 'text/plain;charset=utf-8' }, body: JSON.stringify(payload) }).catch(() => {}); } catch (e) { /* 失敗は無視 */ }
}

// ---------- 起動画面(工場・工事) ----------
function updateStartBtn() { $('start-btn').disabled = !(state.factory && $('koji-select').value); }
document.querySelectorAll('.factory-btn').forEach(b => b.addEventListener('click', () => {
  state.factory = b.dataset.factory;
  document.querySelectorAll('.factory-btn').forEach(x => x.classList.toggle('selected', x === b));
  $('factory-btns').classList.add('has-selection');
  updateStartBtn();
}));
$('koji-select').addEventListener('change', updateStartBtn);

function applySettings(j, first) {
  const sel = $('koji-select'), cur = sel.value;
  state.kojiList = j.koji || []; state.servers = j.servers || [];
  sel.innerHTML = '<option value="" disabled selected>選択してください</option>' +
    state.kojiList.map(k => `<option value="${esc(k.no)}">${esc(k.no)}　${esc(k.name)}</option>`).join('');
  if (first) {
    let last = {}; try { last = JSON.parse(localStorage.getItem(LS_KEY) || '{}'); } catch (e) { /* なし */ }
    if (last.kojiNo && state.kojiList.some(k => k.no === last.kojiNo)) sel.value = last.kojiNo;
    if (last.factory) { const b = document.querySelector(`.factory-btn[data-factory="${last.factory}"]`); if (b) b.click(); }
  } else if (cur && state.kojiList.some(k => k.no === cur)) sel.value = cur;
  $('koji-msg').textContent = '';
  if (state.started && !state.server) renderServer();
  updateStartBtn();
}
// 前回の工事リストがあれば、それをすぐ出す。裏で GAS から読み、変わっていれば置き換える
async function loadSettings() {
  let cached = null;
  try { cached = JSON.parse(localStorage.getItem(LS_SETTINGS) || 'null'); } catch (e) { cached = null; }
  if (cached && Array.isArray(cached.koji)) applySettings(cached, true); else cached = null;
  const fresh = apiGet({ action: 'settings' }).then(j => {
    const v = { koji: j.koji || [], servers: j.servers || [] };
    try { localStorage.setItem(LS_SETTINGS, JSON.stringify(v)); } catch (e) { /* なし */ }
    if (!cached || JSON.stringify(v) !== JSON.stringify({ koji: cached.koji || [], servers: cached.servers || [] })) applySettings(v, !cached);
  }).catch(e => {
    if (cached) return;
    $('koji-select').innerHTML = '<option value="" disabled selected>工事リストを読めませんでした</option>';
    $('koji-msg').textContent = e.message;
    updateStartBtn();
  });
  if (!cached) await fresh;
}
$('start-btn').addEventListener('click', () => {
  const no = $('koji-select').value, k = state.kojiList.find(x => x.no === no);
  const changed = state.kojiNo && state.kojiNo !== no;
  state.kojiNo = no; state.kojiName = k ? k.name : '';
  try { localStorage.setItem(LS_KEY, JSON.stringify({ kojiNo: no, factory: state.factory })); } catch (e) { /* なし */ }
  apiPostQuiet({ action: 'start', factory: state.factory });
  $('koji-label').textContent = `${state.factory}工場 / ${state.kojiNo} ${state.kojiName}`;
  moveManualButtonToHeader();   // 起動画面を閉じる前に呼ぶ(カードの中の位置から動かすため)
  $('start-modal').classList.add('hidden');
  document.body.classList.add('app-started'); state.started = true;
  if (changed) { state.files = []; state.res = null; state.orders = null; }   // 工事を変えたら読んだ結果は捨てる
  renderServer(); render();
  preloadPy(); fetchOrders(no); TankanExcel.prepare().catch(() => {});
});
$('btn-change').addEventListener('click', () => { $('start-modal').classList.remove('hidden'); });
$('start-cancel-btn').addEventListener('click', () => { $('start-modal').classList.add('hidden'); });

// ---------- アプリ説明書(manual/p-N.jpg。作り方は docs/manual-draft-tankan/README.md) ----------
// ページ数を変えたら MANUAL_PAGES、画像を差し替えたら MANUAL_V も直す
const MANUAL_PAGES = 10, MANUAL_V = '20261126b';
let manualPage = 1;
const manualSrc = n => `manual/p-${n}.jpg?v=${MANUAL_V}`;
function showManualPage(n) {
  manualPage = Math.max(1, Math.min(MANUAL_PAGES, n));
  $('manual-image').src = manualSrc(manualPage);
  $('manual-page-indicator').textContent = `${manualPage} / ${MANUAL_PAGES}`;
  $('manual-prev').disabled = manualPage === 1;
  $('manual-next').disabled = manualPage === MANUAL_PAGES;
  if (manualPage < MANUAL_PAGES) new Image().src = manualSrc(manualPage + 1);   // 次のページを先に読んでおく
}
const manualOpen = () => $('manual-overlay').classList.contains('open');
function openManual() { $('manual-overlay').classList.add('open'); showManualPage(1); }
function closeManual() { $('manual-overlay').classList.remove('open'); }
$('manual-btn').addEventListener('click', openManual);
$('manual-close').addEventListener('click', closeManual);
$('manual-prev').addEventListener('click', () => showManualPage(manualPage - 1));
$('manual-next').addEventListener('click', () => showManualPage(manualPage + 1));
document.addEventListener('keydown', e => {
  if (!manualOpen()) return;
  if (e.key === 'ArrowLeft') showManualPage(manualPage - 1);
  else if (e.key === 'ArrowRight') showManualPage(manualPage + 1);
  else if (e.key === 'Escape') closeManual();
});
// 「開始」を押したとき、説明書のボタンを起動画面のカードからヘッダーの「工場・工事の変更」の右へ移す(tdf-master-web と同じ FLIP:
// 先に移動先へ置き、元の位置・大きさとの差を transform で戻してから外すと、縮みながら移って見える)。
// 2回目以降(「工場・工事の変更」から開始し直したとき)は何もしない
function moveManualButtonToHeader() {
  const btn = $('manual-btn'), change = $('btn-change');
  if (!btn || !change || btn.classList.contains('manual-btn-header')) return;
  const first = btn.getBoundingClientRect();
  btn.classList.remove('manual-btn'); btn.classList.add('manual-btn-header');
  btn.textContent = '説明書';
  change.insertAdjacentElement('afterend', btn);
  if (!first.width) return;   // 起動画面が見えていないときは、動かさずに置くだけ
  const last = btn.getBoundingClientRect();
  btn.style.position = 'relative'; btn.style.zIndex = '2500'; btn.style.transformOrigin = 'top left'; btn.style.transition = 'none';
  btn.style.transform = `translate(${first.left - last.left}px, ${first.top - last.top}px) scale(${first.width / last.width}, ${first.height / last.height})`;
  void btn.offsetWidth;   // 上の transform を一度確実に反映させる
  requestAnimationFrame(() => { btn.style.transition = 'transform .6s cubic-bezier(0.22, 1, 0.36, 1)'; btn.style.transform = 'none'; });
  // 動きが終わったら元に戻す(transitionend が来ないとき(タブが裏にある等)のために、時間でも戻す)
  const reset = () => { ['transition', 'zIndex', 'position', 'transformOrigin', 'transform'].forEach(k => { btn.style[k] = ''; }); };
  btn.addEventListener('transitionend', reset, { once: true });
  setTimeout(reset, 900);
}

// ---------- リンク ----------
// Excel のリンク(file://)
function fileUrl(dir, name) {
  if (!dir) return '';
  const n = dir.replace(/\\/g, '/').replace(/\/+$/, '');
  const path = n + '/' + name;
  // # はその後ろがシート内の場所とみなされ、% は符号の始まりとみなされるので置き換える(% を先に)
  return (/^\/\//.test(n) ? 'file:' + path : 'file:///' + path.replace(/^\/+/, '')).replace(/%/g, '%25').replace(/#/g, '%23').replace(/ /g, '%20');
}
// 画面の図番クリック(jissun:// → パソコン側の設定で実寸法師が開く)
function jissunUrl(dir, name) {
  if (!dir) return '';
  const segs = (dir.replace(/\\/g, '/').replace(/^\/+/, '').replace(/\/+$/, '') + '/' + name).split('/');
  return 'jissun://' + segs.map(s => encodeURIComponent(s)).join('/');
}

// ---------- サーバーの「①進行中工事」(ブラウザに覚える。tdf-kanamono-list と同じ) ----------
function idb() {
  return new Promise((res, rej) => { const r = indexedDB.open('jissun-tankan-list', 1); r.onupgradeneeded = () => r.result.createObjectStore('kv'); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
}
async function idbGet(k) { const d = await idb(); return new Promise(res => { const q = d.transaction('kv').objectStore('kv').get(k); q.onsuccess = () => res(q.result); q.onerror = () => res(undefined); }); }
async function idbSet(k, v) { const d = await idb(); return new Promise(res => { const t = d.transaction('kv', 'readwrite'); t.objectStore('kv').put(v, k); t.oncomplete = () => res(); t.onerror = () => res(); }); }
// サーバーのフォルダの確認が返らないことがある(金物リストで 2026-11-24・11-26 本社で発生。覚えたフォルダの queryPermission が返らず、ボタンが無反応になった)。
// 待ち時間の上限を付け、上限を超えたら TIMEOUT を返す(元の処理は止められないので、待つのをやめるだけ。tdf-kanamono-list と同じ)
const TIMEOUT = Symbol('timeout'), ROOT_WAIT_MS = 10000;
const withTimeout = (p, ms) => Promise.race([p, new Promise(res => setTimeout(() => res(TIMEOUT), ms))]);
// 目印ファイル: ①進行中工事 の直下にある「_○○サーバー…」のファイルの ○○
async function readMarks(dir) {
  const out = [];
  try { for await (const e of dir.values()) { if (e.kind !== 'file') continue; const m = e.name.normalize('NFKC').match(/^_(.+?)サーバー/); if (m && !out.includes(m[1])) out.push(m[1]); } } catch (e) { /* 読めなければ目印なし */ }
  return out;
}
// 'ok' / 'wrong'(別のサーバーの目印) / 'unknown'(目印なし) / 'timeout'(読めずに上限を超えた)
async function checkRoot(h, sv) {
  const marks = await withTimeout(readMarks(h), ROOT_WAIT_MS);
  if (marks === TIMEOUT) return 'timeout';
  if (marks.includes(sv.name)) return 'ok';
  return marks.length ? 'wrong' : 'unknown';
}
async function getRoot(sv, ask, forcePick) {
  let root = forcePick ? null : await idbGet('root:' + sv.name), stuck = false;
  try {
    if (root) {
      let perm = await withTimeout(root.queryPermission({ mode: 'read' }), ROOT_WAIT_MS);
      if (perm === TIMEOUT) stuck = true;
      else {
        if (perm !== 'granted' && ask) perm = await root.requestPermission({ mode: 'read' });   // 許可の画面はユーザーが答えるまで待つ(上限なし)
        if (perm !== 'granted') root = ask ? null : undefined;
      }
    }
  } catch (e) { root = null; }
  const chk = root && !stuck ? await checkRoot(root, sv) : '';
  if (chk === 'wrong') {
    await notice('覚えているフォルダが違います', `${sv.name}サーバーとして覚えていたフォルダは、目印ファイルを見ると別のサーバーの「${root.name}」でした。${sv.name}サーバーの「①進行中工事」を選び直してください。`);
    await idbSet('root:' + sv.name, null); root = null;
    if (!ask) return null;
  }
  // 覚えたフォルダの確認が返らない → 覚えたフォルダを消して選び直してもらう(以前はボタンが無反応のままだった)
  if (stuck || chk === 'timeout') {
    await idbSet('root:' + sv.name, null); root = null;
    await notice(`${sv.name}サーバーの「①進行中工事」を確かめられませんでした`, `覚えていたフォルダの確認に${ROOT_WAIT_MS / 1000}秒以上かかったため、覚えたフォルダを消しました。\n次の画面で、${sv.name}サーバーの「①進行中工事」フォルダを選び直してください。\nサーバーにつながっていないときは、エクスプローラーでサーバーを開けるか確かめてください。`);
    if (!ask) return null;
  } else if (root || !ask) return root || null;
  if (!stuck && chk !== 'timeout') await notice(`${sv.name}サーバーの「①進行中工事」を覚えます`, `次の画面で、${sv.name}サーバーの「①進行中工事」フォルダを選んでください(最初の1回だけ)。\n画面は前に開いた場所から開くので、別のサーバーのフォルダを選ばないよう、場所を確かめてください。`);
  // id は英数字だけ(日本語を入れると画面が開かない)
  const pid = 'root' + Math.max(0, state.servers.findIndex(x => x.name === sv.name));
  for (;;) {
    let h;
    try { h = await window.showDirectoryPicker({ id: pid, mode: 'read' }); }
    catch (e) { if (e && e.name !== 'AbortError') toast('フォルダを選ぶ画面を開けませんでした: ' + e.message, 'error'); return null; }
    let same = '';
    for (const o of state.servers) {
      if (o.name === sv.name) continue;
      const oh = await idbGet('root:' + o.name);
      try { if (oh && (await withTimeout(h.isSameEntry(oh), ROOT_WAIT_MS)) === true) same = o.name; } catch (e) { /* 比べられなければ別とみなす(返らないときも) */ }
    }
    if (same) {
      if (await confirm2('同じフォルダです', `このフォルダは${same}サーバーの「①進行中工事」として覚えています。${sv.name}サーバーの「①進行中工事」を選んでください。`, '選び直す', 'やめる')) continue;
      return null;
    }
    const v = await checkRoot(h, sv);
    if (v === 'wrong') {
      if (await confirm2('サーバーが違います', `選んだ「${h.name}」は、目印ファイルを見ると${sv.name}サーバーのものではありません。${sv.name}サーバーの「①進行中工事」を選び直してください。`, '選び直す', 'やめる')) continue;
      return null;
    }
    if ((v === 'unknown' || v === 'timeout') && !(await confirm2('サーバーを確認できません', `選んだ「${h.name}」${v === 'timeout' ? 'の中を読むのに時間がかかり、目印ファイルを確かめられませんでした' : 'に目印ファイル(「_' + sv.name + 'サーバー…」で始まるファイル)がありません'}。${sv.name}サーバーの「①進行中工事」で合っていますか?`, 'このフォルダを使う', '選び直す'))) continue;
    await idbSet('root:' + sv.name, h);
    toast(`${sv.name}サーバーの「${h.name}」を覚えました`);
    return h;
  }
}
async function selectServer(sv) {
  if (state.server) return;
  const root = await getRoot(sv, true, false); if (!root) return;
  state.server = sv; state.root = root;
  renderServer(); render();
}
function renderServer() {
  const box = $('server-btns');
  box.innerHTML = '';
  const ORDER = ['本社', '夢前', '鳥取'], rank = n => { const i = ORDER.indexOf(n); return i < 0 ? 99 : i; };
  state.servers.slice().sort((a, b) => rank(a.name) - rank(b.name)).forEach(sv => {
    const b = document.createElement('button');
    b.type = 'button'; b.className = 'big-btn server' + (state.server && state.server.name === sv.name ? ' selected' : '');
    b.textContent = `① ${sv.name}サーバー`;
    b.disabled = !!state.server && state.server.name !== sv.name;
    b.addEventListener('click', async () => {
      if (state.server || box.classList.contains('busy')) return;
      // 押したことが分かるように「確認中…」を出し、終わるまで他のサーバーのボタンも押せなくする(tdf-kanamono-list と同じ)
      box.classList.add('busy'); b.textContent = `${sv.name}サーバーを確認中…`;
      box.querySelectorAll('button').forEach(x => { if (x !== b) x.disabled = true; });
      try { await selectServer(sv); } finally { box.classList.remove('busy'); renderServer(); }
    });
    box.appendChild(b);
  });
  $('repick-root').style.display = state.server ? '' : 'none';
}
$('repick-root').addEventListener('click', async () => {
  if (!state.server) return;
  const root = await getRoot(state.server, true, true);
  if (root) { state.root = root; renderServer(); }
});
// 選んだファイルが ①進行中工事 のどこにあるかを受け取り、情報シートF列のパスとつなぐ(①進行中工事 の外なら '')
async function pathOf(handle) {
  if (!state.root || !handle) return '';
  let rel = null;
  try { rel = await state.root.resolve(handle); } catch (e) { rel = null; }
  if (!rel) return '';
  return [state.server.path.replace(/[\\/]+$/, '')].concat(rel.slice(0, -1)).join('\\');
}
async function ensureRootPermission() {
  if (!state.root) return false;
  try {
    const perm = await withTimeout(state.root.queryPermission({ mode: 'read' }), ROOT_WAIT_MS);
    if (perm === TIMEOUT) return false;
    if (perm === 'granted') return true;
    return (await state.root.requestPermission({ mode: 'read' })) === 'granted';
  } catch (e) { return false; }
}
async function lastPickDir() {
  try {
    const last = await idbGet('lastPick');
    if (!last || !last.handle || last.server !== state.server.name) return state.root;
    const rel = await withTimeout(state.root.resolve(last.handle), 3000);   // 返らなければ ①進行中工事 から開く
    if (!rel || rel === TIMEOUT) return state.root;
    return last.handle;
  } catch (e) { return state.root; }
}
// ② 大組図の TDF を選ぶ(続けて選ぶと前の図面に足す。readDrawings)
async function pickFiles() {
  if (!state.started) { toast('先に工場と工事を選んでください', 'error'); return; }
  if (!window.showOpenFilePicker) { $('file-input').click(); return; }   // 古いブラウザ: リンクなしで読む
  if (!state.server || !state.root) { toast('先に ① でサーバーを選んでください', 'error'); return; }
  if (!(await ensureRootPermission())) { toast('「①進行中工事」を読む許可がありません。① サーバー選択からやり直してください', 'error'); return; }
  let handles;
  try {
    handles = await window.showOpenFilePicker({ id: 'tdf' + Math.max(0, state.servers.findIndex(x => x.name === state.server.name)), startIn: await lastPickDir(), multiple: true,
      types: [{ description: 'TDFファイル', accept: { 'application/octet-stream': ['.tdf'] } }], excludeAcceptAllOption: false });
  } catch (e) { if (e && e.name !== 'AbortError') toast('ファイルを選ぶ画面を開けませんでした: ' + e.message, 'error'); return; }
  if (!handles.length || working()) return;
  busy('図面を読んでいます…', 0);   // 「開く」の直後に出す(ファイルの受け取りにも数秒かかる)
  const items = [];
  try {
    for (const [i, h] of handles.entries()) { items.push({ file: await h.getFile(), path: await pathOf(h) }); busy('図面を読んでいます…', 0.1 * (i + 1) / handles.length); }
  } catch (e) { idle(); await notice('図面を読めませんでした', String(e && e.message || e)); return; }
  if (items[0].path) await idbSet('lastPick', { server: state.server.name, handle: handles[0] });
  await readDrawings(items);
}
$('btn-files').addEventListener('click', pickFiles);
$('file-input').addEventListener('change', e => { const fs = Array.from(e.target.files); e.target.value = ''; if (!working()) readDrawings(fs.map(f => ({ file: f, path: '' }))); });
let dragDepth = 0;
document.addEventListener('dragenter', e => { e.preventDefault(); dragDepth++; $('drop-overlay').classList.add('active'); });
document.addEventListener('dragleave', e => { e.preventDefault(); if (--dragDepth <= 0) { dragDepth = 0; $('drop-overlay').classList.remove('active'); } });
document.addEventListener('dragover', e => e.preventDefault());
document.addEventListener('drop', async e => {
  e.preventDefault(); dragDepth = 0; $('drop-overlay').classList.remove('active');
  if (!state.started) { toast('先に工場と工事を選んでください', 'error'); return; }
  if (working()) return;
  const its = Array.from(e.dataTransfer.items || []).filter(i => i.kind === 'file');
  const pend = its.map(i => ({ file: i.getAsFile(), hp: i.getAsFileSystemHandle ? i.getAsFileSystemHandle() : null }));
  if (!pend.length) return;
  busy('図面を読んでいます…', 0);
  if (state.root) await ensureRootPermission();
  const items = [];
  for (const [i, x] of pend.entries()) { const h = x.hp ? await x.hp.catch(() => null) : null; items.push({ file: x.file, path: h && h.kind === 'file' ? await pathOf(h) : '' }); busy('図面を読んでいます…', 0.1 * (i + 1) / pend.length); }
  await readDrawings(items);
});

// ---------- 図面の読み取り(Pyodide で py/tankan_core.py を動かす) ----------
let pyPromise = null;
function loadPy(onProgress) {
  const tick = k => { if (onProgress) onProgress(k / (PY_FILES.length + 3)); };
  if (!pyPromise) {
    pyPromise = (async () => {
      tick(0);
      if (!window.loadPyodide) await new Promise((res, rej) => { const s = document.createElement('script'); s.src = PYODIDE_URL; s.onload = res; s.onerror = () => rej(new Error('Pythonの部品を読み込めませんでした')); document.head.appendChild(s); });
      tick(1);
      const py = await window.loadPyodide();
      tick(2);
      py.FS.mkdir('/tk'); py.FS.mkdir('/tdf');
      for (const [k, n] of PY_FILES.entries()) {
        const r = await fetch('py/' + n + '?v=' + PY_VER);
        if (!r.ok) throw new Error(n + ' を読み込めませんでした');
        py.FS.writeFile('/tk/' + n, await r.text());
        tick(3 + k);
      }
      await py.runPythonAsync("import sys, json\nsys.path.insert(0, '/tk')\nimport tankan_core");
      return py;
    })();
    pyPromise.catch(() => { pyPromise = null; });
  }
  return pyPromise;
}
// 図面の読み取りは Web Worker(py-worker.js)で動かす: 画面の処理で動かすと読み取りの間は画面を描き直せず、
//   進み具合のバーが 25% で止まって見えた(2026-12-09 ユーザー指摘)。Worker を作れないときだけ、今までどおり画面の処理で動かす
let pyWorker = null, pyWorkerReady = null, pyMsgId = 0;
function callPyWorker(msg, onMsg, transfer) {
  if (!pyWorker) pyWorker = new Worker('py-worker.js?v=' + PY_VER);
  const w = pyWorker, id = ++pyMsgId;
  return new Promise((resolve, reject) => {
    // 終わったら受け取りの関数を両方外す(error を外し忘れると、取り込むたびに1つずつ増えていた。2026-12-09)
    const off = () => { w.removeEventListener('message', h); w.removeEventListener('error', he); };
    const h = e => {
      const d = e.data;
      if (!d || d.id !== id) return;
      if (d.type === 'done') { off(); resolve(d.out); }
      else if (d.type === 'error') { off(); reject(new Error(d.message)); }
      else if (onMsg) onMsg(d);
    };
    const he = ev => { off(); reject(new Error(ev.message || 'Worker を起動できませんでした')); };
    w.addEventListener('message', h);
    w.addEventListener('error', he);
    w.postMessage(Object.assign({ id, url: PYODIDE_URL, ver: PY_VER, files: PY_FILES }, msg), transfer || []);
  });
}
function loadPyWorker(onProgress) {
  if (!pyWorkerReady) {
    const p = callPyWorker({ type: 'init' }, d => { if (d.type === 'tick' && onProgress) onProgress(d.r); });
    pyWorkerReady = p;
    p.catch(() => { if (pyWorkerReady === p) pyWorkerReady = null; });
  }
  return pyWorkerReady;
}
function canUseWorker() { return typeof Worker !== 'undefined' && location.protocol !== 'file:'; }
function preloadPy() { setTimeout(() => { (canUseWorker() ? loadPyWorker() : loadPy()).catch(() => {}); }, 300); }

// 注文書は「開始」の直後に裏で取り始める(図面を選んでから取ると約3秒待つ)。5分より古い・失敗したものは取り直す。
// 30秒返事が無ければあきらめて、注文書なしで続ける(以前は 25% のまま止まっていた)
const ORDERS_FRESH_MS = 5 * 60 * 1000, ORDERS_WAIT_MS = 30 * 1000;
let ordersCache = null;
function fetchOrders(koji) {
  if (ordersCache && ordersCache.koji === koji && Date.now() - ordersCache.at < ORDERS_FRESH_MS) return ordersCache.p;
  const c = { koji, at: Date.now() };
  c.p = withTimeout(apiGet({ action: 'orders', koji }), ORDERS_WAIT_MS)
    .then(o => { if (o === TIMEOUT) throw new Error(`${ORDERS_WAIT_MS / 1000}秒待っても返事がありませんでした`); return o; })
    .catch(e => { if (ordersCache === c) ordersCache = null; return { error: e.message }; });
  ordersCache = c;
  return c.p;
}
async function readDrawings(items) {
  items = items.filter(it => /\.tdf$/i.test(it.file.name));
  if (!items.length) { idle(); return; }
  // 続けて取り込んだ図面は、前に読んだ図面に足して全部を読み直す(26-16 B工区の EB1・EB2・EB3 を順に取り込んで1つの Excel に。
  // 2026-11-26 ユーザー指示)。同じファイル名は新しく選んだ方。やり直すときは「リセット」、工事を変えると前の図面は捨てる
  const prev = (state.files || []).filter(p => !items.some(it => it.file.name === p.file.name));
  if (prev.length) toast(`前に読んだ ${prev.length} 個の図面に足して、合わせて ${prev.length + items.length} 個を読みます(やり直すときは「リセット」)`);
  items = prev.concat(items);
  const before = { files: state.files, res: state.res, orders: state.orders };
  state.files = items; state.res = null;
  try {
    busy('図面を読んでいます…', 0.1);
    const ordersP = fetchOrders(state.kojiNo);
    const excelP = TankanExcel.prepare().catch(() => null);   // 単重表(画面の重量に使う)とひな形
    const prep = r => busy('図面を読む準備をしています…(初回だけ数秒かかります)', 0.1 + r * 0.05);
    // 段階ごとの重み(図面の読み取りがいちばん重い)。各段階は「i 個目を始める」ときに呼ばれるので、終わった数 i/n で進める
    const W = { '図面を読んでいます': [0.25, 0.65], '板の外形を測っています': [0.65, 0.9], '板の絵を作っています': [0.9, 1.0] };
    const progress = (stage, i, n, name) => { const w = W[stage] || [0, 1]; busy(`${stage}…\n${name}`, w[0] + (w[1] - w[0]) * (i / Math.max(n, 1))); };
    let out = null;
    if (canUseWorker()) {
      try {
        await loadPyWorker(prep);
        const tdf = [];
        for (const [i, it] of items.entries()) { tdf.push([it.file.name, await it.file.arrayBuffer()]); busy('図面を読んでいます…', 0.15 + 0.1 * (i + 1) / items.length); }
        const o = await ordersP;
        state.orders = o.error ? { name: '', updated: '', csv: '', error: o.error } : o;
        out = await callPyWorker({ type: 'run', tdf, orders: state.orders.csv || '' },
          d => { if (d.type === 'progress') progress(d.stage, d.i, d.n, d.name); }, tdf.map(x => x[1]));
      } catch (e) {
        if (pyWorkerReady) throw e;   // 準備はできていた = 図面の読み取りの失敗。準備ができなかったときだけ画面の処理でやり直す
        try { if (pyWorker) pyWorker.terminate(); } catch (e2) { /* なし */ }
        pyWorker = null;
      }
    }
    if (out === null) {
      const py = await loadPy(prep);
      for (const [i, it] of items.entries()) { py.FS.writeFile('/tdf/' + it.file.name, new Uint8Array(await it.file.arrayBuffer())); busy('図面を読んでいます…', 0.15 + 0.1 * (i + 1) / items.length); }
      const o = await ordersP;
      state.orders = o.error ? { name: '', updated: '', csv: '', error: o.error } : o;
      const files = {}; items.forEach(it => { files[it.file.name] = '/tdf/' + it.file.name; });
      py.globals.set('tk_files', JSON.stringify(files));
      py.globals.set('tk_orders', state.orders.csv || '');
      py.globals.set('tk_progress', progress);
      await new Promise(r => setTimeout(r, 30));   // 進み具合の表示を先に出す
      out = await py.runPythonAsync('tankan_core.run_json(tk_files, tk_orders, "", tk_progress)');
      for (const it of items) { try { py.FS.unlink('/tdf/' + it.file.name); } catch (e) { /* なし */ } }
    }
    state.res = JSON.parse(out);
    await excelP;
    TankanExcel.sortFloors(state.res);   // 表の並び(画面とExcelで同じ番号)
    busy('読み込みが終わりました', 1);   // 100% を見せてから閉じる(2026-12-09 ユーザー指示)
    await new Promise(r => setTimeout(r, 400));
  } catch (e) {
    // 読めなかった図面は残さない(残すと、次に選んだ図面と一緒に読んでまた失敗する)。前に読んだ結果に戻す
    Object.assign(state, before);
    idle(); render();
    await notice('図面を読めませんでした', errText(e));
    return;
  }
  idle(); render();
  await showReadNotes();
}
async function showReadNotes() {
  const r = state.res, msg = [];
  if (state.orders && state.orders.error) msg.push(`注文書(切板手配書)を読めませんでした: ${state.orders.error}\n板の重量は図面から計算した値になります。`);
  else if (state.orders && !state.orders.csv) msg.push(`注文書(切板手配書)のキャッシュに ${state.kojiNo} がありません。板の重量は図面から計算した値になります。`);
  (r.cautions || []).forEach(([title, body]) => msg.push(`【${title}】\n${body}`));   // 図面・切板マークの書き間違いの可能性(3節)
  const unread = r.log.filter(s => !/: 板マークが無い$/.test(s));   // 板マークが無い図面は上の【板マークが書かれていない図面】に出す(重ねない)
  if (unread.length) msg.push('読めなかった図面:\n' + unread.join('\n'));
  if (r.mat_ng && r.mat_ng.length) msg.push(`材質の印を読めなかった柱(材質は空欄・黄色。図面で確かめてください):\n` + r.mat_ng.join('\n'));
  const ng = Object.entries(r.verify).filter(([m, v]) => !v.ok);
  if (ng.length) msg.push(`手配書と合わない板(${ng.length}種類。Excel の照合シートの判定と同じ。重量が手配書のグロスでない板は短管リストの重量が黄色):\n` + ng.map(([m, v]) => `${m}: ${v.ng.join('; ')}`).join('\n'));
  const noLink = state.files.filter(it => !it.path).length;
  if (noLink) msg.push(`リンクを付けられないTDFが ${noLink} 個あります(選んだサーバーの「①進行中工事」の中のファイルではないため)。`);
  if (msg.length) { const body = msg.join('\n\n'); await notice('確認が必要なこと', body, true, () => downloadNoticeExcel('確認が必要なこと', body)); }
}

// ---------- 表示 ----------
const fmt = v => (v === null || v === undefined) ? '' : (typeof v === 'number' ? String(Math.round(v * 100) / 100) : String(v));
function dirOf(name) { const it = state.files.find(x => x.file.name === name); return it ? it.path : ''; }
// 表の行(画面とスプレッドシートの記録で同じもの): [階, 番号, 柱符号, 図面番号, サイズ, コラム長さ, 仕上がり, 板マーク, 重量, 状態]
function tableRows() {
  const r = state.res, out = [];
  if (!r) return out;
  Object.keys(r.floors).sort().forEach(fl => r.floors[fl].forEach((g, i) => {
    const b = g.block, segs = b.segs || [];
    const marks = b.plates.map(p => p[0]);
    const ng = marks.filter(m => r.verify[m] && !r.verify[m].ok);
    const st = !b.segs ? '図面から取れず' : (ng.length ? '要確認: ' + ng.join('・') : 'OK');
    const w = TankanExcel.groupWeight(g, r.verify);
    out.push([fl, i + 1, g.members.map(m => m.sym).join(' / '), Array.from(new Set(g.members.map(m => m.dwg))).join(' / '),
      segs.map(s => s[0]).join(' / '), segs.map(s => fmt(s[1])).join(' / '), fmt(b.fin), marks.join(' / '), fmt(w), st]);
  }));
  return out;
}
function render() {
  const has = !!state.res;
  $('btn-excel').disabled = !has; $('btn-reset').disabled = !has && !state.server;
  const r = state.res;
  if (!has) { $('summary').innerHTML = ''; $('result').innerHTML = ''; return; }
  const nG = Object.values(r.floors).reduce((a, gs) => a + gs.length, 0);
  const nNg = Object.values(r.verify).filter(v => !v.ok).length;
  $('summary').innerHTML = `<div class="sum-card">図番の頭 <b>${esc(r.zuban)}</b>(${esc(r.setsu)})・読んだTDF ${state.files.length} 個・柱の表 ${nG} 個・板 ${Object.keys(r.verify).length} 種類` +
    `(手配書と合わない板 <b class="${nNg ? 'ng' : ''}">${nNg}</b>)・注文書 ${state.orders && state.orders.updated ? esc(state.orders.updated) + ' 更新' : 'なし'}</div>`;
  const rows = tableRows();
  let html = '';
  Object.keys(r.floors).sort().forEach(fl => {
    html += `<div class="prod-card"><div class="fl-title">${esc(fl)}</div><table class="kl tk"><tr class="lhead"><td>番号</td><td>柱符号</td><td>図面番号</td><td>サイズ</td><td>コラム長さ</td><td>仕上がり</td><td>板マーク(上→下)</td><td>重量</td><td>状態</td></tr>`;
    r.floors[fl].forEach((g, i) => {
      const row = rows.find(x => x[0] === fl && x[1] === i + 1);
      const dwgs = Array.from(new Set(g.members.map(m => m.dwg)));
      const dl = dwgs.map(d => { const n = r.files.full[d] || r.files.full[d.split('-').pop()], u = n ? jissunUrl(dirOf(n), n) : ''; return u ? `<a href="${esc(u)}">${esc(d)}</a>` : esc(d); }).join('<br>');
      html += `<tr class="${row[9] === 'OK' ? '' : 'warn'}"><td>${row[1]}</td><td>${g.members.map(m => esc(m.sym) + (m.pos ? `(${esc(m.pos)})` : '')).join('<br>')}</td><td>${dl}</td><td>${esc(row[4]).replace(/ \/ /g, '<br>')}</td>` +
        `<td>${esc(row[5]).replace(/ \/ /g, '<br>')}</td><td>${esc(row[6])}</td><td>${esc(row[7]).replace(/ \/ /g, '<br>')}</td><td>${esc(row[8])}</td><td class="note">${esc(row[9])}</td></tr>`;
    });
    html += '</table></div>';
  });
  $('result').innerHTML = html;
}

// ---------- Excel ダウンロード ----------
// 工事名の選択(アプリ・図面・テキスト入力)。戻り値は選んだ工事名、やめたら null。図面の工事名が読めないときは「図面」を選べない
function chooseKojiName(app, dwg) {
  return new Promise(resolve => {
    const radios = [...document.querySelectorAll('input[name="koji-choice"]')], pick = v => radios.forEach(r => { r.checked = r.value === v; });
    const text = $('koji-text'), dwgRadio = radios.find(r => r.value === 'dwg');
    $('koji-app').textContent = app || '(なし)';
    $('koji-dwg').textContent = dwg || '(図面から読めませんでした)';
    dwgRadio.disabled = !dwg; dwgRadio.closest('.koji-opt').classList.toggle('disabled', !dwg);
    text.value = ''; pick(app ? 'app' : dwg ? 'dwg' : 'text');
    const sel = () => (radios.find(r => r.checked) || {}).value;
    const sync = () => { $('koji-ok').disabled = sel() === 'text' && !text.value.trim(); };
    radios.forEach(r => { r.onchange = () => { sync(); if (r.value === 'text') text.focus(); }; });
    text.oninput = () => { pick('text'); sync(); };
    text.onfocus = () => { pick('text'); sync(); };
    text.onkeydown = e => { if (e.key === 'Enter' && !$('koji-ok').disabled) $('koji-ok').click(); };
    sync();
    $('koji-modal').classList.add('open');
    const done = v => { $('koji-modal').classList.remove('open'); resolve(v); };
    $('koji-ok').onclick = () => { const s = sel(); done(s === 'app' ? app : s === 'dwg' ? dwg : text.value.trim()); };
    $('koji-cancel').onclick = () => done(null);
  });
}
$('btn-excel').addEventListener('click', async () => {
  if (!state.res) return;
  const d = new Date(), p2 = n => String(n).padStart(2, '0');
  const stamp = `${d.getFullYear()}${p2(d.getMonth() + 1)}${p2(d.getDate())}_${p2(d.getHours())}${p2(d.getMinutes())}`;
  const name = `短管リスト_${state.kojiNo}_${state.res.setsu}_${stamp}.xlsx`;
  // Excel に表示する工事名を、アプリ(最初に選んだ工事)・図面の表題欄・テキスト入力の三択で選ぶ(2026-11-26 ユーザー指示)。やめるとダウンロードしない
  const kojiName = await chooseKojiName(state.kojiName, state.res.koji_dwg);
  if (kojiName === null) return;
  try {
    busy('Excelを作っています…', 0);
    const blob = await TankanExcel.build({
      res: state.res, kojiName,
      chumon: (state.orders && state.orders.chumon) || [],
      link: n => fileUrl(dirOf(n), n), onProgress: (msg, r) => busy(msg, r),
    });
    const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = name; a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 10000);
    const rows = [['階', '番号', '柱符号', '図面番号', 'サイズ', 'コラム長さ', '仕上がり', '板マーク', '重量', '状態']].concat(tableRows());
    apiPostQuiet({ action: 'download', factory: state.factory, rows: [[`${state.kojiNo} ${state.kojiName} ${state.res.setsu}  ${name}`]].concat(rows) });
  } catch (e) {
    await notice('Excelを作れませんでした', String(e && e.message || e));
  } finally { idle(); }
});

// ---------- リセット ----------
$('btn-reset').addEventListener('click', async () => {
  if (state.res && !(await confirm2('リセット', '読んだ図面と結果を消して、最初からやり直します。', 'リセットする', 'やめる'))) return;
  state.files = []; state.res = null; state.orders = null; state.server = null; state.root = null;
  renderServer(); render();
});

loadSettings();
if (canUseWorker()) preloadPy();   // Python の準備は、工場・工事を選んでいる間に裏で済ませる
