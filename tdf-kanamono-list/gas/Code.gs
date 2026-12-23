/**
 * 製品別金物リスト(tdf-kanamono-list)のGAS。スプレッドシート「製品別金物一覧アプリ」に貼り付けて使う(コンテナバインド)。
 * シート:
 *   設定  A=工事番号 B=工事名(1行目は見出し) / E=サーバー F=ファイルパス(各サーバーの「①進行中工事」)
 *   記録  A=日時 B=工事名 C=工場 D=シート名。新しい記録は2行目に入れる(新しいものが上)
 *         工事を選んで開始したとき: A〜C。Excelをダウンロードしたとき: A〜D(D=データシートの名前)
 *   MMdd_追番(例 1119_1) ダウンロードしたExcelと同じ内容。新しい10枚だけ残す(古いものから消す)
 * 注文書  GET orders&koji=26-16 … ドライブ「切板CSV工事別まとめ」の <工事番号>.csv を符号ごとに合計して返す(2026-11-25)。
 *         同じフォルダの「注文番号リスト.csv」から、その工事の注文番号ごとの作成者(発注者)も返す(orderers。2026-11-30)。
 *         初回はドライブを読む許可が要る(Apps Script で checkOrders を1回実行して承認)
 * 学習済み図面  GET trained … 「学習済み図面」シート(A=工事番号 B=工事名 C=部位 D=図番 E=ファイル数 F=学習日、最終行=合計)をそのまま返す(2026-12-01。F列は 2026-12-01b から)。
 *         回帰テスト(非公開 test-tdf)に図面を足したら Claude がこのシートも更新する
 * 利用記録は利用者に分からないようにする(アプリ側は結果を表示しない)。
 * デプロイ: ウェブアプリ / 次のユーザーとして実行=自分 / アクセスできるユーザー=全員
 */
const CODE_VERSION = '2026-12-23a';
const ORDERS_FOLDER_ID = '1Pp68pZl9gki8WfOLmrV1L0UG6-hPjyER';   // ドライブ「切板CSV工事別まとめ」(短管リストと同じフォルダ)
const SHEET_SETTING = '設定';
const SHEET_RECORD = '記録';
const SHEET_TRAINED = '学習済み図面';
const MAX_DATA_SHEETS = 10;
const DATA_RE = /^\d{4}_\d+$/;
const TZ = 'Asia/Tokyo';

function json_(o) {
  return ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON);
}

function doGet(e) {
  const action = (e && e.parameter && e.parameter.action) || 'ping';
  try {
    if (action === 'settings') return json_(Object.assign({ status: 'success' }, readSettings_()));
    if (action === 'trained') return json_({ status: 'success', version: CODE_VERSION, rows: readTrained_() });
    if (action === 'orders') return json_(Object.assign({ status: 'success', version: CODE_VERSION }, readOrdersCached_(e.parameter.koji)));
    return json_({ status: 'success', version: CODE_VERSION });
  } catch (err) {
    return json_({ status: 'error', message: String(err && err.message || err) });
  }
}

function doPost(e) {
  try {
    const body = JSON.parse(e.postData.contents || '{}');
    const lock = LockService.getScriptLock();
    lock.waitLock(30000);
    try {
      if (body.action === 'start') { addRecord_(body.koji, body.factory, ''); return json_({ status: 'success' }); }
      if (body.action === 'download') {
        const name = addDataSheet_(body.rows || []);
        addRecord_(body.koji, body.factory, name);
        return json_({ status: 'success', sheet: name });
      }
      return json_({ status: 'error', message: '不明なaction: ' + body.action });
    } finally {
      lock.releaseLock();
    }
  } catch (err) {
    return json_({ status: 'error', message: String(err && err.message || err) });
  }
}

// 学習済み図面シート → 表示用の文字の2次元配列(1行目は見出し、空の行は除く)
function readTrained_() {
  const sh = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(SHEET_TRAINED);
  if (!sh) throw new Error('「' + SHEET_TRAINED + '」シートがありません');
  const last = sh.getLastRow();
  if (last < 1) return [];
  // 見出しのある列まで読む(F=学習日。2026-12-01 ユーザー指示)。列が足されても読めるように最低5列
  return sh.getRange(1, 1, last, Math.max(5, sh.getLastColumn())).getDisplayValues().filter(function (r) { return r.some(function (c) { return String(c).trim() !== ''; }); });
}

// 設定シート → {koji:[{no,name}], servers:[{name,path}]}
function readSettings_() {
  const sh = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(SHEET_SETTING);
  if (!sh) throw new Error('「' + SHEET_SETTING + '」シートがありません');
  const last = sh.getLastRow();
  const koji = [], servers = [];
  if (last >= 2) {
    const v = sh.getRange(2, 1, last - 1, 6).getDisplayValues();
    v.forEach(function (r) {
      if (r[0] && r[1]) koji.push({ no: String(r[0]).trim(), name: String(r[1]).trim() });
      if (r[4] && r[5]) servers.push({ name: String(r[4]).trim(), path: String(r[5]).trim() });
    });
  }
  return { koji: koji, servers: servers };
}

// 記録シートの2行目に1行入れる(既存の行は下へずれる)
function addRecord_(koji, factory, sheetName) {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let sh = ss.getSheetByName(SHEET_RECORD);
  if (!sh) { sh = ss.insertSheet(SHEET_RECORD); sh.getRange(1, 1, 1, 4).setValues([['日時', '工事名', '工場', 'シート名']]); }
  const had = sh.getLastRow() >= 2;
  sh.insertRowBefore(2);
  // 挿入した行が見出しの書式を引き継がないよう、直前の最新行(今は3行目)の書式に揃える
  if (had) sh.getRange(3, 1, 1, 4).copyTo(sh.getRange(2, 1, 1, 4), SpreadsheetApp.CopyPasteType.PASTE_FORMAT, false);
  else sh.getRange(2, 1, 1, 4).setFontWeight('normal').setBackground(null);
  sh.getRange(2, 1, 1, 4).setValues([[new Date(), koji || '', factory || '', sheetName || '']]);
  sh.getRange(2, 1).setNumberFormat('yyyy/MM/dd HH:mm:ss');
}

// データシート「MMdd_追番」を最右端に追加。新しい10枚だけ残す。
// 名前に年が無いので、古さは名前でなくシートの並び(左が古い)で判断する
function addDataSheet_(rows) {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const dataSheets = ss.getSheets().filter(function (s) { return DATA_RE.test(s.getName()); });
  while (dataSheets.length >= MAX_DATA_SHEETS) ss.deleteSheet(dataSheets.shift());
  const mmdd = Utilities.formatDate(new Date(), TZ, 'MMdd');
  let n = 0;
  ss.getSheets().forEach(function (s) {
    const m = new RegExp('^' + mmdd + '_(\\d+)$').exec(s.getName());
    if (m) n = Math.max(n, parseInt(m[1], 10));
  });
  const props = PropertiesService.getScriptProperties();
  const key = 'seq_' + Utilities.formatDate(new Date(), TZ, 'yyyyMMdd');
  n = Math.max(n, parseInt(props.getProperty(key) || '0', 10)) + 1;
  Object.keys(props.getProperties()).forEach(function (k) { if (/^seq_/.test(k) && k !== key) props.deleteProperty(k); });
  props.setProperty(key, String(n));
  const name = mmdd + '_' + n;
  const sh = ss.insertSheet(name, ss.getSheets().length);
  if (rows.length) {
    const w = Math.max.apply(null, rows.map(function (r) { return r.length; }));
    const vals = rows.map(function (r) { const a = r.slice(); while (a.length < w) a.push(''); return a; });
    sh.getRange(1, 1, vals.length, w).setValues(vals);
    sh.getRange(1, 1, 1, 1).setFontWeight('bold').setFontSize(14);
    sh.setColumnWidths(1, 4, 150);
  }
  return name;
}

// 注文書(切板の手配書)を符号ごとに合計する → {koji, name, updated, marks:{符号:{n:数量の合計, w:ネット重量(1枚当り), nos:[注文番号の末尾], t:板厚, s:[[板厚, 縦寸法, 横寸法]]}}}
// 注文番号 = 工事名の先頭「＜16-2-172＞」(無ければファイル名の先頭の「数字-数字-数字」。「16-2-172TLPLATE.CSV」「11-2-915.CSV」)。末尾 = 最後の「-」より後ろ(172)
// ファイルが無ければ marks は空(アプリは形鋼の重量だけ入れ、照合はしない)
// f・fl = 注文書の CSV・注文番号リスト.csv(readOrdersCached_ が探したもの。省略したらここで探す)
function readOrders_(kojiNo, f, fl) {
  const koji = String(kojiNo || '').trim();
  if (!/^\d{2}-\d{2}$/.test(koji)) throw new Error('工事番号の形が違います: ' + koji);
  if (!f) {
    const it = DriveApp.getFolderById(ORDERS_FOLDER_ID).getFilesByName(koji + '.csv');
    if (!it.hasNext()) return { koji: koji, name: '', updated: '', marks: {} };
    f = it.next();
  }
  const rows = Utilities.parseCsv(readCsvText_(f).replace(/^\uFEFF/, ''));
  const head = rows[0] || [], col = function (h) { return head.indexOf(h); };
  const iMark = col('符号'), iN = col('数量'), iNet = col('ネット重量(kg)') + 1, iName = col('工事名'), iFile = col('ファイル名'), iT = col('板厚(mm)'), iA = col('縦寸法(mm)'), iB = col('横寸法(mm)');
  if (iMark < 0 || iN < 0 || iNet < 1) throw new Error(koji + '.csv の見出し(符号・数量・ネット重量)が見つかりません');
  const marks = {};
  for (let r = 1; r < rows.length; r++) {
    const v = rows[r], mk = String(v[iMark] || '').normalize('NFKC').trim();
    if (!mk) continue;
    const o = marks[mk] || (marks[mk] = { n: 0, w: null, nos: [] });
    o.n += parseFloat(v[iN]) || 0;
    const w = parseFloat(v[iNet]); if (o.w === null && w > 0) o.w = w;
    // 板厚(2026-12-16。画面で BT の符号のサイズ〈ウェブかフランジか〉を決めるのに使う)
    if (iT >= 0 && o.t === undefined) { const t = parseFloat(v[iT]); if (t > 0) o.t = t; }
    // 板厚・縦・横の組(2026-12-23。画面・Excel の備考の「板厚不一致」「形状不一致」に使う)。同じ符号で違う組が手配されていれば全部入れる
    if (iT >= 0 && iA >= 0 && iB >= 0) {
      const s = [parseFloat(v[iT]), parseFloat(v[iA]), parseFloat(v[iB])];
      if (s.every(function (x) { return x > 0; })) {
        const ss = o.s || (o.s = []);
        if (!ss.some(function (x) { return x.join() === s.join(); })) ss.push(s);
      }
    }
    const nm = String(v[iName] || '').normalize('NFKC'), m = /<([^>]+)>/.exec(nm);
    // ファイル名の「TLPLATE」が無いもの(26-11 の「11-2-915.CSV」)で「915.CSV」になっていた(2026-11-26)→ 数字と「-」の並びだけを取る
    const no = m ? m[1] : ((/\d+(?:-\d+)+/.exec(String(v[iFile] || '')) || [])[0] || '');
    const last = no.split('-').pop().trim();
    if (last && o.nos.indexOf(last) < 0) o.nos.push(last);
  }
  Object.keys(marks).forEach(function (k) { marks[k].nos.sort(function (a, b) { return (parseFloat(a) - parseFloat(b)) || (a < b ? -1 : 1); }); });
  return { koji: koji, name: f.getName(), updated: Utilities.formatDate(f.getLastUpdated(), TZ, 'yyyy/MM/dd HH:mm'), marks: marks, orderers: readOrderers_(koji, fl) };
}

// 注文書の結果を覚えておく(2026-12-21。毎回 CSV 2つを読んで集計していて、返事まで約3.5秒かかった)。
// 覚える名前 = 工事番号 + 2つの CSV の更新日時なので、CSV が更新されたら自然に読み直す。6時間で消える。
// 1件100KBまでなので、圧縮(gzip)して90KBずつに分けて入れる(26-16 は圧縮前 185KB)。覚えられない・取り出せないときは毎回読む
function readOrdersCached_(kojiNo) {
  const koji = String(kojiNo || '').trim();
  if (!/^\d{2}-\d{2}$/.test(koji)) throw new Error('工事番号の形が違います: ' + koji);
  const folder = DriveApp.getFolderById(ORDERS_FOLDER_ID);
  const it = folder.getFilesByName(koji + '.csv');
  if (!it.hasNext()) return { koji: koji, name: '', updated: '', marks: {} };
  const f = it.next();
  const it2 = folder.getFilesByName('注文番号リスト.csv'), fl = it2.hasNext() ? it2.next() : null;
  // 名前の頭の ord2_ は、返す中身を変えたら数字を上げる(前の版が覚えたものを使わないため。2026-12-23)
  const key = 'ord2_' + koji + '_' + f.getLastUpdated().getTime() + '_' + (fl ? fl.getLastUpdated().getTime() : 0);
  const cache = CacheService.getScriptCache();
  try {
    const n = parseInt(cache.get(key) || '0', 10);
    if (n > 0) {
      const keys = []; for (let i = 0; i < n; i++) keys.push(key + '_' + i);
      const got = cache.getAll(keys);
      if (keys.every(function (k) { return got[k]; })) {
        const gz = Utilities.newBlob(Utilities.base64Decode(keys.map(function (k) { return got[k]; }).join('')), 'application/x-gzip');
        return JSON.parse(Utilities.ungzip(gz).getDataAsString('UTF-8'));
      }
    }
  } catch (e) { /* 取り出せなければ読み直す */ }
  const out = readOrders_(koji, f, fl);
  try {
    const b64 = Utilities.base64Encode(Utilities.gzip(Utilities.newBlob(JSON.stringify(out), 'application/json')).getBytes());
    const parts = {}, CH = 90000; let n = 0;
    for (let i = 0; i < b64.length; i += CH) parts[key + '_' + n++] = b64.slice(i, i + CH);
    cache.putAll(parts, 21600); cache.put(key, String(n), 21600);   // 分けたものを入れてから件数を入れる(途中で読まれても使わない)
  } catch (e) { /* 覚えられなくても返事は返す */ }
  return out;
}

// 発注者(2026-11-30 ユーザー指示): 同じフォルダの「注文番号リスト.csv」(工事番号・発注番号・作成者)から、その工事の {注文番号の末尾(先頭の0を取る): 作成者}。
// 同じ発注番号(14-2-001)が別の工事(25-14 と 26-14)にもあるので、工事番号で絞る。ファイルが無い・読めないときは空(Excel の発注者が空欄になるだけ)
function readOrderers_(koji, fl) {
  try {
    if (!fl) { const it = DriveApp.getFolderById(ORDERS_FOLDER_ID).getFilesByName('注文番号リスト.csv'); if (!it.hasNext()) return {}; fl = it.next(); }
    const rows = Utilities.parseCsv(readCsvText_(fl).replace(/^\uFEFF/, ''));
    const head = (rows[0] || []).map(function (h) { return String(h).trim(); });
    const iK = head.indexOf('工事番号'), iNo = head.indexOf('発注番号'), iW = head.indexOf('作成者');
    if (iK < 0 || iNo < 0 || iW < 0) return {};
    const out = {};
    for (let r = 1; r < rows.length; r++) {
      const v = rows[r];
      if (String(v[iK] || '').normalize('NFKC').trim() !== koji) continue;
      let last = String(v[iNo] || '').normalize('NFKC').trim().split('-').pop().trim();
      if (/^\d+$/.test(last)) last = String(parseInt(last, 10));
      const w = String(v[iW] || '').trim();
      if (last && w && !out[last]) out[last] = w;
    }
    return out;
  } catch (e) { return {}; }
}

// CSV の中身を読む。DriveApp で「アクセスが拒否されました」になる場合(2026-11-25、会社アカウントの GAS から個人アカウント所有の CSV)に備え、
// だめなら Drive API(UrlFetchApp)で読む
function readCsvText_(f) {
  let e1;
  try { return f.getBlob().getDataAsString('UTF-8'); } catch (e) { e1 = e; }
  const r = UrlFetchApp.fetch('https://www.googleapis.com/drive/v3/files/' + f.getId() + '?alt=media&supportsAllDrives=true',
    { headers: { Authorization: 'Bearer ' + ScriptApp.getOAuthToken() }, muteHttpExceptions: true });
  if (r.getResponseCode() === 200) return r.getContentText('UTF-8');
  throw new Error(f.getName() + ' を読めません(DriveApp: ' + (e1 && e1.message) + ' / Drive API: ' + r.getResponseCode() + ' ' + r.getContentText().slice(0, 200) + ')');
}

// Apps Script のエディタで1回実行: ドライブを読む許可の承認と、注文書が読めるかの確認(26-16 の符号の数をログに出す)
function checkOrders() {
  const o = readOrders_('26-16');
  Logger.log(o.name + ' ' + o.updated + ' 符号 ' + Object.keys(o.marks).length + '件');
}

// 読めないときの診断(Apps Script のエディタで実行し、実行ログを見せてください)。ファイルは変えない
function diagnoseOrders() {
  const log = function (k, v) { Logger.log(k + ': ' + v); };
  const step = function (k, fn) { try { log(k, 'OK ' + fn()); } catch (e) { log(k, 'NG ' + e.message); } };
  step('実行しているアカウント', function () { return Session.getEffectiveUser().getEmail(); });
  let f = null;
  step('フォルダ', function () { const d = DriveApp.getFolderById(ORDERS_FOLDER_ID); return d.getName(); });
  step('26-16.csv を探す', function () { const it = DriveApp.getFolderById(ORDERS_FOLDER_ID).getFilesByName('26-16.csv'); f = it.next(); return f.getId() + ' ' + f.getSize() + 'バイト'; });
  if (!f) return;
  step('持ち主', function () { const o = f.getOwner(); return o ? o.getEmail() : '(不明)'; });
  step('DriveApp で中身を読む', function () { return f.getBlob().getDataAsString('UTF-8').length + '文字'; });
  step('DriveApp.getFileById で読む', function () { return DriveApp.getFileById(f.getId()).getBlob().getBytes().length + 'バイト'; });
  step('Drive API で読む', function () {
    const r = UrlFetchApp.fetch('https://www.googleapis.com/drive/v3/files/' + f.getId() + '?alt=media&supportsAllDrives=true', { headers: { Authorization: 'Bearer ' + ScriptApp.getOAuthToken() }, muteHttpExceptions: true });
    if (r.getResponseCode() !== 200) throw new Error(r.getResponseCode() + ' ' + r.getContentText().slice(0, 300));
    return r.getContentText('UTF-8').length + '文字';
  });
}
