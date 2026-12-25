/**
 * 鳥取塗装管理のGAS。管理用スプレッドシートの Apps Script に貼り付けて使う。
 *
 * 「情報」シート(ユーザーが管理。書くのは、アプリの「担当者を編集する」で直した「塗装担当者」「事務所担当者」の列だけ)
 *   見出し「工事番号」「工事名」「塗装担当者」「事務所担当者」の列を、見出しの名前で探す
 *   「Excel保存」を頼めるのは「事務所担当者」にある名前だけ(2026-12-23 ユーザー指示)
 *   見出し「工場名簿」「事務名簿」は、担当者に足せる人の一覧。塗装担当者は工場名簿、事務所担当者は事務名簿から選ぶ
 *   「図面リンクの登録ファイル」(値は右隣)は、図面のリンクを使えるようにする登録ファイルの場所。画面の「図面を開く準備」が使う。無ければボタンは出ない
 *   「製品名撮影」が使う「Geminiモデル名」(値は右隣)と、見出し「APIキー」の表(左隣が名前)。キーは画面へ返さない
 * 「記録」シート(ユーザーが作成。アプリの利用記録)
 *   工事を開くたびに1行足す(2行目がいちばん新しい)。見出し「日時」「工場」「工事名」「シート名」の列を、見出しの名前で探す
 * setup が作るシート(ほかのシートには触らない)
 *   取り込み       取り込んだ工事と、元にした出荷リストの名前・更新日時。アプリで選べるのは、ここにある工事だけ
 *   塗装記録       塗装の記録。足すだけで、書き換えも削除もしない(2行目がいちばん新しい。同じ製品は、記録日時の新しい行が今の状態)
 *                  値: 2026/12/23=塗装した日 ／ 未=未塗装に戻した
 *                  Excel保存日時: 出荷リストに書けた時刻。入った製品は、アプリの一覧から消える
 *   Excel保存依頼  「Excel保存」の依頼。社内PCが受け取り、出荷リストに書いて結果を返す
 *   製品_工事番号  出荷リストの製品。取り込みのたびに作り、中身を入れ替える
 *   図面           iPad・携帯で見る図面の一覧。図面そのもの(圧縮した .tdf)は、このスプレッドシートと同じ場所に作るフォルダ「図面（iPad表示用）」に置く。
 *                  社内PCが送り、塗装が終わってExcel保存も済んだ図面は消す。シートの行を消すと、要るものは社内PCが送り直す
 *   表示用         アプリへ返す製品のデータ。1行=1工事で、長い文字に固めてある(「製品_工事番号」を1マスずつ読むと遅いため)
 *
 * 合言葉は使わない(2026-12-23 ユーザー指示)。URLを知っていれば読み書きできる。
 * 図面のリンクには社内サーバーのフォルダ名が入る(ユーザーに伝えて了承済み。社内ネットワークの外からは開けない)
 *
 * 最初に1回 setup を実行する。2026-12-24f から図面をドライブに置くので、貼り替えた後にもう1回 setup を実行して、ドライブの使用を許可する。
 * デプロイ: ウェブアプリ ／ 次のユーザーとして実行=自分 ／ アクセスできるユーザー=全員
 */
const CODE_VERSION = '2026-12-25a';
const HEAD = {
  '取り込み': ['工事番号', '工事名', '出荷リスト', '取込日時', '版', '出荷リストの更新日時', 'リンクの印'],
  '塗装記録': ['記録日時', '工事番号', 'キー', '値', '担当者', '送信番号', 'Excel保存日時'],
  'Excel保存依頼': ['依頼日時', '工事番号', '担当者', '状態', '結果', '依頼番号'],
  '表示用': ['工事番号', '版', 'データ'],
  '図面': ['リンク', '工事番号', '図面の更新日時', 'ファイルID', '送信日時'],
};
const PRODUCT = ['キー', '節', 'ブロック', '建方日', '部位', '加工先', '図番', '製品マーク', 'サイズ', '長さ', '本数', '重量', '塗装', '形状', '加工日', '出荷リストの塗装'];
const DETAIL = 15;        // 製品ごとに後ろへ付く、一覧の14列と図面のリンク。未塗装の製品だけに付く
const CHUNK = 45000;      // 1マスに入る文字は50,000まで
const VALUE = /^(\d{4}\/\d{2}\/\d{2}|×|未)$/;

function setup() {
  Object.keys(HEAD).forEach(function (name) { make_(name, HEAD[name]); });
  drawingFolder_();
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
    if (body.action === 'ocr') return ocr_(body);          // 中で短いロックを取るので、下のロックの外で動かす
    if (body.action === 'state') return state_(String(body.koji), String(body.version || ''));
    if (body.action === 'chart') return chart_();
    if (body.action === 'drawing') return drawing_(String(body.link));
    if (body.action === 'drawings') return drawings_(body);
    if (body.action === 'drawingsPut') return drawingsPut_(body);      // ファイルを作る間は時間がかかるので、中で短いロックを取る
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
  try { result = Object.assign({ status: 'success', codeVersion: CODE_VERSION, now: time_() /* 端末の日付がずれていても、正しい塗装日にするため */ }, run()); }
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
  return { regFile: beside_(rows, '図面リンクの登録ファイル').replace(/^"|"$/g, ''), koji: koji, people: people, offices: offices, roster: { people: maybe('工場名簿') || [], offices: maybe('事務名簿') || [] } };
}
// 「情報」シートのどこかにある項目名の、右隣の値。無ければ空
function beside_(rows, name) {
  for (let r = 0; r < rows.length; r++) {
    const c = rows[r].findIndex(function (x) { return x.trim() === name; });
    if (c >= 0) return String(rows[r][c + 1] || '').trim();
  }
  return '';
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
    return { no: no, name: nameOf_(info, no) || done[no].name, ready: true /* 前の版の画面が見る */, file: done[no].file, updated: done[no].updated, links: done[no].links };
  });
  // known は「情報」シートにある工事番号。社内PCが、取り込む工事を決めるのに使う
  return { regFile: info.regFile, roster: roster ? info.roster : undefined, koji: koji, people: info.people, offices: info.offices || [], known: info.koji.map(function (k) { return k.no; }) };
}
function nameOf_(info, no) {
  const hit = info.koji.filter(function (k) { return k.no === no; })[0];
  return hit ? hit.name : '';
}
// 製品は、画面が持っている版と違うときだけ返す。記録は、製品ごとに今の状態だけを返す
function state_(koji, version) {
  const info = imported_()[koji], names = info_();
  if (!info) throw new Error('取り込まれていない工事です: ' + koji);
  const marks = {};
  latest_(rows_('塗装記録'), koji, function (key, r) { marks[key] = [r[3], r[4], r[0], r[6] || '', r[5]]; });
  const jobs = rows_('Excel保存依頼').filter(function (r) { return r[1] === koji; }), job = jobs[jobs.length - 1];
  const result = { koji: info, marks: marks, people: names.people, offices: names.offices || [], excel: job ? { at: job[0], who: job[2], state: job[3], result: job[4] } : null };
  info.drawings = drawingRows_().some(function (r) { return r[1] === koji; });       // iPadで図面を見られる工事か
  if (version !== info.version) {
    result.products = packed_(koji, info.version) || rows_('製品_' + koji);
  }
  return result;
}

// ===== 塗装工程進捗グラフ・工程表: 全部の工事の塗装した本数を、塗装日・工事・部位ごとに集計する =====
const CALENDAR_URL = 'https://masamiz-production-management.vercel.app/api/data';       // 会社カレンダーは、生産管理ダッシュボードと同じものを使う
function chart_() {
  const now = new Date(), from = Utilities.formatDate(new Date(now.getFullYear() - 1, now.getMonth() - 1, 21), 'Asia/Tokyo', 'yyyy/MM/dd');
  const done = imported_(), info = info_(), log = rows_('塗装記録'), koji = [], days = [];
  Object.keys(done).sort().forEach(function (no) {
    const marks = {};
    latest_(log, no, function (key, r) { marks[key] = r[3]; });
    const sum = dayTotals_(packed_(no, done[no].version) || rows_('製品_' + no), marks, from);
    koji.push({ no: no, name: nameOf_(info, no) || done[no].name, undated: sum.undated });
    sum.days.forEach(function (d) { days.push([d[0], no, d[1], d[2]]); });
  });
  return { koji: koji, days: days, calendar: calendar_() };
}
// 1工事分を [塗装日, 部位, 本数] にまとめる。アプリの記録があればそれ、無ければ出荷リストの塗装の列を使う。
// 部位は 柱・大梁・他(ユーザー指示。小梁なども「他」)。「部品」は数えない(生産管理ダッシュボードと同じ)
function dayTotals_(products, marks, from) {
  const map = {}; let undated = 0;
  products.forEach(function (p) {
    const s = p[0] in marks ? marks[p[0]] : p[15], part = ['柱', '大梁'].indexOf(p[4]) < 0 ? '他' : p[4];
    if (p[4] === '部品') return;
    if (s === '済') undated++;
    if (!/^\d{4}\/\d\d\/\d\d$/.test(s) || s < from) return;
    const k = s + '|' + part, m = map[k] = map[k] || [s, part, 0];
    m[2] += Number(p[10]) || 1;
  });
  return { undated: undated, days: Object.keys(map).sort().map(function (k) { return map[k]; }) };
}
// 会社カレンダー {日付: true=出勤 / false=休日}。6時間覚えておく。読めないときは空(グラフは出す)
function calendar_() {
  const cache = CacheService.getScriptCache(), hit = cache.get('calendar');
  if (hit) return JSON.parse(hit);
  try {
    const src = JSON.parse(UrlFetchApp.fetch(CALENDAR_URL).getContentText()).data.calendar, cal = {};
    Object.keys(src).forEach(function (d) { cal[d.replace(/-/g, '/')] = src[d]; });
    cache.put('calendar', JSON.stringify(cal), 21600);
    return cal;
  } catch (err) { return {}; }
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
  const log = rows_('塗装記録');
  log.forEach(function (r) { seen[r[5]] = true; });
  latest_(log, koji, function (key, r) { now[key] = [r[3], r[4]]; });
  const at = time_();
  events.forEach(function (ev) {
    if (seen[ev.id]) return;
    const name = String(ev.name).trim(), last = now[ev.key];
    if (last && last[0] !== String(ev.base || '') && last[1] !== name) { conflicts.push({ key: ev.key, value: last[0], name: last[1] }); return; }
    seen[ev.id] = true;
    now[ev.key] = [ev.value, name];
    rows.push([at, koji, String(ev.key), ev.value, name, String(ev.id), '']);
  });
  addTop_(sheet_('塗装記録'), rows.reverse(), 1, true);
  return { added: rows.length, conflicts: conflicts };
}

// 利用記録。シート名には、開いた出荷リストの名前を入れる
function opened_(koji) {
  const k = imported_()[koji];
  if (!k) throw new Error('取り込まれていない工事です: ' + koji);
  const value = { '日時': time_(), '工場': '鳥取', '工事名': k.no + ' ' + k.name, 'シート名': k.file };
  const sh = sheet_('記録'), head = sh.getRange(1, 1, 1, sh.getLastColumn()).getDisplayValues()[0];
  addTop_(sh, [head.map(function (h) { return value[h.trim()] || ''; })], head.map(function (h) { return h.trim(); }).indexOf('日時') + 1);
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
  const row = [koji, nameOf_(info_(), koji) || String(body.name || ''), String(body.file || ''), time_(), version, String(body.updated || ''), String(body.links || '')];
  const list = sheet_('取り込み'), at = rows_('取り込み').findIndex(function (r) { return r[0] === koji; });
  if (at < 0) append_(list, [row]);
  else list.getRange(at + 2, 1, 1, row.length).setNumberFormat('@').setValues([row]);
  return { count: rows.length };
}

// 製品ごとに、記録日時のいちばん新しい行を渡す。同じ日時なら上の行(2行目がいちばん新しいため)
function latest_(rows, koji, give) {
  const at = {};
  for (let i = rows.length - 1; i >= 0; i--) {
    const r = rows[i];
    if (r[1] === koji && !(at[r[2]] > r[0])) { at[r[2]] = r[0]; give(r[2], r); }
  }
}
// 見出しのすぐ下(2行目から)に足す。前の版で下へ足した行が残っていたら、先に新しい順へ並べ直す。col は日時の列
function addTop_(sh, rows, col, asText) {
  if (!rows.length) return;
  const n = sh.getLastRow() - 1, width = rows[0].length;
  if (n > 1 && col) {
    const t = sh.getRange(2, col, n, 1).getValues();
    if (t[0][0] < t[n - 1][0]) sh.getRange(2, 1, n, sh.getLastColumn()).sort({ column: col, ascending: false });
  }
  sh.insertRowsAfter(1, rows.length);
  const to = sh.getRange(2, 1, rows.length, width);
  // 見出しの書式(太字・色)が付かないように、下の行の書式を写す
  if (sh.getMaxRows() > rows.length + 1) sh.getRange(rows.length + 2, 1, 1, width).copyTo(to, { formatOnly: true });
  if (asText) to.setNumberFormat('@');
  to.setValues(rows);
}
function append_(sh, rows) {
  if (!rows.length) return;
  const start = sh.getLastRow() + 1, need = start + rows.length - 1;
  if (sh.getMaxRows() < need) sh.insertRowsAfter(sh.getMaxRows(), need - sh.getMaxRows());
  sh.getRange(start, 1, rows.length, rows[0].length).setNumberFormat('@').setValues(rows);
}

// ===== 図面: iPad・携帯で見る図面(.tdf)。社内PCの drawings.py が送る =====
function drawingRows_() {
  const sh = SpreadsheetApp.getActiveSpreadsheet().getSheetByName('図面');
  return sh ? sh.getDataRange().getDisplayValues().slice(1).filter(function (r) { return r[0]; }) : [];
}
function drawingFolder_() {
  const props = PropertiesService.getScriptProperties(), id = props.getProperty('drawingFolder');
  if (id) { try { const f = DriveApp.getFolderById(id); if (!f.isTrashed()) return f; } catch (err) { /* 消されていたら作り直す */ } }
  const parents = DriveApp.getFileById(SpreadsheetApp.getActiveSpreadsheet().getId()).getParents();
  const folder = (parents.hasNext() ? parents.next() : DriveApp.getRootFolder()).createFolder('図面（iPad表示用）');
  props.setProperty('drawingFolder', folder.getId());
  return folder;
}
// 要る図面(塗装が残っている製品のもの)と、今ある図面。アプリの一覧(app.js の listed)と同じ決まりで、
// 未塗装の製品と、塗装済でもExcel保存がまだの製品を「残っている」とみる
function drawings_(body) {
  const done = imported_(), log = rows_('塗装記録'), want = {}, skipKoji = body.skipKoji || [], skipPlants = body.skipPlants || [];
  Object.keys(done).forEach(function (koji) {
    if (skipKoji.indexOf(koji) >= 0) return;
    const products = packed_(koji, done[koji].version), marks = {};
    if (!products) throw new Error('出荷リストを取り込んでいる途中です: ' + koji);       // 要らない図面と見間違えて消さない
    latest_(log, koji, function (key, r) { marks[key] = r; });
    products.forEach(function (p) {
      const link = p.length > PRODUCT.length ? p[p.length - 1] : '', m = marks[p[0]];
      if (!link || skipPlants.indexOf(p[5]) >= 0) return;
      if (m ? m[3] === '未' || (m[3] !== '×' && !m[6]) : !p[15]) want[link] = koji;
    });
  });
  return { want: Object.keys(want).map(function (l) { return { link: l, koji: want[l] }; }), have: drawingRows_().map(function (r) { return { link: r[0], stamp: r[2] }; }) };
}
// files=[{link, koji, stamp, data(gzipしたものをbase64で)}] を置いて差し替え、drop の図面を消す(ドライブのゴミ箱へ)。done=true は、社内PCが全部を確かめ終わったとき
function drawingsPut_(body) {
  const files = body.files || [], gone = {}, old = [], known = imported_();
  files.forEach(function (f) {
    if (!/^jissun:\/\/.+\.tdf$/i.test(f.link) || !known[f.koji] || !f.data) throw new Error('図面の形が正しくありません');
  });
  const folder = files.length ? drawingFolder_() : null, made = files.map(function (f) {
    const name = drawingName_(f.link);
    return [f.link, f.koji, f.stamp, folder.createFile(Utilities.newBlob(Utilities.base64Decode(f.data), 'application/x-gzip', f.koji + '_' + name + '.gz')).getId(), time_()];
  });
  files.forEach(function (f) { gone[f.link] = true; });
  (body.drop || []).forEach(function (l) { gone[l] = true; });
  const lock = LockService.getScriptLock();
  try {
    lock.waitLock(30000);
    if (Object.keys(gone).length) {
      const sh = make_('図面', HEAD['図面']), before = drawingRows_();
      const rows = before.filter(function (r) { if (gone[r[0]]) old.push(r[3]); return !gone[r[0]]; }).concat(made);
      if (sh.getLastRow() > 1) sh.getRange(2, 1, sh.getLastRow() - 1, HEAD['図面'].length).clearContent();
      append_(sh, rows);
    }
    if (body.done) PropertiesService.getScriptProperties().setProperty('drawingsChecked', time_());
    SpreadsheetApp.flush();
  } catch (err) {
    made.forEach(function (r) { trash_(r[3]); });
    throw err;
  } finally { lock.releaseLock(); }
  old.forEach(trash_);
  return {};
}
function trash_(id) { try { DriveApp.getFileById(id).setTrashed(true); } catch (err) { /* もう無い */ } }
function drawingName_(link) { return decodeURIComponent(link).split('\\').pop(); }
// 1枚の図面。圧縮を戻して返す(古いiPadでも開けるように)
function drawing_(link) {
  const row = drawingRows_().filter(function (r) { return r[0] === link; })[0];
  if (!row) throw new Error('この図面は、まだ届いていません。\n社内のパソコンが10分ごとに送っています');
  const zip = DriveApp.getFileById(row[3]).getBlob().setContentType('application/x-gzip');
  return { name: drawingName_(link), stamp: row[2], checked: PropertiesService.getScriptProperties().getProperty('drawingsChecked') || '', data: Utilities.base64Encode(Utilities.ungzip(zip).getBytes()) };
}

// ===== 製品名撮影: 写真の文字を Gemini で読む(キーの使い方は shipping-list-link と同じ) =====
// 1キー1日400回まで。今日の回数がいちばん少ないキーを使い、上限に当たったら次のキーに替える。
// 回数はスクリプトプロパティに {キーのSHA-256の先頭: 回数} で残す(キーの値は置かない)
const OCR_LIMIT = 400;
const OCR_USE = 'ocrkeys_';
const OCR_SCHEMA = { type: 'OBJECT', properties: { names: { type: 'ARRAY', items: { type: 'STRING' } }, others: { type: 'ARRAY', items: { type: 'STRING' } } }, required: ['names', 'others'] };

// 写真から製品名と、それ以外の文字を分けて返す。どの製品かは画面が出荷リストと照合して決める
function ocr_(body) {
  const koji = String(body.koji || '');
  if (!imported_()[koji]) throw new Error('取り込まれていない工事です: ' + koji);
  if (!body.image || String(body.image).length > 6000000) throw new Error('写真が無いか、大きすぎます');
  const ex = ocrExamples_(koji);
  const prompt = '写真は、鉄骨の製品(柱・梁など)に付いた文字(手書き・印字・ラベル・刻印)です。写っている文字を読み、製品名とそれ以外に分けてください。\n'
    + '- names: 製品名。この工事の製品名の例: ' + ex.marks.join(' 、 ') + '\n'
    + '- others: 製品名以外の文字。ブロック(例: ' + ex.blocks.join(' 、 ') + ')、出荷日などの日付、長さ・重量などの数値、サイズ(例 H-400x200)、出荷区分・車両(例 1号車、10t)、図番、工事名、会社名など。\n'
    + '文字は見えるとおりに返し、例に合わせて書き換えたり、見えない文字を補ったりしない。1つの製品名は分けずに1つの文字列にする。カッコや「付」などの続きの文字も含める。'
    + '文字が横向きや逆さのときは、正しい向きで読む。読めないときは空の配列にする。';
  const data = gemini_(ocrSettings_(), [{ text: prompt }, { inline_data: { mime_type: 'image/jpeg', data: String(body.image) } }], OCR_SCHEMA);
  const list = function (a) { return (Array.isArray(a) ? a : []).map(function (s) { return String(s).trim().slice(0, 100); }).filter(String).slice(0, 50); };
  return { names: list(data.names), others: list(data.others) };
}
// 製品名の書き方は工事で違うので、その工事の製品名とブロックを、全体から等間隔に抜き出して例にする
function ocrExamples_(koji) {
  const cache = CacheService.getScriptCache(), name = 'ocr_ex_' + koji, hit = cache.get(name);
  if (hit) return JSON.parse(hit);
  const sh = sheet_('製品_' + koji), n = sh.getLastRow() - 1;
  const pick = function (head, count) {
    const all = sh.getRange(2, PRODUCT.indexOf(head) + 1, n, 1).getDisplayValues().map(function (r) { return r[0]; }).filter(function (v, i, a) { return v && (!i || a[i - 1] !== v); });
    const out = [];
    for (let i = 0; i < count && all.length; i++) { const v = all[Math.floor(i * all.length / count)]; if (out.indexOf(v) < 0) out.push(v); }
    return out;
  };
  const ex = { marks: pick('製品マーク', 24), blocks: pick('ブロック', 6) };
  cache.put(name, JSON.stringify(ex), 3600);
  return ex;
}
// 「情報」シートのどこにあっても、項目名で探す。キーを変えたら最大60秒で反映される
function ocrSettings_() {
  const cache = CacheService.getScriptCache(), hit = cache.get('ocr_settings');
  if (hit) return JSON.parse(hit);
  const v = sheet_('情報').getDataRange().getDisplayValues(), keys = [];
  const model = beside_(v, 'Geminiモデル名'), one = beside_(v, 'APIKEY'), isHead = function (x) { return x.trim() === 'APIキー'; }, at = v.findIndex(function (r) { return r.some(isHead); });
  if (at >= 0) for (let r = at + 1, c = v[at].findIndex(isHead); r < v.length && v[r][c].trim(); r++) keys.push(v[r][c].trim());
  if (!keys.length && one) keys.push(one);       // 表が無いときは「APIKEY」の1つを使う
  if (!model) throw new Error('「情報」シートの「Geminiモデル名」が空です');
  if (!keys.length) throw new Error('「情報」シートに「APIキー」がありません');
  const st = { model: model, keys: keys };
  cache.put('ocr_settings', JSON.stringify(st), 60);
  return st;
}
function keyId_(key) {
  return Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, key, Utilities.Charset.UTF_8)
    .slice(0, 8).map(function (b) { return ('0' + (b & 255).toString(16)).slice(-2); }).join('');
}
// 今日の回数の表をロックの中で読み書きする。前の日の表は、その日の最初の1回で消す
function keyUse_(fn) {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(20000)) throw new Error('出荷リストの取り込みなどと重なっています。1分ほど待って、もう一度撮影してください');
  try {
    const props = PropertiesService.getScriptProperties(), name = OCR_USE + time_().slice(0, 10).replace(/[/]/g, ''), old = props.getProperty(name);
    const use = old ? JSON.parse(old) : {}, result = fn(use);
    props.setProperty(name, JSON.stringify(use));
    if (!old) Object.keys(props.getProperties()).forEach(function (p) { if (p.indexOf(OCR_USE) === 0 && p !== name) props.deleteProperty(p); });
    return result;
  } finally { lock.releaseLock(); }
}
function gemini_(st, parts, schema) {
  const skip = {}; let busy = false, down = '';
  for (let n = 0; n < st.keys.length * 2; n++) {
    const cur = keyUse_(function (use) {
      let best = null;
      st.keys.forEach(function (k) { const id = keyId_(k), c = use[id] || 0; if (!skip[id] && c < OCR_LIMIT && (!best || c < best.c)) best = { key: k, id: id, c: c }; });
      if (best) use[best.id] = best.c + 1;
      return best;
    });
    if (!cur) break;
    const res = UrlFetchApp.fetch('https://generativelanguage.googleapis.com/v1beta/models/' + encodeURIComponent(st.model) + ':generateContent', {
      method: 'post', contentType: 'application/json', headers: { 'x-goog-api-key': cur.key }, muteHttpExceptions: true,
      payload: JSON.stringify({ contents: [{ parts: parts }], generationConfig: { temperature: 0, responseMimeType: 'application/json', responseSchema: schema } }),
    });
    const code = res.getResponseCode(), text = res.getContentText();
    if (code === 429) {
      if (/PerDay/i.test(text)) keyUse_(function (use) { use[cur.id] = OCR_LIMIT; });       // 1日の上限: このキーは今日は使わない
      else { skip[cur.id] = true; busy = true; }                                          // 1分あたりの上限: この回だけ次のキーで
      continue;
    }
    if (code >= 500 && !down) {         // Gemini側の一時的なエラー: 1回だけ、別のキー(1つしか無ければ同じキー)でやり直す
      down = '写真を読み取るサービスが混み合っています(' + code + ')。少し待って、もう一度撮影してください';
      if (st.keys.length > 1) skip[cur.id] = true;
      continue;
    }
    if (code >= 500) throw new Error(down);
    if (code !== 200) throw new Error('写真の読み取りでエラーになりました(' + code + '): ' + text.slice(0, 200).split(cur.key).join('***'));
    const c = (JSON.parse(text).candidates || [])[0], part = c && c.content && c.content.parts && c.content.parts[0];
    if (!part || !part.text) throw new Error('写真の読み取り結果が空でした。もう一度撮影してください');
    return JSON.parse(part.text);
  }
  throw new Error(down || (busy ? '読み取りが混み合っています。1分ほど待って、もう一度撮影してください' : '写真の読み取りは、今日の上限に達しました。明日の0時に戻ります'));
}
// エディタで1回実行すると、外部通信の許可を求められ、キーとモデル名が使えるかを「実行ログ」に出す(キーの値は出さない)
function checkOcr() {
  const st = ocrSettings_();
  const a = gemini_(st, [{ text: 'names に "OK" を1つ、others に空の配列を返してください。' }], OCR_SCHEMA);
  Logger.log('モデル: ' + st.model + ' ／ キー: ' + st.keys.length + '個 ／ 返事: ' + JSON.stringify(a));
}
