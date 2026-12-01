/* 車番連絡FAX取込の純粋ロジック(画面・テスト共通。DOM・通信は使わない)
 * - 表記ゆれの正規化(車番・電話・会社名・氏名・日付・時刻)
 * - Gemini読み取り結果の整形(sanitizeOcr)
 * - 車両・運転手情報(シート「車両運転手情報」)との照合(evaluateBatch)と、確認結果の反映(resolveRow)。照合は、車番ごと・運転手ごとに1件の一覧(GASが作る)を前提にする
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.TruckLogic = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  // ---------- 正規化 ----------
  function nfkc(s) { return String(s == null ? '' : s).normalize('NFKC'); }
  function compact(s) { return nfkc(s).replace(/[\s　]+/g, ''); }
  function clean(s) { return nfkc(s).replace(/[\s　]+/g, ' ').trim(); }
  /** 記録用: 空白の整理だけ(㈱などFAXの表記は変えない。照合は別に正規化する)。 */
  /** 車種: 空白を除き、大文字の「T」は小文字の「t」にそろえて記録する(例: 10T平→10t平、4 T平→4t平)。 */
  function fmtType(s) { return nfkc(s).replace(/[\s\u3000]+/g, '').replace(/(\d)T/g, '$1t'); } // 全角の「Ｔ」「４」なども半角にそろう
  function tidy(s) { return String(s == null ? '' : s).replace(/[\s\u3000]+/g, ' ').trim(); }

  /** 運送業者: かっこ書きは取り除いて記録する(例: トランスポート千税(チカラ)→トランスポート千税)。(株)(有)(合)(同)などの会社の種類は残す。 */
  function fmtCarrier(s) {
    return tidy(String(s == null ? '' : s).replace(/[(（]([^()（）]*)[)）]/g, function (m, inner) { return /^[\s　]*(株|有|合|同|社|資|名|財|学|医)[\s　]*$/.test(inner) ? m : ''; })).replace(/\s{2,}/g, ' ');
  }

  function plateKey(s) { return compact(s).replace(/[-‐-―−ー・.]/g, '').toLowerCase(); }
  function fmtPlate(s) { return compact(s); }
  var SMALL_KANA = { 'ァ': 'ア', 'ィ': 'イ', 'ゥ': 'ウ', 'ェ': 'エ', 'ォ': 'オ', 'ッ': 'ツ', 'ャ': 'ヤ', 'ュ': 'ユ', 'ョ': 'ヨ', 'ヮ': 'ワ', 'ヵ': 'カ', 'ヶ': 'ケ' };
  function companyKey(s) { // 小さいカナは大きいカナとみなす(FAXの読み取りで「ロジスティクス」が「ロジステイクス」になることがある)
    return compact(s).replace(/\(株\)|\(有\)|\(合\)|\(同\)|株式会社|有限会社|合同会社/g, '').replace(/[()・]/g, '').replace(/[ァィゥェォッャュョヮヵヶ]/g, function (c) { return SMALL_KANA[c]; }).toLowerCase();
  }
  /** 運送業者の書き方を、車両・運転手情報に登録済みの書き方にそろえる(会社の種類・小さいカナ・空白の違いだけのとき)。当てはまらなければそのまま */
  function canonCarrier(name, pairs) {
    var k = companyKey(name); if (!k) return name;
    for (var i = 0; i < (pairs || []).length; i++) { var c = pairs[i].運送業者; if (c && companyKey(c) === k) return c; }
    return name;
  }
  function nameKey(s) { return compact(s); }
  /** 手配業者の比較: 「大上」と「(有)大上運送 明石事業所」のように、一方が他方に含まれていれば同じ会社とみなす。 */
  function sameCo(a, b) {
    var x = companyKey(a), y = companyKey(b);
    if (!x || !y) return false;
    return x === y || x.indexOf(y) >= 0 || y.indexOf(x) >= 0;
  }
  /** FAXの送り主を、手配業者の候補(情報シートの一覧。例: ナミツー・大上)の名前にそろえる。当てはまらなければそのまま。 */
  function canonSender(name, list) {
    var k = companyKey(name), hit = '';
    (list || []).forEach(function (c) { var ck = companyKey(c); if (!hit && ck && k.indexOf(ck) >= 0) hit = tidy(c); });
    return hit || tidy(name);
  }
  function typeKey(s) { return compact(s).toLowerCase(); }
  function phoneDigits(s) { return nfkc(s).replace(/\D/g, ''); }
  function fmtPhone(s) {
    var d = phoneDigits(s);
    if (d.length === 11) return d.replace(/(\d{3})(\d{4})(\d{4})/, '$1-$2-$3');
    if (d.length === 10) return /^0[36]/.test(d) ? d.replace(/(\d{2})(\d{4})(\d{4})/, '$1-$2-$3') : d.replace(/(\d{3})(\d{3})(\d{4})/, '$1-$2-$3');
    return clean(s);
  }
  function isMobile(d) { return /^0[789]0\d{8}$/.test(d); }

  function pad2(n) { return (n < 10 ? '0' : '') + n; }
  /** 'yyyy/MM/dd' に整える。年が無いときは refYear を使う。読めなければ ''。 */
  function normDate(s, refYear) {
    var t = nfkc(s).trim();
    var y, m, d, a;
    if ((a = /^(\d{4})[\/\-.年](\d{1,2})[\/\-.月](\d{1,2})/.exec(t))) { y = +a[1]; m = +a[2]; d = +a[3]; }
    else if ((a = /^(\d{1,2})[\/月](\d{1,2})/.exec(t))) { y = refYear; m = +a[1]; d = +a[2]; }
    else return '';
    var dt = new Date(y, m - 1, d);
    if (dt.getFullYear() !== y || dt.getMonth() !== m - 1 || dt.getDate() !== d) return '';
    return y + '/' + pad2(m) + '/' + pad2(d);
  }
  function normTime(s) {
    var t = nfkc(s).replace(/[着頃]/g, '').trim();
    var a = /(\d{1,2})\s*[:時]\s*(\d{1,2})?/.exec(t);
    if (!a) return t;
    return (+a[1]) + ':' + pad2(a[2] ? +a[2] : 0);
  }

  /** 工事一覧(情報シートG:H。[{工事番号, 工事名}])から工事番号で現場名を引く。無ければ ''。 */
  function projectName(projects, no) {
    var k = compact(no).toUpperCase();
    if (!k) return '';
    for (var i = 0; i < (projects || []).length; i++) if (compact(projects[i].工事番号).toUpperCase() === k) return projects[i].工事名;
    return '';
  }

  /** 過去の取込([{行先, 工事番号, 現場名}]。古い順)から、行先ごとに直近の工事番号を覚える。 */
  function buildDestMap(past) {
    var m = {};
    (past || []).forEach(function (p) {
      var k = compact(p.行先);
      if (k && compact(p.工事番号)) m[k] = { 工事番号: p.工事番号, 現場名: p.現場名 };
    });
    return m;
  }
  function suggestProject(map, dest) { return (map || {})[compact(dest)] || null; }

  function isTrue(v) { return v === true || /^(true|はい|yes|1)$/i.test(String(v == null ? '' : v).trim()); }
  /** FAXの区分: 新規 / 変更(再・訂正) / 追加(増車) / 取消。判断できなければ新規。 */
  function normKind(s) {
    var t = compact(s);
    if (/取消|取り消し|キャンセル/.test(t)) return '取消';
    if (/追加|増車/.test(t)) return '追加';
    if (/変更|訂正|再/.test(t)) return '変更';
    return '新規';
  }

  // ---------- Gemini読み取り結果の整形 ----------
  var ROW_FIELDS = ['工事番号', '現場名', '業者', '積日', '卸日', '行先', '着時間', '運送業者', '車種', '車番', '氏名', '携帯番号', '備考'];

  /** Geminiの返し方の揺れを吸収する: オブジェクト1つのほか、リストで包んで返す・ページごとに複数のオブジェクトで返す場合は、
   *  1つにまとめる(送り主・日付・区分・メモは最初に書かれたもの、明細は全部つなぐ)。 */
  function unwrapRaw(raw) {
    if (!Array.isArray(raw)) return raw || {};
    var out = { 明細: [] };
    raw.forEach(function (o) {
      if (!o || typeof o !== 'object') return;
      ['業者', 'FAX日付', '区分', 'メモ'].forEach(function (k) { if (!out[k] && o[k]) out[k] = o[k]; });
      if (Array.isArray(o['明細'])) out['明細'] = out['明細'].concat(o['明細']);
      else if (o['車番'] || o['氏名'] || o['携帯番号']) out['明細'].push(o); // 行だけが並んで返った場合
    });
    return out;
  }

  /** 備考から、特記事項ではない部分を除く(2026-10-23、ユーザー指示): 「入場予定時間:夢前工場」のように、入場予定時間の欄の下にある積地(時刻を含まない)と、「積地:…」。
   *  「入場予定時間:8:00」のように時刻を含むものは残す。 */
  function cleanNote(t) {
    return String(t || '').split(/\s*\/\s*/).filter(function (seg) { return seg && !/^(入場予定時間|積地)\s*[:：]\s*[^0-9０-９]*$/.test(seg.trim()) && !/^現着時間/.test(seg.trim()); }).join(' / ');
  }
  /** 備考の「現着時間(荷卸し時間):6:30待機」から時刻を取り出す(着時間が空のときに使う)。無ければ '' */
  function arrivalFromNote(t) {
    var m = /現着時間[^:：]*[:：]\s*([0-9０-９]{1,2}\s*[:：時]\s*[0-9０-９]{0,2})/.exec(nfkc(t));
    return m ? normTime(m[1]) : '';
  }
  /** raw: Geminiが返したJSON(オブジェクト)。{業者, FAX日付, 明細:[{積日,卸日,行先,着時間,運送業者,車種,車番,氏名,携帯番号}]} */
  function sanitizeOcr(raw, opts) {
    var today = (opts && opts.today) || new Date();
    var warnings = [];
    raw = unwrapRaw(raw);
    var senders = (opts && opts.senders) || [];
    var sender = canonSender(raw['業者'], senders);
    var kind = normKind(raw['区分']);
    var memo = tidy(raw['メモ']);
    var fax = normDate(raw['FAX日付'], today.getFullYear());
    var refYear = fax ? +fax.slice(0, 4) : today.getFullYear();
    if (!fax) warnings.push('FAXの日付を読み取れなかったため、今年を基準にしています。');
    if (!sender) warnings.push('FAXの送り主(手配業者)を読み取れませんでした。');
    else if (senders.length && senders.indexOf(sender) < 0) warnings.push('手配業者「' + sender + '」は、候補(' + senders.join('・') + ')に当てはまりません。必要なら表で直すか、情報シートの候補に追加してください。');
    var rows = [];
    (Array.isArray(raw['明細']) ? raw['明細'] : []).forEach(function (r) {
      r = r || {};
      var o = {
        工事番号: '',
        現場名: '',
        業者: sender,
        積日: normDate(r['積日'], refYear),
        卸日: normDate(r['卸日'], refYear),
        行先: tidy(r['行先']),
        着時間: normTime(r['着時間']),
        運送業者: fmtCarrier(r['運送業者']),
        車種: fmtType(r['車種']),
        車番: fmtPlate(r['車番']),
        氏名: nameKey(r['氏名']),
        携帯番号: fmtPhone(r['携帯番号']),
        備考: [cleanNote(tidy(r['備考'])), memo].filter(Boolean).join(' / '), // FAXの備考欄・特記などの文字と、FAXの連絡文(メモ)。現着時間・積地は入れない
        struck: isTrue(r['取消線'])
      };
      if (!o.着時間) o.着時間 = arrivalFromNote(r['備考']); // 着時間が空で、備考に「現着時間:6:30待機」があれば、着時間に入れる
      if (!o.車番 && !o.氏名 && !o.携帯番号 && !o.運送業者) return; // 空欄行
      // 年またぎ(12月積み・1月卸し)
      if (o.積日 && o.卸日 && o.卸日 < o.積日) {
        var sm = +o.積日.slice(5, 7), dm = +o.卸日.slice(5, 7);
        if (sm >= 11 && dm <= 2) o.卸日 = normDate((+o.卸日.slice(0, 4) + 1) + o.卸日.slice(4), refYear);
      }
      rows.push(o);
    });
    if (!rows.length) warnings.push('明細(車両の行)を読み取れませんでした。');
    var rot = Math.round(Number(raw['回転']) / 90) * 90; rot = ((rot % 360) + 360) % 360; // 原本を正しい向きにする回転(時計回り。0・90・180・270)。GASが古いときは0
    return { sender: sender, faxDate: fax, kind: kind, memo: memo, rows: rows, warnings: warnings, rotate: rot || 0 };
  }

  // ---------- 車両情報・運転手情報との照合 ----------
  function push(map, k, v) { (map[k] = map[k] || []).push(v); }

  function indexMasters(vehicles, drivers) {
    var idx = { vByPlate: {}, dByPhone: {}, dByName: {} };
    vehicles.forEach(function (v) { var k = plateKey(v.車番); if (k) push(idx.vByPlate, k, v); });
    drivers.forEach(function (d) { addDriverIdx(idx, d); });
    return idx;
  }
  function addDriverIdx(idx, d) {
    var p = phoneDigits(d.携帯番号); if (p) push(idx.dByPhone, p, d);
    push(idx.dByName, nameKey(d.氏名), d);
  }

  function vehicleData(row) { return { 手配業者: row.業者, 運送業者: row.運送業者, 車種: row.車種, 車番: fmtPlate(row.車番) }; }
  function driverData(row) { return { 運送業者: row.運送業者, 氏名: nameKey(row.氏名), 携帯番号: fmtPhone(row.携帯番号) }; }
  function importKey(row) { return row.積日 + '|' + plateKey(row.車番); }
  /** 2つの文字の、食い違う部分だけ(前後の同じ部分を除く)。例: 近畿ロジスティクス / 近畿ロジステイクス → {a:'ィ', b:'イ'} */
  function diffPart(a, b) {
    a = nfkc(a); b = nfkc(b);
    var i = 0; while (i < a.length && i < b.length && a[i] === b[i]) i++;
    var j = 0; while (j < a.length - i && j < b.length - i && a[a.length - 1 - j] === b[b.length - 1 - j]) j++;
    return { a: a.slice(i, a.length - j), b: b.slice(i, b.length - j), pre: a.slice(Math.max(0, i - 2), i), suf: a.slice(a.length - j, a.length - j + 2) };
  }
  function who(d) { return '「' + d.運送業者 + ' ' + d.氏名 + '(' + d.携帯番号 + ')」'; }

  var OPT = {
    register: { value: 'register', label: '{M}に新規登録する' },
    skipReg: { value: 'skip', label: '登録しない' },
    update: { value: 'update', label: '{M}を今回の値に更新する' },
    adopt: { value: 'adopt', label: '今回の取込を{M}の値に直す' },
    keep: { value: 'keep', label: '今回だけこの値で記録({M}は変えない)' },
    ok: { value: 'ok', label: '確認した(このまま記録する)' },
    recordAgain: { value: 'record', label: '重複を承知で記録する' },
    skipRow: { value: 'skip', label: 'この行は記録しない' },
    newPerson: { value: 'new', label: '別人として新規登録する' }
  };

  /** 1行を照合して指摘(findings)を返す。idx は書き換える(同じFAX内の新規登録を後続行から見えるようにする)。 */
  function checkRow(row, idx, importKeys, seen) {
    var f = [];
    function add(id, level, title, detail, options, def) { // 選択肢の文言の {M} は「車両・運転手情報」にする
      f.push({ id: id, level: level, title: title, detail: detail || '', diffs: [], options: (options || []).map(function (o) { return { value: o.value, label: o.label.replace('{M}', '車両・運転手情報') }; }), defaultValue: def == null ? null : def });
    }

    var plate = plateKey(row.車番), name = nameKey(row.氏名), phone = phoneDigits(row.携帯番号);

    if (!plate) add('missing-plate', 'error', '車番が空です', '車番を入力してください。');
    if (!row.積日 || !row.卸日) add('bad-date', 'error', '積日・卸日が読み取れていません', 'yyyy/mm/dd の形で入力してください。');
    if (!row.工事番号) add('missing-project', 'warn', '工事番号が未選択です', '表の「工事番号」で、行先「' + row.行先 + '」に対応する工事を選んでください。選んだ工事は、記録後、次回から同じ行先の初期値になります。', [{ value: 'ok', label: '工事番号なしで記録する' }]);
    if (!row.運送業者) add('missing-carrier', 'warn', '運送業者が空です', '', [OPT.ok]);
    if (!name) add('missing-name', 'warn', '氏名が空です', '', [OPT.ok]);
    if (!phone) add('missing-phone', 'warn', '携帯番号が空です', '', [OPT.ok]);
    else if (!isMobile(phone)) add('phone-format', 'warn', '携帯番号の形式が違います', '「' + row.携帯番号 + '」は携帯の番号(070/080/090 + 8桁)ではありません。読み間違いの可能性があります。', [OPT.ok]);

    // 車両
    var plateKnown = !!(plate && (idx.vByPlate[plate] || []).length); // この行の照合より前から、車番が車両・運転手情報にあったか
    if (plate) {
      var vs = idx.vByPlate[plate] || [];
      if (!vs.length) {
        add('vehicle-new', 'info', 'この車番は車両・運転手情報に未登録です', row.車番 + '(' + row.運送業者 + ')', [OPT.register, OPT.skipReg], 'register');
        push(idx.vByPlate, plate, vehicleData(row));
      } else {
        var m = vs[0], diffs = [];
        // 手配業者だけが違う(同じ車を、別の手配業者(大上/ナミツー)も手配した)ときは、食い違いとして確認しない。GAS が、その組み合わせの備考に「大上/ナミツー」を書く
        var senderDiff = row.業者 && !sameCo(row.業者, m.手配業者) ? '手配業者: 登録済み「' + m.手配業者 + '」/ 今回「' + row.業者 + '」' : '';
        var dl = []; // 食い違う部分だけを並べて見せる(「ティ」か「テイ」か)
        if (row.運送業者 && !sameCo(row.運送業者, m.運送業者)) { diffs.push('運送業者: 登録済み「' + m.運送業者 + '」/ 今回「' + row.運送業者 + '」'); dl.push({ label: '運送業者', a: m.運送業者, b: row.運送業者 }); }
        // 車種が違うだけのときは、確認しない(別の車種の車として、記録のあと GAS が車両・運転手情報に別の行で追加する)
        if (diffs.length) {
          if (senderDiff) diffs.unshift(senderDiff); // 他の項目も違うときは、手配業者の違いも並べて見せる
          var vf = { id: 'vehicle-diff', masterRow: m._row, masterData: m };
          add('vehicle-diff', 'warn', '登録済みの車の情報と食い違っています(車番 ' + row.車番 + ')', diffs.join('\n'), [OPT.update, OPT.adopt, OPT.keep]);
          f[f.length - 1].masterRow = vf.masterRow; f[f.length - 1].masterData = m; f[f.length - 1].diffs = dl;
        }
      }
    }

    // 運転手
    if (name && row.運送業者) {
      var list = (idx.dByName[name] || []).filter(function (d) { return sameCo(d.運送業者, row.運送業者); }); // 運送業者の書き方が違っても同じ運転手(2度目の運行で追記しない)
      if (list.length) {
        var d0 = list[0];
        if (list.length > 1) add('master-dup-driver', 'warn', '車両・運転手情報に、同じ氏名・運送業者の運転手が' + list.length + '人います', '「車両・運転手情報」の表で確認してください。', [OPT.ok]);
        // 既に登録された運転手が別の車種の車に乗る場合は、車と運転手の組み合わせの追加として、記録のあとに自動で入る(車両運転手情報の1行=車と運転手の1組)
        if (phone && phoneDigits(d0.携帯番号) !== phone) {
          add('phone-diff', 'warn', '携帯番号が登録済みの運転手と違います(' + row.氏名 + ')', '登録済み: ' + d0.携帯番号 + ' / 今回: ' + row.携帯番号, [OPT.update, OPT.adopt, OPT.keep]);
          f[f.length - 1].masterRow = d0._row; f[f.length - 1].masterData = d0; f[f.length - 1].diffs = [{ label: '携帯番号', a: d0.携帯番号, b: row.携帯番号 }];
        }
        var others = phone ? (idx.dByPhone[phone] || []).filter(function (x) { return x !== d0 && !(nameKey(x.氏名) === name && sameCo(x.運送業者, row.運送業者)); }) : [];
        if (others.length) add('phone-shared', 'warn', 'この携帯番号は別の人にも登録されています', '登録済み: ' + who(others[0]), [OPT.ok]);
      } else {
        var byPhone = phone ? (idx.dByPhone[phone] || []) : [];
        if (byPhone.length) {
          var o0 = byPhone[0];
          add('phone-owner-diff', 'warn', 'この携帯番号は、登録済みでは別の氏名(または運送業者)です', '登録済み: ' + who(o0) + '\n今回: 「' + row.運送業者 + ' ' + row.氏名 + '」\n氏名の変更・読み間違い・運送業者の変更の可能性があります。', [OPT.update, OPT.adopt, OPT.newPerson, OPT.keep]);
          f[f.length - 1].masterRow = o0._row; f[f.length - 1].masterData = o0;
          f[f.length - 1].diffs = [nameKey(o0.氏名) !== name ? { label: '氏名', a: o0.氏名, b: row.氏名 } : null, !sameCo(o0.運送業者, row.運送業者) ? { label: '運送業者', a: o0.運送業者, b: row.運送業者 } : null].filter(Boolean);
        } else {
          var sameName = idx.dByName[name] || [];
          if (sameName.length) {
            add('name-other-carrier', 'warn', '同じ氏名が別の運送業者で登録されています', '登録済み: ' + who(sameName[0]) + '\n今回: 「' + row.運送業者 + ' ' + row.氏名 + '」', [OPT.newPerson, OPT.keep]);
          } else if (phone) {
            // 同じ車に別の運転手が乗ることがあるので、車が登録済みでも、新しい運転手は確認なしで自動登録する(車両運転手情報に、車と運転手の1組として追加)
            if (plateKnown) add('driver-new', 'info', 'この車の、新しい運転手を登録します', row.運送業者 + ' ' + row.氏名 + '(' + row.携帯番号 + ')', [OPT.register, OPT.skipReg], 'register');
            else add('driver-new', 'info', 'この運転手は車両・運転手情報に未登録です', row.運送業者 + ' ' + row.氏名 + '(' + row.携帯番号 + ')', [OPT.register, OPT.skipReg], 'register');
            addDriverIdx(idx, driverData(row));
          }
        }
      }
    }

    // 重複取込
    var ik = row.積日 && plate ? importKey(row) : '';
    if (ik) {
      if (importKeys[ik]) add('dup-import', 'warn', '同じ積日・車番が取込一覧に既にあります', row.積日 + ' ' + row.車番, [OPT.recordAgain, OPT.skipRow]);
      else if (seen[ik]) add('dup-import', 'warn', '同じFAX内(または同時に取り込んだ分)に、同じ積日・車番があります', row.積日 + ' ' + row.車番, [OPT.recordAgain, OPT.skipRow]);
      seen[ik] = true;
    }
    return f;
  }

  /** rows を順に照合。ctx: {vehicles, drivers, importKeys(配列)}。各行の指摘の配列を返す。 */
  function evaluateBatch(rows, ctx, preSeen) {
    var idx = indexMasters(ctx.vehicles || [], ctx.drivers || []);
    var keys = {}; (ctx.importKeys || []).forEach(function (k) { keys[k] = true; });
    var seen = preSeen || {};
    return rows.map(function (r) { return checkRow(r, idx, keys, seen); });
  }

  /** 確認結果(decisions: {指摘id: 選択値})を行に反映する。 */
  function resolveRow(row, findings, decisions) {
    var out = Object.assign({}, row);
    out.車番 = fmtPlate(out.車番); out.氏名 = nameKey(out.氏名); out.携帯番号 = fmtPhone(out.携帯番号); out.車種 = fmtType(out.車種);
    var ops = [], skip = false, blockers = [], noPair = false; // noPair: 「登録しない」「今回だけこの値」を選んだ行は、車両運転手情報に、車と運転手の組み合わせを追加しない
    findings.forEach(function (f) {
      var d = decisions && decisions[f.id] != null ? decisions[f.id] : f.defaultValue;
      if (f.level === 'error') { blockers.push(f.id); return; }
      if (d == null) { blockers.push(f.id); return; }
      var md = f.masterData;
      switch (f.id) {
        case 'vehicle-new': if (d === 'register') ops.push({ kind: 'vehicle', mode: 'add', data: vehicleData(out) }); else if (d === 'skip') noPair = true; break;
        case 'vehicle-diff':
          if (d === 'update') ops.push({ kind: 'vehicle', mode: 'update', row: f.masterRow, before: pick(md, ['手配業者', '運送業者', '車種', '車番']), data: { 手配業者: out.業者 || md.手配業者, 運送業者: out.運送業者 || md.運送業者, 車番: out.車番 } }); // 車種は渡さない(同じ車番に車種の違う行があるため、各行の車種は変えない)
          else if (d === 'adopt') { out.業者 = md.手配業者; out.運送業者 = md.運送業者; out.車種 = md.車種; }
          break;
        case 'phone-diff':
          if (d === 'update') ops.push({ kind: 'driver', mode: 'update', row: f.masterRow, before: pick(md, ['運送業者', '氏名', '携帯番号']), data: { 運送業者: md.運送業者, 氏名: md.氏名, 携帯番号: out.携帯番号 } });
          else if (d === 'adopt') out.携帯番号 = md.携帯番号;
          else if (d === 'keep') noPair = true;
          break;
        case 'phone-owner-diff':
          if (d === 'update') ops.push({ kind: 'driver', mode: 'update', row: f.masterRow, before: pick(md, ['運送業者', '氏名', '携帯番号']), data: driverData(out) });
          else if (d === 'adopt') { out.氏名 = md.氏名; out.運送業者 = md.運送業者; }
          else if (d === 'new') ops.push({ kind: 'driver', mode: 'add', data: driverData(out) });
          else if (d === 'keep') noPair = true;
          break;
        case 'name-other-carrier': if (d === 'new') ops.push({ kind: 'driver', mode: 'add', data: driverData(out) }); else if (d === 'keep') noPair = true; break;
        case 'driver-new': if (d === 'register') ops.push({ kind: 'driver', mode: 'add', data: driverData(out) }); else if (d === 'skip') noPair = true; break;
        case 'dup-import': if (d === 'skip') skip = true; break;
        default: break;
      }
    });
    out.車種 = fmtType(out.車種); // 登録済みの値に合わせた場合も、tにそろえて記録する
    out.noPair = noPair;
    return { row: out, skip: skip, ops: ops, blockers: blockers };
  }
  function pick(o, keys) { var r = {}; keys.forEach(function (k) { r[k] = o[k] == null ? '' : o[k]; }); return r; }

  /** 複数行の ops を統合する(同じ新規登録は1つに、同じ行の更新は最後の値を採用)。 */
  function mergeOps(opsList) {
    var adds = {}, ups = {}, result = [];
    opsList.forEach(function (ops) {
      ops.forEach(function (op) {
        if (op.mode === 'add') {
          var k = op.kind + '|' + (op.kind === 'vehicle' ? plateKey(op.data.車番) : companyKey(op.data.運送業者) + '|' + nameKey(op.data.氏名) + '|' + phoneDigits(op.data.携帯番号));
          if (adds[k]) return; adds[k] = true; result.push(op);
        } else {
          var u = op.kind + '|' + op.row;
          if (ups[u]) { ups[u].data = Object.assign({}, ups[u].data, op.data); return; }
          ups[u] = op; result.push(op);
        }
      });
    });
    return result;
  }

  // ---------- 変更・追加・取消(一度受領した連絡の続報) ----------
  var CHECK_FIELDS = ['手配業者', '積日', '卸日', '行先', '着時間', '運送業者', '車種', '車番', '氏名', '携帯番号', '工事番号', '現場名', '追加変更'];
  var INACTIVE = ['変更前', '中止']; // 取込一覧の「追加変更」がこの値の行は、車両台数に数えない(行は残す)
  function isActiveRec(r) { return INACTIVE.indexOf(String(r && r.追加変更 != null ? r.追加変更 : '').trim()) < 0; }
  var INHERIT = ['積日', '卸日', '行先', '着時間', '車種'];

  function effectiveKind(res) {
    return res.kind === '新規' && res.rows.some(function (r) { return r.struck; }) ? '変更' : res.kind;
  }
  function isChange(res) { return effectiveKind(res) !== '新規'; }
  /** 「新規」と読めたFAXが、実は変更の再送かを、取込一覧の記録から判断する(2026-10-23、ユーザー指示)。
   *  「再」の印・取消線が無くても、次のどちらかなら「変更」として扱う(画面で選び直せる):
   *  ①一部の行が、取込一覧の記録(中止・変更前を除く)と全く同じ(全部の行が同じなら、取込自体をやめる=alreadyImported)
   *  ②備考・特記・連絡文に「変更」「訂正」「差替」があり、取込一覧に同じ手配業者・同じ積日の記録がある
   *  返り値: { kind, reason }(reason は画面に出す説明。変えないときは '') */
  function guessKind(res, records) {
    var k = effectiveKind(res);
    if (k === '変更') return changeOrNew(res, records);
    if (k !== '新規' || !records || !records.length) return { kind: k, reason: '' };
    var rows = res.rows || [], active = records.filter(isActiveRec);
    var same = rows.filter(function (r) { return active.some(function (rec) { return sameAsRecord(r, rec); }); }).length;
    if (same > 0 && same < rows.length) return { kind: '変更', reason: '取込一覧に同じ内容の行(' + same + '行)があるため、変更のFAXとして扱います。' };
    var cue = rows.some(function (r) { return /変更|訂正|差し?替/.test(r.備考 || ''); });
    var sameDay = rows.some(function (r) { return r.積日 && active.some(function (rec) { return dateKey(rec.積日) === dateKey(r.積日) && sameCo(rec.手配業者, r.業者); }); });
    if (cue && sameDay) return { kind: '変更', reason: '「変更」などの記載があり、同じ手配業者・積日の記録が取込一覧にあるため、変更のFAXとして扱います。' };
    return { kind: k, reason: '' };
  }

  /** 「新規」と判定したFAXで、取込一覧に「手配業者・積日・卸日」がすべて同じ記録(中止・変更前を除く)があれば、その記録を返す(2026-12-01、ユーザー指示)。
   *  運送業者ごと差し替える変更と、単純な台数の追加の両方があるため、自動では決めず、変更か新規(台数の追加)かを画面で選ばせる。
   *  積日・卸日のどちらかが違えば(またはFAXの行の積日・卸日が空欄なら)対象外=今まで通り。 */
  function sameTripRecords(res, records) {
    var rows = (res && res.rows) || [], out = [];
    (records || []).forEach(function (rec) {
      if (!isActiveRec(rec) || out.indexOf(rec) >= 0) return;
      var hit = rows.some(function (r) {
        var dk = dateKey(r.積日), dd = dateKey(r.卸日);
        return dk && dd && sameCo(rec.手配業者, r.業者) && dateKey(rec.積日) === dk && dateKey(rec.卸日) === dd;
      });
      if (hit) out.push(rec);
    });
    return out;
  }

  function recFields(rec) { var o = {}; CHECK_FIELDS.forEach(function (f) { o[f] = rec[f] == null ? '' : String(rec[f]); }); return o; }
  function recToRow(rec) {
    return { 工事番号: rec.工事番号 || '', 現場名: rec.現場名 || '', 業者: rec.手配業者 || '', 積日: rec.積日 || '', 卸日: rec.卸日 || '', 行先: rec.行先 || '', 着時間: rec.着時間 || '',
      運送業者: rec.運送業者 || '', 車種: rec.車種 || '', 車番: rec.車番 || '', 氏名: rec.氏名 || '', 携帯番号: rec.携帯番号 || '', 備考: rec.備考 || '' };
  }
  function copyRow(r) { var o = {}; ROW_FIELDS.forEach(function (f) { o[f] = r[f] || ''; }); return o; }
  function inheritFrom(row, src) { if (!src) return; INHERIT.forEach(function (f) { if (!row[f] && src[f]) row[f] = src[f]; }); }

  /** 2つの値が「違う」か(表記ゆれは同じとみなす)。 */
  function fieldDiffers(f, a, b) {
    a = a == null ? '' : a; b = b == null ? '' : b;
    switch (f) {
      case '業者': case '手配業者': case '運送業者': return !sameCo(a, b);
      case '車番': return plateKey(a) !== plateKey(b);
      case '氏名': return nameKey(a) !== nameKey(b);
      case '携帯番号': return phoneDigits(a) !== phoneDigits(b);
      case '車種': case '行先': return typeKey(a) !== typeKey(b);
      default: return clean(a) !== clean(b);
    }
  }
  function destMatch(a, b) { var x = compact(a), y = compact(b); if (!x || !y) return true; return x === y || x.indexOf(y) >= 0 || y.indexOf(x) >= 0; }

  /** 取込一覧の記録(records)から、「元の記録」の候補を点数順に返す。
   *  点数: 取消線の車番と同じ=6、行先が同じ(両方に記入あり)=4、今回の車番と同じ=3、運転手が同じ=2、積日が同じ=1。
   *  変更のFAXでは、車や運転手が入れ替わっても行先(どの便か)は変わらないことが多いため、行先を重く見る。 */
  function candidatesFor(row, struck, records) {
    var sp = struck ? plateKey(struck.車番) : '', np = plateKey(row.車番), nm = nameKey(row.氏名), out = [];
    (records || []).forEach(function (r) {
      if (!isActiveRec(r) || !sameCo(r.手配業者, row.業者)) return; // 変更前・中止にした行は、元の記録の候補にしない
      var rp = plateKey(r.車番);
      var plateOld = !!sp && rp === sp, plateNew = !!np && rp === np, nameSame = !!nm && nameKey(r.氏名) === nm;
      var dk = dateKey(row.積日), rk = dateKey(r.積日), dd = dateKey(row.卸日), rd = dateKey(r.卸日);
      var daySame = !dk || rk === dk, destSame = !!compact(row.行先) && !!compact(r.行先) && destMatch(r.行先, row.行先);
      var strong = daySame && destMatch(r.行先, row.行先);
      // 積日・卸日が両方書かれていて違うときは、別の便の可能性が高いので大きく減点(同じ運転手が連続で運ぶことがある。2026-10-23、ユーザー指示)
      var score = (plateOld ? 6 : 0) + (destSame ? 4 : 0) + (plateNew ? 3 : 0) + (nameSame && daySame ? 2 : 0) + (dk && rk === dk ? 1 : 0)
        - (dk && rk && rk !== dk ? 4 : 0) - (dd && rd && rd !== dd ? 2 : 0);
      if (plateOld || plateNew || strong || (nameSame && daySame)) out.push({ rec: r, score: score });
    });
    out.sort(function (a, b) { return b.score - a.score; });
    return out;
  }
  /** 迷わない場合だけ既定で選ぶ(車番が一致し、1番手が1つに決まるとき)。 */
  function defaultPick(c) {
    if (!c.length || c[0].score < 3) return null;
    return (c.length === 1 || c[1].score < c[0].score) ? 0 : null;
  }
  /** FAXの複数の行と元の記録を1対1で組み合わせる(点数の合計が最大になる組み合わせ)。
   *  cands[i]=行iの候補。返り値: 行ごとの候補の番号(null=選ばない)。点数3未満(積日・運転手だけの一致)は選ばない。 */
  function assignPicks(cands) {
    var MAXC = 4, best = { sum: -1, picks: null }, used = {}, cur = [];
    var lists = cands.map(function (c) { return c.slice(0, MAXC).map(function (x, i) { return { i: i, score: x.score, key: x.rec._row }; }).filter(function (x) { return x.score >= 3; }); });
    if (lists.length > 7) return cands.map(function (c) { return defaultPick(c); }); // 行が多いときは、行ごとに選ぶ(組み合わせが多すぎるため)
    (function dfs(k, sum) {
      if (k === lists.length) { if (sum > best.sum) best = { sum: sum, picks: cur.slice() }; return; }
      lists[k].forEach(function (x) {
        if (used[x.key]) return;
        used[x.key] = true; cur.push(x.i); dfs(k + 1, sum + x.score); cur.pop(); used[x.key] = false;
      });
      cur.push(null); dfs(k + 1, sum); cur.pop();
    })(0, 0);
    return best.picks;
  }
  /** FAXの行が、取込一覧の記録と、書かれている項目すべて一致するか(空欄の項目は比べない)。 */
  function sameAsRecord(r, rec) {
    var pairs = [
      [r.業者, rec.手配業者, companyKey], [r.積日, rec.積日, dateKey], [r.卸日, rec.卸日, dateKey], [r.行先, rec.行先, nameKey], [r.着時間, rec.着時間, normTime],
      [r.運送業者, rec.運送業者, companyKey], [r.車種, rec.車種, typeKey], [r.車番, rec.車番, plateKey], [r.氏名, rec.氏名, nameKey], [r.携帯番号, rec.携帯番号, phoneDigits]
    ];
    return pairs.every(function (p) { return !String(p[0] == null ? '' : p[0]).trim() || p[2](p[0]) === p[2](p[1]); });
  }

  /** 候補を選んだ(idx。null=該当なし)ときの更新。空欄の項目は元の記録から引き継ぐ。 */
  function setPick(item, idx) {
    item.pick = idx;
    var rec = idx != null && item.candidates[idx] ? item.candidates[idx].rec : null;
    if (rec && item.newRow) {
      var base = recToRow(rec);
      inheritFrom(item.newRow, base);
      // 工事番号は元の記録から引き継ぐ(空欄か、行先からの自動の候補のとき。人が選んだ工事番号は変えない)
      if (base.工事番号 && (!item.newRow.工事番号 || item.newRow._suggest)) { item.newRow.工事番号 = base.工事番号; item.newRow.現場名 = base.現場名; item.newRow._suggest = false; }
    }
    item.action = rec ? 'apply' : (item.type === 'add' ? 'apply' : null);
  }

  /** 取消線と読まれた行が、本当に取込一覧の記録を消したものか。同じ車番の記録はあるが、どれも積日が違う(=別の便。例: 9/25に運んだ立田さんが9/28も運ぶ)ときは false。
   *  Geminiが「再」の印のあるFAXで、取消線の無い行を取消線ありと読むことがある(2026-10-23、実測)。同じ車番の記録が無いときは、読み取りのまま(true)。 */
  function struckHasOrigin(r, records) {
    var pk = plateKey(r.車番), dk = dateKey(r.積日);
    var same = (records || []).filter(function (rec) { return sameCo(rec.手配業者, r.業者) && pk && plateKey(rec.車番) === pk; }); // 変更前・中止の行も含めて、同じ車番の記録
    if (!same.length) return true;
    return same.some(function (rec) { return isActiveRec(rec) && (!dk || dateKey(rec.積日) === dk); });
  }
  /** 「変更」と読めたFAXでも、元のFAX(同じ手配業者・同じ積日の記録)が取込一覧に1つも無いときは、全く別の車番連絡として「新規」で扱う
   *  (2026-10-23、ユーザー指示。「再」「変更」の文字があっても、同じファイルが無ければ新しいもの。例: 9/25積のFAXのあとの、「再」の印のある9/28積のFAX)。
   *  取消線の行の積日も見る(日付の変更: 取消線の行=元の積日)。新規にするときは、取消線も外す(返り値の rows)。 */
  function changeOrNew(res, records) {
    var rows = res.rows || [];
    var hasOrigin = rows.some(function (r) {
      var dk = dateKey(r.積日);
      return dk && (records || []).some(function (rec) { return dateKey(rec.積日) === dk && sameCo(rec.手配業者, r.業者); });
    });
    if (!rows.length || hasOrigin) return { kind: '変更', reason: '' };
    return { kind: '新規', rows: rows.map(function (r) { return r.struck ? Object.assign({}, r, { struck: false }) : r; }),
      reason: '「再」「変更」などの印がありますが、同じ手配業者・同じ積日の記録(元のFAX)が取込一覧に無いため、新しい車番連絡として扱います。' };
  }
  /** FAXの読み取り結果(res)と取込一覧の記録(records)から、変更・追加・取消の一覧(items)を作る。
   *  item: {id, type:'update'|'add'|'cancel', newRow, struckRow, candidates, pick, action, decisions}
   *  action: null(未選択)|'apply'|'asnew'|'skip' */
  function buildChangePlan(res, records, kindOverride) {
    var kind = kindOverride || effectiveKind(res);
    var rows = kind === '変更' ? res.rows.map(function (r) { return r.struck && !struckHasOrigin(r, records) ? Object.assign({}, r, { struck: false }) : r; }) : res.rows;
    var struck = rows.filter(function (r) { return r.struck; }), live = rows.filter(function (r) { return !r.struck; });
    var items = [], n = 0;
    function mk(type, newRow, struckRow, cands) {
      var it = { id: ++n, type: type, newRow: newRow, struckRow: struckRow, faxRow: null, label: '', note: '', candidates: cands, pick: null, action: null, decisions: {} };
      items.push(it); return it;
    }
    if (kind === '取消') {
      res.rows.forEach(function (r) { var it = mk('cancel', null, r, candidatesFor(r, null, records)); it.faxRow = copyRow(r); it.note = it.faxRow.備考 || ''; it.label = '中止'; setPick(it, defaultPick(it.candidates)); });
    } else if (kind === '追加') {
      live.forEach(function (r) {
        var nr = copyRow(r), c = candidatesFor(nr, null, records);
        if (c.length) { inheritFrom(nr, recToRow(c[0].rec)); if (!nr.工事番号) { nr.工事番号 = c[0].rec.工事番号 || ''; nr.現場名 = c[0].rec.現場名 || ''; } }
        var it = mk('add', nr, null, c); it.label = ''; setPick(it, null);
      });
    } else { // 変更
      // 1) 取込一覧の記録と全く同じ行は「変更なし」(記録しない)。その記録は、他の行の元の記録にしない
      var sameRec = live.map(function (r) {
        var hit = (records || []).filter(function (rec) { return isActiveRec(rec) && sameAsRecord(r, rec); });
        return hit.length ? hit[0] : null;
      });
      var taken = {};
      sameRec.forEach(function (rec) { if (rec) taken[rec._row] = true; });
      var others = (records || []).filter(function (rec) { return !taken[rec._row]; });
      // 2) 残りの行は、元の記録と1対1で組み合わせ、既定で「変更前→変更後」を選んでおく
      var updates = [];
      live.forEach(function (r, i) {
        var s = struck[i] || null, nr = copyRow(r);
        if (s) inheritFrom(nr, s);
        if (sameRec[i]) {
          var sr = sameRec[i], sm = mk('update', nr, s, [{ rec: sr, score: 99 }]);
          inheritFrom(nr, recToRow(sr)); if (!nr.工事番号) { nr.工事番号 = sr.工事番号 || ''; nr.現場名 = sr.現場名 || ''; }
          sm.label = '変更後'; sm.same = true; setPick(sm, 0); sm.action = 'skip'; return;
        }
        var c = candidatesFor(nr, s, others);
        if (struck.length && !s) { // 取消線の行より多い行は、追加の1台
          if (c.length) { inheritFrom(nr, recToRow(c[0].rec)); if (!nr.工事番号) { nr.工事番号 = c[0].rec.工事番号 || ''; nr.現場名 = c[0].rec.現場名 || ''; } }
          var ad = mk('add', nr, null, c); ad.label = ''; setPick(ad, null); return; // 追加の1台(変更前・変更後ではない)
        }
        if (!c.some(function (x) { return x.score >= 3; })) { var ad2 = mk('add', nr, null, c); ad2.label = '変更後'; setPick(ad2, null); return; } // 元の記録が無ければ(積日・卸日の違う別の便だけなら)、変更後の行として追加する
        var it = mk('update', nr, s, c); it.label = '変更後'; updates.push(it);
      });
      var picks = assignPicks(updates.map(function (it) { return it.candidates; }));
      updates.forEach(function (it, k) { setPick(it, picks[k]); });
      struck.slice(live.length).forEach(function (s) { // 置き換え先のない取消線の行=取消
        var it = mk('cancel', null, s, candidatesFor(s, null, records)); it.faxRow = copyRow(s); it.note = it.faxRow.備考 || ''; it.label = '中止'; setPick(it, defaultPick(it.candidates));
      });
    }
    return { kind: kind, items: items };
  }

  // 締め月: 21日始まり・20日締め。会計年度は11/21〜翌11/20(年度は終わりの年。2025年度=2024/11/21〜2025/11/20)
  var CLOSING_MONTH_ORDER = [12, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11];
  function closingOf(y, m, d) {
    var cy = y, cm = m;
    if (d >= 21) { cm = m + 1; if (cm > 12) { cm = 1; cy = y + 1; } }
    return { fy: cm === 12 ? cy + 1 : cy, cm: cm };
  }
  /** 'yyyy/MM/dd' 'yyyy-MM-dd'(時刻つき可)→{fy, cm}。読めなければ null */
  function closingOfText(t) {
    var m = /^(\d{4})[\/\-](\d{1,2})[\/\-](\d{1,2})/.exec(String(t == null ? '' : t).trim());
    if (!m) return null;
    var y = +m[1], mo = +m[2], d = +m[3];
    if (mo < 1 || mo > 12 || d < 1 || d > 31) return null;
    return closingOf(y, mo, d);
  }
  /** 'yyyy/MM/dd' 'yyyy-MM-dd'(時刻つき可)→ 'yyyy-mm-dd'(0埋め)。読めなければ '' */
  function dateKey(t) {
    var m = /^(\d{4})[\/\-](\d{1,2})[\/\-](\d{1,2})/.exec(String(t == null ? '' : t).trim());
    if (!m) return '';
    return m[1] + '-' + ('0' + m[2]).slice(-2) + '-' + ('0' + m[3]).slice(-2);
  }
  /** 読み取ったFAXが、取込一覧に既にある内容と全く同じか(再取込の判定)。
   *  読み取った行すべてが、記録済みの行のどれかと、書かれている項目すべて一致したときだけ true。空欄の項目は比べない。
   *  取消線の行(変更前・取消)は、中止・変更前の行とも比べる。 */
  function alreadyImported(res, records) {
    var rows = (res && res.rows) || [];
    if (!rows.length || !records || !records.length) return false;
    return rows.every(function (r) {
      return records.some(function (rec) { return (r.struck || res.kind === '取消' || isActiveRec(rec)) && sameAsRecord(r, rec); });
    });
  }

  /** 取込一覧の行がどの締め月か。卸日で区切る(10/20卸=10月20日締め、10/21卸=11月20日締め)。卸日が読めなければ積日→タイムスタンプ */
  function rowClosing(r) { return closingOfText(r.卸日) || closingOfText(r.積日) || closingOfText(r.タイムスタンプ); }
  /** 締め月を delta(-1=前月・+1=翌月)だけ動かす。年度の境目は、12月締め(年度の最初)と11月締め(年度の最後)でつなぐ。例: 2026年度12月 の前 → 2025年度11月 */
  function closingNeighbor(fy, cm, delta) {
    var i = CLOSING_MONTH_ORDER.indexOf(+cm) + delta, f = +fy;
    if (i < 0) { i = CLOSING_MONTH_ORDER.length - 1; f -= 1; }
    else if (i >= CLOSING_MONTH_ORDER.length) { i = 0; f += 1; }
    return { fy: f, cm: CLOSING_MONTH_ORDER[i] };
  }

  /** 取込一覧の「変更前」の行と「変更後」の行を、1対1で組み合わせる(2026-10-27、ユーザー指示。表で変更前の下に変更後を並べ、変わった項目に矢印を付けるため)。
   *  シートには組み合わせの印が無いので、同じ手配業者・同じ積日の中で、行先4・車番3・氏名2・車種1・卸日1 の点数が最大になるよう決める(3点未満は組み合わせない)。
   *  戻り値: { 行番号(_row): {role:'before'|'after', partner:相手の行, changed:{項目名:true}(変更前の行にだけ。変更後の行にも同じ内容)} } */
  var PAIR_FIELDS = ['手配業者', '積日', '卸日', '行先', '着時間', '運送業者', '車種', '車番', '氏名', '携帯番号'];
  function pairBeforeAfter(list) {
    var lab = function (r) { return String(r.追加変更 == null ? '' : r.追加変更).trim(); };
    var befores = list.filter(function (r) { return lab(r) === '変更前'; }), afters = list.filter(function (r) { return lab(r) === '変更後'; });
    function score(b, a) {
      if (!sameCo(b.手配業者, a.手配業者) || !dateKey(b.積日) || dateKey(b.積日) !== dateKey(a.積日)) return -1;
      var sc = 0;
      if (compact(b.行先) && destMatch(b.行先, a.行先)) sc += 4;
      if (plateKey(b.車番) && plateKey(b.車番) === plateKey(a.車番)) sc += 3;
      if (nameKey(b.氏名) && nameKey(b.氏名) === nameKey(a.氏名)) sc += 2;
      if (typeKey(b.車種) && typeKey(b.車種) === typeKey(a.車種)) sc += 1;
      if (dateKey(b.卸日) === dateKey(a.卸日)) sc += 1;
      return sc;
    }
    var cands = [];
    befores.forEach(function (b) { afters.forEach(function (a) { var sc = score(b, a); if (sc >= 3) cands.push({ b: b, a: a, sc: sc }); }); });
    cands.sort(function (x, y) { return y.sc - x.sc || Math.abs(x.a._row - x.b._row) - Math.abs(y.a._row - y.b._row) || x.b._row - y.b._row; });
    var out = {}, usedB = {}, usedA = {};
    cands.forEach(function (c) {
      if (usedB[c.b._row] || usedA[c.a._row]) return;
      usedB[c.b._row] = usedA[c.a._row] = true;
      var ch = {};
      PAIR_FIELDS.forEach(function (f) {
        ch[f] = (f === '積日' || f === '卸日') ? dateKey(c.b[f]) !== dateKey(c.a[f]) : fieldDiffers(f, c.b[f], c.a[f]);
        if (!ch[f]) delete ch[f];
      });
      out[c.b._row] = { role: 'before', partner: c.a, changed: ch };
      out[c.a._row] = { role: 'after', partner: c.b, changed: ch };
    });
    return out;
  }

  /** 取込一覧の表の並び(2026-10-23、ユーザー指示): 同じファイル(原本)の行をまとめ、まとまり同士は卸日の早い順(まとまりの中で一番早い卸日。同じなら取込順)。
   *  まとまりの中は、卸日の早い順→手配業者(大上→ナミツー→その他)→取込順(シートの行番号)。ファイルは ファイルURL(無ければファイル名)で見分ける。
   *  そのうえで(2026-10-27)、組み合わせが決まった「変更後」の行は、対応する「変更前」の行の真下に移す(変更前が上、変更後が下) */
  function sortImportRows(list) {
    function fileKey(r) { return String(r.ファイルURL || r.ファイル名 || ('row' + r._row)); }
    function dk(r) { return dateKey(r.卸日) || dateKey(r.積日) || '9999-99-99'; }
    var g = {};
    list.forEach(function (r) { var k = fileKey(r), x = g[k] || (g[k] = { day: '9999-99-99', row: Infinity }); if (dk(r) < x.day) x.day = dk(r); if (r._row < x.row) x.row = r._row; });
    var sorted = list.slice().sort(function (a, b) {
      var ka = fileKey(a), kb = fileKey(b), ga = g[ka], gb = g[kb];
      if (ka !== kb) return ga.day < gb.day ? -1 : ga.day > gb.day ? 1 : ga.row - gb.row;
      return (dk(a) < dk(b) ? -1 : dk(a) > dk(b) ? 1 : 0) || senderRank(a.手配業者) - senderRank(b.手配業者) || a._row - b._row;
    });
    var pairs = pairBeforeAfter(sorted), out = [];
    sorted.forEach(function (r) {
      var p = pairs[r._row];
      if (p && p.role === 'after') return; // 変更前の行の下に出す
      out.push(r);
      if (p && p.role === 'before') out.push(p.partner);
    });
    return out;
  }

  // 車両情報の並び順: 手配業者(大上→ナミツー→その他)→運送業者→車種(4t→10t→15t→TR→その他)→車番
  function senderRank(t) { var k = companyKey(t); return k.indexOf(companyKey('大上')) >= 0 ? 0 : (k.indexOf(companyKey('ナミツー')) >= 0 ? 1 : 2); }
  function typeRank(t) {
    var s = String(t == null ? '' : t).replace(/[\s　]/g, '').replace(/[Ａ-Ｚａ-ｚ０-９]/g, function (c) { return String.fromCharCode(c.charCodeAt(0) - 0xFEE0); });
    var m = /(\d+(?:\.\d+)?)t/i.exec(s);
    if (m) return +m[1];
    return /TR/i.test(s) ? 1000 : 2000;
  }
  function cmpJa(a, b) { a = String(a == null ? '' : a); b = String(b == null ? '' : b); return a < b ? -1 : (a > b ? 1 : 0); }
  // 車両・運転手情報の並び順: 手配業者(大上→ナミツー→その他)→運送業者→車種(4t→10t→15t→TR→その他)→車番→氏名
  function sortPairs(list) {
    return list.slice().sort(function (a, b) {
      return senderRank(a.手配業者) - senderRank(b.手配業者) || cmpJa(companyKey(a.運送業者), companyKey(b.運送業者)) ||
        typeRank(a.車種) - typeRank(b.車種) || cmpJa(a.車番, b.車番) || cmpJa(a.氏名, b.氏名);
    });
  }

  return {
    alreadyImported: alreadyImported, sortImportRows: sortImportRows, pairBeforeAfter: pairBeforeAfter, dateKey: dateKey, sortPairs: sortPairs, senderRank: senderRank,
    closingOf: closingOf, rowClosing: rowClosing, closingNeighbor: closingNeighbor, CLOSING_MONTH_ORDER: CLOSING_MONTH_ORDER,
    fmtType: fmtType, canonCarrier: canonCarrier, diffPart: diffPart, guessKind: guessKind, sameTripRecords: sameTripRecords, buildChangePlan: buildChangePlan, setPick: setPick, fieldDiffers: fieldDiffers, recFields: recFields, recToRow: recToRow, ROW_FIELDS: ROW_FIELDS, normDate: normDate, normTime: normTime, plateKey: plateKey, fmtPlate: fmtPlate,
    nameKey: nameKey, phoneDigits: phoneDigits, fmtPhone: fmtPhone, importKey: importKey,
    buildDestMap: buildDestMap, suggestProject: suggestProject, projectName: projectName, sanitizeOcr: sanitizeOcr, evaluateBatch: evaluateBatch, resolveRow: resolveRow, mergeOps: mergeOps
  };
});
