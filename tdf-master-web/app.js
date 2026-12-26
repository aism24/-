// デプロイ済みGAS WebアプリのURL(/exec で終わるURL)。デプロイ後にここへ差し替えてください。
const GAS_API_URL = "https://script.google.com/macros/s/AKfycbxyGKGdIUONX9-kvs-mTayA3UXp6Rztc9VjP4jloTMRDctTQqrWeIC5CWQDSz4rfXs/exec";

let extractor = null;   // 図面の抽出(extractor.js)。準備ができるまで null
let weightMap = {};
let kojiNo = '';
let selectedFactory = null;
let extractedResults = [];
let inputBook = null; // 本社・夢前の梁・柱モードで「入力データの取り込み」を選んだとき: { name, buf, info }

const FACTORY_NAMES = { h: '本社', y: '夢前', t: '鳥取' };

// ---------- GAS API共通 ----------
// (URL未設定・GAS側の不調時もアプリ本来の抽出・Excel出力は止めない。
//  呼び出し側は必ずcatchし、失敗してもユーザー作業は継続させること)

// GAS の応答が止まったときに「読込中」のまま進まないよう、15秒で打ち切る(2026-11-10)
const API_TIMEOUT_MS = 15000;
// Excelの記録(onExcelDownload)は行数が多いとGASの処理に時間がかかるので長めに待つ
const API_RECORD_TIMEOUT_MS = 180000;
async function fetchWithTimeout(url, opts, timeoutMs = API_TIMEOUT_MS) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    return await fetch(url, Object.assign({ signal: ac.signal }, opts));
  } catch (e) {
    if (e.name === 'AbortError') throw new Error('サーバーの応答がありません(' + timeoutMs / 1000 + '秒)');
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

async function apiGet(action) {
  const url = new URL(GAS_API_URL);
  url.searchParams.set('action', action);
  const res = await fetchWithTimeout(url.toString(), { method: 'GET' });
  if (!res.ok) throw new Error('サーバーエラー(HTTP ' + res.status + ')');
  const json = await res.json();
  if (json.status !== 'success') throw new Error(json.message || '取得に失敗しました');
  return json.data;
}

// Content-Type: text/plain でCORSプリフライト(OPTIONS)を回避する(GASはOPTIONS未対応のため)
async function apiPost(action, payload) {
  const res = await fetchWithTimeout(GAS_API_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'text/plain;charset=utf-8' },
    body: JSON.stringify(Object.assign({ action: action }, payload)),
  }, action === 'onExcelDownload' ? API_RECORD_TIMEOUT_MS : API_TIMEOUT_MS);
  if (!res.ok) throw new Error('サーバーエラー(HTTP ' + res.status + ')');
  const json = await res.json();
  if (json.status !== 'success') throw new Error(json.message || '処理に失敗しました');
  return json.data;
}

// ダウンロードした内容をスプレッドシートに記録する。終わるのは待たず、失敗してもダウンロードは済んでいる
function recordDownload(payload) {
  apiPost('onExcelDownload', payload).catch(e => console.error('GAS記録エラー', e));
}

function selectFactory(code) {
  selectedFactory = code;
  document.querySelectorAll('.factory-btn').forEach(btn => {
    btn.classList.toggle('selected', btn.dataset.factory === code);
  });
  // 選択された工場以外はグレーアウトする(押し直せば選択し直せる)。
  document.getElementById('factory-btns').classList.add('has-selection');
  updateStartBtn();
}

const KOJI_STORAGE_KEY = 'tdf_master_web_last_koji';

function updateStartBtn() {
  kojiNo = document.getElementById('koji-select').value;
  const ready = !!(selectedFactory && kojiNo);
  document.getElementById('mode-btn-beam').disabled = !ready;
  document.getElementById('mode-btn-column').disabled = !ready;
  document.getElementById('mode-btn-merge').disabled = !ready;
  document.getElementById('mode-btn-check').disabled = !ready;
  if (kojiNo) {
    try { localStorage.setItem(KOJI_STORAGE_KEY, kojiNo); } catch (_) {}
  }
}

// Excel を扱う部品(SheetJS・JSZip、合わせて約1MB)。以前は起動時に読み込み、読み終わるまでアプリの
// 起動処理(工事情報の取得・Pyodide の読み込み)が始まらなかった。起動後に裏で読み込み、使う処理の
// 先頭で読み終わるのを待つ(2026-11-16)
const LIB_URLS = [
  'https://cdnjs.cloudflare.com/ajax/libs/xlsx/0.18.5/xlsx.full.min.js',
  'https://cdnjs.cloudflare.com/ajax/libs/jszip/3.10.1/jszip.min.js',
];
let libsPromise = null;
function loadScript(src) {
  return new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = src;
    s.onload = resolve;
    s.onerror = () => reject(new Error('読み込めませんでした: ' + src));
    document.head.appendChild(s);
  });
}
function ensureLibs() {
  if (window.XLSX && window.JSZip) return Promise.resolve();
  if (!libsPromise) {
    libsPromise = Promise.all(LIB_URLS.map(loadScript)).catch(e => {
      libsPromise = null; // 次に使うときにもう一度読む
      showToast('Excelを扱う部品を読み込めませんでした。通信を確かめてもう一度お試しください', 'error');
      throw e;
    });
  }
  return libsPromise;
}

// 設定シートの重量表・工事名一覧。起動直後に GAS から取り(応答に1.4〜4.2秒かかる)、ブラウザにも控える。
// 控えがあれば、すぐにその一覧で工場・工事名の画面を出し、裏で取り直して入れ替える(2026-12-22。
// 2回目以降の起動が約4.5秒→約0.3秒)。初めてのとき(控えが無い)は、取り終わるまで「読込中」を出す。
const MASTER_STORAGE_KEY = 'tdf_master_web_master';
let masterRefreshing = null; // 裏で取り直している間だけ Promise。重量を使う Excel の保存はこれを待つ

function readMasterCache() {
  try {
    const m = JSON.parse(localStorage.getItem(MASTER_STORAGE_KEY));
    return m && Array.isArray(m.weight) && Array.isArray(m.koji) && m.koji.length ? m : null;
  } catch (_) { return null; }
}

function applyWeights(list) {
  if (list && list.length > 0) weightMap = Object.fromEntries(list);
}

// 工事名の選択肢を作る。選んでいる工事名(初回は前回選んだ工事名)は選んだままにする
function applyKojiList(list) {
  const sel = document.getElementById('koji-select');
  let keep = sel.value;
  if (!keep) { try { keep = localStorage.getItem(KOJI_STORAGE_KEY); } catch (_) {} }
  const old = [...sel.options].find(o => o.value && o.value === keep);
  while (sel.options.length > 1) sel.remove(1); // 先頭の空欄は残す
  (list || []).forEach(([no, name]) => sel.add(new Option(name || no, no)));
  const has = () => [...sel.options].some(o => o.value === String(keep));
  // すでに始めた工事が一覧から消えていても、作業中の工事は変えない
  if (old && !has() && keep === appliedKoji) sel.add(old);
  sel.value = keep && has() ? keep : '';
  updateStartBtn();
}

// GAS から取って画面に入れる。cached: 先に画面に出した控え(無ければ null)
async function loadMasterData(cached) {
  const [weightResult, kojiResult] = await Promise.allSettled([
    apiGet('getWeightTable'),
    apiGet('getKojiList'),
  ]);
  const weight = weightResult.status === 'fulfilled' ? weightResult.value : null;
  const koji = kojiResult.status === 'fulfilled' ? kojiResult.value : null;
  const changed = (now, before) => now && (!cached || JSON.stringify(now) !== JSON.stringify(before));

  if (changed(weight, cached && cached.weight)) {
    applyWeights(weight);
    if (extractedResults.length > 0) renderTable(extractedResults); // 前の重量で出した表を直す
  }
  if (changed(koji, cached && cached.koji)) applyKojiList(koji);
  if (weight && koji) {
    try { localStorage.setItem(MASTER_STORAGE_KEY, JSON.stringify({ weight, koji })); } catch (_) {}
  }
  if (!koji) {
    // 工事一覧が取れないとモードを始められないので、理由を知らせる(2026-11-10)
    showToast(cached ? '工事一覧を更新できませんでした。前回の一覧を表示しています: ' + kojiResult.reason.message
      : '工事一覧を読み込めませんでした: ' + kojiResult.reason.message + '(ページを開き直してください)', 'error');
  }
}

// ---------- モード選択 ----------
// 工場・工事名を選んだ画面で、モードボタン(梁/柱/結合/帳票チェック)を押して開始する。
// 開始後はヘッダーの「モード切替」で同じ画面を開き直す(工場・工事名は選んだまま残し、
// 梁モード・柱モードの抽出結果と結合モードの取り込みも消さない。ただし工事を変えたときは
// 梁モード・柱モードの抽出結果を消す。IDの先頭が抽出したときの工事番号になるため)。
// 梁モードと柱モードは抽出のPythonと継手の列(左右/下上)が違うので、抽出結果を
// モードごとに分けて持ち、切り替えたときに入れ替える。

const MODE_NAMES = { beam: '梁モード', column: '柱モード', merge: '結合モード', check: '帳票チェックモード' };
const JOINT_HEADERS = { beam: ['左継手', '右継手'], column: ['下継手', '上継手'] };
let currentMode = null;
let resultsMode = 'beam'; // extractedResults がどちらのモードの結果か
const savedResults = { beam: { rows: [], info: '', batches: [] }, column: { rows: [], info: '', batches: [] } };
let appliedFactory = null; // 最後にモードボタンを押したときの工場・工事名(キャンセルで戻す)
let appliedKoji = '';
let resultsInfo = ''; // 今の抽出結果の件数表示(帳票チェック・結合モードから戻ったときに表示し直す)

function jointKeys() { return JOINT_HEADERS[resultsMode]; }

// 梁モード⇔柱モードの切り替えで、抽出結果・件数表示を入れ替える(表は呼び出し側の startAppInner が描き直す)。
function switchResults(mode) {
  if (mode === resultsMode) return;
  savedResults[resultsMode] = { rows: extractedResults, info: resultsInfo, batches: extractBatches };
  resultsMode = mode;
  extractedResults = savedResults[mode].rows;
  resultsInfo = savedResults[mode].info;
  extractBatches = savedResults[mode].batches;
  document.getElementById('file-info').textContent = resultsInfo;
  document.getElementById('file-input').value = '';
  renderBatches();
}

// ファイル名に付ける日時(yyyyMMddHHmmss)。日本時間(端末の時刻)で付ける(2026-11-16。以前は
// toISOString の UTC で、9時間前の時刻になっていた)
function localStamp() {
  const d = new Date(), p = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

// モードを選んだ直後の確認画面(サーバー選択など)を待つ間に、もう一度ボタンが押されても
// 二重に始めない(2026-11-16)
let startingApp = false;
async function startApp(mode) {
  if (startingApp) return;
  startingApp = true;
  try {
    await startAppInner(mode);
  } finally {
    startingApp = false;
  }
}

async function startAppInner(mode) {
  // 本社・夢前の梁・柱モードだけ、TDF選択の前に「入力データの取り込み / 単純にExcelデータ作成」を選ぶ
  // (2026-11-10 ユーザー指示。鳥取は今までどおり)
  if (mode === 'beam' || mode === 'column') {
    if (selectedFactory === 'h' || selectedFactory === 'y') {
      const c = await askInputChoice();
      if (!c) return; // 戻る
      inputBook = c === 'simple' ? null : c;
    } else {
      inputBook = null;
    }
  }
  // 梁・柱モード(入力データの取り込みを除く)も、押すたびに図面のあるサーバーを選ぶ(2026-12-10 ユーザー指示。
  // 金物リスト・短管リストと同じく、サーバーの「①進行中工事」の中のTDFは、ダウンロードのときに絶対パスを
  // 貼り付けなくても図番にリンクが付く)。覚えたフォルダは帳票チェックと共用。
  if ((mode === 'beam' || mode === 'column') && !inputBook) {
    const r = await askServerRoot({
      note: '図番のハイパーリンクに使います(絶対パスの貼り付けは不要です)',
      verb: '選びます',
      skipLabel: 'サーバーを使わない\n(リンクはダウンロード時に絶対パスを貼り付け)',
    });
    if (!r) return; // 戻る
    extractServer = r.server;
    extractRoot = r.root;
  }
  if (mode === 'beam' || mode === 'column') renderExtractServer(); // 入力データの取り込みでは案内を出さない
  // 帳票チェックは、押すたびに図面のあるサーバー(鳥取/本社)を選ぶ(2026-11-13 ユーザー指示)
  if (mode === 'check' && !(await askCheckServer())) return; // 戻る
  // 利用記録シートへ日時・工場・モードを記録する(失敗してもアプリ利用は継続させる)。
  apiPost('logUsageStart', { factory: FACTORY_NAMES[selectedFactory] || selectedFactory, mode: MODE_NAMES[mode] }).catch(() => {});
  moveManualButtonToHeader();
  document.getElementById('beam-modal').classList.add('hidden');
  currentMode = mode;
  if (appliedKoji && kojiNo !== appliedKoji) clearExtractResults(); // 工事を変えたら梁・柱の抽出結果を消す(2026-11-10 ユーザー指示)
  appliedFactory = selectedFactory;
  appliedKoji = kojiNo;
  const kojiName = document.getElementById('koji-select').selectedOptions[0]?.textContent || kojiNo;
  document.getElementById('beam-type-label').textContent = kojiNo + '＿' + kojiName;
  document.getElementById('mode-label').textContent = MODE_NAMES[mode];
  renderInputNote(mode);
  document.getElementById('mode-label').classList.toggle('check', mode === 'check');
  document.body.classList.add('app-started');
  if (mode !== 'check' && checkMode) closeCheck();
  if (mode === 'check') {
    // 帳票チェック: Excelを取り込み、図面を探して抽出するのでPyodideも使う
    if (mergeMode) { mergeMode = false; document.getElementById('merge-area').classList.remove('open'); }
    if (!checkMode) openCheck();
    else loadCheckRoot(); // サーバー・工事を選び直したときは、そのフォルダを表示し直す(結果のリンクは照合したときのサーバーで付ける)
    if (!extractor) await initExtractor();
    return;
  }
  if (mode === 'merge') {
    if (!mergeMode) openMerge();
    return;
  }
  switchResults(mode);
  applyResultHead(); // 入力データの取り込みか、単純に作成かで、表の見出しと列が変わる
  if (extractedResults.length > 0) renderTable(extractedResults);
  if (mergeMode) closeMerge();
  else showExtractView();
  // 抽出の準備は起動画面で先に始めている(prepareExtractor)。ここではその完了を待つ(結合モードでは使わない)。
  if (!extractor) await initExtractor();
}

// 「入力データの取り込み」を選んだとき、ヘッダーに取り込んだファイル名と追記する位置を出す
function renderInputNote(mode) {
  const el = document.getElementById('input-note');
  const on = inputBook && (mode === 'beam' || mode === 'column');
  el.textContent = on ? `入力データ: ${inputBook.name}(「ﾃﾞｰﾀ」${inputBook.info.lastRow + 1}行目から追記)` : '';
}

// 「入力データの取り込み」か「単純にExcelデータ作成」かを選ばせる。戻り値:
//   { name, buf, info } = 取り込む / 'simple' = 単純に作成 / null = 戻る
function askInputChoice() {
  return new Promise(resolve => {
    const ov = document.getElementById('input-choice');
    const fi = document.getElementById('input-book-file');
    const msg = document.getElementById('input-choice-msg');
    const bImport = document.getElementById('input-choice-import');
    const bSimple = document.getElementById('input-choice-simple');
    const bBack = document.getElementById('input-choice-back');
    msg.textContent = '';
    const done = v => {
      ov.classList.remove('open');
      bImport.onclick = bSimple.onclick = bBack.onclick = null;
      fi.onchange = null;
      resolve(v);
    };
    bImport.onclick = () => { fi.value = ''; fi.click(); };
    fi.onchange = async () => {
      const file = fi.files[0];
      if (!file) return;
      msg.textContent = '読み込んでいます…';
      try {
        const buf = await file.arrayBuffer();
        await ensureLibs();
        const info = await inputXlsm.inspect(JSZip, buf);
        done({ name: file.name, buf, info });
      } catch (e) {
        console.error(e);
        msg.textContent = '';
        showErrorDialog('入力データを読み込めませんでした', [e.message]);
      }
    };
    bSimple.onclick = () => done('simple');
    bBack.onclick = () => done(null);
    ov.classList.add('open');
  });
}

// 抽出の1行を、入力データに書く値(H 加工先・I 図番・J 製品名・K サイズ・L 全長mm・M 本数・Y J若番・AB J老番)にする
function inputRecOf(r) {
  const [ja, jb] = jointKeys();
  const len = parseFloat(r['長さ']);
  return {
    H: FACTORY_NAMES[appliedFactory] || '', I: r['図番'] ?? '', J: r['製品マーク'] ?? '', K: r['サイズ'] ?? '',
    L: isNaN(len) ? null : Number((len * 1000).toFixed(1)), M: parseInt(r['本数']) || null,
    Y: r[ja] ?? '', AB: r[jb] ?? '',
  };
}

// 入力データにすでにあるか、あれば内容が同じか(2026-11-10 ユーザー指示: サイズ・長さ・本数・継手の4項目、長さは±0.1mm)。
//   { state: 'none' } = 入力データに無い(追記する)
//   { state: 'same' } = 図番・製品名が同じで、4項目も同じ(追記しない)
//   { state: 'diff', diffs: [...] } = 図番・製品名は同じだが、4項目のどれかが違う(追記しない。違いを知らせる)
// 同じ図番・製品名が入力データに複数あるときは、どれか1つと同じなら 'same'、どれとも違えば最後の行との違いを出す。
// 本数で分けた行「X(2)」は、入力データに分ける前の書き方の「X・本数3」のように、本数が2以上ある行があれば、
// すでにあるとみなす(本数は比べない。2026-11-13 ユーザー指示)。
function inputStatus(rec) {
  let list = inputBook.info.byKey.get(inputKey(rec.I, rec.J));
  let skipM = false;
  const pm = !list && String(rec.J).normalize('NFKC').trim().match(/^(.*)\((\d+)\)$/);
  if (pm) {
    const old = (inputBook.info.byKey.get(inputKey(rec.I, pm[1])) || []).filter(ex => (parseInt(ex.M) || 0) >= Number(pm[2]));
    if (old.length) { list = old; skipM = true; }
  }
  if (!list) return { state: 'none' };
  const nz = s => String(s ?? '').normalize('NFKC').replace(/\s/g, '');
  const size = s => nz(s).replace(/[×X*]/g, 'x');
  const show = v => (v === '' || v == null ? '(空)' : v);
  const diffsOf = ex => {
    const d = [];
    if (size(ex.K) !== size(rec.K)) d.push(`サイズ ${show(ex.K)} → ${show(rec.K)}`);
    const exL = parseFloat(ex.L);
    // 図面から長さを読めなかった行(rec.L が空)は、長さを比べない
    if (rec.L != null && !(isFinite(exL) && Math.abs(exL - rec.L) <= 0.1 + 1e-6)) d.push(`長さ ${isFinite(exL) ? exL : '(空)'} → ${rec.L}`);
    if (!skipM && (parseInt(ex.M) || null) !== (rec.M ?? null)) d.push(`本数 ${show(ex.M)} → ${show(rec.M)}`);
    if (nz(ex.Y) !== nz(rec.Y)) d.push(`J若番 ${show(ex.Y)} → ${show(rec.Y)}`);
    if (nz(ex.AB) !== nz(rec.AB)) d.push(`J老番 ${show(ex.AB)} → ${show(rec.AB)}`);
    return d;
  };
  const all = list.map(diffsOf);
  if (all.some(d => !d.length)) return { state: 'same' };
  return { state: 'diff', diffs: all[all.length - 1] };
}

// 入力データ様式のExcelの「ﾃﾞｰﾀ」シートの最終行の次から、抽出結果を書き込んで保存する。
// 書き込むのは H 加工先・I 図番・J 製品名・K サイズ・L 全長(mm)・M 本数・Y J若番・AB J老番 だけ
// (そのほかの列・計算式は数式化マクロの担当。ユーザー指示)。同じ図番・製品名がすでにあれば追記しない。
async function saveToInputBook(recordRows) {
  const book = inputBook;
  const add = [], dup = [], diff = [];
  for (const r of extractedResults) {
    const rec = inputRecOf(r);
    const st = inputStatus(rec);
    if (st.state === 'none') add.push(rec);
    else if (st.state === 'same') dup.push(`${rec.I}  ${rec.J}`);
    else diff.push(`${rec.I}  ${rec.J}:  ${st.diffs.join(' / ')}`);
  }
  // すでに入力データにあるが内容が違う行は、書き換えずに、入力データの値 → 今回の値 で知らせる
  const showDiff = () => { if (diff.length) showErrorDialog('すでに入力データにあるが、内容が違います(追記しません。入力データの値 → 今回の値)', diff); };
  if (!add.length) {
    if (dup.length) showErrorDialog('追記する行がありません(すべて入力データにすでにあります)', dup);
    showDiff();
    if (!dup.length && !diff.length) showToast('追記する行がありません', 'error');
    return;
  }
  let res;
  try {
    res = await inputXlsm.append(JSZip, book.buf, add);
  } catch (e) {
    console.error(e);
    showErrorDialog('入力データに追記できませんでした', [e.message]);
    return;
  }
  const isMacro = /\.xlsm$/i.test(book.name);
  const mime = isMacro ? 'application/vnd.ms-excel.sheet.macroEnabled.12' : 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
  try {
    if (window.showSaveFilePicker) {
      // 保存先と名前はユーザーが選ぶ(元のファイルと同じ名前を選べば上書き)
      const h = await window.showSaveFilePicker({
        suggestedName: book.name,
        types: [{ description: 'Excelブック', accept: { [mime]: [isMacro ? '.xlsm' : '.xlsx'] } }],
      });
      const w = await h.createWritable();
      await w.write(res.bytes);
      await w.close();
    } else {
      downloadBlob(new Blob([res.bytes], { type: mime }), book.name.replace(/(\.[^.]+)$/, '_追記$1'));
    }
  } catch (e) {
    if (e.name === 'AbortError') return; // 保存先の選択をやめた
    console.error(e);
    showErrorDialog('保存できませんでした', [e.message, '同じ名前で上書きするときは、Excelでそのファイルを閉じてから保存してください']);
    return;
  }
  // 続けて抽出・保存するときは、いま書き込んだ内容の続きから追記する
  book.buf = res.bytes;
  book.info = res.info;
  renderInputNote(currentMode);
  // 保存したら、リセットしたときと同じ最初の画面に戻す(2026-11-18 ユーザー指示。以前は表を残して
  // 追記した行をグレーにしていた)。選んだ入力データは残すので、次に抽出した分は続きから追記する。
  const productCount = extractedResults.length;
  clearExtractView();
  showToast(`「ﾃﾞｰﾀ」の${res.firstRow}行目から ${res.count} 行を追記しました(表はリセットしました)` + ((dup.length + diff.length) ? `(すでにある ${dup.length + diff.length} 行は追記しませんでした)` : ''), 'success');
  if (dup.length) showErrorDialog('すでに入力データにあるため追記しませんでした', dup);
  showDiff();
  recordDownload({ kojiNo, productCount, rows: recordRows });
}

// 梁モード・柱モードの抽出結果を両方とも消す(工事を変えたとき)
function clearExtractResults() {
  savedResults.beam = { rows: [], info: '', batches: [] };
  savedResults.column = { rows: [], info: '', batches: [] };
  extractedResults = [];
  extractBatches = [];
  renderBatches();
  resultsInfo = '';
  document.getElementById('file-info').textContent = '';
  document.getElementById('result-tbody').innerHTML = '';
  document.getElementById('file-input').value = '';
}

function openModeSelect() {
  document.getElementById('beam-modal').classList.remove('hidden');
}

function closeModeSelect() {
  if (appliedFactory) selectFactory(appliedFactory);
  document.getElementById('koji-select').value = appliedKoji;
  updateStartBtn();
  document.getElementById('beam-modal').classList.add('hidden');
}

// ---------- 操作マニュアル(説明書) ----------

const MANUAL_PAGE_COUNT = 15;
let manualPage = 1;

// 1ページ目の「実際のアプリを開く」ボタンの矩形を、ページ全体に対する割合で
// 表したもの(説明書のページを画像にしたときのボタンの位置から算出)。
const MANUAL_LINK_RECT_PCT = { left: 0.06770833333333333, top: 0.8638310185185185, width: 0.21396484375, height: 0.07777777777777778 };

// 説明書を画面いっぱいに表示する都合上、画像はmax-width/max-height:100%で
// アスペクト比を保って収められるため、表示領域(#manual-image-wrap)より
// 実際の画像が小さくなる(上下または左右に余白が出る)ことがある。そのため
// リンクの重ね要素はCSSの割合指定ではなく、実際に描画された<img>の矩形を
// 都度計測して位置・サイズを反映する。
function positionManualLink() {
  const link = document.getElementById('manual-link-app');
  const img = document.getElementById('manual-image');
  const wrap = document.getElementById('manual-image-wrap');
  if (!link || !img || !wrap || !link.classList.contains('visible')) return;
  const place = () => {
    const imgRect = img.getBoundingClientRect();
    const wrapRect = wrap.getBoundingClientRect();
    const offsetX = imgRect.left - wrapRect.left;
    const offsetY = imgRect.top - wrapRect.top;
    link.style.left = (offsetX + imgRect.width * MANUAL_LINK_RECT_PCT.left) + 'px';
    link.style.top = (offsetY + imgRect.height * MANUAL_LINK_RECT_PCT.top) + 'px';
    link.style.width = (imgRect.width * MANUAL_LINK_RECT_PCT.width) + 'px';
    link.style.height = (imgRect.height * MANUAL_LINK_RECT_PCT.height) + 'px';
  };
  if (img.complete) place(); else img.onload = place;
}

window.addEventListener('resize', () => {
  if (document.getElementById('manual-overlay').classList.contains('open')) positionManualLink();
});

const manualPageSrc = n => `assets/manual/page${n}.png?v=20261211a`;
const manualPreloaded = new Set();
function renderManualPage() {
  document.getElementById('manual-image').src = manualPageSrc(manualPage);
  // 次のページの画像を先に読み込んでおき、ページ送りの待ちを無くす(2026-11-10)
  const next = manualPage + 1;
  if (next <= MANUAL_PAGE_COUNT && !manualPreloaded.has(next)) {
    manualPreloaded.add(next);
    new Image().src = manualPageSrc(next);
  }
  document.getElementById('manual-page-indicator').textContent = `${manualPage} / ${MANUAL_PAGE_COUNT}`;
  document.getElementById('manual-prev').disabled = manualPage <= 1;
  document.getElementById('manual-next').disabled = manualPage >= MANUAL_PAGE_COUNT;
  document.getElementById('manual-link-app').classList.toggle('visible', manualPage === 1);
  positionManualLink();
}

function openManual() {
  manualPage = 1;
  renderManualPage();
  document.getElementById('manual-overlay').classList.add('open');
}

function closeManual() {
  document.getElementById('manual-overlay').classList.remove('open');
}

function manualPrev() {
  if (manualPage > 1) { manualPage--; renderManualPage(); }
}

function manualNext() {
  if (manualPage < MANUAL_PAGE_COUNT) { manualPage++; renderManualPage(); }
}

// 最初にモードボタンを押したとき、説明書ボタンを工場・工事名選択モーダル内から
// ヘッダーの会社ロゴ左側へ移動させる。FLIP(First-Last-Invert-Play)手法:
// 先に実際の移動先(ヘッダー)へ要素を配置してしまい、旧位置・旧サイズとの
// 差分から逆算したtransformを一旦適用して見た目上は元の位置に留めておき、
// そのtransformを解除するアニメーションを再生することで、「縮みながら
// 移動する」演出を実現する(要素を毎フレームJSで動かす方式より軽量)。
function moveManualButtonToHeader() {
  const btn = document.getElementById('manual-btn');
  const headerBrand = document.getElementById('header-brand');
  if (!btn || !headerBrand) return;
  if (btn.classList.contains('manual-btn-header')) return; // モード切替で2回目以降に呼ばれたとき

  const firstRect = btn.getBoundingClientRect();

  btn.classList.remove('manual-btn');
  btn.classList.add('manual-btn-header');
  btn.textContent = '説明書';
  headerBrand.insertBefore(btn, headerBrand.firstChild);

  const lastRect = btn.getBoundingClientRect();
  const dx = firstRect.left - lastRect.left;
  const dy = firstRect.top - lastRect.top;
  const sx = firstRect.width / lastRect.width;
  const sy = firstRect.height / lastRect.height;

  btn.style.position = 'relative';
  btn.style.zIndex = '2500';
  btn.style.transformOrigin = 'top left';
  btn.style.transition = 'none';
  btn.style.transform = `translate(${dx}px, ${dy}px) scale(${sx}, ${sy})`;
  void btn.offsetWidth; // 上記transformを一度確実に反映させる(強制リフロー)

  requestAnimationFrame(() => {
    btn.style.transition = 'transform .6s cubic-bezier(0.22, 1, 0.36, 1)';
    btn.style.transform = 'none';
  });

  btn.addEventListener('transitionend', function onEnd() {
    btn.style.transition = '';
    btn.style.zIndex = '';
    btn.style.position = '';
    btn.style.transformOrigin = '';
    btn.removeEventListener('transitionend', onEnd);
  });
}

// 抽出の準備(extractor.js。1回だけ)。起動画面を出した時点で裏で始め(先読み)、
// モードを押したときは initExtractor がその完了を待つ。失敗したら次に呼ばれたとき準備し直す。
let extractorPromise = null;
let extractorLoaded = false;
function prepareExtractor() {
  extractorPromise ??= createExtractor()
    .then(ex => { extractorLoaded = true; return ex; })
    .catch(e => { extractorPromise = null; throw e; });
  return extractorPromise;
}

async function initExtractor() {
  // 先読みが終わっていれば「準備中」は出さない
  if (!extractorLoaded) showStatus('準備中', '初回は30秒ほどかかる場合があります');
  try {
    extractor = await prepareExtractor();

    hideStatus();
    showToast('準備完了 — ' + (currentMode === 'check' ? 'チェックするExcel' : 'TDFファイルまたはフォルダ') + 'を選択してください', 'success');
  } catch (e) {
    hideStatus();
    showToast('初期化エラー: ' + e.message, 'error');
  }
}

// 処理中(抽出・取り込み・照合)は次のファイルを受け付けない。2つの処理が同時に動くと、
// 同じ /input.tdf に書き込んで図面を読み違えたり、途中の結果が消えたりするため(2026-11-10)。
let busy = false;
async function withBusy(fn) {
  if (busy) { showToast('処理中です。終わってからもう一度入れてください', 'error'); return; }
  busy = true;
  try { return await fn(); } finally { busy = false; }
}

// 日本語の並べ替え(数字は数として比べる)。localeCompare(…, 'ja', { numeric: true }) と同じ順で、
// 比べる仕組みを1回だけ作る(2026-11-10。1万行の並べ替えで毎回作り直していた)
const JA_COLLATOR = new Intl.Collator('ja', { numeric: true });
const jaCompare = (x, y) => JA_COLLATOR.compare(String(x ?? ''), String(y ?? ''));

// 長さ(m)の表示: 小数4桁まで、末尾の0は出さない。空なら空欄
function fmtLen(v) {
  return (v === null || v === undefined || v === '') ? '' : String(Number(Number(v).toFixed(4)));
}

// 製品マークごとの行(空白を除いて比べる)。重複の知らせと表の色で同じ数え方にする
function countMarks(results) {
  const m = new Map();
  results.forEach(r => {
    const k = String(r['製品マーク'] ?? '').trim();
    if (!k) return;
    if (!m.has(k)) m.set(k, []);
    m.get(k).push(r);
  });
  return m;
}

// 本数(台数)で行を分ける(2026-11-13 ユーザー指示。帳票チェックで取り込むExcelもこの形)。
// 本数が2以上の行は、本数の数だけ「製品マーク(1)」「製品マーク(2)」…の行にし、本数を1にする
// (最後の数字が合計の本数)。本数1の行は製品マークに()を付けない。本数はどの行も数字だけ(「台」なし)。
// ほかの項目(図番・サイズ・長さ・継手など)はすべて元の行と同じ。重量は本数1で計算するので1本あたり。
// 本数を読めない行・製品マークが空の行は、そのまま残す。
const PIECE_MARK_RE = /\((\d+)\)$/; // 製品マークの最後の「(数字)」= 何本目か
function honsuNum(v) {
  const m = String(v ?? '').normalize('NFKC').match(/^\s*(\d+)/);
  return m ? Number(m[1]) : null;
}
function splitByCount(rows) {
  const out = [];
  for (const r of rows) {
    const n = honsuNum(r['本数']);
    const mark = String(r['製品マーク'] ?? '').trim();
    if (n == null || !mark) { out.push(r); continue; }
    if (n <= 1) { out.push({ ...r, '本数': n }); continue; }
    for (let i = 1; i <= n; i++) out.push({ ...r, '製品マーク': `${mark}(${i})`, '本数': 1 });
  }
  return out;
}

// ---------- 取り込み(何回でも足していく。2026-11-18 ユーザー指示) ----------
// 以前は取り込むたびに前の結果を消していた。今は、TDFファイルを選ぶ・ドロップする・フォルダを選ぶ、の
// どれでも前の結果に足していく。取り込んだ単位(ファイル選択1回、またはフォルダ選択で見つかった
// フォルダ1つ)を extractBatches に1つずつ持ち、表の上の一覧から1つずつ取り消せる。全部消すのはリセット。
// batch: { id, label, files:[ファイル名], rows:[本数で分けた行], pick:{ id, name, isFolder } }
//   pick は図番のリンクの起点(Excelダウンロードで、選んだフォルダごとに絶対パスを聞く)。
//   行の _filename は pick のフォルダからの相対パス(ファイル選択ならファイル名だけ)。
let extractBatches = [];
let batchSeq = 0;
let pickSeq = 0;

// ---------- 図面のあるサーバー(梁・柱モード。2026-12-10 金物リスト・短管リストに倣う) ----------
// モードを押したときに選んだサーバーと、その「①進行中工事」(帳票チェックと同じく、ブラウザに覚えたもの)。
// 取り込むTDFが「①進行中工事」の中にあれば、その場所(サーバーのパス + ①進行中工事からのフォルダ)を
// 行の _dir に控え、Excelの図番のリンクに使う。外のTDF(場所が分からない)は、今までどおり
// ダウンロードのときに絶対パスを聞く。
let extractServer = ''; // サーバー名('' = サーバーを使わない)
let extractRoot = null; // そのサーバーの「①進行中工事」

// 文を行ごとに分けて出す(文の途中で折り返さない。2026-12-11 ユーザー指示)。
// lines: 文字列の配列。1行ずつ折り返さずに出す。名前など長さの決まらない行は { text, wrap: true } にすると、幅に合わせて折り返す
function setNoteLines(el, lines) {
  el.replaceChildren(...lines.filter(t => t && (t.text || typeof t === 'string')).map(t => {
    const span = document.createElement('span');
    span.className = 'note-line' + (t.wrap ? ' wrap' : '');
    span.textContent = typeof t === 'string' ? t : t.text;
    return span;
  }));
}

function renderExtractServer() {
  // 1行目=場所、2行目=かっこ書き
  const lines = inputBook ? [] : extractRoot
    ? [`図面の場所: ${checkServerLabel(extractServer)}「${extractRoot.name}」`, '(この中から選んだTDFは、表の図番を押すと実寸法師で開きます)', '(Excelの図番にも自動でリンクが付きます)']
    : ['サーバーを使っていません', '(図番のリンクは、Excelダウンロードのときに絶対パスを貼り付けます)'];
  document.querySelectorAll('.extract-server-note').forEach(el => {
    setNoteLines(el, lines);
    el.classList.toggle('unset', !extractRoot);
  });
}

// ①進行中工事の中のファイル・フォルダ(handle)が置かれたフォルダの絶対パス。分からなければ null。
// isDir: handle がフォルダなら、そのフォルダ自身のパスを返す
async function serverDirOf(handle, isDir) {
  if (!extractRoot || !handle || !extractRoot.resolve) return null;
  const base = checkServerPath(extractServer).replace(/[\\/]+$/, '');
  if (!base) return null;
  let rel = null;
  try { rel = await extractRoot.resolve(handle); } catch (_) { rel = null; }
  if (!rel) return null;
  return [base].concat(isDir ? rel : rel.slice(0, -1)).join('\\');
}

// 「①進行中工事」を読む許可(ブラウザを開き直したあとは確認が出る)。無ければ知らせて false
async function ensureExtractRoot() {
  if (!extractRoot) return false;
  if (await checkRootPermission(extractRoot)) return true;
  showToast(`${checkServerLabel(extractServer)}の「①進行中工事」を読む許可がありません。モード切替からサーバーを選び直してください`, 'error');
  return false;
}

// 選ぶ画面を開く場所: 前回このサーバーで選んだファイル・フォルダ(①進行中工事の中のときだけ)、無ければ①進行中工事
async function extractStartIn() {
  try {
    const last = await checkIdbGet('extract-last:' + extractServer);
    if (last && (await extractRoot.resolve(last))) return last;
  } catch (_) { /* 使えなければ①進行中工事から */ }
  return extractRoot;
}
async function rememberExtractPick(handle) {
  try { await checkIdbSet('extract-last:' + extractServer, handle); } catch (_) { /* 覚えられなくても続ける */ }
}

// 「TDFファイルを選択」: サーバーを選んでいれば①進行中工事から開く画面で選ぶ(場所が分かる)。
// サーバーを使わない・古いブラウザは、今までどおりのファイル選択(リンクはダウンロード時に絶対パス)
async function pickTdfFiles() {
  if (busy) { showToast('処理中です。終わってからもう一度押してください', 'error'); return; }
  if (!extractRoot || !window.showOpenFilePicker) { document.getElementById('file-input').click(); return; }
  if (!extractor) { showToast('準備中です。しばらくお待ちください', 'error'); return; }
  if (!(await ensureExtractRoot())) return;
  let handles;
  try {
    handles = await window.showOpenFilePicker({
      id: 'tdf-extract-files', startIn: await extractStartIn(), multiple: true,
      types: [{ description: 'TDFファイル', accept: { 'application/octet-stream': ['.tdf'] } }], excludeAcceptAllOption: false,
    });
  } catch (e) {
    if (e.name === 'AbortError') return;
    showToast('ファイルを選ぶ画面を開けませんでした: ' + e.message + '(もう一度押してください)', 'error');
    return;
  }
  if (!handles.length) return;
  const items = [];
  for (const h of handles) items.push({ file: await h.getFile(), dir: await serverDirOf(h) });
  if (items[0].dir) await rememberExtractPick(handles[0]);
  return processFiles(items);
}

// files: File の並び、または { file, dir }(dir = TDFのあるフォルダの絶対パス。分からなければ null)の並び
function processFiles(files) {
  const list = Array.from(files).map(x => (x instanceof File ? { file: x, dir: null } : x))
    .filter(x => x.file.name.toLowerCase().endsWith('.tdf'));
  // フォルダをドロップしたときもここに来る(フォルダの中は読めない)ので、フォルダの選び方を案内する
  if (list.length === 0) { showToast('TDFファイルを選択してください(フォルダは「📂 フォルダ指定でまとめて抽出」のボタンから選べます)', 'error'); return; }
  const sorted = list.slice().sort((a, b) => jaCompare(a.file.name, b.file.name));
  // 名前(一覧・絶対パスを聞く画面に出す)は、抽出のあとで製品の行が出たファイルの最初〜最後から付ける
  // (表紙「00.表紙」などが名前の先頭に来ないように)。fileLabel を参照。
  const pick = { id: ++pickSeq, name: '', isFolder: false };
  return withBusy(() => processFilesInner([{ label: '', pick, entries: sorted.map(x => ({ file: x.file, rel: x.file.name, dir: x.dir })) }]));
}

// ファイル選択の取り込みの名前: 製品の行が出たファイルの名前の最初〜最後+「(ファイル選択)」
function fileLabel(names) {
  const s = names.map(n => n.replace(/\.tdf$/i, '')).sort(jaCompare);
  return (s.length === 1 ? s[0] : `${s[0]} 〜 ${s[s.length - 1]}`) + '(ファイル選択)';
}

// groups: [{ label, pick, entries:[{ file | handle, rel, dir }] }]。groups 1つが取り込みの単位1つになる
//   dir: TDFのあるフォルダの絶対パス(サーバーの①進行中工事の中のとき。分からなければ null)
async function processFilesInner(groups) {
  if (!extractor) { showToast('準備中です。しばらくお待ちください', 'error'); return; }
  const total = groups.reduce((s, g) => s + g.entries.length, 0);
  if (total === 0) { showToast('TDFファイルがありません', 'error'); return; }

  const errors = [];
  const noTableFiles = [];
  let addedRows = 0; // 今回足した行の数(本数で分けたあと)
  const newBase = []; // 今回足した行(分ける前)。お知らせのポップアップは今回の分だけ出す
  const before = new Map(); // 前に取り込んだファイル名 → どの取り込みか(同じ名前の知らせ用)
  extractBatches.forEach(b => b.files.forEach(n => { if (!before.has(n)) before.set(n, b.label); }));
  const sameName = new Map(); // 前の取り込みの名前 → 同じ名前だった今回のファイル
  let done = 0;
  const column = resultsMode === 'column'; // 柱モードは柱・間柱用の別のPython(tdf_column.py)で抽出する
  const take = readAhead(groups.flatMap(g => g.entries), async ent => {
    const file = ent.file || await ent.handle.getFile();
    // 図番はファイル名の先頭と一致する図面の文字を優先するので、元のファイル名も渡す
    return extractor.run(column, file.name, new Uint8Array(await file.arrayBuffer()));
  });

  for (const g of groups) {
    const baseRows = [];
    const names = [];
    for (const ent of g.entries) {
      done++;
      const name = ent.file ? ent.file.name : ent.handle.name;
      showStatus('TDF解析中...', `(${done}/${total}) ${ent.rel}`);
      names.push(name);
      if (before.has(name)) {
        const k = before.get(name);
        if (!sameName.has(k)) sameName.set(k, []);
        sameName.get(k).push(ent.rel);
      }
      try {
        const rows = await take(done - 1);
        if (rows.length === 0) {
          noTableFiles.push(ent.rel);
        } else {
          rows.forEach(r => { r['_filename'] = ent.rel; r._pick = g.pick; r._dir = ent.dir || null; });
          baseRows.push(...rows);
        }
      } catch (e) {
        errors.push(ent.rel + ': ' + e.message);
        console.error(e);
      }
    }
    if (baseRows.length === 0) continue; // 製品の行が1つも無いフォルダ(表紙だけ等)は一覧に足さない
    if (!g.label) {
      g.label = fileLabel([...new Set(baseRows.map(r => r._filename))]);
      g.pick.name = g.label;
    }
    const batchId = ++batchSeq;
    baseRows.forEach(r => { r._batch = batchId; }); // 製品名の重複が、取り込みどうしの重なりかを見分ける
    newBase.push(...baseRows);
    // 本数で行を分けるのは取り込んだときに1回だけ(行の「確認した」印を、あとで足しても消さないため)
    const rows = splitByCount(baseRows);
    addedRows += rows.length;
    extractBatches.push({ id: batchId, label: g.label, files: names, rows, base: baseRows, pick: g.pick });
  }

  hideStatus();
  rebuildResults();

  if (newBase.length === 0) {
    showErrorDialog('製品情報が見つかりませんでした' + (errors.length ? '。エラーになったファイル' : ''), errors);
    return;
  }

  let msg = addedRows < extractedResults.length ? `${addedRows} 件を追加しました(合計 ${extractedResults.length} 件)` : extractedResults.length + ' 件を抽出しました';
  if (errors.length) msg += '（' + errors.length + ' ファイルでエラー）';
  showToast(msg, errors.length ? '' : 'success');

  // 一部のファイルだけ読めなかったときも、どのファイルかを一覧で知らせる(2026-11-10)
  if (errors.length > 0) showErrorDialog('読み込めなかったファイル', errors);
  if (noTableFiles.length > 0) {
    showErrorDialog('製品情報が見つからなかったファイル', noTableFiles);
  }
  for (const [prev, rels] of sameName) {
    showErrorDialog(`前に取り込んだ「${prev}」と同じ名前のファイル(両方とも表に残しています)`, rels);
  }
  const lengthChecks = newBase.filter(r => r['長さの確認']);
  if (lengthChecks.length > 0) showLengthCheckDialog(lengthChecks);
  // 長さを求められなかった行(製品の行はあるが、図から長さの範囲を決められなかった)
  const lengthUnclear = newBase.filter(r => r['長さ'] == null && !r['長さの確認']);
  if (lengthUnclear.length > 0) showLengthUnclearDialog(lengthUnclear);
  // 製品表のマークが、同じ図面のキープラン・断面図などの書き方と違う行(図面の書き間違いの可能性)
  const markChecks = newBase.filter(r => r['マークの確認']);
  if (markChecks.length > 0) showMarkCheckDialog(markChecks);
  // 同じ製品マークが2回以上ある(図面の書き間違いの可能性。26-16 WB3-EVMRB-01 で
  // WB32-PHESB250-1 が2回書かれていた)。行はそのまま残し、図面の確認を促す。
  // 前に取り込んだ分との重なりも出す(今回の行が入っているものだけ)。
  const newSet = new Set(newBase);
  const allBase = extractBatches.flatMap(b => b.base);
  const dupMarks = [...countMarks(allBase).entries()].filter(([, rs]) => rs.length > 1 && rs.some(r => newSet.has(r)));
  if (dupMarks.length > 0) {
    // 別の取り込みどうしで重なっているときは、同じ図面を2回取り込んだ可能性もある(図面の書き間違いとは限らない)
    const cross = dupMarks.some(([, rs]) => new Set(rs.map(r => r._batch)).size > 1);
    showDuplicateMarkDialog(dupMarks, cross ? '図面を確認してください。同じ図面を2回取り込んだときは、表の上の一覧から片方を取り消してください' : '');
  }
}

// 取り込みの一覧から、表・件数表示を作り直す
function rebuildResults() {
  extractedResults = [];
  extractBatches.forEach(b => extractedResults.push(...b.rows));
  extractedResults.sort((a, b) => jaCompare(a['図番'], b['図番']) || jaCompare(a['製品マーク'], b['製品マーク']));
  const kojiRaw = kojiNo.replace(/-/g, '');
  extractedResults.forEach((r, i) => { r._id = kojiRaw + String(i + 1).padStart(4, '0'); });

  const nFiles = extractBatches.reduce((s, b) => s + b.files.length, 0);
  resultsInfo = extractedResults.length === 0 ? '' :
    (extractBatches.length > 1 ? extractBatches.length + ' か所  /  ' : '') + nFiles + ' ファイル  /  ' + extractedResults.length + ' 件';
  renderBatches();
  if (extractedResults.length === 0) {
    document.getElementById('result-tbody').innerHTML = '';
    showExtractView();
    return;
  }
  renderTable(extractedResults);
  showExtractView();
}

// 表の上の「取り込んだもの」の一覧。1つずつ取り消せる
function renderBatches() {
  const list = document.getElementById('batch-list');
  if (!list) return;
  list.innerHTML = '';
  extractBatches.forEach((b, i) => {
    const row = document.createElement('div');
    row.className = 'batch-row';
    const no = document.createElement('span');
    no.className = 'batch-no';
    no.textContent = (i + 1);
    const name = document.createElement('span');
    name.className = 'batch-name';
    name.textContent = b.label;
    name.title = b.files.join('\n');
    const cnt = document.createElement('span');
    cnt.className = 'batch-count';
    cnt.textContent = `${b.files.length} ファイル / ${b.rows.length} 件`;
    const del = document.createElement('button');
    del.type = 'button';
    del.className = 'batch-del';
    del.textContent = '取り消し';
    del.addEventListener('click', () => removeBatch(b.id));
    row.append(no, name, cnt, del);
    list.appendChild(row);
  });
}

function removeBatch(id) {
  if (busy) { showToast('処理中です。終わってから取り消してください', 'error'); return; }
  const b = extractBatches.find(x => x.id === id);
  if (!b) return;
  if (!confirm(`「${b.label}」の ${b.rows.length} 件を表から外しますか?(TDFファイル自体は消えません)`)) return;
  extractBatches = extractBatches.filter(x => x.id !== id);
  rebuildResults();
  showToast(`「${b.label}」を外しました`, 'success');
}

// ---------- フォルダを選んで、その下の最新図だけを抽出する(2026-11-18 ユーザー指示) ----------
// 選んだフォルダの下を全部たどり、名前に「旧」「発行歴」を含むフォルダは飛ばす(帳票チェックも同じ決まり
// = それ以外が最新図)。TDFのあるフォルダを一覧にして、チェックしたフォルダだけ抽出する。
// フォルダを選ぶ機能(showDirectoryPicker)は Edge・Chrome だけ。表紙など製品の無いTDFは、
// 今までどおり「製品情報が見つからなかったファイル」に出るだけで、表・Excelには入らない。
const LATEST_SKIP_DIR = /旧|発行歴/;

async function pickTdfFolder() {
  if (busy) { showToast('処理中です。終わってからもう一度押してください', 'error'); return; }
  if (!extractor) { showToast('準備中です。しばらくお待ちください', 'error'); return; }
  if (!window.showDirectoryPicker) {
    showErrorDialog('このブラウザではフォルダを選べません', ['Microsoft Edge または Google Chrome で開いてください(TDFファイルを選ぶ方法は使えます)']);
    return;
  }
  if (extractRoot && !(await ensureExtractRoot())) return;
  let root;
  try {
    // サーバーを選んでいれば、①進行中工事(前回選んだ場所)から開く
    const opt = { id: 'tdf-extract-folder', mode: 'read' };
    if (extractRoot) opt.startIn = await extractStartIn();
    root = await window.showDirectoryPicker(opt);
  } catch (e) {
    if (e.name === 'AbortError') { showToast('フォルダが選ばれませんでした', 'error'); return; }
    showToast('フォルダを選べませんでした: ' + e.message, 'error');
    return;
  }
  const rootDir = await serverDirOf(root, true); // 選んだフォルダの絶対パス(①進行中工事の外なら null)
  if (rootDir) await rememberExtractPick(root);
  const found = await withBusy(() => scanLatestFolders(root));
  if (!found) return;
  const { groups, skipped, unreadable } = found;
  if (unreadable.length) showErrorDialog('読めなかったフォルダ(飛ばしました)', unreadable);
  if (groups.length === 0) {
    showErrorDialog(`「${root.name}」の下に最新図のTDFがありません`, skipped.length ? ['旧・発行歴のフォルダは外しています:', ...skipped] : []);
    return;
  }
  const chosen = await askFolderChoice(root.name, groups, skipped);
  if (!chosen || chosen.length === 0) return;
  const pick = { id: ++pickSeq, name: root.name, isFolder: true };
  const dirOf = path => (rootDir ? [rootDir].concat(path ? path.split('/') : []).join('\\') : null);
  await withBusy(() => processFilesInner(chosen.map(g => ({ label: g.label, pick, entries: g.entries.map(e => ({ ...e, dir: dirOf(g.path) })) }))));
}

// 選んだフォルダの下をたどり、TDFのあるフォルダごとにまとめる(8フォルダずつ並べて読む)
async function scanLatestFolders(root) {
  const byDir = new Map(); // 相対パス('' は選んだフォルダ自身) → [{ handle, rel }]
  const skipped = [];
  const unreadable = [];
  let seen = 0;
  const queue = [[root, '']];
  const walk = async ([dir, path]) => {
    seen++;
    showStatus('フォルダを調べています...', `${seen} フォルダ目: ${root.name}${path ? '\\' + path : ''}`);
    try {
      for await (const [name, child] of dir.entries()) {
        const rel = path ? path + '/' + name : name;
        if (child.kind === 'directory') {
          if (LATEST_SKIP_DIR.test(name)) skipped.push(root.name + '\\' + rel.replace(/\//g, '\\'));
          else queue.push([child, rel]);
        } else if (name.toLowerCase().endsWith('.tdf')) {
          if (!byDir.has(path)) byDir.set(path, []);
          byDir.get(path).push({ handle: child, rel });
        }
      }
    } catch (e) {
      unreadable.push((root.name + (path ? '\\' + path.replace(/\//g, '\\') : '')) + ': ' + e.message);
    }
  };
  try {
    while (queue.length) {
      const batch = queue.splice(0, 8);
      await Promise.all(batch.map(walk));
    }
  } finally {
    hideStatus();
  }
  const groups = [...byDir.entries()].map(([path, entries]) => ({
    path,
    label: root.name + (path ? '\\' + path.replace(/\//g, '\\') : ''),
    entries: entries.sort((a, b) => jaCompare(a.rel, b.rel)),
  })).sort((a, b) => jaCompare(a.path, b.path));
  return { groups, skipped: skipped.sort(jaCompare), unreadable };
}

// 見つかったフォルダの一覧(チェックしたものだけ抽出)。前に取り込んだのと同じフォルダは最初からチェックを外す
function askFolderChoice(rootName, groups, skipped) {
  return new Promise(resolve => {
    const overlay = document.getElementById('folder-pick-overlay');
    const list = document.getElementById('folder-pick-list');
    const title = document.getElementById('folder-pick-title');
    const note = document.getElementById('folder-pick-skipped');
    const okBtn = document.getElementById('folder-pick-ok');
    const cancelBtn = document.getElementById('folder-pick-cancel');
    const allBtn = document.getElementById('folder-pick-all');
    const noneBtn = document.getElementById('folder-pick-none');
    const taken = new Set(extractBatches.map(b => b.label));
    title.textContent = `「${rootName}」の下で最新図のTDFがあるフォルダ(${groups.length} か所)`;
    note.textContent = skipped.length ? `名前に「旧」「発行歴」を含むフォルダ ${skipped.length} か所は外しました` : '';
    note.title = skipped.join('\n');
    list.innerHTML = '';
    const boxes = groups.map(g => {
      const lab = document.createElement('label');
      lab.className = 'folder-pick-row';
      const cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.checked = !taken.has(g.label);
      const nm = document.createElement('span');
      nm.className = 'folder-pick-name';
      nm.textContent = g.path ? g.path.replace(/\//g, '\\') : '(選んだフォルダの直下)';
      const ct = document.createElement('span');
      ct.className = 'folder-pick-count';
      ct.textContent = g.entries.length + ' ファイル' + (taken.has(g.label) ? '(取り込み済み)' : '');
      lab.append(cb, nm, ct);
      list.appendChild(lab);
      return cb;
    });
    const update = () => {
      const n = groups.reduce((s, g, i) => s + (boxes[i].checked ? g.entries.length : 0), 0);
      okBtn.textContent = `抽出する(${n} ファイル)`;
      okBtn.disabled = n === 0;
    };
    boxes.forEach(cb => cb.addEventListener('change', update));
    update();
    overlay.classList.add('open');

    function cleanup() {
      overlay.classList.remove('open');
      okBtn.removeEventListener('click', onOk);
      cancelBtn.removeEventListener('click', onCancel);
      allBtn.removeEventListener('click', onAll);
      noneBtn.removeEventListener('click', onNone);
    }
    function onOk() { cleanup(); resolve(groups.filter((g, i) => boxes[i].checked)); }
    function onCancel() { cleanup(); resolve(null); }
    function onAll() { boxes.forEach(cb => { cb.checked = true; }); update(); }
    function onNone() { boxes.forEach(cb => { cb.checked = false; }); update(); }
    okBtn.addEventListener('click', onOk);
    cancelBtn.addEventListener('click', onCancel);
    allBtn.addEventListener('click', onAll);
    noneBtn.addEventListener('click', onNone);
  });
}

// 重量(t)を求める。TDFファイル自身に重量セル(kg)があればそれをt換算して使い
// (「N.Nkg」形式のテキストからkgを取り除いてt換算)、無ければ設定シートの
// 重量表(サイズ→kg/m)×長さ(m)×本数をt換算して概算する。長さは既にPython側で
// m単位に変換済みなので、ここでの長さの単位変換は不要。
function computeWeightT(r) {
  const size = r['サイズ'] ?? '';
  const honsu = parseInt(r['本数'] ?? 1) || 1;
  const lenM = parseFloat(r['長さ']);
  const rawWeight = r['重量'];
  if (rawWeight) {
    const n = parseFloat(String(rawWeight).replace(/kg$/i, ''));
    if (!isNaN(n)) return n / 1000;
  }
  if (!isNaN(lenM) && weightMap[size] != null) {
    return (weightMap[size] * lenM * honsu) / 1000;
  }
  return null;
}

// 「入力データの取り込み」中(本社・夢前の梁・柱モード)かどうか
function inputTableOn() { return !!inputBook && (currentMode === 'beam' || currentMode === 'column'); }
// 入力データにすでにあるかの照合キー(図番+製品名。全角半角・空白の違いは同じとみなす)
function inputKey(zuban, mark) {
  const nk = v => String(v ?? '').normalize('NFKC').replace(/\s/g, '');
  return nk(zuban) + '|' + nk(mark);
}
// 結果の表の見出し。通常は ID・図番・…・左右(下上)継手、入力データの取り込み中は入力データの列
// (加工先・図番・製品名・サイズ・全長・本数・J若番・J老番。ID・設計符号・重量は出さない。2026-11-10 ユーザー指示)
const RESULT_HEAD_DEFAULT = document.getElementById('result-thead').innerHTML;
function applyResultHead() {
  const on = inputTableOn();
  document.getElementById('result-table').classList.toggle('input-mode', on);
  const head = document.getElementById('result-thead');
  if (on) {
    head.innerHTML = '<tr><th>加工先</th><th>図番</th><th>製品名</th><th>サイズ</th><th>全長</th><th>本数</th><th>J若番</th><th>J老番</th></tr>';
  } else {
    head.innerHTML = RESULT_HEAD_DEFAULT;
    const [ja, jb] = jointKeys();
    document.getElementById('th-joint-a').textContent = ja;
    document.getElementById('th-joint-b').textContent = jb;
  }
}

function renderTable(results) {
  const tbody = document.getElementById('result-tbody');
  tbody.innerHTML = '';
  const frag = document.createDocumentFragment(); // 行はまとめて1回で表に入れる
  const [ja, jb] = jointKeys(); // 梁モードは左継手・右継手、柱モードは下継手・上継手

  const marks = countMarks(results);
  const inputOn = inputTableOn();

  results.forEach(r => {
    const size = r['サイズ'] ?? '';
    const honsuRaw = r['本数'] ?? '';
    // 表示は ##.####(小数4桁まで、末尾の0は出さない)。Excelには元の値を書く。
    const lenStr = fmtLen(r['長さ']);
    const weightT = computeWeightT(r);
    const weightStr = weightT == null ? '' : weightT.toFixed(2);

    const mk = String(r['製品マーク'] ?? '').trim();
    const isDupMark = mk && marks.get(mk).length > 1;
    const tr = document.createElement('tr');
    if (isDupMark) tr.classList.add('dup-mark-row');
    // 行をクリックすると「確認した」印(二重線の枠+薄い青)を付ける。もう一度クリックで外す。
    // 印は結果の行(r._checked)に持たせるので、モード切替などで表を描き直しても残る。
    if (r._checked) tr.classList.add('row-checked');
    tr.addEventListener('click', () => {
      r._checked = !r._checked;
      tr.classList.toggle('row-checked', r._checked);
    });

    let cols, missingIdx, lenCol;
    const markCol = 2; // 製品マークの列(どちらの表でも3列目)
    if (inputOn) {
      // 入力データの列に合わせる。全長はmm(追記する値と同じ)。すでに入力データにある行は追記しない(グレー)
      const len = parseFloat(r['長さ']);
      cols = [
        FACTORY_NAMES[appliedFactory] || '', r['図番'] ?? '', r['製品マーク'] ?? '', size,
        isNaN(len) ? '' : Number((len * 1000).toFixed(1)), honsuRaw, r[ja] ?? '', r[jb] ?? '',
      ];
      missingIdx = new Set([4, 6, 7]); // 全長・継手が空なら強調
      lenCol = 4;
      const st = inputStatus(inputRecOf(r));
      if (st.state === 'same') {
        tr.classList.add('in-input-row');
        tr.title = '入力データにあるため追記しません';
      } else if (st.state === 'diff') {
        tr.classList.add('in-input-diff');
        tr.title = '入力データにありますが、内容が違います(追記しません): ' + st.diffs.join(' / ');
      }
    } else {
      cols = [
        r._id, r['図番'] ?? '', r['製品マーク'] ?? '', r['設計符号'] ?? '', size,
        honsuRaw, lenStr, weightStr, r[ja] ?? '', r[jb] ?? '',
      ];
      missingIdx = new Set([6, 8, 9]); // 長さ・継手が空なら強調
      lenCol = 6;
    }
    cols.forEach((v, ci) => {
      const td = document.createElement('td');
      td.textContent = v === null || v === undefined ? '' : v;
      if (missingIdx.has(ci) && !v) td.classList.add('cell-missing');
      // 寸法線の不足で長さを推測した・確かめられなかった行の長さ(ポップアップと同じ印)
      if (ci === lenCol && r['長さの確認']) td.classList.add(r['長さの確認'] === '推測' ? 'cell-len-estimated' : 'cell-len-check');
      // 製品マークが図面の中で食い違っている行(ポップアップと同じ)
      if (ci === markCol && r['マークの確認']) {
        td.classList.add('cell-mark-check');
        td.title = `図面の別の所では「${r['マークの確認']}」。図面を確認してください`;
      }
      if (ci === 1 && td.textContent) linkZuban(td, r); // 図番の列(どちらの表でも2列目)
      tr.appendChild(td);
    });
    frag.appendChild(tr);
  });
  tbody.appendChild(frag);
}

// 結果の表の図番に、実寸法師で図面を開くリンクを付ける(2026-12-26 ユーザー指示。金物リストと同じ jissun://)。
// サーバーの①進行中工事の中から取り込んだ行(_dir あり)だけ。場所が分からない行は普通の文字のまま。
function linkZuban(td, r) {
  if (!r._dir || !r._filename) {
    td.title = 'サーバーの場所が分からないため、リンクはありません';
    return;
  }
  const a = document.createElement('a');
  a.className = 'zuban-link';
  a.href = jissunUrl(r._dir, r._filename.split('/').pop());
  a.title = '実寸法師で開く';
  a.textContent = td.textContent;
  a.addEventListener('click', e => e.stopPropagation()); // 行の「確認した」印は変えない
  td.replaceChildren(a);
}

// 画面の図番クリック(jissun:// → パソコン側のPowerShellの設定で実寸法師が開く。金物リストの jissunUrl と同じ)
function jissunUrl(dir, name) {
  const segs = (dir.replace(/\\/g, '/').replace(/^\/+/, '').replace(/\/+$/, '') + '/' + name).split('/');
  return 'jissun://' + segs.map(s => encodeURIComponent(s)).join('/');
}

// Windowsエクスプローラーの「パスのコピー」は前後を二重引用符で囲むため、あれば取り除く。
function stripQuotes(s) {
  return s.replace(/^"(.*)"$/, '$1');
}

// フォルダの絶対パス(basePath)とファイル名から、そのファイルへのfile://リンクを作る。
// (excel-drawing-link-tool と同じロジック。UNCパス(\\server\share)とローカルドライブ
//  パス(C:\...)の両方に対応する)
function buildFileUrl(basePath, fileName) {
  const normalized = (basePath || '').trim().replace(/\\/g, '/').replace(/\/+$/, '');
  const isUnc = /^\/\//.test(normalized);
  let path = normalized + '/' + fileName;
  let url;
  if (isUnc) {
    url = 'file:' + path;
  } else {
    path = path.replace(/^\/+/, '');
    url = 'file:///' + path;
  }
  // フォルダ名の % と # は、そのままだとリンクが途中で切れる・別の文字に読まれるので置き換える(2026-12-22)
  return url.replace(/%/g, '%25').replace(/#/g, '%23').replace(/ /g, '%20');
}

// 図面フォルダの絶対パス入力ポップアップ。ブラウザはセキュリティ上ドロップ/選択された
// ファイルの実際の絶対パスを取得できないため、フォルダのパスだけユーザーに貼って
// もらい、既に判明しているファイル名(_filename)と組み合わせてリンクを作る。
// 案件ごとにフォルダが変わるため、前回値は記憶せず毎回空欄から始める。
// label: 何のフォルダの絶対パスか(取り込んだ場所が2か所以上のとき、場所ごとに聞く。2026-11-18)
// target: 説明文の「右クリックするフォルダ」(フォルダを選んで抽出した分は、選んだフォルダ)
function askBasePath(label, initial, target) {
  return new Promise(resolve => {
    const overlay = document.getElementById('basepath-overlay');
    const textarea = document.getElementById('basepath-textarea');
    setNoteLines(document.querySelector('#basepath-box .basepath-label'), Array.isArray(label) ? label : [label || '図面フォルダの絶対パスを入力してください']);
    document.querySelector('#basepath-box .basepath-target').textContent = target || 'TDFファイルが入っているフォルダ';
    const pasteBtn = document.getElementById('basepath-paste-btn');
    const okBtn = document.getElementById('basepath-ok-btn');
    const skipBtn = document.getElementById('basepath-skip-btn');
    textarea.value = initial || '';
    overlay.classList.add('open');
    textarea.focus();

    function cleanup() {
      overlay.classList.remove('open');
      pasteBtn.removeEventListener('click', onPaste);
      okBtn.removeEventListener('click', onOk);
      skipBtn.removeEventListener('click', onSkip);
    }
    async function onPaste() {
      try {
        textarea.value = stripQuotes((await navigator.clipboard.readText()).trim());
        textarea.focus();
      } catch (e) {
        showToast('クリップボードを読み取れませんでした。テキスト欄に直接貼り付けてください', 'error');
      }
    }
    function onOk() {
      const val = stripQuotes(textarea.value.trim());
      cleanup();
      resolve(val);
    }
    function onSkip() {
      cleanup();
      resolve('');
    }
    pasteBtn.addEventListener('click', onPaste);
    okBtn.addEventListener('click', onOk);
    skipBtn.addEventListener('click', onSkip);
  });
}

// 各列の最大文字幅(全角文字は2、半角文字は1として概算)から、Excelの列幅を
// オートフィットに近い形で求める。SheetJSコミュニティ版は列幅の指定
// (`!cols`)には対応しているため、追加ライブラリなしで実現できる。
function computeColWidths(aoaRows) {
  const colCount = aoaRows[0].length;
  const widths = new Array(colCount).fill(0);
  aoaRows.forEach(row => {
    row.forEach((cell, ci) => {
      const s = cell === null || cell === undefined ? '' : String(cell);
      let w = 0;
      for (const ch of s) w += /[^\x00-\xff]/.test(ch) ? 2 : 1;
      if (w > widths[ci]) widths[ci] = w;
    });
  });
  return widths.map(w => ({ wch: Math.min(Math.max(w + 2, 6), 60) }));
}

// ハイパーリンクを付与したセルへ、Excel標準のハイパーリンク書式(青太字・
// 下線)を適用する。SheetJSコミュニティ版はcell.sによる書式書き込みに
// 対応していない(書式書き込みは有償のPro版のみ)ため、生成されたxlsx
// (実体はzip)をJSZipで開き、styles.xmlへ新しいフォント定義とセル書式を
// 追加、対象セルのs属性を差し替える形で実現する。
async function applyHyperlinkStyle(wb, hyperlinkRefs) {
  const arrayBuf = XLSX.write(wb, { type: 'array', bookType: 'xlsx' });
  const zip = await JSZip.loadAsync(arrayBuf);

  let stylesXml = await zip.file('xl/styles.xml').async('string');
  const fontCount = parseInt(stylesXml.match(/<fonts count="(\d+)">/)[1], 10);
  const newFontId = fontCount;
  stylesXml = stylesXml
    .replace(/<fonts count="(\d+)">/, `<fonts count="${fontCount + 1}">`)
    .replace('</fonts>', '<font><u/><b/><sz val="11"/><color rgb="FF0000FF"/><name val="Calibri"/><family val="2"/><scheme val="minor"/></font></fonts>');

  const xfCount = parseInt(stylesXml.match(/<cellXfs count="(\d+)">/)[1], 10);
  const newXfId = xfCount;
  stylesXml = stylesXml
    .replace(/<cellXfs count="(\d+)">/, `<cellXfs count="${xfCount + 1}">`)
    .replace('</cellXfs>', `<xf numFmtId="0" fontId="${newFontId}" fillId="0" borderId="0" xfId="0" applyFont="1"/></cellXfs>`);
  zip.file('xl/styles.xml', stylesXml);

  const refSet = new Set(hyperlinkRefs);
  let sheetXml = await zip.file('xl/worksheets/sheet1.xml').async('string');
  sheetXml = sheetXml.replace(/<c r="([A-Z]+\d+)"([^>]*?)(\/?)>/g, (m, ref, attrs, selfClose) => {
    if (!refSet.has(ref)) return m;
    const cleanedAttrs = attrs.replace(/\ss="\d+"/, '');
    return `<c r="${ref}"${cleanedAttrs} s="${newXfId}"${selfClose}>`;
  });
  zip.file('xl/worksheets/sheet1.xml', sheetXml);

  return zip.generateAsync({ type: 'blob', mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
}

function downloadBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

// 保存の途中と、終わってから1秒は、もう一度押されても始めない(同じ内容を2回保存・記録しないように。2026-12-22)
let downloading = false;
async function downloadExcel() {
  if (downloading) return;
  downloading = true;
  try {
    await downloadExcelInner();
  } finally {
    setTimeout(() => { downloading = false; }, 1000);
  }
}

async function downloadExcelInner() {
  await ensureLibs();
  if (mergeMode) return downloadMergedExcel();
  if (checkMode) return downloadCheckExcel();
  if (extractedResults.length === 0) return;
  if (masterRefreshing) { // 起動直後: 最新の重量表で重量を書く
    showStatus('読込中', '重量表を取得しています…');
    try { await masterRefreshing; } finally { hideStatus(); }
  }
  const useInputBook = !!inputBook && (currentMode === 'beam' || currentMode === 'column');
  // 図番のリンクの起点。取り込んだ場所(ファイル選択1回・フォルダ選択1回)ごとに絶対パスを聞く。
  // フォルダを選んだときは、そのフォルダの絶対パス+下のフォルダの相対パス+ファイル名でリンクにする。
  // サーバーの①進行中工事の中から取り込んだ行(_dir あり)は、聞かずにその場所でリンクにする(2026-12-10)。
  // 聞くのは、場所が分からない行のある取り込み(サーバーを使わない・①進行中工事の外のTDF)だけ。
  const basePaths = new Map(); // pick.id → 絶対パス(空ならリンクなし)
  if (!useInputBook) {
    // 取り込んだ順に聞く。同じ名前のフォルダをもう一度選んでいたら、前に入れたパスを最初から入れておく
    const picks = [...new Map(extractedResults.filter(r => r._pick && !r._dir).map(r => [r._pick.id, r._pick])).values()].sort((a, b) => a.id - b.id);
    const byName = new Map();
    for (let i = 0; i < picks.length; i++) {
      const p = picks[i];
      // サーバーを選んでいるのに場所が分からない分(①進行中工事の外から取り込んだ)は、そのことを見出しに書く
      const outside = extractRoot || extractedResults.some(r => r._dir);
      // 見出しは行に分けて出す(名前の行だけ幅に合わせて折り返す)
      const label = picks.length === 1 && !p.isFolder && !outside ? '' : [
        ...(outside ? ['サーバーの「①進行中工事」の外から取り込んだため、', '場所が分かりません。'] : []),
        { text: p.isFolder ? `選んだフォルダ「${p.name}」の` : `「${p.name}」の`, wrap: true },
        (p.isFolder ? '' : 'TDFが入っているフォルダの') + '絶対パスを入力してください' + (picks.length > 1 ? `(${i + 1}/${picks.length})` : ''),
      ];
      const nameKey = (p.isFolder ? 'D:' : 'F:') + p.name;
      const val = await askBasePath(label, byName.get(nameKey) || '', p.isFolder ? `抽出のときに選んだフォルダ「${p.name}」` : '');
      basePaths.set(p.id, val);
      if (val) byName.set(nameKey, val);
    }
  }

  const [ja, jb] = jointKeys(); // 梁モードは左継手・右継手、柱モードは下継手・上継手
  const headers = ['ID', '工事番号', '図番', '製品マーク', '設計符号', 'サイズ', '本数', '長さ(m)', '重量(t)', ja, jb];
  const ZUBAN_COL = 2; // headers配列内の「図番」の列インデックス(0始まり)
  const WEIGHT_COL = 8; // headers配列内の「重量(t)」の列インデックス(0始まり)
  const rows = extractedResults.map(r => {
    const weightT = computeWeightT(r);
    return [
      r._id, kojiNo, r['図番'], r['製品マーク'], r['設計符号'], r['サイズ'], r['本数'],
      r['長さ'], weightT == null ? '' : weightT, r[ja], r[jb],
    ];
  });
  const excelRows = [headers, ...rows];

  // スプレッドシート記録用(GAS)のみ、L列=梁判別・M列=段を追加する
  // (ダウンロードするExcelファイル自体には含めない)。
  const recordHeaders = [...headers, '梁判別', '段'];
  const recordRows = extractedResults.map((r, i) => [...rows[i], r['種別'] ?? '', r['製品段'] ?? '']);
  const recordExcelRows = [recordHeaders, ...recordRows];
  if (useInputBook) return saveToInputBook(recordExcelRows);

  const ws = XLSX.utils.aoa_to_sheet(excelRows);
  ws['!cols'] = computeColWidths(excelRows);
  // セルの値は丸めない実数値のまま、表示形式(セル書式)だけ小数2桁にする
  // (Excel上で参照・計算する際に元の精度が失われないようにするため)。
  rows.forEach((_row, i) => {
    const cellRef = XLSX.utils.encode_cell({ r: i + 1, c: WEIGHT_COL });
    const cell = ws[cellRef];
    if (cell && typeof cell.v === 'number') cell.z = '0.00';
  });
  // 図面フォルダの絶対パスが入力されていれば、図番セルに元TDFファイルへの
  // ハイパーリンクを付与する(そのファイル名は抽出時点で既に判明しているため、
  // フォルダの絶対パスとファイル名を組み合わせるだけで済む)。
  const hyperlinkRefs = [];
  extractedResults.forEach((r, i) => {
    if (!r._filename) return;
    // _dir(サーバーの場所)があればそれとファイル名、無ければ聞いた絶対パスと取り込んだフォルダからの相対パス
    const target = r._dir ? buildFileUrl(r._dir, r._filename.split('/').pop())
      : (r._pick && basePaths.get(r._pick.id) ? buildFileUrl(basePaths.get(r._pick.id), r._filename) : '');
    if (!target) return;
    const cellRef = XLSX.utils.encode_cell({ r: i + 1, c: ZUBAN_COL });
    const cell = ws[cellRef];
    if (cell) {
      cell.l = { Target: target };
      hyperlinkRefs.push(cellRef);
    }
  });
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, '製品情報');
  const ts = localStamp();
  // ファイル名は「工事番号_図番(枝番を除く)_日時」とする。枝番は図番末尾の
  // 「-数字」または「-数字+英数字」(例: -11 / -11A)なので、それを取り除いた
  // 部分を使う。複数図番が含まれる場合は先頭行の図番を代表として使う。
  const firstZuban = extractedResults[0] ? extractedResults[0]['図番'] : '';
  const zubanPrefix = String(firstZuban || '').replace(/-\d+[A-Za-z0-9]*$/, '') || 'TDF';
  const filename = (kojiNo || 'TDF') + '_' + zubanPrefix + '_' + ts + '.xlsx';

  if (hyperlinkRefs.length > 0) {
    try {
      const blob = await applyHyperlinkStyle(wb, hyperlinkRefs);
      downloadBlob(blob, filename);
    } catch (e) {
      console.error('ハイパーリンク書式の適用に失敗しました', e);
      XLSX.writeFile(wb, filename);
    }
  } else {
    XLSX.writeFile(wb, filename);
  }

  // ダウンロードしたら、リセットしたときと同じ最初の画面に戻す(2026-11-18 ユーザー指示)
  const productCount = extractedResults.length;
  clearExtractView();
  showToast('Excelをダウンロードしました。表はリセットしました', 'success');

  recordDownload({ kojiNo, productCount, rows: recordExcelRows });
}

function resetApp() {
  if (checkMode) { resetCheck(); return; }
  if (mergeMode) {
    if (mergeFiles.length && confirm('取り込んだ ' + mergeFiles.length + ' ファイルをすべて一覧から外しますか?(Excelファイル自体は消えません)')) {
      mergeFiles = [];
      renderMerge();
    }
    return;
  }
  if (extractBatches.length > 1 && !confirm('取り込んだ ' + extractBatches.length + ' か所の抽出結果をすべて消しますか?')) return;
  clearExtractView();
}

// 梁・柱モードの抽出結果(表と取り込んだものの一覧)を消して、最初の画面に戻す。
// リセットと、Excelダウンロード・入力データへの保存のあと(2026-11-18 ユーザー指示)に使う。
// 入力データの取り込みで選んだExcel(inputBook)は消さない(次に抽出した分も続きから追記する)。
function clearExtractView() {
  extractedResults = [];
  extractBatches = [];
  renderBatches();
  resultsInfo = '';
  document.getElementById('result-area').classList.remove('visible');
  document.getElementById('empty-state').style.display = 'flex';
  document.getElementById('file-info').textContent = '';
  document.getElementById('btn-reset').disabled = true;
  document.getElementById('btn-excel').disabled = true;
  document.getElementById('file-input').value = '';
}

// ---------- 複数のダウンロードファイルの結合 ----------
// フォルダごとにダウンロードしたExcel(ハイパーリンクのフォルダパスがファイルごとに
// 異なる)を取り込み、1つの集計リストExcelにまとめる。ドラッグ&ドロップは画面のどこでも、
// 何回でも追加できる。追加のたびに、(図番+製品マーク)が完全一致する行を持つ別ファイル・
// 工事番号の食い違いを警告する(警告のみで、外すかどうかは利用者が決める)。

let mergeMode = false;
let mergeFiles = []; // { id, name, kojiNo, rows: [{...列, link}], checked }
let mergeSeq = 0;

function mergeRowKey(r) {
  return String(r.zuban).trim() + '\u0000' + String(r.mark).trim();
}

// 先頭シートのハイパーリンク(セル位置→リンク先)を、xlsx(zip)から直接読む。
// SheetJSの cell.l.Target はリンク先の日本語(UTF-8)が文字化けして返るため使わない。
async function readSheetLinks(arrayBuf) {
  const links = {};
  const zip = await JSZip.loadAsync(arrayBuf);
  const attr = (tag, name) => { const m = tag.match(new RegExp('\\s' + name + '="([^"]*)"')); return m ? m[1] : ''; };
  const unesc = (t) => t.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');
  // 先頭シートのパス(workbook.xml + そのrels)。分からなければ sheet1.xml。
  let sheetPath = 'xl/worksheets/sheet1.xml';
  try {
    const wbXml = await zip.file('xl/workbook.xml').async('string');
    const wbRels = await zip.file('xl/_rels/workbook.xml.rels').async('string');
    const firstSheet = (wbXml.match(/<sheet\b[^>]*>/) || [''])[0];
    const rid = attr(firstSheet, 'r:id');
    const rel = (wbRels.match(/<Relationship\b[^>]*>/g) || []).find(t => attr(t, 'Id') === rid);
    if (rel) { const t = attr(rel, 'Target'); sheetPath = t.startsWith('/') ? t.slice(1) : 'xl/' + t; }
  } catch (_) {}
  const sheetXml = await zip.file(sheetPath).async('string');
  const relsPath = sheetPath.replace(/([^/]+)$/, '_rels/$1.rels');
  const relsFile = zip.file(relsPath);
  if (!relsFile) return links;
  const targets = {};
  ((await relsFile.async('string')).match(/<Relationship\b[^>]*>/g) || []).forEach(t => { targets[attr(t, 'Id')] = unesc(attr(t, 'Target')); });
  (sheetXml.match(/<hyperlink\b[^>]*>/g) || []).forEach(t => {
    const target = targets[attr(t, 'r:id')];
    if (!target) return;
    const rng = XLSX.utils.decode_range(attr(t, 'ref'));
    for (let r = rng.s.r; r <= rng.e.r; r++) for (let c = rng.s.c; c <= rng.e.c; c++) links[XLSX.utils.encode_cell({ r, c })] = target;
  });
  return links;
}

// ダウンロード済みExcel(downloadExcelの出力と同じ列)を読み、行データにする。
// 列は見出し文字で探す(列順が変わっても読める)。図番セルのハイパーリンクも保持する。
async function readDownloadedExcel(file) {
  await ensureLibs();
  const buf = await file.arrayBuffer();
  const wb = XLSX.read(new Uint8Array(buf), { type: 'array' });
  let links = {};
  try { links = await readSheetLinks(buf); } catch (e) { console.error('ハイパーリンクの読み取りに失敗しました', e); }
  const ws = wb.Sheets[wb.SheetNames[0]];
  if (!ws || !ws['!ref']) throw new Error('シートが空です');
  const aoa = XLSX.utils.sheet_to_json(ws, { header: 1, raw: true, defval: '' });
  const hIdx = aoa.findIndex(row => row.includes('図番') && row.includes('製品マーク'));
  if (hIdx < 0) throw new Error('このアプリでダウンロードしたExcelではありません(見出し「図番」「製品マーク」が見つかりません)');
  const head = aoa[hIdx].map(v => String(v).trim());
  const col = (prefix) => head.findIndex(h => h === prefix || h.startsWith(prefix + '(') || h.startsWith(prefix + '\uff08'));
  const ci = {
    kojiNo: col('工事番号'), zuban: col('図番'), mark: col('製品マーク'), design: col('設計符号'),
    size: col('サイズ'), honsu: col('本数'), len: col('長さ'), weight: col('重量'),
    left: col('左継手'), right: col('右継手'),
  };
  // 柱モードでダウンロードしたExcelは継手が「下継手」「上継手」
  const isColumn = ci.left < 0 && col('下継手') >= 0;
  if (isColumn) { ci.left = col('下継手'); ci.right = col('上継手'); }
  const get = (row, i) => (i < 0 || row[i] === undefined || row[i] === null) ? '' : row[i];
  const rows = [];
  for (let r = hIdx + 1; r < aoa.length; r++) {
    const row = aoa[r];
    const zuban = get(row, ci.zuban), mark = get(row, ci.mark);
    if (String(zuban).trim() === '' && String(mark).trim() === '') continue;
    rows.push({
      kojiNo: String(get(row, ci.kojiNo)).trim(), zuban, mark, design: get(row, ci.design),
      size: get(row, ci.size), honsu: get(row, ci.honsu), len: get(row, ci.len),
      weight: get(row, ci.weight), left: get(row, ci.left), right: get(row, ci.right),
      link: links[XLSX.utils.encode_cell({ r: r, c: ci.zuban })] || '',
    });
  }
  if (rows.length === 0) throw new Error('製品行がありません');
  // 本数で分ける前の書き方(製品マークに()が無く、本数が2以上)のExcelは、取り込むときに分ける
  // (2026-11-13。新しい書き方のExcelと混ぜても同じ形になり、重複も見つけられるように)。重量は1本あたりにする。
  const split = [];
  for (const r of rows) {
    const n = honsuNum(r.honsu);
    const mark = String(r.mark).trim();
    if (n == null || !mark) { split.push(r); continue; }
    if (n <= 1 || PIECE_MARK_RE.test(mark.normalize('NFKC'))) { split.push({ ...r, honsu: n }); continue; }
    const w = typeof r.weight === 'number' ? r.weight / n : r.weight;
    for (let i = 1; i <= n; i++) split.push({ ...r, mark: `${mark}(${i})`, honsu: 1, weight: w });
  }
  rows.splice(0, rows.length, ...split);
  const kojis = rows.map(r => r.kojiNo).filter(Boolean);
  return { kojiNo: kojis[0] || '', rows, isColumn };
}

function processMergeFiles(files) {
  return withBusy(() => processMergeFilesInner(files));
}

async function processMergeFilesInner(files) {
  const list = Array.from(files).filter(f => /\.xlsx$/i.test(f.name));
  const skipped = Array.from(files).length - list.length;
  if (skipped > 0) showToast('Excel(.xlsx)以外の ' + skipped + ' ファイルは取り込みませんでした', 'error');
  if (list.length === 0) return;
  const errors = [];
  for (const file of list) {
    try {
      const { kojiNo: k, rows, isColumn } = await readDownloadedExcel(file);
      mergeFiles.push({ id: ++mergeSeq, name: file.name, kojiNo: k, rows, isColumn, checked: true });
    } catch (e) {
      errors.push(file.name + ': ' + e.message);
      console.error(e);
    }
  }
  const added = list.length - errors.length;
  if (added > 0) showToast(added + ' ファイルを取り込みました', 'success');
  if (errors.length) showErrorDialog('取り込めなかったファイル', errors);
  document.getElementById('merge-file-input').value = '';
  renderMerge();
}

// 対象(チェック済み)ファイルについて、工事番号の食い違い・他ファイルとの重複を求める。
function analyzeMerge() {
  const checked = mergeFiles.filter(f => f.checked);
  const kojiCount = {};
  checked.forEach(f => { if (f.kojiNo) kojiCount[f.kojiNo] = (kojiCount[f.kojiNo] || 0) + 1; });
  let baseKoji = '';
  checked.forEach(f => { if (f.kojiNo && (!baseKoji || kojiCount[f.kojiNo] > kojiCount[baseKoji])) baseKoji = f.kojiNo; });

  const keySets = new Map(checked.map(f => [f.id, new Set(f.rows.map(mergeRowKey))]));
  // キー(図番+製品マーク)→そのキーを持つファイル。ファイルどうしの総当たりで全キーを
  // 比べる代わりに、この索引で重なりを数える(2026-11-10。数えた結果は同じ)
  const owners = new Map();
  checked.forEach(f => keySets.get(f.id).forEach(k => {
    if (!owners.has(k)) owners.set(k, []);
    owners.get(k).push(f.id);
  }));
  const info = new Map();
  mergeFiles.forEach(f => info.set(f.id, { kojiMismatch: false, dups: [] }));
  checked.forEach(f => {
    const entry = info.get(f.id);
    entry.kojiMismatch = !!(baseKoji && f.kojiNo && f.kojiNo !== baseKoji);
    const a = keySets.get(f.id);
    const shared = new Map(); // 相手のファイル → 重なるキーの数
    a.forEach(k => owners.get(k).forEach(id => { if (id !== f.id) shared.set(id, (shared.get(id) || 0) + 1); }));
    checked.forEach(o => {
      const n = shared.get(o.id) || 0;
      if (n > 0) entry.dups.push({ name: o.name, count: n, same: n === a.size && a.size === keySets.get(o.id).size });
    });
  });
  const total = checked.reduce((s, f) => s + f.rows.length, 0);
  const dupFiles = checked.filter(f => info.get(f.id).dups.length > 0).length;
  const kojiMix = checked.some(f => info.get(f.id).kojiMismatch);
  return { checked, info, baseKoji, total, dupFiles, kojiMix };
}

function renderMerge() {
  const { checked, info, baseKoji, total, dupFiles, kojiMix } = analyzeMerge();
  const tbody = document.getElementById('merge-tbody');
  tbody.innerHTML = '';
  // 表は、ファイル内の先頭の図番(昇順)→ファイル名の順に並べる(集計Excelの並びと揃える)。
  const cmp = jaCompare;
  const frag = document.createDocumentFragment();
  const firstZuban = f => f.rows.map(r => String(r.zuban).trim()).sort(cmp)[0] || '';
  const shown = mergeFiles.map(f => ({ f, z: firstZuban(f) })).sort((p, q) => cmp(p.z, q.z) || cmp(p.f.name, q.f.name)).map(o => o.f);
  shown.forEach(f => {
    const inf = info.get(f.id);
    const tr = document.createElement('tr');
    if (!f.checked) tr.classList.add('merge-off');
    if (f.checked && (inf.dups.length || inf.kojiMismatch)) tr.classList.add('merge-warn');

    const tdChk = document.createElement('td');
    const chk = document.createElement('input');
    chk.type = 'checkbox'; chk.checked = f.checked; chk.title = '集計に含める';
    chk.addEventListener('change', () => { f.checked = chk.checked; renderMerge(); });
    tdChk.appendChild(chk);

    const tdName = document.createElement('td'); tdName.textContent = f.name; tdName.className = 'merge-name';
    const tdKoji = document.createElement('td'); tdKoji.textContent = f.kojiNo;
    const tdCnt = document.createElement('td'); tdCnt.textContent = f.rows.length;
    const tdZ = document.createElement('td');
    const zubans = [...new Set(f.rows.map(r => String(r.zuban).trim()))].sort(cmp);
    tdZ.textContent = zubans.length > 2 ? zubans.slice(0, 2).join(' / ') + ' ほか' + (zubans.length - 2) : zubans.join(' / ');

    const tdWarn = document.createElement('td'); tdWarn.className = 'merge-msg';
    if (!f.checked) {
      tdWarn.textContent = '(集計に含めません)';
    } else {
      const msgs = [];
      if (inf.kojiMismatch) msgs.push('⚠ 工事番号が他と異なります(' + f.kojiNo + ' ≠ ' + baseKoji + ')');
      inf.dups.forEach(d => msgs.push(d.same
        ? '⚠ 「' + d.name + '」と内容が同じです(' + d.count + '件すべて重複)'
        : '⚠ 「' + d.name + '」と ' + d.count + ' 件重複(図番+製品マーク一致)'));
      if (msgs.length === 0) msgs.push('OK');
      msgs.forEach(m => { const d = document.createElement('div'); d.textContent = m; tdWarn.appendChild(d); });
    }

    const tdDel = document.createElement('td');
    const del = document.createElement('button');
    del.type = 'button'; del.textContent = '外す'; del.className = 'header-btn';
    del.addEventListener('click', () => { mergeFiles = mergeFiles.filter(x => x.id !== f.id); renderMerge(); });
    tdDel.appendChild(del);

    [tdChk, tdName, tdKoji, tdCnt, tdZ, tdWarn, tdDel].forEach(td => tr.appendChild(td));
    frag.appendChild(tr);
  });
  tbody.appendChild(frag);

  document.getElementById('merge-empty').style.display = mergeFiles.length ? 'none' : 'block';
  document.getElementById('merge-table-wrap').style.display = mergeFiles.length ? 'block' : 'none';

  let sum = '対象 ' + checked.length + ' ファイル / 合計 ' + total + ' 行';
  if (dupFiles) sum += ' ⚠重複あり';
  if (kojiMix) sum += ' ⚠工事番号が混在';
  const sumEl = document.getElementById('merge-summary');
  sumEl.textContent = sum;
  sumEl.classList.toggle('warn', !!(dupFiles || kojiMix));
  // 結合モード中は、ヘッダーのExcelダウンロード=集計リストの出力、リセット=取り込み一覧のクリア。
  document.getElementById('btn-excel').disabled = checked.length === 0;
  document.getElementById('btn-reset').disabled = mergeFiles.length === 0;
}

function openMerge() {
  mergeMode = true;
  document.getElementById('empty-state').style.display = 'none';
  document.getElementById('result-area').classList.remove('visible');
  document.getElementById('merge-area').classList.add('open');
  document.getElementById('drop-overlay').textContent = 'Excelファイルをここにドロップ';
  document.getElementById('file-info').textContent = ''; // 梁・柱モードの件数は出さない(戻ると表示し直す)
  renderMerge();
}

function closeMerge() {
  mergeMode = false;
  document.getElementById('merge-area').classList.remove('open');
  document.getElementById('drop-overlay').textContent = 'TDFファイルをここにドロップ';
  showExtractView();
}

// 抽出画面(梁モード・柱モード)を、今の抽出結果の有無に合わせて表示する。
function showExtractView() {
  const has = extractedResults.length > 0;
  // 帳票チェック・結合モードから戻ったときに、その件数表示が残らないよう表示し直す
  document.getElementById('file-info').textContent = has ? resultsInfo : '';
  document.getElementById('btn-excel').disabled = !has;
  document.getElementById('btn-reset').disabled = !has;
  document.getElementById('result-area').classList.toggle('visible', has);
  document.getElementById('empty-state').style.display = has ? 'none' : 'flex';
}

async function downloadMergedExcel() {
  const { checked, info, baseKoji, total } = analyzeMerge();
  if (checked.length === 0) return;
  const warnings = [];
  if (checked.some(f => info.get(f.id).dups.length)) warnings.push('図番+製品マークが重複しているファイルがあります。');
  if (checked.some(f => info.get(f.id).kojiMismatch)) warnings.push('工事番号が異なるファイルが混ざっています。');
  if (warnings.length && !confirm(warnings.join('\n') + '\nこのまま ' + total + ' 行を集計リストにしますか?')) return;

  // 図番→製品マークの順に並べてIDを1から振り直す(通常のダウンロードと同じ並び・ID形式)。
  // 工事番号が混在していても、IDは行の工事番号ごとに1から振る。
  const all = [];
  checked.forEach(f => f.rows.forEach(r => all.push(r)));
  all.sort((a, b) => jaCompare(a.zuban, b.zuban) || jaCompare(a.mark, b.mark));
  const counters = {};
  const rows = all.map(r => {
    const koji = r.kojiNo || baseKoji;
    counters[koji] = (counters[koji] || 0) + 1;
    return [
      koji.replace(/-/g, '') + String(counters[koji]).padStart(4, '0'), koji, r.zuban, r.mark, r.design,
      r.size, r.honsu, r.len, r.weight, r.left, r.right,
    ];
  });

  // 柱モードのExcelだけを結合したときは継手の見出しを下継手・上継手にする
  // (梁と柱が混ざるときは左継手・右継手のまま。柱の行は左=下、右=上)
  const [ja, jb] = JOINT_HEADERS[checked.every(f => f.isColumn) ? 'column' : 'beam'];
  const headers = ['ID', '工事番号', '図番', '製品マーク', '設計符号', 'サイズ', '本数', '長さ(m)', '重量(t)', ja, jb];
  const ZUBAN_COL = 2, WEIGHT_COL = 8;
  const excelRows = [headers, ...rows];
  const ws = XLSX.utils.aoa_to_sheet(excelRows);
  ws['!cols'] = computeColWidths(excelRows);
  const hyperlinkRefs = [];
  all.forEach((r, i) => {
    const wCell = ws[XLSX.utils.encode_cell({ r: i + 1, c: WEIGHT_COL })];
    if (wCell && typeof wCell.v === 'number') wCell.z = '0.00';
    if (r.link) {
      const ref = XLSX.utils.encode_cell({ r: i + 1, c: ZUBAN_COL });
      if (ws[ref]) { ws[ref].l = { Target: r.link }; hyperlinkRefs.push(ref); }
    }
  });
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, '製品情報');
  const ts = localStamp();
  const filename = (baseKoji || 'TDF') + '_' + ts + '.xlsx';

  if (hyperlinkRefs.length > 0) {
    try {
      downloadBlob(await applyHyperlinkStyle(wb, hyperlinkRefs), filename);
    } catch (e) {
      console.error('ハイパーリンク書式の適用に失敗しました', e);
      XLSX.writeFile(wb, filename);
    }
  } else {
    XLSX.writeFile(wb, filename);
  }

  // 通常のダウンロードと同じ形式でスプレッドシートへ記録する(梁判別・段は、
  // ダウンロード済みExcelに無いため空欄)。失敗してもダウンロードは完了させる。
  const recordRows = [[...headers, '梁判別', '段'], ...rows.map(r => [...r, '', ''])];
  recordDownload({ kojiNo: baseKoji, productCount: rows.length, rows: recordRows });
}

document.getElementById('merge-file-input').addEventListener('change', e => {
  if (e.target.files.length) processMergeFiles(e.target.files);
});

function showStatus(msg, sub) {
  document.getElementById('status-msg').textContent = msg;
  document.getElementById('status-sub').textContent = sub || '';
  document.getElementById('status-overlay').classList.add('open');
}
function hideStatus() { document.getElementById('status-overlay').classList.remove('open'); }

function showToast(msg, type) {
  const el = document.createElement('div');
  el.className = 'toast-item' + (type ? ' ' + type : '');
  el.textContent = msg;
  document.getElementById('toast').appendChild(el);
  setTimeout(() => el.remove(), 4500);
}

// 読み込めなかったファイルの一覧は、件数が多いと4.5秒のトーストでは読み切れないため、
// 画面中央のダイアログで出し、「閉じる」を押すまで閉じない(その間は後ろの画面を操作させない)。
// 1項目1行で並べ、項目の途中では改行しない。開いている間に別の一覧が来たら下に足す。
function showErrorDialog(title, items) {
  let ul = null;
  if (items.length) {
    ul = document.createElement('ul');
    ul.className = 'error-dialog-list';
    items.forEach(s => {
      const li = document.createElement('li');
      li.textContent = s;
      ul.appendChild(li);
    });
  }
  addDialogSection(title, items.length, '', ul);
}

// ダイアログに1区切り(見出し(件数)・説明・一覧や表)を足して開く
function addDialogSection(title, count, note, content) {
  const sec = document.createElement('div');
  sec.className = 'error-dialog-section';
  const h = document.createElement('div');
  h.className = 'error-dialog-title';
  h.textContent = title + (count ? '(' + count + ' 件)' : '');
  sec.appendChild(h);
  if (note) {
    const n = document.createElement('div');
    n.className = 'error-dialog-note';
    n.textContent = note;
    sec.appendChild(n);
  }
  if (content) sec.appendChild(content);
  document.getElementById('error-dialog-body').appendChild(sec);
  document.getElementById('error-dialog-overlay').classList.add('open');
  document.getElementById('error-dialog-close').focus();
}

// 見出し・説明・表のダイアログ。heads: 列の見出し / rows: 値の配列の配列
function showTableDialog(title, note, heads, rows) {
  const table = document.createElement('table');
  table.className = 'error-dialog-table';
  const addRow = (tag, vals) => {
    const tr = document.createElement('tr');
    vals.forEach(v => {
      const cell = document.createElement(tag);
      cell.textContent = v;
      tr.appendChild(cell);
    });
    table.appendChild(tr);
  };
  addRow('th', heads);
  rows.forEach(vals => addRow('td', vals));
  addDialogSection(title, rows.length, note, table);
}

// 梁の線の長さに合う寸法が図面に無かった行(寸法線の不足の可能性)を、図番・製品マーク・
// 長さ・状態の表で知らせる。推測=同じ寸法線の上の寸法の合計から求めた長さ、
// 要確認=合う寸法が無く、今までの方法で選んだ長さ。結果の表の長さのセルにも同じ色を付ける。
function showLengthCheckDialog(rows) {
  showTableDialog('寸法線が不足している可能性があります',
    '推測: 寸法の合計から求めた長さ / 要確認: 合う寸法が無く、確かめられなかった長さ',
    ['図番', '製品マーク', '長さ(m)', '状態'],
    rows.map(r => [r['図番'] ?? '', r['製品マーク'] ?? '', fmtLen(r['長さ']), r['長さの確認']]));
}

// 長さが空の行(製品マーク・設計符号・サイズ・本数は読めたが、長さの範囲を図から
// 決められなかった行)を、図番・製品マークの表で知らせる(26-16 の EA2-1P-10・11 等)。
function showLengthUnclearDialog(rows) {
  showTableDialog('長さ抽出範囲が不明瞭', '長さ・継手は空欄です。図面で確認してください',
    ['図番', '製品マーク'], rows.map(r => [r['図番'] ?? '', r['製品マーク'] ?? '']));
}

// 製品表の製品マークと、同じ図面のキープラン・断面図などの書き方が1文字違う行を知らせる
// (製品表が 3BB29、キープランが 3B29 の図面があった。2026-12-26 ユーザー指示)。
// 表と Excel のマークは製品表のまま。どちらが正しいかは図面で確認してもらう。
function showMarkCheckDialog(rows) {
  showTableDialog('製品マークが図面の中で食い違っています',
    '図面の書き間違いの可能性があります。図面を確認してください\n(表とExcelには、製品表のマークが入ります)',
    ['図番', '製品表のマーク', '図面の別の所のマーク'],
    rows.map(r => [r['図番'] ?? '', r['製品マーク'] ?? '', r['マークの確認']]));
}

// 同じ製品マークが複数ある製品を、製品マーク・図番・件数の表で知らせる。
// dupMarks: [[製品マーク, 行の配列], ...]
function showDuplicateMarkDialog(dupMarks, noteText) {
  showTableDialog('製品名が重複しています', noteText || '図面を確認してください', ['製品マーク', '図番', '件数'],
    dupMarks.map(([mark, rs]) => [mark, [...new Set(rs.map(r => r['図番'] ?? ''))].join('、'), String(rs.length)]));
}

function closeErrorDialog() {
  document.getElementById('error-dialog-overlay').classList.remove('open');
  document.getElementById('error-dialog-body').innerHTML = '';
}
function errorDialogOpen() {
  return document.getElementById('error-dialog-overlay').classList.contains('open');
}
document.getElementById('error-dialog-close').addEventListener('click', closeErrorDialog);
// 開いている間はTabで後ろのボタン等へ移れないようにし、フォーカスを「閉じる」に留める
document.addEventListener('keydown', e => {
  if (e.key === 'Tab' && errorDialogOpen()) { e.preventDefault(); document.getElementById('error-dialog-close').focus(); }
});

document.getElementById('file-input').addEventListener('change', e => {
  const files = Array.from(e.target.files);
  e.target.value = ''; // 同じファイルをもう一度選んでも取り込めるように
  if (files.length) processFiles(files);
});

['dragenter', 'dragover'].forEach(ev => {
  document.body.addEventListener(ev, e => {
    e.preventDefault();
    if ((extractor || mergeMode || checkMode) && !errorDialogOpen()) document.getElementById('drop-overlay').classList.add('active');
  });
});
['dragleave', 'drop'].forEach(ev => {
  document.body.addEventListener(ev, e => {
    e.preventDefault();
    document.getElementById('drop-overlay').classList.remove('active');
  });
});
document.body.addEventListener('drop', e => {
  if (errorDialogOpen()) return;
  if (checkMode) {
    if (e.dataTransfer.files.length) processCheckFile(e.dataTransfer.files);
    return;
  }
  if (mergeMode) {
    if (e.dataTransfer.files.length) processMergeFiles(e.dataTransfer.files);
    return;
  }
  if (!extractor || !e.dataTransfer.files.length) return;
  // サーバーを選んでいれば、落としたTDFが①進行中工事の中か調べて場所を控える(2026-12-10)。
  // getAsFileSystemHandle はドロップの処理の中ですぐ呼ぶ(後からは読めない)
  if (!extractRoot) { processFiles(e.dataTransfer.files); return; }
  const its = Array.from(e.dataTransfer.items || []).filter(i => i.kind === 'file');
  const pend = its.map(i => ({ file: i.getAsFile(), hp: i.getAsFileSystemHandle ? i.getAsFileSystemHandle().catch(() => null) : null }));
  (async () => {
    const items = [];
    for (const x of pend) {
      if (!x.file) continue;
      const h = x.hp ? await x.hp : null;
      items.push({ file: x.file, dir: h && h.kind === 'file' ? await serverDirOf(h) : null });
    }
    processFiles(items);
  })();
});

// アプリの起動。前回の工事一覧の控えがあれば、すぐに工場・工事名の画面を出して裏で更新する。
// 無ければ「読込中」を出し、工事一覧・重量表を取り終わってから画面を出す。
(async () => {
  const showStart = () => document.getElementById('beam-modal').classList.remove('hidden');
  // 抽出用のPython(Pyodide)も裏で読み込み始める。失敗してもモードを押したときに読み直す
  const prepare = () => { prepareExtractor().catch(() => {}); };
  const cached = readMasterCache();
  if (cached) {
    applyWeights(cached.weight);
    applyKojiList(cached.koji);
    showStart();
    masterRefreshing = loadMasterData(cached).finally(() => { masterRefreshing = null; });
    // Python の準備中は画面が止まるので、工場・工事名の画面を描き終えてから始める(裏のタブでは
    // requestAnimationFrame が動かないので、setTimeout でも始める)
    requestAnimationFrame(() => setTimeout(prepare));
    setTimeout(prepare, 500);
    await masterRefreshing;
  } else {
    prepare();
    showStatus('読込中', '工事情報を取得しています…');
    await loadMasterData(null);
    hideStatus();
    showStart();
  }
  ensureLibs().catch(() => {}); // Excel の部品は、工事情報の取得のあとに裏で読み込んでおく
})();
