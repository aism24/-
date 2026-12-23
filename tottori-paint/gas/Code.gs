/**
 * 鳥取塗装管理のGAS。管理用スプレッドシートの Apps Script に貼り付けて使う。
 *
 * シート(setup が作る)
 *   情報  A=項目 B=値。「合言葉」のB列に、塗装班と事務所で使う合言葉を入れる
 *   工事  取り込んだ工事と、元にした出荷リストの名前
 *   製品  出荷リストの製品。取り込みのたびに、その工事の分だけ入れ替える
 *   記録  塗装の記録。足すだけで、書き換えも削除もしない(同じ製品は、いちばん下の行が今の状態)
 *         値: 2026/12/23=塗装した日 ／ ×=対象外 ／ 未=未塗装に戻した
 *
 * 最初に1回、setup を実行する。
 * デプロイ: ウェブアプリ ／ 次のユーザーとして実行=自分 ／ アクセスできるユーザー=全員
 */
const CODE_VERSION = '2026-12-23a';
const HEAD = {
  '情報': ['項目', '値'],
  '工事': ['工事番号', '工事名', '出荷リスト', '取込日時', '版'],
  '製品': ['工事番号', 'キー', '節', 'ブロック', '建方日', '部位', '加工先', '図番', '製品マーク', 'サイズ', '長さ', '本数', '重量', '塗装', '形状', '加工日', '出荷リストの塗装'],
  '記録': ['記録日時', '工事番号', 'キー', '値', '送信番号'],
};
const VALUE = /^(\d{4}\/\d{2}\/\d{2}|×|未)$/;

function setup() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  Object.keys(HEAD).forEach(function (name) {
    const sh = ss.getSheetByName(name) || ss.insertSheet(name);
    if (sh.getLastRow() > 0) return;
    // 図番や製品マークが日付や数字に変わらないように、全部の列を文字にしておく
    sh.getRange(1, 1, sh.getMaxRows(), HEAD[name].length).setNumberFormat('@');
    sh.getRange(1, 1, 1, HEAD[name].length).setValues([HEAD[name]]).setFontWeight('bold').setBackground('#d9e1f2');
    sh.setFrozenRows(1);
    if (name === '情報') sh.getRange(2, 1, 1, 2).setValues([['合言葉', '']]);
  });
}

function doGet() {
  return answer_(function () { return {}; });
}

function doPost(e) {
  return answer_(function () {
    const body = JSON.parse(e.postData.contents);
    checkPass_(body.pass);
    if (body.action === 'list') return { koji: kojiList_() };
    if (body.action === 'state') return state_(String(body.koji), String(body.version || ''));
    const lock = LockService.getScriptLock();
    lock.waitLock(30000);
    try {
      if (body.action === 'record') return record_(String(body.koji), body.events);
      if (body.action === 'import') return import_(body);
      throw new Error('不明なaction: ' + body.action);
    } finally {
      SpreadsheetApp.flush();
      lock.releaseLock();
    }
  });
}

function answer_(run) {
  let result;
  try { result = Object.assign({ status: 'success', codeVersion: CODE_VERSION }, run()); }
  catch (err) { result = { status: 'error', codeVersion: CODE_VERSION, message: String((err && err.message) || err) }; }
  return ContentService.createTextOutput(JSON.stringify(result)).setMimeType(ContentService.MimeType.JSON);
}

function sheet_(name) {
  const sh = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(name);
  if (!sh) throw new Error('「' + name + '」シートがありません。setup を実行してください');
  return sh;
}
function rows_(name) { return sheet_(name).getDataRange().getDisplayValues().slice(1); }

function checkPass_(pass) {
  const row = rows_('情報').filter(function (r) { return r[0].trim() === '合言葉'; })[0];
  const right = row ? row[1].trim() : '';
  if (!right) throw new Error('「情報」シートの合言葉が空です');
  if (String(pass || '').trim() !== right) throw new Error('合言葉が違います');
}

function kojiList_() {
  return rows_('工事').filter(function (r) { return r[0]; }).map(function (r) {
    return { no: r[0], name: r[1], file: r[2], imported: r[3], version: r[4] };
  });
}

// 製品は、画面が持っている版と違うときだけ返す。記録は、製品ごとに今の状態だけを返す
function state_(koji, version) {
  const info = kojiList_().filter(function (k) { return k.no === koji; })[0];
  if (!info) throw new Error('取り込まれていない工事です: ' + koji);
  const marks = {};
  rows_('記録').forEach(function (r) { if (r[1] === koji) marks[r[2]] = r[3]; });
  const result = { koji: info, marks: marks };
  if (version !== info.version) {
    result.products = rows_('製品').filter(function (r) { return r[0] === koji; }).map(function (r) { return r.slice(1); });
  }
  return result;
}

// events=[{id, key, value}]。通信が切れて同じものが2回届いても、送信番号で見分けて1回だけ残す
function record_(koji, events) {
  if (!Array.isArray(events) || !events.length) throw new Error('記録するものがありません');
  events.forEach(function (ev) {
    if (!ev || !ev.id || !ev.key || !VALUE.test(ev.value)) throw new Error('記録の形が正しくありません');
  });
  if (!kojiList_().some(function (k) { return k.no === koji; })) throw new Error('取り込まれていない工事です: ' + koji);
  const sh = sheet_('記録'), last = sh.getLastRow(), seen = {};
  if (last > 1) sh.getRange(2, 5, last - 1, 1).getDisplayValues().forEach(function (r) { seen[r[0]] = true; });
  const now = Utilities.formatDate(new Date(), 'Asia/Tokyo', 'yyyy/MM/dd HH:mm:ss');
  const rows = [];
  events.forEach(function (ev) {
    if (seen[ev.id]) return;
    seen[ev.id] = true;
    rows.push([now, koji, String(ev.key), ev.value, String(ev.id)]);
  });
  append_(sh, rows);
  return { added: rows.length };
}

// 出荷リストの取り込み。その工事の製品だけを入れ替え、記録には触らない
function import_(body) {
  const koji = String(body.koji || ''), width = HEAD['製品'].length;
  if (!/^\d{2}-\d{2,3}[A-Z]?$/.test(koji)) throw new Error('工事番号が正しくありません: ' + koji);
  if (!Array.isArray(body.products) || !body.products.length) throw new Error('製品がありません');
  if (body.products.some(function (p) { return !Array.isArray(p) || p.length !== width - 1; })) throw new Error('製品の列の数が合いません');
  const sh = sheet_('製品');
  const all = rows_('製品').filter(function (r) { return r[0] && r[0] !== koji; })
    .concat(body.products.map(function (p) { return [koji].concat(p.map(String)); }));
  const before = sh.getLastRow() - 1;
  if (sh.getMaxRows() < all.length + 1) sh.insertRowsAfter(sh.getMaxRows(), all.length + 1 - sh.getMaxRows());
  sh.getRange(2, 1, all.length, width).setNumberFormat('@').setValues(all);
  if (before > all.length) sh.getRange(all.length + 2, 1, before - all.length, width).clearContent();

  const now = Utilities.formatDate(new Date(), 'Asia/Tokyo', 'yyyy/MM/dd HH:mm:ss');
  const row = [koji, String(body.name || ''), String(body.file || ''), now, Utilities.getUuid()];
  const list = sheet_('工事'), at = rows_('工事').findIndex(function (r) { return r[0] === koji; });
  if (at < 0) append_(list, [row]);
  else list.getRange(at + 2, 1, 1, row.length).setNumberFormat('@').setValues([row]);
  return { count: body.products.length };
}

function append_(sh, rows) {
  if (!rows.length) return;
  const start = sh.getLastRow() + 1, need = start + rows.length - 1;
  if (sh.getMaxRows() < need) sh.insertRowsAfter(sh.getMaxRows(), need - sh.getMaxRows());
  sh.getRange(start, 1, rows.length, rows[0].length).setNumberFormat('@').setValues(rows);
}
