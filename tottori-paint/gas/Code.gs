/**
 * 鳥取塗装管理のGAS。管理用スプレッドシートの Apps Script に貼り付けて使う。
 *
 * 「情報」シート(ユーザーが管理。書くのは、アプリの「担当者を編集する」で直した「塗装担当者」「事務所担当者」の列だけ)
 *   見出し「工事番号」「工事名」「塗装担当者」「事務所担当者」の列を、見出しの名前で探す
 *   「Excel保存」を頼めるのは「事務所担当者」にある名前だけ(2026-12-23 ユーザー指示)
 *   見出し「工場名簿」「事務名簿」は、担当者に足せる人の一覧。塗装担当者は工場名簿、事務所担当者は事務名簿から選ぶ
 * 「記録」シート(ユーザーが作成。アプリの利用記録)
 *   工事を開くたびに1行足す。見出し「日時」「工場」「工事名」「シート名」の列を、見出しの名前で探す
 * setup が作るシート(ほかのシートには触らない)
 *   取り込み       取り込んだ工事と、元にした出荷リストの名前・更新日時。アプリで選べるのは、ここにある工事だけ
 *   塗装記録       塗装の記録。足すだけで、書き換えも削除もしない(同じ製品は、いちばん下の行が今の状態)
 *                  値: 2026/12/23=塗装した日 ／ 未=未塗装に戻した
 *                  Excel保存日時: 出荷リストに書けた時刻。入った製品は、アプリの一覧から消える
 *   Excel保存依頼  「Excel保存」の依頼。社内PCが受け取り、出荷リストに書いて結果を返す
 *   製品_工事番号  出荷リストの製品。取り込みのたびに作り、中身を入れ替える
 *   表示用         アプリへ返す製品のデータ。1行=1工事で、長い文字に固めてある(「製品_工事番号」を1マスずつ読むと遅いため)
 *
 * 合言葉は使わない(2026-12-23 ユーザー指示)。URLを知っていれば読み書きできる。
 * 図面のリンクには社内サーバーのフォルダ名が入る(ユーザーに伝えて了承済み。社内ネットワークの外からは開けない)
 *
 * 最初に1回 setup を実行する。
 * デプロイ: ウェブアプリ ／ 次のユーザーとして実行=自分 ／ アクセスできるユーザー=全員
 */
const CODE_VERSION = '2026-12-23j';
const HEAD = {
  '取り込み': ['工事番号', '工事名', '出荷リスト', '取込日時', '版', '出荷リストの更新日時', 'リンクの印'],
  '塗装記録': ['記録日時', '工事番号', 'キー', '値', '担当者', '送信番号', 'Excel保存日時'],
  'Excel保存依頼': ['依頼日時', '工事番号', '担当者', '状態', '結果', '依頼番号'],
  '表示用': ['工事番号', '版', 'データ'],
};
const PRODUCT = ['キー', '節', 'ブロック', '建方日', '部位', '加工先', '図番', '製品マーク', 'サイズ', '長さ', '本数', '重量', '塗装', '形状', '加工日', '出荷リストの塗装'];
const DETAIL = 15;        // 製品ごとに後ろへ付く、一覧の14列と図面のリンク。未塗装の製品だけに付く
const CHUNK = 45000;      // 1マスに入る文字は50,000まで
const VALUE = /^(\d{4}\/\d{2}\/\d{2}|×|未)$/;

function setup() {
  Object.keys(HEAD).forEach(function (name) { make_(name, HEAD[name]); });
}
// 無いシートだけ作る。図番や製品マークが日付や数字に変わらないように、全部の列を文字にしておく
function make_(name, head) {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let sh = ss.getSheetByName(name);
  if (sh) return sh;
  sh = ss.insertSheet(name);
  sh.getRange(1, 1, sh.getMaxRows(), head.length).setNumberFormat('@');
  sh.getRange(1, 1, 1, head.length).setValues([head]).setFontWeight('bold').setBackground('#d9e1f2');
  sh.setFrozenRows(1);
  return sh;
}

function doGet() {
  return answer_(function () { return {}; });
}

function doPost(e) {
  return answer_(function () {
    const body = JSON.parse(e.postData.contents);
    if (body.action === 'list') return list_(body.roster);
    if (body.action === 'excelJobs') return { jobs: rows_('Excel保存依頼').filter(function (r) { return r[3] === '依頼中'; }).map(function (r) { return { koji: r[1], id: r[5] }; }) };
    if (body.action === 'state') return state_(String(body.koji), String(body.version || ''));
    const lock = LockService.getScriptLock();
    lock.waitLock(30000);
    try {
      if (body.action === 'record') return record_(String(body.koji), body.events);
      if (body.action === 'people') return people_(body);
      if (body.action === 'opened') return opened_(String(body.koji));
      if (body.action === 'import') return import_(body);
      if (body.action === 'excel') return excel_(body);
      if (body.action === 'excelDone') return excelDone_(body);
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

// 「情報」シートを1回だけ読み、見出しの名前で列を探す
function info_() {
  const rows = sheet_('情報').getDataRange().getDisplayValues();
  const col = function (name) {
    const i = rows[0].map(function (h) { return h.trim(); }).indexOf(name);
    if (i < 0) throw new Error('「情報」シートに見出し「' + name + '」がありません');
    return rows.slice(1).map(function (r) { return r[i].trim(); });
  };
  const names = col('工事名');
  const only = function (list) { return list.filter(function (n, i, all) { return n && all.indexOf(n) === i; }); };
  const people = only(col('塗装担当者'));
  // 列がまだ無いときは誰も頼めない(null)。アプリは動かし、頼んだときに理由を返す
  const maybe = function (name) { return rows[0].some(function (h) { return h.trim() === name; }) ? only(col(name)) : null; };
  const offices = maybe('事務所担当者');
  const koji = [];
  col('工事番号').forEach(function (no, i) { if (no) koji.push({ no: no, name: names[i] }); });
  return { koji: koji, people: people, offices: offices, roster: { people: maybe('工場名簿') || [], offices: maybe('事務名簿') || [] } };
}
// 担当者の編集。見出しで探した2列の、2行目から下だけを書き換える(ほかの列には触らない)。
// base は編集を始めたときの一覧。その後にシートやほかの端末で変わっていたら、上書きせずに断る
function people_(body) {
  const now = info_(), clean = function (list, label, old, roster) {
    if (!Array.isArray(list)) throw new Error('担当者の形が正しくありません');
    const names = list.map(function (n) { return String(n).trim(); }).filter(function (n, i, all) { return n && all.indexOf(n) === i; });
    if (!names.length) throw new Error(label + 'は1人以上入れてください');
    names.forEach(function (n) { if (old.indexOf(n) < 0 && roster.indexOf(n) < 0) throw new Error('名簿に無い名前です: ' + n); });
    return names;
  };
  if (!now.offices) throw new Error('「情報」シートに見出し「事務所担当者」がありません');
  const people = clean(body.people, '塗装担当者', now.people, now.roster.people), offices = clean(body.offices, '事務所担当者', now.offices, now.roster.offices), base = body.base || {};
  if (JSON.stringify([base.people, base.offices]) !== JSON.stringify([now.people, now.offices])) throw new Error('ほかの人が先に担当者を変えています。「やめる」を押して、もう一度開いてください');
  const sh = sheet_('情報'), head = sh.getRange(1, 1, 1, sh.getLastColumn()).getDisplayValues()[0].map(function (h) { return h.trim(); }), before = sh.getLastRow() - 1;
  [['塗装担当者', people, now.people], ['事務所担当者', offices, now.offices]].forEach(function (x) {
    if (JSON.stringify(x[1]) === JSON.stringify(x[2])) return;
    const rows = x[1].map(function (n) { return [n]; });
    while (rows.length < before) rows.push(['']);
    if (sh.getMaxRows() < rows.length + 1) sh.insertRowsAfter(sh.getMaxRows(), rows.length + 1 - sh.getMaxRows());
    sh.getRange(2, head.indexOf(x[0]) + 1, rows.length, 1).setValues(rows);
  });
  return { people: people, offices: offices };
}
function imported_() {
  const map = {};
  rows_('取り込み').forEach(function (r) { if (r[0]) map[r[0]] = { no: r[0], name: r[1], file: r[2], imported: r[3], version: r[4], updated: r[5] || '', links: r[6] || '' }; });
  return map;
}
// roster=true は担当者の編集を開いたとき。名簿はそのときだけ返す
function list_(roster) {
  const info = info_(), done = imported_();
  const koji = Object.keys(done).sort().reverse().map(function (no) {
    return { no: no, name: nameOf_(info, no) || done[no].name, ready: true, file: done[no].file, updated: done[no].updated, links: done[no].links };
  });
  // known は「情報」シートにある工事番号。社内PCが、取り込む工事を決めるのに使う
  return { roster: roster ? info.roster : undefined, koji: koji, people: info.people, offices: info.offices || [], known: info.koji.map(function (k) { return k.no; }) };
}
function nameOf_(info, no) {
  const hit = info.koji.filter(function (k) { return k.no === no; })[0];
  return hit ? hit.name : '';
}
// あとから増やした右端の列に、見出しが無ければ入れる
function lastHead_(name) {
  const head = HEAD[name], cell = sheet_(name).getRange(1, head.length);
  if (!cell.getDisplayValues()[0][0]) cell.setValues([[head[head.length - 1]]]).setFontWeight('bold').setBackground('#d9e1f2');
}

// 製品は、画面が持っている版と違うときだけ返す。記録は、製品ごとに今の状態だけを返す
function state_(koji, version) {
  const info = imported_()[koji], names = info_();
  if (!info) throw new Error('取り込まれていない工事です: ' + koji);
  const marks = {};
  rows_('塗装記録').forEach(function (r) { if (r[1] === koji) marks[r[2]] = [r[3], r[4], r[0], r[6] || '', r[5]]; });
  const jobs = rows_('Excel保存依頼').filter(function (r) { return r[1] === koji; }), job = jobs[jobs.length - 1];
  const result = { koji: info, marks: marks, people: names.people, offices: names.offices || [], excel: job ? { at: job[0], who: job[2], state: job[3], result: job[4] } : null };
  if (version !== info.version) {
    result.products = packed_(koji, info.version) || rows_('製品_' + koji);
  }
  return result;
}

// 「表示用」に固めてある製品。版が合わないとき(まだ無い・書きかけ)は null
function packed_(koji, version) {
  const sh = SpreadsheetApp.getActiveSpreadsheet().getSheetByName('表示用');
  if (!sh || sh.getLastRow() < 2) return null;
  const keys = sh.getRange(2, 1, sh.getLastRow() - 1, 2).getDisplayValues();
  const at = keys.findIndex(function (r) { return r[0] === koji && r[1] === version; });
  if (at < 0) return null;
  try { return JSON.parse(sh.getRange(at + 2, 3, 1, sh.getLastColumn() - 2).getValues()[0].map(function (s) { return String(s).slice(1); }).join('')); }
  catch (err) { return null; }
}
// 頭に「_」を付けて、数字や式に読み替えられないようにする
function pack_(koji, version, products) {
  const sh = make_('表示用', HEAD['表示用']), text = JSON.stringify(products), row = [koji, version];
  for (let i = 0; i < text.length; i += CHUNK) row.push('_' + text.slice(i, i + CHUNK));
  const at = rows1_(sh).indexOf(koji), line = at < 0 ? sh.getLastRow() + 1 : at + 2;
  if (sh.getMaxRows() < line) sh.insertRowsAfter(sh.getMaxRows(), 10);
  if (sh.getMaxColumns() < row.length) sh.insertColumnsAfter(sh.getMaxColumns(), row.length - sh.getMaxColumns());
  while (row.length < sh.getMaxColumns()) row.push('');
  sh.getRange(line, 1, 1, row.length).setNumberFormat('@').setWrapStrategy(SpreadsheetApp.WrapStrategy.CLIP).setValues([row]);
}
function rows1_(sh) {
  return sh.getLastRow() < 2 ? [] : sh.getRange(2, 1, sh.getLastRow() - 1, 1).getDisplayValues().map(function (r) { return r[0]; });
}

// events=[{id, key, value, name, base}]。base は、その人の画面に出ていた記録(無ければ空)。
// 先にほかの人が記録していたら、上書きせずに conflicts で返す。
// 通信が切れて同じものが2回届いても、送信番号で見分けて1回だけ残す
function record_(koji, events) {
  if (!Array.isArray(events) || !events.length) throw new Error('記録するものがありません');
  events.forEach(function (ev) {
    if (!ev || !ev.id || !ev.key || !VALUE.test(ev.value) || !String(ev.name || '').trim()) throw new Error('記録の形が正しくありません');
  });
  if (!imported_()[koji]) throw new Error('取り込まれていない工事です: ' + koji);
  const seen = {}, now = {}, rows = [], conflicts = [];
  rows_('塗装記録').forEach(function (r) { seen[r[5]] = true; if (r[1] === koji) now[r[2]] = [r[3], r[4]]; });
  const at = time_();
  events.forEach(function (ev) {
    if (seen[ev.id]) return;
    const name = String(ev.name).trim(), last = now[ev.key];
    if (last && last[0] !== String(ev.base || '') && last[1] !== name) { conflicts.push({ key: ev.key, value: last[0], name: last[1] }); return; }
    seen[ev.id] = true;
    now[ev.key] = [ev.value, name];
    rows.push([at, koji, String(ev.key), ev.value, name, String(ev.id), '']);
  });
  append_(sheet_('塗装記録'), rows);
  return { added: rows.length, conflicts: conflicts };
}

// 利用記録。シート名には、開いた出荷リストの名前を入れる
function opened_(koji) {
  const k = imported_()[koji];
  if (!k) throw new Error('取り込まれていない工事です: ' + koji);
  const value = { '日時': time_(), '工場': '鳥取', '工事名': k.no + ' ' + k.name, 'シート名': k.file };
  const sh = sheet_('記録'), head = sh.getRange(1, 1, 1, sh.getLastColumn()).getDisplayValues()[0];
  sh.appendRow(head.map(function (h) { return value[h.trim()] || ''; }));
  return {};
}
function time_() { return Utilities.formatDate(new Date(), 'Asia/Tokyo', 'yyyy/MM/dd HH:mm:ss'); }

// Excel保存の依頼を残す。社内PCの write.py が excelJobs で受け取り、終わったら excelDone で結果を返す
function excel_(body) {
  if (!body.id) throw new Error('依頼番号がありません');
  const offices = info_().offices;
  if (!offices) throw new Error('「情報」シートに見出し「事務所担当者」がありません');
  if (offices.indexOf(String(body.name || '')) < 0) throw new Error('Excel保存は、事務所の担当者だけができます');
  if (!rows_('Excel保存依頼').some(function (r) { return r[5] === body.id; })) {
    append_(sheet_('Excel保存依頼'), [[time_(), String(body.koji), String(body.name || ''), '依頼中', '', String(body.id)]]);
  }
  return {};
}
function excelDone_(body) {
  const sh = sheet_('Excel保存依頼');
  rows_('Excel保存依頼').forEach(function (r, i) {
    if (body.ids.indexOf(r[5]) >= 0) sh.getRange(i + 2, 4, 1, 2).setValues([[body.ok ? '保存済' : '失敗', String(body.message || '').slice(0, 1000)]]);
  });
  if (body.ok && Array.isArray(body.records)) stampExcel_(body.records);
  return {};
}
// Excelに書いた記録(送信番号)に、Excel保存日時を入れる
function stampExcel_(ids) {
  const sh = sheet_('塗装記録'), col = HEAD['塗装記録'].length, rows = rows_('塗装記録'), hit = {}, at = time_();
  lastHead_('塗装記録');
  if (!rows.length) return;
  ids.forEach(function (id) { hit[id] = true; });
  sh.getRange(2, col, rows.length, 1).setNumberFormat('@').setValues(rows.map(function (r) { return [r[col - 1] || (hit[r[5]] ? at : '')]; }));
}

// 出荷リストの取り込み。その工事の製品シートだけを入れ替え、塗装記録には触らない
function import_(body) {
  const koji = String(body.koji || ''), width = PRODUCT.length, rows = body.products;
  if (!/^\d{2}-\d{2,3}[A-Z]?$/.test(koji)) throw new Error('工事番号が正しくありません: ' + koji);
  if (!Array.isArray(rows) || !rows.length) throw new Error('製品がありません');
  if (rows.some(function (p) { return !Array.isArray(p) || (p.length !== width && p.length !== width + DETAIL); })) throw new Error('製品の列の数が合いません');
  const sh = make_('製品_' + koji, PRODUCT), before = sh.getLastRow() - 1;
  if (sh.getMaxRows() < rows.length + 1) sh.insertRowsAfter(sh.getMaxRows(), rows.length + 1 - sh.getMaxRows());
  sh.getRange(2, 1, rows.length, width).setNumberFormat('@').setValues(rows.map(function (p) { return p.slice(0, width).map(String); }));
  if (before > rows.length) sh.getRange(rows.length + 2, 1, before - rows.length, width).clearContent();

  const version = Utilities.getUuid();
  pack_(koji, version, rows);
  lastHead_('取り込み');
  const row = [koji, nameOf_(info_(), koji) || String(body.name || ''), String(body.file || ''), time_(), version, String(body.updated || ''), String(body.links || '')];
  const list = sheet_('取り込み'), at = rows_('取り込み').findIndex(function (r) { return r[0] === koji; });
  if (at < 0) append_(list, [row]);
  else list.getRange(at + 2, 1, 1, row.length).setNumberFormat('@').setValues([row]);
  return { count: rows.length };
}

function append_(sh, rows) {
  if (!rows.length) return;
  const start = sh.getLastRow() + 1, need = start + rows.length - 1;
  if (sh.getMaxRows() < need) sh.insertRowsAfter(sh.getMaxRows(), need - sh.getMaxRows());
  sh.getRange(start, 1, rows.length, rows[0].length).setNumberFormat('@').setValues(rows);
}
