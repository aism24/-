/**
 * コラム切開明細作成＆チェックのGAS。スプレッドシート「コラム切開明細」の Apps Script に貼り付けて使う。
 *
 * シート
 *   情報  A=工事番号 B=工事名 ／ E=サーバー F=「①進行中工事」の場所(1行目は見出し)
 *   記録  1行目の見出し(日時・工場・工事名・シート名)に合わせて入れる。新しいものが上
 *         開始したとき: 日時・工場・工事名 ／ Excelをダウンロードしたとき: シート名(写しのシートの名前)も入れる
 *   MMdd_追番(例 1222_1)  ダウンロードしたExcelの明細の写し。新しい10枚だけ残す
 * ドライブ
 *   「12 コラム切開明細」の中の「注文書の切開明細」に、工事番号ごとのフォルダを作り、切開フォルダのExcelの写しを置く
 *
 * 最初に1回、setup を実行する(スプレッドシートとドライブの許可を取り、シートの形を確かめる)。
 * デプロイ: ウェブアプリ ／ 次のユーザーとして実行=自分 ／ アクセスできるユーザー=全員
 */
const CODE_VERSION = '2026-12-22a';
const FOLDER_ID = '1dy5kl_2oQatlT1fHHKKjyLqTAOTHd1Oz';   // ドライブ「12 コラム切開明細」
const ORDERS_NAME = '注文書の切開明細';
const SHEET_INFO = '情報';
const SHEET_RECORD = '記録';
const MAX_COPIES = 10;
const COPY_NAME = /^\d{4}_\d+$/;
const TZ = 'Asia/Tokyo';
const XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

// ---- 入口 ----
function doGet(e) {
  const p = (e && e.parameter) || {};
  return answer_(function () {
    if (p.action === 'settings') return readSettings_();
    if (p.action === 'orders') return readOrders_(kojiNo_(p.koji));
    return {};
  });
}

function doPost(e) {
  return answer_(function () {
    const body = JSON.parse(e.postData.contents);
    const lock = LockService.getScriptLock();
    lock.waitLock(30000);
    try {
      if (body.action === 'start') return addRecord_(body.name, body.factory, '');
      if (body.action === 'download') return addRecord_(body.name, body.factory, addCopy_(body.rows));
      if (body.action === 'saveOrders') return saveOrders_(kojiNo_(body.koji), body.files);
      throw new Error('不明なaction: ' + body.action);
    } finally {
      lock.releaseLock();
    }
  });
}

function answer_(run) {
  let result;
  try { result = Object.assign({ status: 'success', version: CODE_VERSION }, run()); }
  catch (err) { result = { status: 'error', version: CODE_VERSION, message: String((err && err.message) || err) }; }
  return ContentService.createTextOutput(JSON.stringify(result)).setMimeType(ContentService.MimeType.JSON);
}

function kojiNo_(value) {
  const no = String(value || '').trim();
  if (!/^\d{2}-\d{2,3}$/.test(no)) throw new Error('工事番号が正しくありません: ' + no);
  return no;
}

// ---- シート ----
function sheet_(name) {
  const sh = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(name);
  if (!sh) throw new Error('「' + name + '」シートがありません');
  return sh;
}

function readSettings_() {
  const rows = sheet_(SHEET_INFO).getDataRange().getDisplayValues().slice(1)
    .map(function (r) { return r.map(function (c) { return c.trim(); }); });
  return {
    koji: rows.filter(function (r) { return r[0] && r[1]; }).map(function (r) { return { no: r[0], name: r[1] }; }),
    servers: rows.filter(function (r) { return r[4] && r[5]; }).map(function (r) { return { name: r[4], path: r[5] }; }),
  };
}

function addRecord_(name, factory, sheetName) {
  const sh = sheet_(SHEET_RECORD);
  const head = sh.getRange(1, 1, 1, sh.getLastColumn()).getDisplayValues()[0];
  const value = { '日時': new Date(), '工場': String(factory || ''), '工事名': String(name || ''), 'シート名': sheetName };
  sh.insertRowAfter(1);
  sh.getRange(2, 1, 1, head.length)
    .setFontWeight('normal').setBackground(null)
    // 工事名が数字や日付に変わらないように、日時のほかは文字として入れる
    .setNumberFormats([head.map(function (h) { return h === '日時' ? 'yyyy/mm/dd hh:mm:ss' : '@'; })])
    .setValues([head.map(function (h) { return h in value ? value[h] : ''; })]);
  return { sheet: sheetName };
}

// 明細の写しを、いちばん右のシートに入れる。rows の1行目は見出し。戻り値はシートの名前
function addCopy_(rows) {
  if (!Array.isArray(rows) || rows.length < 2) throw new Error('写す明細がありません');
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const width = rows[0].length;
  const name = nextCopyName_(ss);
  const sh = ss.insertSheet(name, ss.getSheets().length);
  if (sh.getMaxRows() < rows.length) sh.insertRowsAfter(sh.getMaxRows(), rows.length - sh.getMaxRows());
  if (sh.getMaxColumns() < width) sh.insertColumnsAfter(sh.getMaxColumns(), width - sh.getMaxColumns());
  sh.getRange(1, 1, rows.length, width)
    // 図番などが日付や数式に変わらないように、文字は文字として入れる
    .setNumberFormats(rows.map(function (r) { return r.map(function (v) { return typeof v !== 'number' ? '@' : v % 1 ? '#,##0.00' : '#,##0'; }); }))
    .setValues(rows);
  sh.getRange(1, 1, 1, width).setFontWeight('bold').setBackground('#d9e1f2');
  sh.setFrozenRows(1);
  // 名前に年が無いので、古さはシートの並び(左が古い)で決める
  const copies = ss.getSheets().filter(function (s) { return COPY_NAME.test(s.getName()); });
  copies.slice(0, Math.max(0, copies.length - MAX_COPIES)).forEach(function (s) { ss.deleteSheet(s); });
  return name;
}

// その日の続きの番号。消したシートの番号も使い回さないように、最後の番号を覚えておく
function nextCopyName_(ss) {
  const now = new Date(), day = Utilities.formatDate(now, TZ, 'yyyyMMdd');
  const props = PropertiesService.getScriptProperties();
  const last = JSON.parse(props.getProperty('lastCopy') || '{}');
  let n = last.day === day ? last.n : 0;
  const name = function () { return Utilities.formatDate(now, TZ, 'MMdd') + '_' + n; };
  do { n++; } while (ss.getSheetByName(name()));
  props.setProperty('lastCopy', JSON.stringify({ day: day, n: n }));
  return name();
}

// ---- ドライブ(注文書の切開明細の写し) ----
function childFolder_(parent, name, create) {
  const it = parent.getFoldersByName(name);
  return it.hasNext() ? it.next() : create ? parent.createFolder(name) : null;
}
function ordersFolder_(koji, create) {
  const parent = childFolder_(DriveApp.getFolderById(FOLDER_ID), ORDERS_NAME, create);
  return parent && childFolder_(parent, koji, create);
}
function filesIn_(folder) {
  const files = [], it = folder.getFiles();
  while (it.hasNext()) files.push(it.next());
  return files;
}

// 返すもの: files=[{name, modified(サーバーでの更新日時), saved(写した日時), data(中身。base64)}]
function readOrders_(koji) {
  const folder = ordersFolder_(koji, false);
  return {
    koji: koji,
    files: !folder ? [] : filesIn_(folder).map(function (f) {
      return {
        name: f.getName(), modified: Number(f.getDescription()) || 0, saved: f.getDateCreated().getTime(),
        data: Utilities.base64Encode(f.getBlob().getBytes()),
      };
    }),
  };
}

// 届いたExcelで、その工事の写しを置き換える。新しい写しが全部できてから、前の写しをゴミ箱へ入れる
function saveOrders_(koji, files) {
  if (!Array.isArray(files) || !files.length) throw new Error('保存するExcelがありません');
  const blobs = files.map(function (f) {
    if (!/\.xls[xm]$/i.test(f.name) || !f.data) throw new Error('Excelではないファイルです: ' + f.name);
    return Utilities.newBlob(Utilities.base64Decode(f.data), XLSX, f.name);
  });
  const folder = ordersFolder_(koji, true);
  const before = filesIn_(folder);
  blobs.forEach(function (blob, i) { folder.createFile(blob).setDescription(String(files[i].modified || '')); });
  before.forEach(function (f) { f.setTrashed(true); });
  return { koji: koji, saved: blobs.length };
}

// ---- 最初の1回だけ実行する(シートもドライブも変えない) ----
function setup() {
  const info = readSettings_();
  sheet_(SHEET_RECORD);
  Logger.log('準備ができました。工事 ' + info.koji.length + '件、サーバー ' + info.servers.map(function (s) { return s.name; }).join('・')
    + '、保存先「' + DriveApp.getFolderById(FOLDER_ID).getName() + '」');
}
