// 製品別金物リスト(tdf) — 画面の動き。抽出は extract.js、Excelは excel.js。
// 仕様: docs/apps/tdf-kanamono-list.md
'use strict';

// GASのウェブアプリURL(スプレッドシート「製品別金物一覧アプリ」の gas/Code.gs をデプロイしたもの)。空の間は工事リストを読めない
const GAS_URL = 'https://script.google.com/macros/s/AKfycbyKURzPEeCi9kQ7Pfb_WXBJ7ntKNCwSzK9cWkT_YWGrHdAyF4SVBgix4VlSUlVVKUktzg/exec';
const EXCELJS_URL = 'https://cdnjs.cloudflare.com/ajax/libs/exceljs/4.4.0/exceljs.min.js';
const LS_KEY = 'tdf-kanamono-list:last';
const LS_SETTINGS = 'tdf-kanamono-list:settings';   // 前回GASから読んだ工事リスト・サーバー(開いたらすぐ出し、裏で最新に置き換える。2026-11-21)

const state = {
  factory: '', kojiNo: '', kojiName: '',
  kojiList: [], servers: [],
  tdfs: [],          // {id, fileName, path, res}
  server: null, root: null,   // ① サーバー選択で決めたサーバーと、その「①進行中工事」
  started: false,
};
let nextId = 1;

// ---------- 共通 ----------
const $ = id => document.getElementById(id);
function esc(s) { return String(s === null || s === undefined ? '' : s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])); }
function toast(msg, type) {
  const t = $('toast'); t.textContent = msg; t.className = 'show' + (type === 'error' ? ' error' : '');
  clearTimeout(toast._t); toast._t = setTimeout(() => { t.className = ''; }, 4000);
}
// ratio(0〜1)を渡すとデータバーで進み具合を出す。渡さなければバーは出さない
function busy(msg, ratio) {
  $('status-text').textContent = msg || '処理中…';
  const has = typeof ratio === 'number';
  $('status-progress').hidden = !has;
  if (has) { const pc = Math.max(0, Math.min(100, Math.round(ratio * 100))); $('status-bar').style.width = pc + '%'; $('status-pct').textContent = pc + '%'; }
  $('status-overlay').classList.remove('picking');
  $('status-overlay').classList.add('open');
}
// ファイルを選ぶ画面(② )を開いている間の表示(2026-12-22 ユーザー指示「まだ取り込んでないのに『読み込んでいます』は噓っぽい」)。
// 選んでいる間は「TDFを選んでください」(くるくる無し)。「開く」を押しても、ブラウザは全ファイルを渡し終えるまで知らせてこないので、
// 選ぶ画面が閉じて操作がこの画面に戻ったこと(focus か、画面の上でマウスが動いたこと)を合図に「TDFを読み込んでいます…」に変える。
// キャンセルのときに一瞬見えないよう、合図から0.3秒待つ。返り値は後片付け(ファイルを受け取った・キャンセルした ときに呼ぶ)
function busyPicking() {
  busy('TDFを選んでください');
  const sub = document.createElement('div'); sub.className = 'status-sub'; sub.textContent = '(「開く」を押したあとは、そのままお待ちください)';
  $('status-text').appendChild(sub);
  $('status-overlay').classList.add('picking');
  let left = !document.hasFocus(), timer = 0;   // left: 選ぶ画面が開いて、この画面から操作が離れた(離れる前のマウスの動きは合図にしない)
  const onBlur = () => { left = true; };
  const onBack = () => { if (left && !timer) timer = setTimeout(() => busy('TDFを読み込んでいます…'), 300); };
  window.addEventListener('blur', onBlur); window.addEventListener('focus', onBack); document.addEventListener('pointermove', onBack);
  return () => { clearTimeout(timer); window.removeEventListener('blur', onBlur); window.removeEventListener('focus', onBack); document.removeEventListener('pointermove', onBack); };
}
function idle() { $('status-overlay').classList.remove('open'); loadT0 = 0; }
// TDFの取り込み(2026-12-21 ユーザー指示「取り込んでから読み取り開始までにラグがあり、多くの図面ではフリーズしたように見える」):
// 取り込んだらすぐ「TDFを読み込んでいます…」を出して画面に描かせ、「長さを読んでいます…」に移る前に最低1秒は出しておく
const paint = () => new Promise(r => requestAnimationFrame(() => setTimeout(r, 0)));   // 出した文を画面に描かせてから次へ
let loadT0 = 0;
async function startTdfLoading() { busy('TDFを読み込んでいます…'); loadT0 = performance.now(); await paint(); }
async function holdTdfLoading() { if (loadT0) { const w = 1000 - (performance.now() - loadT0); if (w > 0) await new Promise(r => setTimeout(r, w)); } }
// lines: true = 書いた改行の位置だけで改行する(文の途中で折り返さない。枠は文の長さに合わせて広げる。2026-11-20 ユーザー指示)
function notice(title, body, lines) {
  return new Promise(resolve => {
    $('notice-title').textContent = title; $('notice-body').textContent = body;
    $('notice-modal').querySelector('.dialog').classList.toggle('lines', !!lines);
    $('notice-modal').classList.add('open');
    $('notice-ok').onclick = () => { $('notice-modal').classList.remove('open'); resolve(); };
  });
}
// 2つのボタンの確認。戻り値 true = okLabel / false = cancelLabel
function confirm2(title, body, okLabel, cancelLabel) {
  return new Promise(resolve => {
    $('notice-title').textContent = title; $('notice-body').textContent = body;
    $('notice-ok').textContent = okLabel; $('notice-cancel').textContent = cancelLabel; $('notice-cancel').style.display = '';
    $('notice-modal').querySelector('.dialog').classList.remove('lines');   // 前のお知らせの改行の設定を残さない
    $('notice-modal').classList.add('open');
    const done = v => { $('notice-modal').classList.remove('open'); $('notice-ok').textContent = 'OK'; $('notice-cancel').style.display = 'none'; resolve(v); };
    $('notice-ok').onclick = () => done(true); $('notice-cancel').onclick = () => done(false);
  });
}
// Excelダウンロード後の案内(図番・製品名のリンクの注意)。「閉じる」で閉じる(2026-11-25 ユーザー指示)
function linkNotice() {
  return new Promise(resolve => {
    $('link-notice').classList.add('open');
    $('link-notice-close').focus();
    $('link-notice-close').onclick = () => { $('link-notice').classList.remove('open'); resolve(); };
  });
}
async function apiGet(action, params) {
  if (!GAS_URL) throw new Error('GASのURLが未設定です');
  const q = Object.entries(params || {}).map(([k, v]) => '&' + k + '=' + encodeURIComponent(v)).join('');
  const r = await fetch(GAS_URL + '?action=' + encodeURIComponent(action) + q);
  const j = await r.json(); if (j.status !== 'success') throw new Error(j.message || 'GASエラー'); return j;
}
// ---------- 注文書(切板の手配書。GAS が符号ごとに合計して返す。2026-11-25 ユーザー指示) ----------
// 工事番号ごとに1回だけ読む。結果 {koji, name, updated, marks} / 読めなければ {koji, error}。読み終わったものは ordersData に入る
const ordersPromise = new Map(), ordersData = new Map();
function ordersFor(koji) {
  koji = String(koji || '').trim();
  if (!koji) return Promise.resolve(null);
  if (!ordersPromise.has(koji)) {
    ordersPromise.set(koji, apiGet('orders', { koji }).then(j => {
      if (!j.marks) throw new Error('GASが古いため読めません(Code.gs の貼り替えが必要です)');
      return j;
    }).catch(e => ({ koji, error: e.message })).then(o => { ordersData.set(koji, o); return o; }));
  }
  return ordersPromise.get(koji);
}
// 製品の工事番号(次の加工予定は工事ごと、それ以外は選んだ工事)の注文書(読めていなければ null)
const kojiOf = t => t.koji || state.kojiNo;
const ordersOf = koji => { const o = ordersData.get(koji); return o && o.marks ? o : null; };
// BH の表記から作った板(extract.js が bh: true を付けた行)で、符号が注文書(切板CSV)に無いものは備考の最後に「要確認(BH手配)」
// (2026-12-10 ユーザー指示「BH で手配されて切板対応しない場合がある」→「注文書に無い符号へ特記を付ける」)。注文書が読めないときは何もしない。1つの行に1回だけ
function markBh(items, marks) {
  if (!marks) return;
  items.forEach(it => { if (it.bh && !it.bhNoted && it.name && !marks[it.name]) { it.note = (it.note ? it.note + '・' : '') + '要確認(BH手配)'; it.bhNoted = true; } });
}
// 板厚の候補がある行(extract.js の tOpts。BT の下に W・FK の無い符号が2つ並び、どちらがウェブ・フランジか図面で決められないもの)は、
// 注文書(切板CSV)のその符号の板厚が候補にあれば、サイズを「PL-板厚」にする(2026-12-16 ユーザー指示「注文書で板厚を合致させて」、桜島 3B-02 の OBBY97・OBBY96)。
// 注文書が読めない・符号が無い・板厚が候補に無いときは「PL-9/12」のまま
function setOrderThick(items, marks) {
  if (!marks) return;
  items.forEach(it => {
    if (!it.tOpts || !it.name || !marks[it.name]) return;
    const t = parseFloat(marks[it.name].t);
    if (it.tOpts.some(x => Math.abs(x - t) < 0.01)) { it.size = 'PL-' + t; delete it.tOpts; }
  });
}
// 注文書と板厚・形状(縦×横)が違う切板は、備考の最後に「板厚不一致」「形状不一致」(2026-12-23 ユーザー指示。赤文字)。1つの行に1回だけ(備考を直したら戻さない)
function markDiff(items, marks) {
  if (!marks) return;
  items.forEach(it => {
    if (it.diffNoted) return;
    const d = KanamonoExcel.orderDiff(it, marks); if (!d.length) return;
    it.note = (it.note ? it.note + '・' : '') + d.join('・'); it.diffNoted = true;
  });
}
const DIFF_RE = /板厚不一致|形状不一致/;
// 総まとめの備考: 不一致の部分だけ赤
const noteHtml = s => String(s || '').split('・').map(x => DIFF_RE.test(x) ? `<span class="diff">${esc(x)}</span>` : esc(x)).join('・');
// 注文書を読めたら行に反映する(板厚の候補 → BH手配 → 板厚・形状の不一致 の順)
function applyOrders(items, marks) { setOrderThick(items, marks); markBh(items, marks); markDiff(items, marks); }
// 利用記録は画面に何も出さない(成功・失敗とも)。docs/know-how/usage-log-hidden-check.md
function apiPostQuiet(payload) {
  if (!GAS_URL) return;
  try { fetch(GAS_URL, { method: 'POST', headers: { 'Content-Type': 'text/plain;charset=utf-8' }, body: JSON.stringify(payload) }).catch(() => {}); } catch (e) { /* 記録の失敗は無視 */ }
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

// 工事リスト・サーバーを画面に入れる。first = 最初の1回(前回選んだ工事・工場を選んでおく)。2回目以降は今選んでいる工事を残す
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
// 前回の工事リストがあれば、それをすぐ出して返す(GASの返事を待たない。GASは1〜4秒かかる)。裏でGASから読み、変わっていれば置き換える
async function loadSettings() {
  let cached = null;
  try { cached = JSON.parse(localStorage.getItem(LS_SETTINGS) || 'null'); } catch (e) { cached = null; }
  if (cached && Array.isArray(cached.koji)) applySettings(cached, true); else cached = null;
  const fresh = apiGet('settings').then(j => {
    const v = { koji: j.koji || [], servers: j.servers || [] };
    try { localStorage.setItem(LS_SETTINGS, JSON.stringify(v)); } catch (e) { /* なし */ }
    if (!cached || JSON.stringify(v) !== JSON.stringify({ koji: cached.koji || [], servers: cached.servers || [] })) applySettings(v, !cached);
  }).catch(e => {
    if (cached) return;   // 前回の工事リストで続けられる
    $('koji-select').innerHTML = '<option value="" disabled selected>工事リストを読めませんでした</option>';
    $('koji-msg').textContent = e.message + '(GASのURLを設定するまでは開始できません)';
    updateStartBtn();
  });
  if (!cached) await fresh;
}
$('start-btn').addEventListener('click', () => {
  const no = $('koji-select').value, k = state.kojiList.find(x => x.no === no);
  state.kojiNo = no; state.kojiName = k ? k.name : '';
  try { localStorage.setItem(LS_KEY, JSON.stringify({ kojiNo: no, factory: state.factory })); } catch (e) { /* なし */ }
  apiPostQuiet({ action: 'start', koji: state.kojiName, factory: state.factory });
  $('koji-label').textContent = `${state.factory}工場 / ${state.kojiNo} ${state.kojiName}`;
  moveManualButtonToHeader();   // 起動画面を閉じる前に呼ぶ(カードの中の位置から動かすため)
  $('start-modal').classList.add('hidden');
  document.body.classList.add('app-started'); state.started = true;
  renderServer();
  render();
  ordersFor(state.kojiNo).then(() => renderKeepFocus());
});
$('btn-change').addEventListener('click', () => { $('start-modal').classList.remove('hidden'); });
$('start-cancel-btn').addEventListener('click', () => { $('start-modal').classList.add('hidden'); });

// ---------- アプリ説明書(manual/p-N.jpg。作り方は docs/manual-draft-kanamono/README.md) ----------
// ページ数を変えたら MANUAL_PAGES、画像を差し替えたら MANUAL_V も直す
const MANUAL_PAGES = 13, MANUAL_V = '20261126b';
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
// ---------- 学習済み図面(2026-12-01 ユーザー指示) ----------
// スプレッドシートの「学習済み図面」シート(工事番号・工事名・部位・図番・ファイル数・学習日、最終行 = 合計学習済み図面総数)を GAS から読んで表で出す
// 表示の段階(2026-12-01 ユーザー指示): 'koji' = 工事名ごと(最初)・'part' = 工事名|部位ごと(見出し「部位」)・'all' = 図番ごと(見出し「図番」、全部の行)。
// 見出し「工事名」は工事名ごとに戻す(工事名ごとのときは何もしない)。部位・図番の欄が空のときはファイル数を合計する
let trainedRows = null, trainedLevel = 'koji';
function renderTrained() {
  const body = $('trained-body'), rows = trainedRows;
  if (!rows || rows.length < 2) { body.textContent = '学習済み図面はまだありません。'; return; }
  const head = rows[0], isTotal = r => /合計/.test(r[0]);
  const data = rows.slice(1).filter(r => !isTotal(r));
  // 列は見出しで探す: ファイル数(無ければ最後の列)・学習日(F列。2026-12-01 ユーザー指示。まとめた行は一番遅い日)
  const nCol = head.length, iDate = head.indexOf('学習日'), iNum = head.indexOf('ファイル数') >= 0 ? head.indexOf('ファイル数') : nCol - 1;
  const keyLen = trainedLevel === 'koji' ? 2 : trainedLevel === 'part' ? 3 : iNum;   // 工事番号・工事名 / + 部位 / 全部
  const num = v => Number(String(v).replace(/[^0-9.]/g, '')) || 0;
  const dkey = v => (String(v).match(/[0-9]+/g) || []).map(x => x.padStart(4, '0')).join('');   // 2026/11/5 と 2026/11/20 を比べられるように
  const later = (a, b) => (dkey(b) > dkey(a) ? b : a);
  const groups = [], at = new Map();
  data.forEach(r => {
    const k = r.slice(0, keyLen).join('\t');
    if (!at.has(k)) { const g = head.map((_, c) => c < keyLen ? r[c] : c === iNum ? 0 : ''); at.set(k, g); groups.push(g); }
    const g = at.get(k);
    g[iNum] += num(r[iNum]);
    // まとめた行の次の欄に、中の値を「、」でつないで出す(2026-12-15 ユーザー指示): 工事名ごと → 部位「柱、大梁、小梁」、部位ごと → 図番「1C、2C」
    if (keyLen < iNum && r[keyLen]) { const xs = g[keyLen] ? g[keyLen].split('、') : []; if (!xs.includes(r[keyLen])) g[keyLen] = xs.concat(r[keyLen]).join('、'); }
    if (iDate >= 0) g[iDate] = later(g[iDate], r[iDate] || '');
  });
  const total = data.reduce((a, r) => a + num(r[iNum]), 0);
  const lastDate = iDate >= 0 ? data.reduce((a, r) => later(a, r[iDate] || ''), '') : '';
  const lv = { '工事名': 'koji', '部位': 'part', '図番': 'all' };
  // 学習日の列は表に出さず、最終学習日だけを閉じるボタンの左に文字で出す。工事番号の列も出さない(まとめ方は今のまま。2026-12-15 ユーザー指示)
  const iKoji = head.indexOf('工事番号');
  const cols = head.map((_, i) => i).filter(i => i !== iDate && i !== iKoji);
  let h = '<table><thead><tr>' + cols.map(i => { const c = head[i]; return lv[c] ? '<th class="lv' + (lv[c] === trainedLevel ? ' on' : '') + '" data-lv="' + lv[c] + '" title="クリックで切り替え">' + esc(c) + '</th>' : '<th>' + esc(c) + '</th>'; }).join('') + '</tr></thead><tbody>';
  // つないだ欄は「、」の後ろだけで折り返す(図番の途中で切らない)
  const cell = (g, i) => i === keyLen && i < iNum ? '<td class="joined">' + String(g[i]).split('、').map(x => '<span>' + esc(x) + '</span>').join('、') + '</td>'
    : '<td' + (i === iNum ? ' class="num"' : '') + '>' + esc(g[i]) + '</td>';
  groups.forEach(g => { h += '<tr>' + cols.map(i => cell(g, i)).join('') + '</tr>'; });
  h += '<tr class="total"><td colspan="' + cols.filter(i => i < iNum).length + '">合計学習済み図面総数</td><td class="num">' + total + '枚</td>' +
    cols.filter(i => i > iNum).map(() => '<td></td>').join('') + '</tr>';
  $('trained-last').textContent = lastDate ? '最終学習日: ' + lastDate : '';
  body.innerHTML = h + '</tbody></table>';
  body.scrollTop = 0;
  body.querySelectorAll('th.lv').forEach(th => th.addEventListener('click', () => { if (th.dataset.lv === trainedLevel) return; trainedLevel = th.dataset.lv; renderTrained(); }));
}
async function openTrained() {
  const body = $('trained-body');
  body.textContent = '読み込み中…';
  $('trained-last').textContent = '';
  $('trained-overlay').classList.add('open');
  $('trained-close').focus();
  trainedLevel = 'koji';
  try {
    trainedRows = (await apiGet('trained')).rows || [];
    renderTrained();
  } catch (e) {
    body.textContent = '読み込めませんでした: ' + e.message;
  }
}
function closeTrained() { $('trained-overlay').classList.remove('open'); }
$('trained-btn').addEventListener('click', openTrained);
$('trained-close').addEventListener('click', closeTrained);
document.addEventListener('keydown', e => { if (e.key === 'Escape' && $('trained-overlay').classList.contains('open')) closeTrained(); });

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
  if (!first.width) return;   // 起動画面を出さずに始めたとき(次の加工予定)は、動かさずに置くだけ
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

// Excelのリンク(file://)
function fileUrl(dir, name) {
  if (!dir) return '';
  const n = dir.replace(/\\/g, '/').replace(/\/+$/, '');
  const path = n + '/' + name;
  return (/^\/\//.test(n) ? 'file:' + path : 'file:///' + path.replace(/^\/+/, '')).replace(/ /g, '%20');
}
// 画面の図番クリック(jissun:// → パソコン側のPowerShellの設定で実寸法師が開く)
function jissunUrl(dir, name) {
  if (!dir) return '';
  const segs = (dir.replace(/\\/g, '/').replace(/^\/+/, '').replace(/\/+$/, '') + '/' + name).split('/');
  return 'jissun://' + segs.map(s => encodeURIComponent(s)).join('/');
}

// ---------- サーバーの「①進行中工事」(ブラウザに覚える) ----------
// 1回開いたものを使い回す(2026-11-25。以前は読み書きのたびに開き直していた)。開けなかったら次は開き直す
let idbPromise = null;
function idb() {
  if (!idbPromise) {
    idbPromise = new Promise((res, rej) => { const r = indexedDB.open('tdf-kanamono-list', 1); r.onupgradeneeded = () => r.result.createObjectStore('kv'); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
    idbPromise.catch(() => { idbPromise = null; });
  }
  return idbPromise;
}
async function idbGet(k) { const d = await idb(); return new Promise(res => { const q = d.transaction('kv').objectStore('kv').get(k); q.onsuccess = () => res(q.result); q.onerror = () => res(undefined); }); }
async function idbSet(k, v) { const d = await idb(); return new Promise(res => { const t = d.transaction('kv', 'readwrite'); t.objectStore('kv').put(v, k); t.oncomplete = () => res(); t.onerror = () => res(); }); }

// サーバーのフォルダの確認が返らないことがある(2026-11-24・11-26 本社で再発。覚えたフォルダの queryPermission が返らず、ボタンが無反応になった)。
// 待ち時間の上限を付け、上限を超えたら TIMEOUT を返す(元の処理は止められないので、待つのをやめるだけ)
const TIMEOUT = Symbol('timeout'), ROOT_WAIT_MS = 10000;
const withTimeout = (p, ms) => Promise.race([p, new Promise(res => setTimeout(() => res(TIMEOUT), ms))]);
// サーバーの「①進行中工事」(初回だけ選んで、ブラウザに覚える)
// 目印ファイル: ①進行中工事 の直下にある「_○○サーバー…」のファイルの ○○ (tdf-master-web と同じ)
async function readMarks(dir) {
  const out = [];
  try { for await (const e of dir.values()) { if (e.kind !== 'file') continue; const m = e.name.normalize('NFKC').match(/^_(.+?)サーバー/); if (m && !out.includes(m[1])) out.push(m[1]); } } catch (e) { /* 読めなければ目印なし */ }
  return out;
}
// 覚えている(または選んだ)フォルダが、そのサーバーの ①進行中工事 か。'ok' / 'wrong'(別のサーバーの目印) / 'unknown'(目印なし) / 'timeout'(読めずに上限を超えた)
async function checkRoot(h, sv) {
  const marks = await withTimeout(readMarks(h), ROOT_WAIT_MS);
  if (marks === TIMEOUT) return 'timeout';
  if (marks.includes(sv.name)) return 'ok';
  return marks.length ? 'wrong' : 'unknown';
}
// サーバーの「①進行中工事」(通常は初回だけ選んで、ブラウザに覚える)。
// 2026-11-20 ユーザー指示: tottori-production-status から飛んだとき(#plan。鳥取専用)だけは、覚えたフォルダを使わず毎回選ぶ(forcePick)。
// 2026-11-19: 本社を覚えたあと鳥取を選ぶと、選ぶ画面が本社の①進行中工事から開き、同じ名前なので本社を鳥取として覚えてしまうことがあった。
// 目印ファイルと「別のサーバーとして覚えたフォルダと同じでないか」で確かめる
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
  if (!stuck && chk !== 'timeout')
    await notice(forcePick ? `${sv.name}サーバーの「①進行中工事」を選びます` : `${sv.name}サーバーの「①進行中工事」を覚えます`, `次の画面で、${sv.name}サーバーの「①進行中工事」フォルダを選んでください${forcePick ? '' : '(最初の1回だけ)'}。\n画面は前に開いた場所から開くので、別のサーバーのフォルダを選ばないよう、場所を確かめてください。`);
  // id は英数字・_・- だけ(32文字まで)。日本語を入れると開かずにエラーになる(2026-11-19、「root-本社」で開かなかった)
  const pid = 'root' + Math.max(0, state.servers.findIndex(x => x.name === sv.name));
  for (;;) {
    let h;
    try { h = await window.showDirectoryPicker({ id: pid, mode: 'read' }); }
    catch (e) { if (e && e.name !== 'AbortError') toast('フォルダを選ぶ画面を開けませんでした: ' + e.message, 'error'); return null; }
    // 別のサーバーとして覚えたフォルダと同じなら選び直し
    let same = '';
    for (const o of state.servers) {
      if (o.name === sv.name) continue;
      const oh = await idbGet('root:' + o.name);
      try { if (oh && (await withTimeout(h.isSameEntry(oh), ROOT_WAIT_MS)) === true) same = o.name; } catch (e) { /* 比べられなければ別とみなす */ }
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
    toast(forcePick ? `${sv.name}サーバーの「${h.name}」を選びました` : `${sv.name}サーバーの「${h.name}」を覚えました`);
    return h;
  }
}
// ① サーバーのボタン: 使うサーバーを決め、その「①進行中工事」を覚える(フォルダはたどらない)。
// 選んだら、もう一方のボタンはリセットするまで押せない
async function selectServer(sv) {
  if (state.server) return false;
  // tottori から飛んだとき(#plan)は、毎回 ①進行中工事 を選び、選んだらそのままTDFを読む(2026-11-20 ユーザー指示。サーバーは本社・鳥取どちらも可)
  const root = await getRoot(sv, true, !!PLAN); if (!root) return false;
  state.server = sv; state.root = root;
  renderServer(); render();
  if (PLAN) await runPlan(PLAN);
  return true;
}
function renderServer() {
  const box = $('server-btns');
  box.innerHTML = '';
  // 並びは本社 → 夢前 → 鳥取(ユーザー指定。設定シートの順には左右されない)、それ以外は後ろ
  const ORDER = ['本社', '夢前', '鳥取'], rank = n => { const i = ORDER.indexOf(n); return i < 0 ? 99 : i; };
  state.servers.slice().sort((a, b) => rank(a.name) - rank(b.name)).forEach(sv => {
    const b = document.createElement('button');
    b.type = 'button'; b.className = 'big-btn server' + (state.server && state.server.name === sv.name ? ' selected' : '');
    b.textContent = `① ${sv.name}サーバー`;
    b.disabled = !!state.server && state.server.name !== sv.name;
    b.addEventListener('click', async () => {
      if (state.server || box.classList.contains('busy')) return;
      // 押したことが分かるように「確認中…」を出し、終わるまで他のサーバーのボタンも押せなくする(2026-11-26 ユーザー指示)
      box.classList.add('busy'); b.textContent = `${sv.name}サーバーを確認中…`;
      box.querySelectorAll('button').forEach(x => { if (x !== b) x.disabled = true; });
      try { await selectServer(sv); } finally { box.classList.remove('busy'); renderServer(); }
    });
    box.appendChild(b);
  });
  $('repick-root').style.display = state.server ? '' : 'none';
}
// 覚えている ①進行中工事 を選び直す(選んでいるサーバーの分)
$('repick-root').addEventListener('click', async () => {
  if (!state.server) return;
  const root = await getRoot(state.server, true, true);
  if (root) { state.root = root; renderServer(); }
});
// 選んだファイルが ①進行中工事 のどこにあるかを受け取り、設定シートF列のパスとつなぐ(①進行中工事 の外なら '')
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
// ② ファイル選択: ①進行中工事 から開くファイル選択の画面でTDFを選ぶ
async function pickFiles() {
  if (!state.started) { toast('先に工場と工事を選んでください', 'error'); return; }
  if (!window.showOpenFilePicker) { $('file-input').click(); return; }  // 古いブラウザ: リンクなしで取り込む
  if (!state.server || !state.root) { toast('先に ① でサーバーを選んでください', 'error'); return; }
  if (!(await ensureRootPermission())) { toast('「①進行中工事」を読む許可がありません。① サーバー選択からやり直してください', 'error'); return; }
  let handles;
  const startIn = await lastPickDir();
  // 「開く」を押してから handles が返るまで、ブラウザが全ファイルを調べる間は何も知らせが来ない(枚数が多いと長い)。
  // 選んでいる間は「TDFを選んでください」、選ぶ画面が閉じたら「TDFを読み込んでいます…」。キャンセルなら消す(2026-12-22 ユーザー指示)
  const donePicking = busyPicking();
  try {
    handles = await window.showOpenFilePicker({ id: 'tdf' + Math.max(0, state.servers.findIndex(x => x.name === state.server.name)), startIn, multiple: true,
      types: [{ description: 'TDFファイル', accept: { 'application/octet-stream': ['.tdf'] } }], excludeAcceptAllOption: false });
  } catch (e) { donePicking(); idle(); if (e && e.name !== 'AbortError') toast('ファイルを選ぶ画面を開けませんでした: ' + e.message, 'error'); return; }
  donePicking();
  await startTdfLoading();   // ファイルの場所を調べる間も出す
  const items = [];
  try { for (const h of handles) items.push({ file: await h.getFile(), path: await pathOf(h) }); } catch (e) { idle(); toast('選んだファイルを開けませんでした: ' + e.message, 'error'); return; }
  // 前回開いたところを覚える(①進行中工事 の中のファイルだけ。サーバーごとではなく最後の1つ)
  if (handles.length && items[0].path) await idbSet('lastPick', { server: state.server.name, handle: handles[0] });
  await importWithNotice(items);
}
// ② の画面を開く場所(2026-11-19 ユーザー指示): 前回選んだファイルのフォルダ。
// ただし前回と選んだサーバーが違う・前回のファイルが今の ①進行中工事 の外のときは、今までどおり ①進行中工事
async function lastPickDir() {
  try {
    const last = await idbGet('lastPick');
    if (!last || !last.handle || last.server !== state.server.name) return state.root;
    const rel = await withTimeout(state.root.resolve(last.handle), 3000);   // 返らなければ ①進行中工事 から開く
    if (!rel || rel === TIMEOUT) return state.root;
    return last.handle;   // ファイルを渡すと、そのファイルのあるフォルダから開く
  } catch (e) { return state.root; }
}
async function importWithNotice(items) {
  items = items.filter(it => /\.tdf$/i.test(it.file.name));
  if (!items.length) { idle(); return; }
  const noLink = items.filter(it => !it.path).map(it => it.file.name);
  await importItems(items);
  if (noLink.length) await notice('リンクを付けられなかったTDF', noLink.join('\n') + '\n\n選んだサーバーの「①進行中工事」の中のファイルではないため、場所が分かりません。図番を押しても実寸法師は開きません(Excelにもリンクは付きません)。\n「リセット」を押してから ① で正しいサーバー(このTDFがあるサーバー)を選び、「② ファイル選択」から選び直してください。');
}

// ---------- 断面図だけの図面(2026-12-09 ユーザー指示。桜島 3G-17A) ----------
// 製品の行が無く断面図だけの図面(extract の sectionOnly)は、図番の末尾の文字(A・B・a・あ など)を取った図番の図面(元の図面)に付けて、1枚として読む。
// 元の図面が取り込んだ中に無ければ、サーバーの「①進行中工事」の中で同じフォルダ → 上のフォルダ(工事のフォルダまで)の順に図番で探す。
// 元の図面だけを取り込んだときも、同じフォルダの断面図だけの図面(元の図番 + 末尾の文字)を探して付ける
const zkey = z => nk(z).toUpperCase();
const RE_SUFFIX = /^(?:[A-Za-z]|[ぁ-ゖ]|[ァ-ヶ]){1,2}$/;
const isKidOf = (kidZuban, parentZuban) => { const k = zkey(kidZuban), p = zkey(parentZuban); return !!p && k.startsWith(p) && RE_SUFFIX.test(k.slice(p.length)); };
// サーバーの場所(「\\srv\…\①進行中工事\工事\…」)→「①進行中工事」からのフォルダの並び
function segsOfPath(path) {
  if (!path || !state.server) return null;
  const base = state.server.path.replace(/[\\/]+$/, '');
  if (!path.startsWith(base)) return null;
  return path.slice(base.length).split(/[\\/]+/).filter(Boolean);
}
// 1回の取り込みの間、サーバーのフォルダの一覧と、断面図だけの図面かどうかを覚えておく(2026-12-21。同じフォルダの図面を N 枚取り込むと、
// 同じ一覧を N 回取っていた)。取り込みの最初に new Map()、最後に null(次の取り込みではサーバーの今の中身を見る)
let dirCache = null;
const cached = (key, make) => { if (!dirCache) return make(); if (!dirCache.has(key)) dirCache.set(key, make()); return dirCache.get(key); };
// フォルダの中の TDF(下のフォルダは見ない)→ [{ name, zuban, date, h }]。フォルダが無ければ null
function filesInDir(segs) {
  return cached('dir:' + segs.join('/'), async () => {
    let dir; try { dir = await dirAt(state.root, segs); } catch (e) { return null; }
    const out = [];
    try { for await (const e of dir.values()) { if (e.kind !== 'file') continue; const z = zubanOf(e.name); if (z) out.push({ name: e.name, zuban: z.zuban, date: z.date, h: e }); } }
    catch (e) { return null; }   // 一覧を読めないフォルダは、無いフォルダと同じに扱う(以前は取り込み全体が黙って止まった)
    return out;
  });
}
// フォルダの中の TDF で、図番が want に合うもの。同じ図番は日付の新しいもの
function pickTdfs(files, want) {
  const out = {};
  (files || []).forEach(e => { if (want(e.zuban) && (!out[e.zuban] || e.date > out[e.zuban].date)) out[e.zuban] = e; });
  return Object.values(out);
}
// 元の図面の同じフォルダの、断面図だけの図面 → [{name, buf}]
async function kidsInDir(segs, parentZuban, skipNames) {
  if (!state.root || !segs) return [];
  const out = [];
  for (const c of pickTdfs(await filesInDir(segs), z => isKidOf(z, parentZuban))) {
    if (skipNames.includes(c.name)) continue;
    const k = await cached('kid:' + segs.join('/') + '/' + c.name, async () => {
      try {
        const buf = await (await c.h.getFile()).arrayBuffer();
        return KanamonoExtract.extract(buf, c.name).sectionOnly ? { name: c.name, buf } : null;
      } catch (e) { return null; }   // 読めないファイルは飛ばす
    });
    if (k) out.push(k);
  }
  return out;
}
// 断面図だけの図面の元の図面を、同じフォルダ → 上のフォルダ(工事のフォルダまで)の順に探す → {file, path} | null
async function findParent(segs, parentZuban) {
  if (!state.root || !segs || !segs.length) return null;
  const want = z => zkey(z) === zkey(parentZuban);
  for (let n = segs.length; n >= 1; n--) {
    const out = {};
    if (n === segs.length) { const fs = await filesInDir(segs); if (!fs) continue; pickTdfs(fs, want).forEach(c => { out[zkey(parentZuban)] = [{ segs: segs.concat(c.name), date: c.date }]; }); }
    else { let dir; try { dir = await dirAt(state.root, segs.slice(0, n)); } catch (e) { continue; } await indexTdfs(dir, segs.slice(0, n), out, () => {}, null, () => !!out[zkey(parentZuban)]); }
    const c = (out[zkey(parentZuban)] || []).slice().sort((a, b) => b.date.localeCompare(a.date))[0];
    if (c) {
      const file = await (await fileAt(state.root, c.segs)).getFile();
      return { file, path: [state.server.path.replace(/[\\/]+$/, '')].concat(c.segs.slice(0, -1)).join('\\') };
    }
  }
  return null;
}

async function importItems(items) {
  const errors = [], excluded = new Set(), included = new Set(), warns = [], infos = [];
  // 1. 全部を読み、断面図だけの図面(kids)と、それ以外(元の図面になりうるもの)に分ける
  if (!loadT0) await startTdfLoading();
  await holdTdfLoading();   // 「◯/◯枚目」に移る前に、「TDFを読み込んでいます…」だけの表示を最低1秒出す(2026-12-22 ユーザー指示)
  const reads = [];
  dirCache = new Map();
  try {
    for (const [ri, { file: f, path }] of items.entries()) {
      busy(`TDFを読み込んでいます…\n${ri + 1}/${items.length}枚目 ${f.name}`, ri / items.length);
      await paint();   // 1枚ずつ画面を描き直す(読み取りの計算の間に固まって見えないように)
      try {
        if (state.tdfs.some(t => (t.fileName === f.name || (t.kids || []).includes(f.name)) && t.path === path)) { errors.push(`${f.name}: すでに取り込んでいます`); continue; }
        const buf = await f.arrayBuffer();
        const res0 = KanamonoExtract.extract(buf, f.name);
        reads.push({ f, path, buf, res0, kids: [], len: res0.sectionOnly ? null : prefetchLengths(buf, f.name, res0) });
      } catch (e) { errors.push(`${f.name}: 読めませんでした(${e.message})`); }
    }
    const zubanOfRead = r => r.res0.zuban || (zubanOf(r.f.name) || {}).zuban || '';
    const parentZ = r => r.res0.parentZuban || KanamonoExtract.parentZubanOf((zubanOf(r.f.name) || {}).zuban || '');
    const kids = reads.filter(r => r.res0.sectionOnly), mains = reads.filter(r => !r.res0.sectionOnly);
    const redo = [];   // 取り込み済みの図面に断面図だけの図面を足したもの
    for (const k of kids) {
      const pz = parentZ(k);
      const m = pz ? mains.find(r => zkey(zubanOfRead(r)) === zkey(pz)) : null;   // 元の図番が分からないときは、図番の無い図面と組み合わせない
      if (m) { m.kids.push({ name: k.f.name, buf: k.buf }); continue; }
      const t = pz ? state.tdfs.find(x => x.buf && zkey(x.res.zuban) === zkey(pz)) : null;
      if (t) { t.kidBufs = (t.kidBufs || []).concat([{ name: k.f.name, buf: k.buf }]); if (!redo.includes(t)) redo.push(t); continue; }
      busy(`${k.f.name} は断面図だけの図面です。元の図面(${pz})をサーバーで探しています…`, 0);
      let found = null;
      try { found = pz ? await findParent(segsOfPath(k.path), pz) : null; } catch (e) { found = null; }
      if (!found) { errors.push(`${k.f.name}: 断面図だけの図面です。元の図面(${pz || '図番不明'})が見つからないため取り込めません。元の図面も一緒に取り込んでください`); continue; }
      const buf = await found.file.arrayBuffer();
      const r = { f: found.file, path: found.path, buf, res0: KanamonoExtract.extract(buf, found.file.name), kids: [{ name: k.f.name, buf: k.buf }] };
      if (state.tdfs.some(t => t.fileName === r.f.name && t.path === r.path)) { errors.push(`${k.f.name}: 元の図面 ${r.f.name} はもう取り込んでいます。元の図面を「外す」で外してから、2つを一緒に取り込んでください`); continue; }
      mains.push(r);
      infos.push(`${k.f.name}(断面図だけの図面)の元の図面 ${r.f.name} をサーバーで見つけ、一緒に読みました`);
    }
    // 元の図面だけを取り込んだとき: 同じフォルダの断面図だけの図面を探して付ける
    for (const m of mains) {
      if (m.res0.sectionOnly || !m.path) continue;
      const z = zubanOfRead(m); if (!z) continue;
      const more = await kidsInDir(segsOfPath(m.path), z, m.kids.map(k => k.name).concat(kids.map(k => k.f.name)));
      more.forEach(k => { m.kids.push(k); infos.push(`${m.f.name} の断面図だけの図面 ${k.name} を同じフォルダで見つけ、一緒に読みました`); });
    }
    await holdTdfLoading();   // 「TDFを読み込んでいます…」は最低1秒出してから長さへ
    // 取り込み済みの図面に断面図を足して読み直す(枚数・備考の手直しは消える)
    for (const t of redo) {
      t.res = KanamonoExtract.extract(t.buf, t.fileName, t.kidBufs.map(k => k.buf));
      try { await applyMasterLengths(t.buf, t.fileName, t.res, (r, msg) => busy(`${msg}\n${t.fileName}`, r)); }
      catch (e) { warns.push(`${t.fileName}: 長さを tdf-master-web と同じ方法で読めませんでした(${e.message})。図面の寸法から読んだ長さを使います`); }
      t.res.products.forEach(p => p.items.forEach(it => { it.n0 = it.n; }));
      t.kids = t.kidBufs.map(k => k.name);
      infos.push(`${t.fileName} に断面図だけの図面 ${t.kids.join('・')} を付けて読み直しました(この図面の枚数・備考の手直しは元に戻ります)`);
    }
    // 2. 元の図面ごとに(断面図だけの図面を付けて)取り込む
    const total = mains.length || 1;
    const step = (i, r, msg) => busy(`${msg}\n${i + 1}/${total}枚目 ${mains[i].f.name}`, (i + r) / total);
    for (const [i, rd] of mains.entries()) {
      const { f, path, buf } = rd;
      step(i, 0, 'TDFを読み込んでいます…');
      try {
        const res = rd.kids.length ? KanamonoExtract.extract(buf, f.name, rd.kids.map(k => k.buf)) : rd.res0;
        // 工事名が違うTDFは取り込まないので、長さ(Python)を読む前に止める(2026-11-21。以前は長さを読んでから止めていた)
        const base = state.tdfs[0];
        if (base && base.res.koji !== res.koji) { errors.push(`${f.name}: 工事名が違うため取り込みません(「${res.koji || '不明'}」。取り込み済みは「${base.res.koji}」)`); continue; }
        // 長さは tdf-master-web と同じ方法で求める(2026-11-20 ユーザー指示)。読めなければ図面の寸法から読んだ長さのまま
        try { await applyMasterLengths(buf, f.name, res, (r, msg) => step(i, r, msg), rd.len); }
        catch (e) { warns.push(`${f.name}: 長さを tdf-master-web と同じ方法で読めませんでした(${e.message})。図面の寸法から読んだ長さを使います`); }
        // 製品は tdf-master-web の読み方でも探したうえで、どちらでも見つからなければ取り込まない(2026-11-27)
        if (!res.products.length) { errors.push(`${f.name}: 製品(「製品名 符号 N台」の行)が見つかりませんでした`); continue; }
        step(i, 1, 'TDFを読み込んでいます…');
        res.products.forEach(p => p.items.forEach(it => { it.n0 = it.n; }));
        state.tdfs.push({ id: nextId++, fileName: f.name, path: path || '', res, buf, kids: rd.kids.map(k => k.name), kidBufs: rd.kids });
        // 文言(2026-11-30 ユーザー指示「図面内の工事番号が相違(ポップアップで図番を報告)」、26-14 N2B-07 の表題欄「26-N14」)
        if (res.kojiNo && res.kojiNo !== state.kojiNo) warns.push(`${f.name}: 図面内の工事番号が相違(図番 ${res.zuban || '不明'}: 図面 ${res.kojiNo}・選んだ工事 ${state.kojiNo})`);
        res.excluded.forEach(x => excluded.add(x));
        (res.included || []).forEach(x => included.add(x));
        res.warnings.forEach(w => warns.push(`${f.name}: ${w}`));
      } catch (e) { errors.push(`${f.name}: 読めませんでした(${e.message})`); }
    }
  } finally { idle(); dirCache = null; }
  render();
  if (infos.length) await notice('断面図だけの図面', infos.join('\n'));
  // 除外することもある金物(サヤ管)を図面から拾えたときは「抽出しました」と出す(2026-11-20 ユーザー指示)。拾えた図面と拾えなかった図面が混ざるときは「一部の図面で」
  await importNotices(excluded, included, errors, warns);
}
// 取り込みの最後のお知らせ(通常の取り込みと次の加工予定で共通。2026-12-21)
async function importNotices(excluded, included, errors, warns) {
  const msg = [];
  const exOnly = Array.from(excluded).filter(x => !included.has(x)), both = Array.from(excluded).filter(x => included.has(x));
  // 文言(2026-11-21 ユーザー指示「サヤ管は金物リストに入れました/吊りピース・ネット受けピースは対象外のため入れていません」)
  if (included.size) msg.push(Array.from(included).join('・') + 'は金物リストに入れました');
  if (exOnly.length) msg.push(exOnly.join('・') + 'は対象外のため入れていません');
  if (both.length) msg.push(both.join('・') + 'は一部の図面で入れていません(図面から長さなどが読めなかったため)');
  if (msg.length) await notice('お知らせ', msg.join('\n'));
  if (errors.length || warns.length) await notice('取り込めなかったTDF・確認が必要なこと', errors.concat(warns).join('\n'));
}
$('btn-files').addEventListener('click', pickFiles);
$('file-input').addEventListener('change', async e => { const fs = Array.from(e.target.files); e.target.value = ''; if (fs.length) await startTdfLoading(); importWithNotice(fs.map(f => ({ file: f, path: '' }))); });
let dragDepth = 0;
document.addEventListener('dragenter', e => { e.preventDefault(); dragDepth++; $('drop-overlay').classList.add('active'); });
document.addEventListener('dragleave', e => { e.preventDefault(); if (--dragDepth <= 0) { dragDepth = 0; $('drop-overlay').classList.remove('active'); } });
document.addEventListener('dragover', e => e.preventDefault());
// ドロップしたファイルも、①進行中工事 の中なら場所が分かる(getAsFileSystemHandle)
document.addEventListener('drop', async e => {
  e.preventDefault(); dragDepth = 0; $('drop-overlay').classList.remove('active');
  if (!state.started) { toast('先に工場と工事を選んでください', 'error'); return; }
  const its = Array.from(e.dataTransfer.items || []).filter(i => i.kind === 'file');
  if (its.length) busy('TDFを読み込んでいます…');   // 許可の確認などの前に、すぐ出す
  const pend = its.map(i => ({ file: i.getAsFile(), hp: i.getAsFileSystemHandle ? i.getAsFileSystemHandle() : null }));
  if (state.root) await ensureRootPermission();
  if (its.length) await startTdfLoading();
  const items = [];
  try { for (const x of pend) { const h = x.hp ? await x.hp.catch(() => null) : null; items.push({ file: x.file, path: h && h.kind === 'file' ? await pathOf(h) : '' }); } } catch (e) { idle(); toast('ドロップしたファイルを開けませんでした: ' + e.message, 'error'); return; }
  await importWithNotice(items);
});

// ---------- 表示 ----------
function allProducts() {
  // 図面番号順。同じ図面の中は製品番号順(EA11-3TB489-1, -2, … -18。2026-11-20 ユーザー指示。以前は図面に書かれた順)
  const out = [];
  state.tdfs.slice().sort((a, b) => KanamonoExtract.cmpNat(a.res.zuban || a.fileName, b.res.zuban || b.fileName)).forEach(t => {
    t.res.products.slice().sort((a, b) => KanamonoExtract.cmpNat(a.name, b.name)).forEach(p => out.push({ t, p }));
  });
  // 次の加工予定から作ったときは 工事 → 柱 → 大梁 → 小梁 → 製品番号順(runPlan が付けた ord。2026-11-21 ユーザー指示)
  if (out.length && out.every(x => typeof x.p.ord === 'number')) out.sort((a, b) => a.p.ord - b.p.ord);
  return out;
}
// 表全体を描き直しても、入力中の欄(枚数・備考)の値とカーソルを残す(2026-12-21。注文書の返事が入力中に届くと消えていた)
function renderKeepFocus() {
  const a = document.activeElement;
  if (!a || !a.dataset || !a.dataset.t || !$('result').contains(a)) { render(); return; }
  a.dispatchEvent(new Event('change', { bubbles: true }));   // 入力中の値を先に確定する(Tab・Enter と同じ)
  const sel = `input.${a.classList.contains('qty') ? 'qty' : 'note-in'}[data-t="${a.dataset.t}"][data-p="${a.dataset.p}"][data-i="${a.dataset.i}"]`;
  render();
  const b = document.querySelector(sel); if (b) { b.focus(); if (b.select) b.select(); }
}
function render() {
  const has = state.tdfs.length > 0;
  $('btn-excel').disabled = !has; $('btn-reset').disabled = !has && !state.server;
  const prods = has ? allProducts() : [];
  // 取り込んだTDFの一覧も、下の金物リストと同じ並び(2026-11-21。以前は取り込んだ順だった)
  const listOrder = [];
  prods.forEach(({ t }) => { if (!listOrder.includes(t)) listOrder.push(t); });
  $('tdf-list').innerHTML = has ? '<table><tr><th>図面番号</th><th>工事名(図面)</th><th>ファイル名</th><th></th></tr>' +
    listOrder.map(t => `<tr><td>${esc(t.res.zuban)}</td><td>${esc(t.res.koji)}</td><td title="${esc(t.path || 'リンクなし')}">${esc(t.fileName)}${(t.kids || []).length ? '<br><span class="kid-note">+ 断面図 ' + esc(t.kids.join('・')) + '</span>' : ''}${t.path ? '' : '(リンクなし)'}</td><td><button type="button" class="rm-btn" data-rm="${t.id}">外す</button></td></tr>`).join('') + '</table>' : '';
  const R = $('result');
  if (!has) { R.innerHTML = state.started ? '<div class="empty-msg">TDFを取り込むと、製品ごとの金物リストがここに出ます。<br>枚数(本数)と備考は直してからExcelに出せます。</div>' : ''; return; }
  // 重量と注文書の照合(工事ごと)。不足(注文書の合計より使う枚数が多い符号)は枚数を赤に
  const chkBy = new Map();
  prods.forEach(({ t, p }) => { const k = kojiOf(t); if (!chkBy.has(k)) chkBy.set(k, []); chkBy.get(k).push(p); });
  prods.forEach(({ t, p }) => { applyOrders(p.items, (ordersOf(kojiOf(t)) || {}).marks); });
  chkBy.forEach((ps, k) => chkBy.set(k, KanamonoExcel.checkMarks(ps, (ordersOf(k) || {}).marks)));
  let html = orderInfoHtml();
  prods.forEach(({ t, p }) => {
    const marks = (ordersOf(kojiOf(t)) || {}).marks, chk = chkBy.get(kojiOf(t));
    const link = jissunUrl(t.path, t.fileName), pIdx = t.res.products.indexOf(p);
    const zb = link ? `<a href="${esc(link)}" title="実寸法師で開く">${esc(p.zuban)}</a>` : `<span class="nolink" title="サーバーの場所が分からないため、リンクはありません">${esc(p.zuban)}</span>`;
    const nm = link ? `<a href="${esc(link)}" title="実寸法師で開く">${esc(p.name)}</a>` : `<span class="nolink" title="サーバーの場所が分からないため、リンクはありません">${esc(p.name)}</span>`;
    const items = p.items.map((it, idx) => ({ it, idx })).sort((a, b) => KanamonoExtract.cmpItem(a.it, b.it));
    html += `<div class="prod-card"><table class="kl">
      <tr class="phead"><td>図面番号</td><td>製品名</td><td>サイズ</td><td>長さ（mm）</td><td>台数</td><td class="gap"></td><td class="wcol"></td><td class="wcol"></td></tr>
      <tr class="pval"><td>${zb}</td><td>${nm}</td><td>${esc(p.size)}</td><td${p.lenCheck ? ` class="${p.lenCheck === '推測' ? 'len-estimated' : 'len-check'}" title="${esc(p.lenCheck)}"` : ''}>${esc(p.length || '')}</td><td>${esc(p.dai)}</td><td class="gap"></td><td class="wcol"></td><td class="wcol"></td></tr>
      <tr class="lhead"><td>サイズ</td><td>切板名（長さ）</td><td>枚数（本数）</td><td>備考</td><td></td><td class="gap"></td><td class="wcol wh">単重（kg）</td><td class="wcol wh">重量（kg）</td></tr>` +
      items.map(({ it, idx }) => {
        const g = KanamonoExtract.kindOf(it.size) === 'GPL' ? ' gpl' : '';
        const c = chk[it.name], u = KanamonoExcel.unitWeight(it, marks);
        return `<tr class="item${g}"><td class="b">${esc(it.size)}</td><td class="b">${esc(it.name)}</td>
          <td class="b"><input class="qty${it.n !== it.n0 ? ' changed' : ''}${c && c.diff < 0 ? ' short' : ''}" type="number" min="0" value="${it.n}" data-t="${t.id}" data-p="${pIdx}" data-i="${idx}"${c ? ` title="手配総数 ${c.ord}・リスト全体で ${c.used}"` : ''}></td>
          <td class="note"><input class="note-in${DIFF_RE.test(it.note) ? ' diff' : ''}" value="${esc(it.note)}" data-t="${t.id}" data-p="${pIdx}" data-i="${idx}"></td><td></td><td class="gap"></td>
          <td class="wcol w-unit">${u === null ? '' : u}</td><td class="wcol w-total">${weightText(u, it.n)}</td></tr>`;
      }).join('') +
      `<tr class="sub"><td></td><td>小計</td><td>${subTotal(p)}</td><td></td><td></td><td class="gap"></td><td class="wcol"></td><td class="wcol w-sub">${subWeight(p, marks)}</td></tr></table></div>`;
  });
  R.innerHTML = html + '<div id="sum-area">' + summaryHtml() + '</div>';
}
function subTotal(p) { return p.items.reduce((a, it) => a + (it.n > 0 ? it.n : 0), 0); }
const r2 = x => Math.round(x * 100) / 100;
const weightText = (u, n) => u === null || !(n > 0) ? '' : r2(u * n);
// 製品の重量の小計(重量の分かるものだけ。1つも分からなければ空欄)
function subWeight(p, marks) {
  let s = 0, has = false;
  p.items.forEach(it => { if (!(it.n > 0)) return; const u = KanamonoExcel.unitWeight(it, marks); if (u !== null) { s += u * it.n; has = true; } });
  return has ? r2(s) : '';
}
// 注文書を読めたか(工事ごと)。読めないときは理由を出す
function orderInfoHtml() {
  const ks = [...new Set(state.tdfs.map(kojiOf))].filter(Boolean);
  if (!ks.length) return '';
  return '<div class="order-info">' + ks.map(k => {
    const o = ordersData.get(k);
    if (!o) return `注文書(${esc(k)}): 読み込み中…`;
    if (o.error) return `<span class="order-ng">注文書(${esc(k)})を読めませんでした: ${esc(o.error)}。重量は形鋼などだけ入れ、枚数の照合はしません</span>`;
    if (!o.name) return `<span class="order-ng">注文書(${esc(k)}.csv)がありません。重量は形鋼などだけ入れ、枚数の照合はしません</span>`;
    return `注文書: ${esc(o.name)}(${esc(o.updated)} 更新)。注文書より使う枚数が多い切板は、枚数が<span class="short-sample">赤</span><br>板厚・縦横の寸法が注文書と違う切板は、備考に<span class="short-sample">板厚不一致・形状不一致</span>(縦横は、図面に寸法がある板だけ)`;
  }).join('<br>') + '</div>';
}
// 総まとめ(Excelと同じ並び)
function summaryHtml() {
  // 注文書は工事が1つのときだけ(次の加工予定で工事が複数あるときは、Excel の工事ごとのシートで照合する)
  const ks = [...new Set(state.tdfs.map(kojiOf))];
  const lay = KanamonoExcel.layout({ kojiNo: state.kojiNo, koji: '' }, buildExportProducts(), state.tdfs.length > 1, ks.length === 1 ? ordersOf(ks[0]) : null);
  const cell = v => esc(v === null || v === undefined ? '' : v);
  let sumHtml = '', inSum = false;
  lay.rows.forEach(r => {
    if (r.kind === 'stitle') { inSum = true; sumHtml += `<div class="sum-title">${esc(r.vals[0])}</div>`; return; }
    if (!inSum) return;
    if (r.kind === 'cat') { sumHtml += (sumHtml.includes('<table') ? '</table></div>' : '') + `<div class="prod-card"><div class="cat-title">${esc(r.vals[0])}</div><table class="kl">`; return; }
    if (r.kind === 'shead') { sumHtml += '<tr class="shead"><td>サイズ</td><td>切板名（長さ）</td><td>枚数（本数）</td><td>備考</td><td>注文番号</td><td>単重（kg）</td><td>重量（kg）</td><td>手配総数</td><td>残数</td></tr>'; return; }
    if (r.kind === 'sitem' || r.kind === 'sitem_gpl') sumHtml += `<tr class="sitem${r.kind === 'sitem_gpl' ? ' gpl' : ''}"><td class="b">${cell(r.vals[0])}</td><td class="b">${cell(r.vals[1])}</td><td class="b">${cell(r.vals[2])}</td><td class="note">${noteHtml(r.vals[3])}</td><td class="nos">${cell(r.vals[4])}</td><td>${cell(r.vals[6])}</td><td>${cell(r.vals[7])}</td><td>${cell(r.vals[10])}</td><td${r.short ? ' class="short"' : ''}>${cell(r.vals[11])}</td></tr>`;
  });
  if (sumHtml.includes('<table')) sumHtml += '</table></div>';
  return sumHtml;
}
document.addEventListener('click', e => {
  const rm = e.target.closest('[data-rm]');
  if (rm) { state.tdfs = state.tdfs.filter(t => String(t.id) !== rm.dataset.rm); render(); }
});
document.addEventListener('change', e => {
  const el = e.target; if (!el.dataset || !el.dataset.t) return;
  const t = state.tdfs.find(x => String(x.id) === el.dataset.t); if (!t) return;
  const it = t.res.products[+el.dataset.p].items[+el.dataset.i];
  const p = t.res.products[+el.dataset.p];
  if (el.classList.contains('qty')) { const v = parseInt(el.value, 10); it.n = isNaN(v) || v < 0 ? 0 : v; el.value = it.n; el.classList.toggle('changed', it.n !== it.n0); }
  if (el.classList.contains('note-in')) { it.note = el.value.trim(); el.value = it.note; el.classList.toggle('diff', DIFF_RE.test(it.note)); }
  // 直した欄・その製品の小計・総まとめだけ書き換える(2026-11-21。以前は全体を描き直していて、Tab で次の欄へ移ると選択が外れた)
  const sub = el.closest('table.kl') && el.closest('table.kl').querySelector('tr.sub td:nth-child(3)');
  if (sub) sub.textContent = subTotal(p);
  if (el.classList.contains('qty')) refreshWeights(t);
  if ($('sum-area')) $('sum-area').innerHTML = summaryHtml();
});
// 確認はほかと同じアプリの確認画面で(2026-11-25。以前はブラウザ標準の確認窓)
// 枚数を直したとき: その工事の製品の重量・小計と、不足の赤を描き直す(表全体は描き直さない。Tab の選択を残す)
function refreshWeights(t0) {
  const k = kojiOf(t0), marks = (ordersOf(k) || {}).marks;
  const ps = allProducts().filter(x => kojiOf(x.t) === k);
  const chk = KanamonoExcel.checkMarks(ps.map(x => x.p), marks);
  const byId = new Map(state.tdfs.map(x => [String(x.id), x])), done = new Set();   // 製品の重量の小計は表ごとに1回だけ
  document.querySelectorAll('input.qty').forEach(inp => {
    const t = byId.get(inp.dataset.t); if (!t || kojiOf(t) !== k) return;
    const p = t.res.products[+inp.dataset.p], it = p.items[+inp.dataset.i], c = chk[it.name], tr = inp.closest('tr');
    inp.classList.toggle('short', !!(c && c.diff < 0));
    if (c) inp.title = `手配総数 ${c.ord}・リスト全体で ${c.used}`; else inp.removeAttribute('title');   // 説明も今の枚数で(以前は描き直すまで古いまま)
    const wt = tr.querySelector('.w-total'); if (wt) wt.textContent = weightText(KanamonoExcel.unitWeight(it, marks), it.n);
    const tb = inp.closest('table.kl'); if (done.has(tb)) return; done.add(tb);
    const ws = tb.querySelector('.w-sub'); if (ws) ws.textContent = subWeight(p, marks);
  });
}
$('btn-reset').addEventListener('click', async () => {
  if (!(await confirm2('リセット', '取り込んだTDF・修正・選んだサーバーをすべて消します。よろしいですか?', 'すべて消す', 'やめる'))) return;
  state.tdfs = []; state.server = null; state.root = null; state.planCtx = null; renderServer(); render();
});

// ---------- Excel ----------
function buildExportProducts() {
  return allProducts().map(({ t, p }) => ({
    zuban: p.zuban, name: p.name, size: p.size, length: p.length, dai: p.dai,
    link: fileUrl(t.path, t.fileName),
    items: p.items.map(it => ({ size: it.size, name: it.name, n: it.n, note: it.note })),
  }));
}
// ---------- 製品の情報(共通の抽出 tdf-core/ の Python を Pyodide で動かす。py/ は node tdf-core/sync.js が書く写し。ここでは直さない) ----------
const PYODIDE_URL = 'https://cdn.jsdelivr.net/pyodide/v0.26.4/full/';   // tdf-master-web と同じ版
const PY_FILES = ['tdf_binary.py', 'tdf_master_extractor.py', 'tdf_master_extractor_multi.py', 'tdf_app.py', 'tdf_column.py'];   // tdf_column = 柱モード(2026-11-20)
const PY_WORKER = 'py-worker.js?v=20261224a';
// Python は画面とは別の処理の流れ(Web Worker、py-worker.js)で動かす(2026-12-21。TDF の読み取りと並行して長さを読み、計算中も画面が固まらない)
let pyPromise = null, pyJobId = 0;
const pyJobs = new Map();   // 長さを頼んだ図面 id → { res, rej }
// onProgress(0〜1): 準備の段階(部品の読み込み・Python の起動・ファイル5つ・取り込み)ごとに呼ぶ
let pyProgress = null;
function loadPy(onProgress) {
  if (onProgress) pyProgress = onProgress;
  if (!pyPromise) {
    if (!onProgress) pyProgress = null;   // 裏で先に読むとき(preloadPy)は進み具合を出さない。前の取り込みの表示を使わない(2026-11-21)
    pyPromise = new Promise((res, rej) => {
      let w;
      try { w = new Worker(PY_WORKER); } catch (e) { rej(new Error('Pythonを動かせませんでした')); return; }
      const fail = msg => { w.terminate(); pyJobs.forEach(j => j.rej(new Error(msg))); pyJobs.clear(); rej(new Error(msg)); };
      w.onmessage = e => {
        const m = e.data;
        if (m.type === 'progress') { if (pyProgress) pyProgress(m.k / m.n); }
        else if (m.type === 'ready') { pyProgress = null; res(w); }
        else if (m.id) { const j = pyJobs.get(m.id); if (j) { pyJobs.delete(m.id); if (m.type === 'done') j.res(JSON.parse(m.out)); else j.rej(new Error(m.message)); } }
        else if (m.type === 'error') fail(m.message);
      };
      w.onerror = e => { e.preventDefault(); fail('Pythonを動かせませんでした'); };
      w.postMessage({ type: 'init', url: PYODIDE_URL, files: PY_FILES, ver: PY_VER });
    });
    pyPromise.catch(() => { pyPromise = null; pyProgress = null; });   // 失敗したら次は読み直す。進み具合の表示も外す
  }
  return pyPromise;
}
// [[製品マーク, 長さ(m), サイズ, 本数, 設計符号, 長さの確認(推測・要確認・null)], …]。柱の図面(column)は tdf-master-web の柱モード(tdf_column)で求める(2026-11-20 ユーザー指摘「長さは？」。EB1-0C-04: 梁モードだと 368.1、柱モードは 324
async function masterLengths(buf, name, onProgress, column) {
  const w = await loadPy(onProgress);
  return new Promise((res, rej) => { const id = ++pyJobId; pyJobs.set(id, { res, rej }); w.postMessage({ type: 'run', id, buf, name, column: !!column }); });
}
// TDF を読み取った直後に長さを先に頼んでおく(2026-12-21。Python が裏で読む間に、画面側は次の TDF を読み取る)。失敗は使うときに受け取る
const isColumn = res => !!(res.columnDrawing || res.columnLength);   // columnLength = 図示の行が無い柱の図面(間柱 N1P-1。2026-12-09)
function prefetchLengths(buf, name, res) { const p = masterLengths(buf, name, null, isColumn(res)); p.catch(() => {}); return { column: isColumn(res), p }; }
// 長さを tdf-master-web と同じ方法で読んで、製品の長さを置き換える(TDFの取り込み・次の加工予定で共通)。step(0〜1, 文) = 進み具合
// pre = prefetchLengths で先に頼んだもの(柱かどうかが今の読み取りと同じときだけ使う)
async function applyMasterLengths(buf, name, res, step, pre) {
  const PREP = '長さを読む準備をしています…(初回だけ数秒かかります)';
  step(0.3, pyPromise ? '長さを読んでいます…' : PREP);
  const onPrep = r => step(0.3 + 0.6 * r, PREP);
  let ml;
  if (pre && pre.column === isColumn(res)) { if (pyPromise) pyProgress = onPrep; ml = await pre.p; }   // 準備中なら進み具合を出す(新しく準備は始めない)
  else ml = await masterLengths(buf, name, onPrep, isColumn(res));
  res.products.forEach(p => { const m = ml.find(x => x[0] === p.name); if (m && m[1]) p.length = Math.round(m[1] * 10000) / 10; });
  // 製品名・サイズ・台数・設計符号も tdf-master-web の結果に合わせる(2026-11-27 ユーザー指示「製品名、サイズ、長さ、台数も同じように取り込める方が良い。
  // 片方が取り込めて、もう片方がNGは困る」。26-14 N2G-01 の HY-1000x250x19x28 が金物リストだけ空欄だった)。
  // 柱も tdf-master-web の柱モードのサイズ(□-700x700・□-1000x1000＿900x900。板厚は場所で変わるので付けない)にする(2026-11-27 ユーザー指示)
  const dai = v => { const n = parseInt(String(v || '').replace(/[^0-9]/g, ''), 10); return n > 0 ? n : null; };
  ml.forEach(m => {
    if (!m[0]) return;
    let p = res.products.find(q => q.name === m[0]);
    if (!p) {   // tdf-master-web だけが読めた製品も出す(金物は拾えていないのでお知らせを出す)
      p = { zuban: res.zuban, name: m[0], fugo: '', dai: 1, size: '', length: m[1] ? Math.round(m[1] * 10000) / 10 : 0, items: [] };
      res.products.push(p);
      res.warnings.push(`${m[0]}: 製品は読めましたが、金物を拾えませんでした`);
    }
    if (m[2]) p.size = m[2];
    if (dai(m[3])) p.dai = dai(m[3]);
    if (m[4]) p.fugo = m[4];
  });
  // 共通の抽出が「推測」「要確認」とした長さは、最新図のアプリと同じ文と色で知らせる(以前は印を捨て、確かな長さと見分けがつかなかった。2026-12-24 ユーザー承認)
  ml.forEach(m => {
    const p = res.products.find(q => q.name === m[0]); if (!p) return;
    const mark = m[1] ? m[5] : '要確認'; if (!mark) return;
    p.lenCheck = mark;
    res.warnings.push(`${p.name}: 長さ ${p.length || '(空欄)'} は「${mark}」です\n(${!m[1] ? '長さの範囲を図面から決められませんでした' : mark === '推測' ? '寸法の合計から求めた長さ' : '合う寸法が無く、確かめられなかった長さ'})`);
  });
}
const PY_VER = '965d8d0051';   // tdf-core の中身から決まる版。sync.js が書く
// 長さを読む Python の部品(約5MB。初回の準備に数秒)を裏で読み始める。ページを開いたときに1回だけ呼ぶ(2026-11-25。最初のTDFを取り込むときの待ちを短くするため)。
// 失敗しても何も出さない(取り込むときに読み直す)
function preloadPy() { setTimeout(() => { loadPy().catch(() => {}); }, 300); }

let exceljsPromise = null;
function loadExcelJS() {
  if (window.ExcelJS) return Promise.resolve();
  if (!exceljsPromise) exceljsPromise = new Promise((res, rej) => { const s = document.createElement('script'); s.src = EXCELJS_URL; s.onload = res; s.onerror = () => { exceljsPromise = null; rej(new Error('Excelを作る部品を読み込めませんでした')); }; document.head.appendChild(s); });
  return exceljsPromise;
}
function pad(n) { return String(n).padStart(2, '0'); }
function stamp(d) { return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}_${pad(d.getHours())}${pad(d.getMinutes())}`; }
function saveXlsx(buf, name) {
  const url = URL.createObjectURL(new Blob([buf], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }));
  const a = document.createElement('a'); a.href = url; a.download = name; document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}
// Excel に表示する工事名の選択(アプリ・図面・テキスト入力。短管リストの chooseKojiName と同じ。2026-11-27 ユーザー指示)。
// 戻り値は選んだ工事名、やめたら null。図面の工事名が読めないときは「図面」を選べない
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
  if (!state.tdfs.length) return;
  // 次の加工予定から作った画面なら、最初に届いたExcelと同じ形(シート１の一覧+工事ごとのシート)で、画面で直した数を入れて作り直す(2026-11-21)
  if (state.planCtx && allProducts().every(x => typeof x.p.ord === 'number')) { await downloadPlanExcel(state.planCtx, planGroupsFromScreen(state.planCtx)); return; }
  // Excel に表示する工事名を、アプリ(最初に選んだ工事)・図面の表題欄・テキスト入力の三択で選ぶ(2026-11-27 ユーザー指示)。やめるとダウンロードしない
  const koji = await chooseKojiName(state.kojiName, state.tdfs[0].res.koji);
  if (koji === null) return;
  busy('Excelを作っています…');
  let saved = false;
  try {
    await loadExcelJS();
    const multi = state.tdfs.length > 1;
    const head = { kojiNo: state.kojiNo, koji };
    const orders = await ordersFor(state.kojiNo);
    const { wb, layout } = KanamonoExcel.build(window.ExcelJS, state.factory, head, buildExportProducts(), multi, orders && orders.marks ? orders : null);
    const buf = await wb.xlsx.writeBuffer();
    const name = multi ? `${state.kojiNo}_${stamp(new Date())}_金物リスト.xlsx`
      : `${state.tdfs[0].res.zuban || state.tdfs[0].fileName.replace(/\.tdf$/i, '')}_金物リスト.xlsx`;
    saveXlsx(buf, name); saved = true;
    apiPostQuiet({ action: 'download', koji: state.kojiName, factory: state.factory, rows: KanamonoExcel.toValues(layout) });
  } catch (e) { toast('Excelを作れませんでした: ' + e.message, 'error'); }
  finally { idle(); }
  if (saved) await linkNotice();
});

// ---------- 次の加工予定から作る(tottori-production-status と連動。2026-11-20 ユーザー指示) ----------
// tottori-production-status で加工結果PDFを取り込み、「次の加工予定の金物リストを作りますか？」で「はい」を押すと、
// このページが #plan=…(予定表で台数のセルが黄色の行)付きで開く。工場は鳥取固定。TDFのサーバーは本社・鳥取のどちらかを ① で選ぶ(2026-11-20)。工事ごとにシートを分け(シート名は工事番号)、
// 1枚目に次の加工予定の一覧を入れたExcelをダウンロードする。TDFは shipping-list-link のリンク表の場所を「①進行中工事」から読む
function readPlanFromHash() {
  const m = /^#plan=(.+)$/.exec(location.hash || '');
  if (!m) return null;
  try { const p = JSON.parse(decodeURIComponent(m[1])); return p && Array.isArray(p.rows) && p.rows.length ? p : null; } catch (e) { return null; }
}
const PLAN = readPlanFromHash();
const nk = s => String(s || '').normalize('NFKC').trim();
// リンク(file://サーバー/…/①進行中工事/工事/…/X.tdf)の「①進行中工事」より後ろ
function relFromLink(link, rootName) {
  if (!link) return null;
  let s = String(link).replace(/^file:/i, '');
  try { s = decodeURIComponent(s); } catch (e) { /* そのまま */ }
  const segs = s.split(/[\\/]+/).filter(Boolean), k = segs.findIndex(x => nk(x) === nk(rootName));
  return k < 0 || k === segs.length - 1 ? null : segs.slice(k + 1);
}
async function fileAt(root, segs) {
  let d = root;
  for (const sg of segs.slice(0, -1)) d = await d.getDirectoryHandle(sg);
  return d.getFileHandle(segs[segs.length - 1]);
}
async function startPlan() {
  history.replaceState(null, '', location.pathname + location.search);   // 開き直しで二重に作らないよう、#plan を消す
  state.factory = '鳥取'; state.kojiNo = ''; state.kojiName = '次の加工予定';
  $('start-modal').classList.add('hidden');
  document.body.classList.add('app-started'); state.started = true;
  moveManualButtonToHeader();
  $('koji-label').textContent = `鳥取工場 / 次の加工予定(${PLAN.rows.length}件)`;
  apiPostQuiet({ action: 'start', koji: '加工予定', factory: '鳥取' });   // 次の加工予定の工事名は「加工予定」で記録する(2026-12-21 ユーザー指示)
  const kojis = [...new Set(PLAN.rows.map(r => r.kojiNo || r.abbr))];
  kojis.forEach(k => { if (/^\d{2}-\d{2}$/.test(k)) ordersFor(k); });   // 注文書は先に読み始める
  renderServer();
  // サーバーは本社・鳥取のどちらか(鳥取サーバー固定ではない)。① のボタンで選び、毎回「①進行中工事」まで選ぶ(2026-11-20 ユーザー指示)
  await notice('次の加工予定の金物リスト',
    `${PLAN.src ? '「' + PLAN.src + '」の' : ''}次の加工予定(黄色) ${PLAN.rows.length}件\n(工事 ${kojis.join('・')})の金物リストを作ります。\n「① 本社サーバー」か「① 鳥取サーバー」を押し、\nサーバー内の「①進行中工事」を選ぶと、TDFを読み込みます。`, true);
}
// リンク表に無い行は、工事のフォルダの中から図番でTDFを探す(ファイル名「EA1-3B-04　260928.tdf」。2026-11-20 ユーザー指示)
// 工事のフォルダ = 同じ工事のリンクのある行の「①進行中工事」の次のフォルダ、無ければ名前が工事番号で始まるフォルダ
const zubanOf = name => { const m = /^(.+?)(?:[\s_]+(\d{6}))?\.tdf$/i.exec(nk(name)); return m ? { zuban: m[1].trim().toUpperCase(), date: m[2] || '' } : null; };
async function kojiDirName(root, rows, r, memo) {
  const key = r.kojiNo || r.abbr;
  if (memo.has(key)) return memo.get(key);   // 同じ工事は1回だけ探す(2026-11-21。以前は行ごとに「①進行中工事」を見直していた)
  const kd = await kojiDirName0(root, rows, r, key);
  memo.set(key, kd);
  return kd;
}
async function kojiDirName0(root, rows, r, key) {
  const hit = rows.find(x => x.segs && (x.kojiNo || x.abbr) === key);
  if (hit) return hit.segs[0];
  const no = nk(r.kojiNo);
  if (!no) return null;
  for await (const e of root.values()) if (e.kind === 'directory' && nk(e.name).startsWith(no) && !/[0-9]/.test(nk(e.name).charAt(no.length))) return e.name;
  return null;
}
// フォルダの中の TDF を全部(下のフォルダも)。図番 → [{segs, date}]
// seen: 見終わったフォルダ(「①進行中工事」からの場所)。もう見たフォルダは飛ばす。stop(): true になったら残りのフォルダは見ない
// 先にそのフォルダのファイルを全部見てから、下のフォルダへ進む
async function indexTdfs(dir, base, out, onDir, seen, stop) {
  const key = base.join('/');
  if (seen && seen.has(key)) return out;
  onDir();
  const subs = [];
  for await (const e of dir.values()) {
    if (e.kind === 'directory') subs.push(e);
    else { const z = zubanOf(e.name); if (z) (out[z.zuban] = out[z.zuban] || []).push({ segs: base.concat(e.name), date: z.date }); }
  }
  for (const e of subs) {
    if (stop && stop()) return out;
    try { await indexTdfs(e, base.concat(e.name), out, onDir, seen, stop); } catch (err) { /* 読めないフォルダは飛ばす */ }
  }
  if (seen && !(stop && stop())) seen.add(key);
  return out;
}
async function dirAt(root, segs) {
  let d = root;
  for (const sg of segs) d = await d.getDirectoryHandle(sg);
  return d;
}
// リンク表にリンクの無い行は、工事のフォルダの中から図番で TDF を探す。
// 2026-11-26 ユーザー指示(26-16 で 2C-X15Y3 だけリンクが無く、工事のフォルダ全体 3500 フォルダ以上を見て数分かかった): 探す順を
//   ① 同じ工事でリンクのある製品の TDF があるフォルダ → ② その上のフォルダ(深い方から) → ③ 工事のフォルダ全体
// にし、探している図番が全部見つかったらそこで止める。画面には「リンクの無い製品(○件)」「見つかった ○/○件」を出す
async function findByZuban(root, rows) {
  const need = rows.filter(r => !r.link);
  if (!need.length) return;
  const memo = new Map(), groups = new Map();   // 工事 → 工事のフォルダ名 / 工事のフォルダ名 → 探す行
  for (const r of need) {
    const kd = await kojiDirName(root, rows, r, memo);
    if (!kd) { r.status = 'リンク表に無く、工事のフォルダも分かりません'; continue; }
    if (!groups.has(kd)) groups.set(kd, []);
    groups.get(kd).push(r);
  }
  try {
    for (const [kd, rs] of groups) {
      const want = [...new Set(rs.map(r => nk(r.zuban).toUpperCase()).filter(Boolean))];
      const out = {}, seen = new Set();
      let nDir = 0;
      const nFound = () => want.filter(z => out[z]).length;
      const done = () => nFound() === want.length;
      const show = () => busy(`リンク表にリンクの無い製品(${rs.length}件)の図面を探しています…\n見つかった図番 ${nFound()}/${want.length}件(${nDir}フォルダを確認)\n${kd}`, want.length ? nFound() / want.length : 0);
      // リンクのある製品の TDF のフォルダと、その上のフォルダ(工事のフォルダの手前まで)を、深い方から順に。
      // 例: 1節の柱のリンクがあれば …/01.柱詳細図/1節/A工区 → …/01.柱詳細図/1節 → …/01.柱詳細図(ここで2節の柱も見つかる)→ …/99.詳細図 → …
      const order = [], keys = new Set();
      rows.filter(x => x.link && x.segs && x.segs.length > 2 && x.segs[0] === kd).forEach(x => {
        for (let n = x.segs.length - 1; n >= 2; n--) { const sg = x.segs.slice(0, n), k = sg.join('/'); if (!keys.has(k)) { keys.add(k); order.push(sg); } }
      });
      order.sort((a, b) => b.length - a.length);   // 深いフォルダから(同じ深さは見つけた順)
      order.push([kd]);
      show();
      for (const segs of order) {
        if (done()) break;
        let dir;
        try { dir = await dirAt(root, segs); } catch (e) { continue; }   // 無いフォルダは飛ばす
        await indexTdfs(dir, segs, out, () => { if (++nDir % 20 === 0) show(); }, seen, done);
        show();
      }
      for (const r of rs) {
        const c = (out[nk(r.zuban).toUpperCase()] || []).slice().sort((a, b) => b.date.localeCompare(a.date));
        if (!c.length) { r.status = 'リンク表に無く、図番のTDFも見つかりません'; continue; }
        r.segs = c[0].segs; r.byZuban = true;   // 同じ図番が複数あればファイル名の日付の新しいもの(見たフォルダの中で)
      }
    }
  } finally { idle(); }
}
// 次の加工予定の並び(2026-11-21 ユーザー指示): 工事 → 柱 → 大梁 → 小梁 → その他 → 製品番号順。画面の表・Excel(1枚目・工事ごとのシート)とも。
// 部位は tottori が案件マスターから渡す(r.part)。無ければ図面から推定: 柱の詳細図なら柱、図番の区切りの記号(3G・RG=大梁、3B・RB=小梁、2C・0C=柱)。分からなければ「その他」
const PLAN_PARTS = ['柱', '大梁', '小梁'];
function guessPart(zuban, columnDrawing) {
  if (columnDrawing) return '柱';
  const segs = nk(zuban).toUpperCase().split('-');
  for (let i = segs.length - 2; i >= 0; i--) {
    const m = /^(?:[0-9A-Z]*[0-9][0-9A-Z]*|R|PH|K)([CGB])$/.exec(segs[i]);   // 数字を含む(3G・B1M2G)か R・PH・K で始まる記号だけ(「EB」のような工区の記号は見ない)
    if (m) return { C: '柱', G: '大梁', B: '小梁' }[m[1]];
  }
  return '';
}
const partRank = part => { const i = PLAN_PARTS.indexOf(part); return i < 0 ? PLAN_PARTS.length : i; };
const kojiKeyOf = r => r.kojiNo || r.abbr || '工事番号なし';
const cmpText = (a, b) => a < b ? -1 : a > b ? 1 : 0;
const gs0 = groups => [...new Set([...groups.values()].flatMap(g => g.tdfs))];   // 予定で使った TDF
async function runPlan(plan) {
  const sv = state.server, root = state.root;
  if (!sv || !root) return;
  const rows = plan.rows.map(r => Object.assign({}, r, { status: '' }));
  const files = new Map();   // 「①進行中工事」からの場所 → {fileName, dir, res | err}
  rows.forEach(r => { r.segs = relFromLink(r.link, root.name); });
  await findByZuban(root, rows);
  rows.forEach(r => {
    if (r.status) return;
    if (!r.segs) r.status = 'TDFの場所が「①進行中工事」の中ではありません';
    else if (!files.has(r.segs.join('/'))) files.set(r.segs.join('/'), { segs: r.segs });
  });
  const list = [...files.values()], total = list.length || 1;
  // 通常の取り込みと同じお知らせ・確認をする(2026-12-21 ユーザー指示「次の加工予定の読み方を、通常の取り込みに揃える」)
  const excluded = new Set(), included = new Set(), warns = [], infos = [];
  dirCache = new Map();
  await startTdfLoading();
  try {
    // 1. TDF を読み取り、すぐに長さを頼んでおく(2026-12-21。Python が裏で長さを読む間に、次の TDF を読み取る)
    for (const [i, f] of list.entries()) {
      busy(`TDFを読み込んでいます…\n${i + 1}/${total}枚目 ${f.segs[f.segs.length - 1]}`, 0.5 * i / total);
      await paint();
      try {
        const file = await (await fileAt(root, f.segs)).getFile();
        const buf = await file.arrayBuffer();
        let res = KanamonoExtract.extract(buf, file.name);
        f.dir = [sv.path.replace(/[\\/]+$/, '')].concat(f.segs.slice(0, -1)).join('\\');
        if (res.sectionOnly) {
          // 断面図だけの図面: 通常の取り込みと同じく、元の図面を同じフォルダ → 上のフォルダの順に探して、一緒に読む
          const pz = res.parentZuban || KanamonoExtract.parentZubanOf(res.zuban || (zubanOf(file.name) || {}).zuban || '');
          let found = null;
          try { found = pz ? await findParent(f.segs.slice(0, -1), pz) : null; } catch (e) { found = null; }
          if (!found) { f.err = `断面図だけの図面です。元の図面(${pz || '図番不明'})が見つかりません`; continue; }
          const pbuf = await found.file.arrayBuffer();
          res = KanamonoExtract.extract(pbuf, found.file.name, [buf]);
          infos.push(`${file.name}(断面図だけの図面)の元の図面 ${found.file.name} をサーバーで見つけ、一緒に読みました`);
          f.kids = [file.name]; f.fileName = found.file.name; f.dir = found.path; f.res = res; f.buf = pbuf; f.len = prefetchLengths(pbuf, found.file.name, res);
          continue;
        }
        // 同じフォルダに断面図だけの図面(図番 + A など)があれば付けて読む(2026-12-09)
        const kz = res.zuban || (zubanOf(file.name) || {}).zuban;
        const kids = kz ? await kidsInDir(f.segs.slice(0, -1), kz, []) : [];
        if (kids.length) { res = KanamonoExtract.extract(buf, file.name, kids.map(k => k.buf)); f.kids = kids.map(k => k.name); }
        f.fileName = file.name; f.res = res; f.buf = buf; f.len = prefetchLengths(buf, file.name, res);
      } catch (e) { f.err = 'TDFを開けませんでした'; }
    }
    await holdTdfLoading();   // 「TDFを読み込んでいます…」は最低1秒出してから長さへ
    // 2. 長さを tdf-master-web と同じ方法で読んだものに置き換える
    for (const [i, f] of list.entries()) {
      if (!f.res) continue;
      const step = (r, msg) => busy(`${msg}\n${i + 1}/${total}枚目 ${f.fileName}`, 0.5 + 0.5 * (i + r) / total);
      try { await applyMasterLengths(f.buf, f.fileName, f.res, step, f.len); }
      catch (e) { warns.push(`${f.fileName}: 長さを tdf-master-web と同じ方法で読めませんでした(${e.message})。図面の寸法から読んだ長さを使います`); }
      delete f.buf; delete f.len;
      // 製品が無い図面は使わない(通常の取り込みと同じ。tdf-master-web の読み方でも探したうえで)
      if (!f.res.products.length) { f.err = '製品(「製品名 符号 N台」の行)が見つかりませんでした'; f.res = null; continue; }
      // 図面の工事番号が予定の工事番号と違うとき(通常の取り込みは選んだ工事と比べる)
      const nos = [...new Set(rows.filter(r => r.segs && r.segs.join('/') === f.segs.join('/') && /^\d{2}-\d{2}$/.test(r.kojiNo || '')).map(r => r.kojiNo))];
      if (f.res.kojiNo && nos.length && !nos.includes(f.res.kojiNo)) warns.push(`${f.fileName}: 図面内の工事番号が相違(図番 ${f.res.zuban || '不明'}: 図面 ${f.res.kojiNo}・予定の工事 ${nos.join('・')})`);
      f.res.warnings.forEach(w => warns.push(`${f.fileName}: ${w}`));
    }
  } finally { idle(); dirCache = null; }
  rows.forEach(r => { const f = r.segs && files.get(r.segs.join('/')); r.partEff = r.part || guessPart(r.zuban, !!(f && f.res && f.res.columnDrawing)); });
  // 予定の行ごとに、TDFの中の同じ製品名の製品を使う。枚数は1台あたり × 予定の台数
  const groups = new Map();
  rows.forEach(r => {
    if (r.status) return;
    const f = files.get(r.segs.join('/'));
    if (f.err) { r.status = f.err; return; }
    const p = f.res.products.find(x => nk(x.name) === nk(r.mark));
    if (!p) { r.status = 'TDFにこの製品がありません'; return; }
    r.status = r.byZuban ? '作成(図番で探したTDF)' : '作成';
    if (!r.link) r.link = fileUrl(f.dir, f.fileName);   // 次の加工予定のシートのリンクも、見つけたTDFにする
    const key = kojiKeyOf(r);
    if (!groups.has(key)) groups.set(key, { sheet: key.replace(/[\\/?*\[\]:]/g, '_').slice(0, 31), head: { kojiNo: r.kojiNo || '', koji: f.res.koji || r.abbr || '' }, products: [], tdfs: [] });
    const g = groups.get(key), qty = Number(r.qty) || p.dai || 1;
    g.products.push({ zuban: p.zuban, name: p.name, size: p.size, length: p.length, dai: qty, link: r.link, rank: partRank(r.partEff),
      items: p.items.map(it => Object.assign({ size: it.size, name: it.name, n: it.n * qty, note: it.note }, it.bh ? { bh: true } : {}, it.tOpts ? { tOpts: it.tOpts.slice() } : {})), src: p, f });
    if (!g.tdfs.includes(f)) g.tdfs.push(f);
  });
  gs0(groups).forEach(f => { f.res.excluded.forEach(x => excluded.add(x)); (f.res.included || []).forEach(x => included.add(x)); });   // サヤ管などは使った図面の分
  // 並び: 工事 → 柱 → 大梁 → 小梁 → その他 → 製品番号順(1枚目の一覧の行も同じ)
  rows.sort((a, b) => cmpText(kojiKeyOf(a), kojiKeyOf(b)) || partRank(a.partEff) - partRank(b.partEff) || KanamonoExtract.cmpNat(nk(a.mark), nk(b.mark)));
  const gs = [...groups.keys()].sort(cmpText).map(k => groups.get(k));
  let ord = 0;
  gs.forEach(g => { g.products.sort((a, b) => a.rank - b.rank || KanamonoExtract.cmpNat(a.name, b.name)); g.products.forEach(x => { x.ord = ord++; }); });
  // 画面にも出す(作った製品だけ。画面の表もこの並び = 製品の ord)
  state.tdfs = [];
  gs.forEach(g => g.tdfs.forEach(f => {
    // 画面も予定の台数分(台数 = 予定の台数、枚数 = 1台あたり × 予定の台数。Excel と同じ。2026-11-21 ユーザー指示)。
    // 予定の行ごとに1つの製品(同じ製品が2行あっても、Excel と同じく2つ出す。2026-11-25。以前は1つにまとまり、画面から作り直すと1行消えた)
    const res = Object.assign({}, f.res, { products: g.products.filter(gp => gp.f === f).map(gp =>
      Object.assign({}, gp.src, { ord: gp.ord, dai: gp.dai, items: gp.src.items.map(it => Object.assign({}, it, { n: it.n * gp.dai, n0: it.n * gp.dai })) })) });
    state.tdfs.push({ id: nextId++, fileName: f.fileName, path: f.dir, res, koji: g.head.kojiNo, kids: f.kids || [] });
  }));
  const minOrd = t => Math.min(...t.res.products.map(p => p.ord));
  state.tdfs.sort((a, b) => minOrd(a) - minOrd(b));
  render();
  if (!groups.size) { await notice('金物リストを作れませんでした', rows.map(r => `${r.abbr} ${r.mark}: ${r.status}`).join('\n')); await importNotices(excluded, included, [], warns); return; }
  // 注文書(工事ごと。startPlan で読み始めている)が届いてから Excel を作る
  await Promise.all(gs.map(g => ordersFor(g.head.kojiNo)));
  gs.forEach(g => { g.orders = ordersOf(g.head.kojiNo); g.products.forEach(x => { applyOrders(x.items, (g.orders || {}).marks); }); });
  render();
  // 画面の「Excelダウンロード」で作り直すときのために、一覧の行と工事ごとの製品(並び順 ord・リンク)を覚えておく
  state.planCtx = { rows, groups: gs.map(g => ({ sheet: g.sheet, head: g.head, prods: g.products.map(x => ({ ord: x.ord, link: x.link })) })) };
  await downloadPlanExcel(state.planCtx, gs);
  const miss = rows.filter(r => !/^作成/.test(r.status));
  if (miss.length) await notice('金物リストに入れなかった製品', miss.map(r => `${r.abbr} ${r.mark}(${r.zuban || '図番なし'}): ${r.status}`).join('\n') + '\n\n「次の加工予定」のシートには載せています。');
  if (infos.length) await notice('断面図だけの図面', infos.join('\n'));
  await importNotices(excluded, included, [], warns);
}

// 次の加工予定のExcel(シート１=一覧、シート２以降=工事ごと)を作ってダウンロードする
async function downloadPlanExcel(ctx, groups) {
  busy('Excelを作っています…');
  let saved = false;
  try {
    await loadExcelJS();
    const { wb, layouts } = KanamonoExcel.buildPlan(window.ExcelJS, ctx.rows, groups);
    saveXlsx(await wb.xlsx.writeBuffer(), `次の加工予定_金物リスト_${stamp(new Date())}.xlsx`); saved = true;
    layouts.forEach(l => apiPostQuiet({ action: 'download', koji: '加工予定', factory: '鳥取', rows: KanamonoExcel.toValues(l.layout) }));
  } catch (e) { toast('Excelを作れませんでした: ' + e.message, 'error'); }
  finally { idle(); }
  if (saved) await linkNotice();
}
// 画面の今の数・備考で、工事ごとの製品を作り直す(外したTDFの製品は入れない)
function planGroupsFromScreen(ctx) {
  const byOrd = new Map(allProducts().map(x => [x.p.ord, x.p]));
  return ctx.groups.map(g => ({ sheet: g.sheet, head: g.head, orders: ordersOf(g.head.kojiNo), products: g.prods.filter(x => byOrd.has(x.ord)).map(x => {
    const p = byOrd.get(x.ord);
    return { zuban: p.zuban, name: p.name, size: p.size, length: p.length, dai: p.dai, link: x.link, items: p.items.map(it => ({ size: it.size, name: it.name, n: it.n, note: it.note })) };
  }) })).filter(g => g.products.length);
}

loadSettings().then(() => { if (PLAN) startPlan(); });
// 長さを読む Python の部品は、ページを開いたらすぐ裏で読み始める(2026-11-25 ユーザー承認。工事を選んでいる間に準備が終わる。以前は「開始」を押してから)
preloadPy();
render();
