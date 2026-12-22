/**
 * 「実寸法師データよりマスタ情報抽出」のGAS JSON APIバックエンド。
 *
 * このスクリプトは、データストアとなる「TDF＿マスタ作成」スプレッドシートの
 * 「拡張機能→Apps Script」から作成するコンテナバインド型スクリプトとして使う前提です。
 * SpreadsheetApp.getActiveSpreadsheet()で自分自身のスプレッドシートを参照するため、
 * SPREADSHEET_IDの設定は不要です。
 *
 * このアプリ本体(index.html / app.js、Vercelで配信)は、.tdfバイナリの解析処理
 * そのものはPyodide(ブラウザ内Python実行)で完全にクライアントサイドで完結します。
 * GASが担うのは「記録シートへのログ追記」「重量表・工事番号一覧の読み書き」
 * 「利用ログ」という付随機能のみです。GAS側が不調でも、抽出・Excel出力といった
 * アプリ本来の機能は止まりません(app.js側で必ずcatchしています)。
 *
 * セットアップ手順:
 *   1. 「TDF＿マスタ作成」スプレッドシートを開き、「拡張機能→Apps Script」を開く。
 *   2. このファイルの内容をまるごとコピー&ペーストして保存。
 *   3. 右上の「デプロイ→新しいデプロイ」→種類「ウェブアプリ」を選択。
 *        次のユーザーとして実行: 「自分」
 *        アクセスできるユーザー: 「全員」(フロントエンドから匿名でアクセスするため必須)
 *   4. 発行された /exec で終わるURLを、app.js の GAS_API_URL に反映してpush。
 */

// 貼り替え・デプロイの確認用。ping がこの値を返す。コードを変えたら更新する。
const CODE_VERSION = "2026-12-22a";

const SHEET_RECORD = "記録";
const SHEET_SETTING = "設定";
const SHEET_USAGE = "利用記録";

// ---------- API本体 ----------

// Excelダウンロード時の処理(クライアントから呼び出し)
// kojiNo      : 工事番号(画面で入力したもの)
// productCount: 製品数(データ行数)
// rows        : [ヘッダー行, ...データ行] の2次元配列
// opts        : 帳票チェックモードから呼ぶときだけ渡す(2026-11-10)
//   noZubanHead: true … 記録シートのF列「図番頭」を空欄にする
//   highlight  : { yellowRows: [データ行の番号(0始まり)...], redCells: [[データ行, 列](0始まり)...] }
//                … データシートの行を黄色(見出しと同じ列数ぶん)、セルを赤の太字にする
// 同時に記録が来ても行が混ざらないよう、ほかの記録が終わるまで待ってから書く(2026-11-16)
function onExcelDownload(kojiNo, productCount, rows, opts) {
  return withLock_(() => onExcelDownloadInner_(kojiNo, productCount, rows, opts));
}

// ほかの記録(onExcelDownload・logUsageStart)が終わるまで最大30秒待ってから fn を実行する
function withLock_(fn) {
  const lock = LockService.getScriptLock();
  lock.waitLock(30000);
  try {
    return fn();
  } finally {
    lock.releaseLock();
  }
}

function onExcelDownloadInner_(kojiNo, productCount, rows, opts) {
  opts = opts || {};
  const ss = SpreadsheetApp.getActiveSpreadsheet();

  // 記録シートの2行目に挿入(A=タイムスタンプ, B=工事番号, C=工事名(式), D=製品数, E=シート名, F=図番頭)
  // 利用記録と同じく、見出し行の直下(2行目)に挿入し、既存の記録は下にずらす(=2行目が常に最新)。
  const recSheet = sheet_(SHEET_RECORD);
  const hadRecords = recSheet.getLastRow() >= 2;
  if (recSheet.getMaxRows() < 2) recSheet.insertRowAfter(1);
  recSheet.insertRowBefore(2);
  const recRow = 2;
  // 挿入行は見出し行の書式を引き継ぐことがあるため、直前の最新行(今は3行目)の書式に揃える。
  if (hadRecords) recSheet.getRange(3, 1, 1, 6).copyTo(recSheet.getRange(2, 1, 1, 6), SpreadsheetApp.CopyPasteType.PASTE_FORMAT, false);
  const kojiFormula = `=IFERROR(INDEX('${SHEET_SETTING}'!E:E,MATCH(B${recRow},'${SHEET_SETTING}'!D:D,0)),"")`;
  recSheet.getRange(recRow, 1, 1, 4).setValues([[new Date(), kojiNo, kojiFormula, productCount]]);

  // データシートを最右端に追加(最大10件)
  const dataSheetName = addDataSheet_(ss, rows, opts.highlight);
  if (dataSheetName) recSheet.getRange(recRow, 5).setValue(dataSheetName);

  // rows[0]はヘッダー行。rows[1]が先頭データ行、その「図番」列(index=2)から図番頭を取る
  // (帳票チェックモードは空欄にする)
  const zubanHead = (!opts.noZubanHead && rows && rows.length > 1 && rows[1][2])
    ? String(rows[1][2]).split('-')[0] : '';
  if (zubanHead) recSheet.getRange(recRow, 6).setValue(zubanHead);

  return { success: true };
}

// データシート追加(最大10件、超えたら古いシートから削除)。最右端(末尾)に挿入する。
function addDataSheet_(ss, rows, highlight) {
  const DATE_PAT = /^\d{8}_\d{6}$/;
  const dataSheets = ss.getSheets().filter(s => DATE_PAT.test(s.getName()));

  while (dataSheets.length >= 10) {
    ss.deleteSheet(dataSheets.shift());
  }

  let sheetName = Utilities.formatDate(new Date(), 'Asia/Tokyo', 'yyyyMMdd_HHmmss');
  // 同じ秒に2回記録すると同じ名前のシートを作れず記録が失われていたので、名前が空くまで
  // 1秒待って付け直す(名前の形は変えない。古いシートの削除は名前の形で探すため。2026-11-16)
  while (ss.getSheetByName(sheetName)) {
    Utilities.sleep(1000);
    sheetName = Utilities.formatDate(new Date(), 'Asia/Tokyo', 'yyyyMMdd_HHmmss');
  }
  const newSheet = ss.insertSheet(sheetName, ss.getSheets().length);

  if (rows && rows.length > 0) {
    newSheet.getRange(1, 1, rows.length, rows[0].length).setValues(rows);
    newSheet.getRange(1, 1, 1, rows[0].length)
      .setFontWeight('bold')
      .setBackground('#d9e1f2');
    newSheet.setFrozenRows(1);
    if (highlight && rows.length > 1) applyHighlight_(newSheet, rows.length - 1, rows[0].length, highlight);
  }
  return sheetName;
}

// 帳票チェックの色(結果のExcelと同じ): 不一致の行を黄色、違う項目のセルを赤の太字。
// 1セルずつ書くと遅いので、データ行全体の色・太さの表を作って1回で書く(2026-11-10)。
function applyHighlight_(sheet, nRows, nCols, highlight) {
  const bg = [], color = [], weight = [];
  for (let r = 0; r < nRows; r++) {
    bg.push(new Array(nCols).fill(null));
    color.push(new Array(nCols).fill(null));
    weight.push(new Array(nCols).fill(null));
  }
  (highlight.yellowRows || []).forEach(r => {
    if (r >= 0 && r < nRows) for (let c = 0; c < nCols; c++) bg[r][c] = '#ffff00';
  });
  (highlight.redCells || []).forEach(([r, c]) => {
    if (r >= 0 && r < nRows && c >= 0 && c < nCols) { color[r][c] = '#ff0000'; weight[r][c] = 'bold'; }
  });
  const range = sheet.getRange(2, 1, nRows, nCols);
  range.setBackgrounds(bg);
  range.setFontColors(color);
  range.setFontWeights(weight);
}

// 設定シートの重量表(A:B列)を返す(アプリ起動時に呼び出し)
// [[サイズ, 重量(kg/m)], ...]
function getWeightTable() {
  const sheet = sheet_(SHEET_SETTING);
  if (sheet.getLastRow() < 2) return [];
  return sheet.getRange(2, 1, sheet.getLastRow() - 1, 2).getValues()
    .filter(([size]) => size !== '');
}

// 設定シートの工事番号・工事名一覧(D:E列)を返す(画面の入力補助用)
// [[工事番号, 工事名], ...]
function getKojiList() {
  const sheet = sheet_(SHEET_SETTING);
  if (sheet.getLastRow() < 2) return [];
  return sheet.getRange(2, 4, sheet.getLastRow() - 1, 2).getValues()
    .filter(([no]) => no !== '');
}

// 設定シートの図面サーバー一覧(H:I列。H=サーバー名、I=ファイルパス。2行目から、H列が空の行で止める)
// 帳票チェックの結果Excelで、図面へのハイパーリンクを作るときに使う
// [[サーバー名, ファイルパス], ...]
function getServerPaths() {
  const sheet = sheet_(SHEET_SETTING);
  if (sheet.getLastRow() < 2) return [];
  const out = [];
  const vals = sheet.getRange(2, 8, sheet.getLastRow() - 1, 2).getValues();
  for (const [name, path] of vals) {
    if (String(name).trim() === '') break;
    out.push([String(name).trim(), String(path).trim()]);
  }
  return out;
}

// 利用記録: モードボタン(梁・柱・結合・帳票チェック)を押したときに呼び出し(日時・工場・モードを記録)。
// 時間の記録は行わない。常に見出し行の直下(2行目)に挿入し、既存の記録は下にずらす(=2行目が常に最新)。
function logUsageStart(factory, mode) {
  return withLock_(() => {
    const sheet = sheet_(SHEET_USAGE);
    sheet.insertRowBefore(2);
    sheet.getRange(2, 1, 1, 3).setValues([[new Date(), factory || '', mode || '']]);
    return {};
  });
}

// 設定シートの重量表を初期化する手動ユーティリティ(必要であればApps Scriptエディタから
// 直接実行する。doGet/doPost経由のAPIとしては公開していない)。
// weightData: [[サイズ, 重量], ...]
function initWeightTable(weightData) {
  const sheet = sheet_(SHEET_SETTING);
  const lastRow = sheet.getLastRow();
  if (lastRow >= 2) {
    sheet.getRange(2, 1, lastRow - 1, 2).clearContent();
  }
  if (weightData && weightData.length > 0) {
    sheet.getRange(2, 1, weightData.length, 2).setValues(weightData);
  }
}

// ---------- JSON API共通 ----------

function jsonResponse_(payload) {
  return ContentService.createTextOutput(JSON.stringify(payload)).setMimeType(ContentService.MimeType.JSON);
}
function ok_(data) { return jsonResponse_({ status: "success", data: data }); }
function errRes_(message) { return jsonResponse_({ status: "error", message: message }); }

function doGet(e) {
  try {
    const p = e.parameter;
    if (p.action === "ping") return ok_({ pong: true, version: CODE_VERSION });
    if (p.action === "getWeightTable") return ok_(getWeightTable());
    if (p.action === "getKojiList") return ok_(getKojiList());
    if (p.action === "getServerPaths") return ok_(getServerPaths());
    return errRes_("不明なaction: " + p.action);
  } catch (err) {
    return errRes_(err.message);
  }
}

function doPost(e) {
  try {
    const body = JSON.parse(e.postData.contents);
    if (body.action === "onExcelDownload") return ok_(onExcelDownload(body.kojiNo, body.productCount, body.rows, body.opts));
    if (body.action === "logUsageStart") return ok_(logUsageStart(body.factory, body.mode));
    return errRes_("不明なaction: " + body.action);
  } catch (err) {
    return errRes_(err.message);
  }
}

// ---------- 共通ヘルパー ----------

function sheet_(name) {
  const sh = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(name);
  if (!sh) throw new Error("シートが見つかりません: " + name);
  return sh;
}

// スプレッドシートの初期セットアップ(一度だけ手動実行。Apps Scriptエディタの
// 関数選択でsetupSpreadsheetを選び、▶実行ボタンを押す)。
function setupSpreadsheet() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();

  let recSheet = ss.getSheetByName(SHEET_RECORD);
  if (!recSheet) recSheet = ss.insertSheet(SHEET_RECORD);
  if (recSheet.getLastRow() === 0) {
    recSheet.getRange('A1:F1').setValues([['タイムスタンプ', '工事番号', '工事名', '製品数', 'シート名', '図番頭']]);
    recSheet.getRange('A1:F1').setFontWeight('bold').setBackground('#d9e1f2');
    recSheet.setFrozenRows(1);
  }

  let setSheet = ss.getSheetByName(SHEET_SETTING);
  if (!setSheet) setSheet = ss.insertSheet(SHEET_SETTING);
  if (setSheet.getLastRow() === 0) {
    setSheet.getRange('A1:E1').setValues([['サイズ', '重量(kg/m)', '', '工事番号', '工事名']]);
    setSheet.getRange('A1:E1').setFontWeight('bold').setBackground('#d9e1f2');
    setSheet.setFrozenRows(1);
  }

  // 利用記録シート: 日時・工場・モードの3列(見出しが違っていてもここで上書きして揃える。
  // データ行には触れない)。
  let logSheet = ss.getSheetByName(SHEET_USAGE);
  if (!logSheet) logSheet = ss.insertSheet(SHEET_USAGE);
  logSheet.getRange('A1:C1').setValues([['日時', '工場', 'モード']]);
  logSheet.getRange('A1:C1').setFontWeight('bold').setBackground('#d9e1f2');
  logSheet.setFrozenRows(1);
  logSheet.setColumnWidth(1, 160);
  logSheet.setColumnWidth(2, 120);
  logSheet.setColumnWidth(3, 120);

  Logger.log('setupSpreadsheet 完了');
}

// 記録・設定シートの見出し行が想定通りか確認する(Apps Scriptエディタから手動で
// 実行する想定の関数。doGet/doPostからは呼ばない。ズレがあればログに出すだけで、
// 自動修正はしない)。
function checkSetup() {
  sheet_(SHEET_RECORD);
  sheet_(SHEET_SETTING);
  sheet_(SHEET_USAGE);
  Logger.log('記録・設定・利用記録の3シートが存在することを確認しました。');
}
