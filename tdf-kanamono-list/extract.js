// TDF(実寸法師)の鉄骨詳細図から、製品ごとの金物(切板・形鋼)を拾い出す(読み取り専用。ブラウザとNode.jsの両方で動く)。
// 拾い出しのルールは docs/apps/tdf-kanamono-list.md(ユーザーと決めたもの)。要点:
//  - 製品 = 図面下の「製品名 符号 N台」の行(符号が無い行=現場付けの製品は拾わない)
//  - 切板 = 断面図(「A SEC」など)と立面図の「GPL-9 / KG1」のような表記。断面図の表記は、立面図の断面記号(旗)の数だけ数える
//    同じ場所を複数の断面で描いているときは、その場所で一番少ない枚数(反対側がガセットなら片側)
//    立面図で同じ板厚の板が描かれていて旗が無い場所は、同じ板厚の旗のある場所と同じ断面とみなす
//  - FB = 表記の寸法の□を図形の数で数える / 山形鋼・溝形鋼の受材 = 線の長さで数える
//  - 除外(スプライスPL・フィラーPL・吊りピース・ネット受けピース・サヤ管・現場付け)は拾わず、見つけた種類を返す
// TDFの読み方(OLE・テキスト・線)は tdf-dim-count/core.js と同じ(2026-10-13〜14に解析)。
(function (root) {
  'use strict';
  var SIZE_LINE = -2147483592;

  // ---------- TDFの読み取り(tdf-dim-count/core.js から必要な部分を移植) ----------
  function okHeader(dv, rs) {
    var x = dv.getFloat64(rs + 4, true), y = dv.getFloat64(rs + 12, true), h = dv.getFloat64(rs + 20, true),
      w = dv.getFloat64(rs + 28, true), r = dv.getFloat64(rs + 36, true);
    return Math.abs(x) < 1e7 && Math.abs(y) < 1e7 && h > 0 && h < 5000 && Math.abs(w) < 5000 && Math.abs(r) < 10;
  }
  function extractContents(buf) {
    var u8 = new Uint8Array(buf);
    var sig = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1];
    for (var k = 0; k < 8; k++) if (u8[k] !== sig[k]) return buf;
    var dv = new DataView(buf);
    var ss = 1 << dv.getUint16(30, true);
    var nFat = dv.getUint32(44, true), dirStart = dv.getUint32(48, true);
    var difStart = dv.getUint32(68, true), nDif = dv.getUint32(72, true);
    var END = 0xfffffffe;
    function secOff(s) { return (s + 1) * ss; }
    var fatSecs = [];
    for (var i = 0; i < 109 && fatSecs.length < nFat; i++) fatSecs.push(dv.getUint32(76 + i * 4, true));
    var d = difStart;
    for (var n = 0; n < nDif && d < END; n++) {
      var o = secOff(d), per = ss / 4 - 1;
      for (var j = 0; j < per && fatSecs.length < nFat; j++) fatSecs.push(dv.getUint32(o + j * 4, true));
      d = dv.getUint32(o + per * 4, true);
    }
    var perFat = ss / 4, fat = new Uint32Array(fatSecs.length * perFat);
    fatSecs.forEach(function (s, idx) { for (var j = 0; j < perFat; j++) fat[idx * perFat + j] = dv.getUint32(secOff(s) + j * 4, true); });
    function chain(start) { var out = [], s = start, g = 0; while (s < END && g++ < 1e7) { out.push(s); s = fat[s]; } return out; }
    var dirSecs = chain(dirStart), found = null;
    outer: for (var di = 0; di < dirSecs.length; di++) {
      for (var e = 0; e < ss / 128; e++) {
        var p = secOff(dirSecs[di]) + e * 128, nl = dv.getUint16(p + 64, true);
        if (nl < 2) continue;
        var nm = '';
        for (var c = 0; c < nl / 2 - 1; c++) nm += String.fromCharCode(dv.getUint16(p + c * 2, true));
        if (nm === 'Contents' && u8[p + 66] === 2) { found = { start: dv.getUint32(p + 116, true), size: dv.getUint32(p + 120, true) }; break outer; }
      }
    }
    if (!found) throw new Error('Contents ストリームが見つかりません');
    if (found.size < 4096) throw new Error('小さなストリームには未対応です');
    var out = new Uint8Array(found.size), pos = 0;
    chain(found.start).forEach(function (s) {
      var n = Math.min(ss, found.size - pos);
      if (n > 0) { out.set(u8.subarray(secOff(s), secOff(s) + n), pos); pos += n; }
    });
    return out.buffer;
  }
  function readLayers(u8) {
    var dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
    var dec = new TextDecoder('shift_jis');
    var m0 = -1;
    for (var i = 1000; i < Math.min(u8.length - 4, 8000); i++) {
      if (u8[i] === 3 && u8[i + 1] === 0 && u8[i + 2] === 0 && u8[i + 3] === 0) { m0 = i; break; }
    }
    var layers = [];
    if (m0 < 0) return layers;
    var p = m0 - 28;
    while (p + 32 < u8.length) {
      var S = dv.getUint32(p, true);
      if (S < 8 || S > 400 || dv.getUint32(p + 28, true) !== 3) break;
      var end = p + 32;
      while (end < p + S && u8[end] !== 0) end++;
      layers.push(dec.decode(u8.subarray(p + 32, end)));
      p += S;
    }
    return layers;
  }
  // テキスト(座標つき)と線(座標つき)を読む
  // サヤ管の書き方の揺れを1つの形にそろえる(2026-12-15 ユーザー指摘「難しくない図面でもさや管が排除されてる」。書き方が少し違うだけで
  // 管の表記・名前・長さが読めず、サヤ管が除外になっていた。テストの84図面で、Φ(大文字)66・「サヤ管詳細」61・「L = 220」42・「さや管」42 図面が除外になる)
  //  - 管の表記: P-60.5φx3.2 / P-60.5Φ×3.2 / P-φ60.5x3.2 / φ60.5x3.2 → P-60.5φx3.2
  //  - 名前: さや管・サヤ菅 → サヤ管、「サヤ管詳細」「サヤ管 詳細図」→ サヤ管
  //  - 長さ: 「L = 220」→「L=220」、「サヤ管(L=140)」→「サヤ管 L=140」
  function canonSaya(s) {
    var p = /^(?:P-?\s*[φΦ]?|[φΦ])\s*([0-9.]+)\s*[φΦ]?\s*[x×]\s*([0-9.]+)$/.exec(s);
    if (p && /[φΦ]/.test(s)) return 'P-' + p[1] + 'φx' + p[2];
    s = s.replace(/^L\s*=\s*([0-9.]+)$/, 'L=$1');
    if (!/^(?:サヤ|さや)[管菅]/.test(s)) return s;
    s = s.replace(/^(?:サヤ|さや)[管菅]/, 'サヤ管').replace(/^サヤ管\s*詳細図?$/, 'サヤ管');
    return s.replace(/^サヤ管\s*[(]\s*L\s*=\s*([0-9.]+)\s*[)]$/, 'サヤ管 L=$1').replace(/L\s*=\s*([0-9.]+)$/, 'L=$1');
  }
  // 文字の基準の位置(2026-12-18 ユーザー指摘「実寸法師はテキストの基準を9つから選べる」。2026-12-19 に回帰の198図面で実測):
  // 文字の座標 x・y は、選んだ基準の位置(左上・上中央・右上・左中央・中央・右中央・左下・下中央・右下)で記録されている。
  // 基準の種類 = 記録の11バイト前の1バイト(その前の1バイトが 1〈ふつうの文字〉か 5〈寸法の文字〉のとき)。値 0x00・10・20・40・50・60・80・90・A0 の9種類で、
  //   横 = (値>>4)&3: 0=左・1=中央・2=右、縦 = 値>>6: 0=下・1=中・2=上(表の枠・下線・寸法線との位置で確認)。それ以外の値・読めない文字は左下とみなす。
  // 文字の幅 = 2 × 文字の幅の値(記録の +28 の倍精度。高さとは別に文字ごとに決まり、幅÷高さは 0.245〜0.5 とまちまち)× 文字数。全角も半角と同じ幅
  //   (2026-12-19、回帰の198図面で下線の長さと照合: 下線 = 2×幅の値×文字数 + 0.3×高さ がはっきりした山。±0.5×高さで合う数 半角 1411/1807・全角 256/298。
  //   前の推定〈高さ × 0.7 × 文字数〉では 946/1807・102/298)。値が読めない・おかしいときだけ 高さ × 0.7 × 文字数。
  // tb = 実際の文字の箱。x・y からのずれで持つ(あとで文字の座標をずらしてもそのまま使える): hx 横の基準・vy 縦の基準・h 高さ・rot 角度(ラジアン)・w 幅(推定)、
  //   ox・oy = 実際の文字の左下、x1・x2・y1・y2 = 箱の範囲(回転も入れる)。tb を使う決まり: 板の表記と符号の組(2026-12-19)・L= の長さ(2026-12-19)。ほかの決まりは x・y(基準の位置)で合わせてある
  function textBox(t) {
    var b = t.tb, c = b.code, ok = c >= 0 && (c & 15) === 0 && ((c >> 4) & 3) < 3 && (c >> 6) < 3;
    b.hx = ok ? (c >> 4) & 3 : 0; b.vy = ok ? c >> 6 : 0;
    var nc = Array.from(t.text).length;
    b.w = b.cw > 0 && b.cw < 2 * b.h ? 2 * b.cw * nc : b.h * 0.7 * nc;
    var cs = Math.cos(b.rot), sn = Math.sin(b.rot), l = -b.hx * b.w / 2, d = -b.vy * b.h / 2;
    var pt = function (u, v) { return [u * cs - v * sn, u * sn + v * cs]; };
    var q = [pt(l, d), pt(l + b.w, d), pt(l, d + b.h), pt(l + b.w, d + b.h)];
    b.ox = q[0][0]; b.oy = q[0][1];
    b.x1 = Math.min(q[0][0], q[1][0], q[2][0], q[3][0]); b.x2 = Math.max(q[0][0], q[1][0], q[2][0], q[3][0]);
    b.y1 = Math.min(q[0][1], q[1][1], q[2][1], q[3][1]); b.y2 = Math.max(q[0][1], q[1][1], q[2][1], q[3][1]);
  }
  // ---------- 実際の文字の箱で測る共通の判定(2026-12-19 ユーザー承認「新しく作る決まり・直す決まりから実際の位置を使う」) ----------
  // 距離は文字の高さ(tb.h、多くは90)の何倍かで書く。幅は推定(高さ × 0.7 × 文字数。全角の幅は未確認)なので、
  // 文字の左右の端に強く頼る判定(端どうしの数十のすき間など)は避け、上下の端・中心・「横に重なるか」を主に使う
  function tbBox(t) { var b = t.tb; return { x0: t.x + b.x1, x1: t.x + b.x2, y0: t.y + b.y1, y1: t.y + b.y2 }; }
  function tbMid(t) { var b = tbBox(t); return { x: (b.x0 + b.x1) / 2, y: (b.y0 + b.y1) / 2 }; }
  function tbH(t) { return t.tb && t.tb.h > 0 ? t.tb.h : 90; }
  // 点から横の線(h = { x0, x1, y })までの距離
  function ptSegGap(p, h) { var cx = Math.max(h.x0, Math.min(h.x1, p.x)); return Math.hypot(p.x - cx, p.y - h.y); }
  // 点から文字の箱までの距離(箱の中なら0)
  function ptBoxGap(p, b) { return Math.hypot(Math.max(0, b.x0 - p.x, p.x - b.x1), Math.max(0, b.y0 - p.y, p.y - b.y1)); }
  // 文字の箱から横の線までの横のすき間(重なれば0)
  function boxSegDx(b, h) { return Math.max(0, h.x0 - b.x1, b.x0 - h.x1); }
  // 文字の箱の横の中央・左端・右端(2026-12-19。今までの「左端 + 文字数×18」の見積もりの代わり)。文字の記録でない点(断面の場所など)は x
  function textMidX(o) { return o.tb ? tbMid(o).x : o.x; }
  function textLeftX(o) { return o.tb ? tbBox(o).x0 : o.x; }
  function textRightX(o) { return o.tb ? tbBox(o).x1 : o.x; }
  // 同じ行・隣の文字(2026-12-19。記録の座標の「y の差15以内・x の差160以内」などの代わり): rowDy = 2つの文字の箱の縦の中央の差、
  // gapLR = 左の文字 a の箱の右端から右の文字 b の箱の左端までのすき間(重なれば負)、pitchOf = 1文字の送り(文字の箱の幅 ÷ 文字数)
  function rowDy(a, b) { return Math.abs((a.tb ? tbMid(a).y : a.y) - (b.tb ? tbMid(b).y : b.y)); }
  function gapLR(a, b) { return textLeftX(b) - textRightX(a); }
  // 2つの文字の箱の中央どうしの距離(2026-12-19 7段目。寸法の数字のそばを探す決まりを記録の座標から置き換え)
  function midDist(a, b) { var p = a.tb ? tbMid(a) : a, q = b.tb ? tbMid(b) : b; return Math.hypot(p.x - q.x, p.y - q.y); }
  // 2つの文字の向きが同じ(横書きどうし・縦書きどうし。傾きの差10°未満)
  function sameDir(a, b) { var d = Math.abs(((a.tb ? a.tb.rot : 0) - (b.tb ? b.tb.rot : 0)) * 180 / Math.PI) % 180; return Math.min(d, 180 - d) < 10; }
  function pitchOf(t) { return t.tb && t.tb.w > 0 ? t.tb.w / Array.from(t.text).length : 60; }
  function parse(buf) {
    buf = extractContents(buf);
    var u8 = new Uint8Array(buf), dv = new DataView(buf), n = u8.length;
    var dec = new TextDecoder('shift_jis');
    var texts = [], lines = [], cands = [], bodyById = {};
    for (var i = 52; i < n - 80; i++) {
      if (u8[i] === 0x38 && u8[i + 3] === 0x80 && dv.getInt32(i, true) === SIZE_LINE && dv.getInt32(i + 4, true) === 1) {
        var x1 = dv.getFloat64(i + 24, true), y1 = dv.getFloat64(i + 32, true);
        var x2 = dv.getFloat64(i + 40, true), y2 = dv.getFloat64(i + 48, true);
        // 座標は1千万まで(2026-12-22、桜島 3B-38: 図面が x=996226〜1021156 に置かれ、100万までにしていたため右側の線がほとんど捨てられて結果が0件だった)
        if (Math.abs(x1) < 1e7 && Math.abs(y1) < 1e7 && Math.abs(x2) < 1e7 && Math.abs(y2) < 1e7) lines.push([x1, y1, x2, y2, u8[i + 10]]);   // 5つ目 = レイヤの番号(レイヤ名の表の並び順+1。2026-11-20、1G-01 で確認)
      }
      var b1 = u8[i + 1];
      if (u8[i + 3] === 0 && b1 >= 1 && b1 <= 63 && u8[i + 2] === b1 * 2 && (u8[i] === 0 || okHeader(dv, i - 52))) {
        var rs = i - 52, val1 = dv.getInt32(i + 4, true), len = val1 - 8, st = i + 12;
        var tx = null;
        if (len > 0 && len <= 200 && st + len <= n) {
          var e = st; while (e < st + len && u8[e] !== 0) e++;
          if (e > st) tx = dec.decode(u8.subarray(st, e));
        }
        // lay = 文字のレイヤの番号(記録の10バイト前。その2バイト前が 1 のときだけ。線と同じくレイヤ名の表の並び順+1。2026-11-20、EB1-0C-04 の GEN で確認)
        var rec = { text: tx, id: dv.getUint32(rs + 48, true), x: dv.getFloat64(rs + 4, true), y: dv.getFloat64(rs + 12, true), lay: rs >= 12 && u8[rs - 12] === 1 ? u8[rs - 10] : -1,
          tb: { code: rs >= 12 && (u8[rs - 12] === 1 || u8[rs - 12] === 5) ? u8[rs - 11] : -1, h: dv.getFloat64(rs + 20, true), cw: dv.getFloat64(rs + 28, true), rot: dv.getFloat64(rs + 36, true) } };
        if (tx !== null) { texts.push(rec); if (!(rec.id in bodyById)) bodyById[rec.id] = tx; } else cands.push(rec);
      }
    }
    cands.forEach(function (r) { if (r.id in bodyById) { r.text = bodyById[r.id]; texts.push(r); } });
    texts = texts.filter(function (t) { return t.text && t.text.trim() !== ''; });
    texts.forEach(textBox);
    // 文字は全角・半角を区別しない(ＰＬ－９ も PL-9)。読んだ文字はすべて半角にそろえてから判別・出力する(NFKC。2026-11-19 ユーザー指示)
    texts.forEach(function (t) { t.text = canonSaya(t.text.normalize('NFKC').trim()); });
    // 同じ文字・同じ位置の重複を除く
    var seen = {};
    texts = texts.filter(function (t) { var k = t.text + '@' + Math.round(t.x) + ',' + Math.round(t.y); if (seen[k]) return false; seen[k] = 1; return true; });
    // 同じ線の重複を除く
    var lseen = new Set();
    lines = lines.filter(function (l) {
      var a = Math.round(l[0] * 10), b = Math.round(l[1] * 10), c = Math.round(l[2] * 10), d = Math.round(l[3] * 10);
      var k = a > c || (a === c && b > d) ? c + ',' + d + ',' + a + ',' + b : a + ',' + b + ',' + c + ',' + d;
      if (lseen.has(k)) return false; lseen.add(k); return true;
    });
    return { texts: texts, lines: lines, layers: readLayers(u8) };
  }

  // ---------- 小道具 ----------
  var RE_PLATE = /^(?:[0-9]+)?(G?PL)-([0-9.]+)((?:x[0-9.]+){0,2})$/;      // GPL-9 / PL-12 / PL-12x199 / PL-9x456x456(1G-01) / 2PL-9(2枚)
  // 断面の記号: A・B…(英字1文字)、ア・イ…(カタカナ1文字)、DK1…(英字+数字)。2026-11-19、2G-01(C断面の中にア・イ・ウ、アの中にエ)
  var RE_SECKEY = /^(?:[A-Za-z]|[ァ-ヶ]|[ぁ-ゖ]|[A-Z]{1,3}[0-9]{1,2}|[0-9])$/;   // ひらがな(「あ SEC」LGS下地。EA1-3G-01)は 2026-11-20
  // 「2PL-9」の 2 = 枚数。無ければ1枚
  function plateCount(t) { var m = /^([0-9]+)(?=G?PL-)/.exec(t); return m ? parseInt(m[1], 10) : 1; }
  function plateSize(t) { return t.replace(/^[0-9]+(?=G?PL-)/, ''); }
  // 板の符号: KG1・KGR63・KGEVG1(阪和)/ KK-5・PRG14(別の書き方)。小梁・継手などの名前(SB588・BJ35・PJ25・J588 など)は除く
  // 「MGR156切断流用」(別の板を切って使う。2026-11-21 WB1-3G-06 の す断面)も符号
  // 番号のあとの「MK」(めっき+K)も符号(2026-11-21、EA1-RG-01 の「GPL-25 NHG143MK」)
  // 「NG-D1」(腰折れの梁のダイアフラム。2026-11-21 ユーザー指示、EA1-RG-05)= 英字2〜5文字-英字1文字+番号
  // 「OGD-R19K」「OGD-G3K」(英字-英字+番号+K。2026-12-09、桜島 3G-17A の D・L断面)も符号
  var RE_MARK = /^(?:KG[0-9A-Z]+|[A-Z]{2,6}-?[0-9]+(?:M[A-Z]|[A-Z]M|[A-Z])?|[A-Z]{2,5}-[A-Z][0-9]+|[A-Z]{2,5}-[A-Z][0-9]+K|[A-Z]-[A-Z]{1,4}[0-9]+[A-Z]?)(?:切断流用)?$/;   // OGALR7(英字5文字。2026-11-19)・O-KZ109(1G-01)・OBRKPY1(英字6文字。2026-12-17、桜島 3B-12 F断面 設備ピース)
  var RE_NOT_MARK = /^(?:E?SP|EP|EV|E?S?PJ|PD|BJ|DJ|TB|VJ|THJ?|TS?PJ|EPJ?|PJ|DCJ|GJ|CL|BT|BTJ?B?|RB|KB|BCR|BCP|SN|SM|SS|STK|TMCP|EHB)[0-9]/;   // EHB250 = EV の梁の名前(2026-11-21、WB3-3G-12)。EV1 = EV のブレースの名前(2026-12-22、桜島 3B-40: 平面図の GPL-9 のそばの「EV1」を符号にしていた)。DJ18 = 継手の名前(枠で囲んだ文字。2026-12-19、実際の文字の位置で引出線が見つかるようになり、板の符号と取り違えた)
  var RE_SHAPE = /^([LC])-[0-9.]+x[0-9.x]+$/;           // L-50x50x6 / C-60x30x10x2.3
  var RE_CHAN = /^\[-[0-9.]+x[0-9.x]+$/;                // [-100x50x5x7.5(溝形鋼の別の書き方。断面図の表記だけで使う。2026-11-21 WB1-3G-05)
  var RE_FB = /^FB-([0-9.]+)x([0-9.]+)x([0-9.]+)$/;     // FB-6x65x255
  var RE_FUGO = /^[0-9]+G[0-9]+[A-Z]*$/;                // 2G2 / 3G1B
  var RE_DAI = /^([0-9]+)台$/;
  var RE_MAIN = /^S?H-[0-9]+([～~][0-9]+)?x[0-9]+x[0-9.]+x[0-9.]+$/;
  var RE_ZUBAN = /^(?=[A-Z0-9-]*[A-Z])[A-Z0-9]+(?:-[A-Z0-9]+)+$/;   // B1M2G-001 / WR-2G-1
  var RE_JOINT = /J[0-9]/;                              // PJ25・TSPJ9・DCJ1・J588(継手・ボルト接合の部材)
  function dist(a, b) { return Math.hypot(a.x - b.x, a.y - b.y); }
  function thickOf(size) { var m = /-([0-9.]+)/.exec(size); return m ? parseFloat(m[1]) : 0; }
  function stripParen(s) { return s.replace(/^[(（]/, '').replace(/[)）]$/, ''); }

  // ---------- 図面全体の情報 ----------
  function titleInfo(texts) {
    var koji = '';
    texts.forEach(function (t) { if (/工事$/.test(t.text) && t.text.length > koji.length && !/^工事/.test(t.text)) koji = t.text; });
    // 2行に分けて書いた工事名(2026-11-27 ユーザー指示「2行で書かれていた場合は、2つを合わせて1行のテキストに」、26-14 心斎橋:
    // 「(仮称)心斎橋スクエア建替えプロジェクト」の下の行に「新築工事」)は、上の行とつなぐ。短管リストの koji_of と同じ考え方。
    // 上の行 = 下の行の上300以内・左3000〜右200・4文字以上・「工事」「番号」などを含まない文字のうち一番近いもの
    if (koji && koji.length < 6) {
      var low = texts.find(function (t) { return t.text === koji; });
      var up = texts.filter(function (u) { var dy = u.y - low.y; return dy > 0 && dy < 300 && u.x > low.x - 3000 && u.x < low.x + 200 && u.text.length >= 4 && !/工事|番号|図面|^[0-9\/.\-]+$/.test(u.text); })
        .sort(function (a, b) { return (a.y - low.y) - (b.y - low.y); })[0];
      if (up) koji = up.text + koji;
    }
    // 「〜工事」が無い図面(2026-11-20、EA1-3G-01 等の阪和の表題欄): 見出し「工事名称」(1文字ずつ・または続けて)の下に書かれた値を工事名にする。
    // 値 = 見出しの左端-200より右・見出しの下600以内の文字のうち、見出しに一番近いもの(見出しの文字・「図面番号」などの見出しは除く)
    if (!koji) {
      var heads = [];
      texts.forEach(function (t) {
        if (t.text === '工事名称') heads.push({ x: t.x, y: t.y, x1: t.x + 400 });
        if (t.text !== '工') return;
        var seq = ['事', '名', '称'], cur = t, ok = true;
        seq.forEach(function (ch) { if (!ok) return; var n = texts.find(function (u) { return u.text === ch && Math.abs(u.y - cur.y) < 5 && u.x > cur.x && u.x - cur.x < 200; }); if (n) cur = n; else ok = false; });
        if (ok) heads.push({ x: t.x, y: t.y, x1: cur.x });
      });
      heads.forEach(function (h) {
        if (koji) return;
        var c = texts.filter(function (u) { return u.text.length > 1 && u.y < h.y - 30 && h.y - u.y < 600 && u.x > h.x - 200 && u.x < h.x1 + 3000 && !/名称|番号/.test(u.text); })
          .sort(function (p, q) { return (h.y - p.y) + Math.abs(p.x - h.x) * 0.2 - ((h.y - q.y) + Math.abs(q.x - h.x) * 0.2); })[0];
        if (c) koji = c.text;
      });
    }
    var zuban = '', best = -Infinity;
    // 表題欄(右下)にあるもの。工事番号(26-11。英字入りの 26-N14 も)・形鋼・板の表記は除く
    texts.forEach(function (t) { if (RE_ZUBAN.test(t.text) && !/^[0-9]+-[0-9]+$/.test(t.text) && !/^[0-9]{2}-[A-Z][0-9]{1,3}$/.test(t.text) && !RE_PLATE.test(t.text) && !/^(?:S?H|BT|FB|L|C)-/.test(t.text)) { var s = t.x - t.y; if (s > best) { best = s; zuban = t.text; } } });
    // 工事番号(表題欄にある図面だけ。例 26-11)
    // 「工事番号」の文字は線で描かれていて読めない図面があるので、表題欄(図面の右下の隅)にある「26-11」の形の文字を使う
    var kojiNo = '', corner = -Infinity;
    texts.forEach(function (t) { corner = Math.max(corner, t.x - t.y); });
    var kc = texts.filter(function (t) { return /^[0-9]{2}-[A-Z]?[0-9]{1,3}$/.test(t.text) && t.x - t.y > corner - 3000; }).sort(function (a, b) { return (b.x - b.y) - (a.x - a.y); })[0];
    if (kc) kojiNo = kc.text;
    return { koji: koji, zuban: zuban, kojiNo: kojiNo };
  }

  // 「製品名 符号 N台」の行。符号が無い行(現場付けの製品)は onSite に入れる
  // 製品名: B1M2GJ9・B1M2G001-1・2G21-W9 など(英字を含む、記号は - だけ)
  var RE_PNAME = /^(?=[A-Z0-9-]*[A-Z])[A-Z0-9]+(?:-[A-Z0-9]+)*$/;
  function productRows(texts, lines) {
    var rows = [], onSite = [], pending = [];
    texts.forEach(function (t) {
      var m = RE_DAI.exec(t.text); if (!m) return;
      var same = texts.filter(function (u) { return Math.abs(u.y - t.y) < 15 && u.x < t.x && t.x - u.x < 6000; })
        .sort(function (a, b) { return b.x - a.x; });
      // 左隣の「N台」より左は別の製品
      var stop = same.find(function (u) { return RE_DAI.test(u.text); });
      if (stop) same = same.filter(function (u) { return u.x > stop.x; });
      var fugo = same.find(function (u) { return RE_FUGO.test(u.text); });
      var name = same.find(function (u) { return RE_PNAME.test(u.text) && !RE_FUGO.test(u.text) && !RE_MAIN.test(u.text) && (!fugo || u.x < fugo.x); });
      if (!name) {
        // 上の読み方で製品名が見つからない行は、tdf-master-web(製品情報の抽出)と同じ読み方で読み直す(2026-11-19)
        var mw = masterWebRow(same, t, parseInt(m[1], 10));
        if (mw) rows.push(mw); else pending.push({ dai: t, n: parseInt(m[1], 10), same: same, onSite: null });
        return;
      }
      // 同じ高さに符号が無い行は、現場付けとする前に、tdf-master-web と同じ読み方(下の pending)で読み直す(2026-11-20)
      // 本体: H形鋼の表記。無ければ組立H(BH-)・SH(tdf-master-web のサイズの形)も本体とする(2026-11-20、EA1-3G-01 の BH-1300x450x25x40)
      var main = same.find(function (u) { return RE_MAIN.test(u.text) && u.x > name.x; }) ||
        same.find(function (u) { return /^(BH|SH|H)-[0-9]+x[0-9]+x[0-9.]+x[0-9.]+$/.test(u.text) && u.x > name.x; }) ||
        // それも無ければ tdf-master-web のサイズの形(HY-・HF-・MHY- など。2026-11-27 ユーザー指示「tdf-master-web ではサイズまで抽出できている」、26-14 N2G-01 の HY-1000x250x19x28)
        same.find(function (u) { return RE_MW_SIZE.test(u.text) && u.x > name.x; });
      var rec = { name: name.text, fugo: fugo ? fugo.text : '', dai: parseInt(m[1], 10), x: name.x, xr: t.x, y: t.y, main: main ? main.text : '' };
      if (fugo) rows.push(rec); else pending.push({ dai: t, n: rec.dai, same: same, onSite: rec });
    });
    // 読めなかった行は tdf-master-web と同じ順で読み直す(2026-11-20): ① 複数行で設計符号・サイズを共有する表(find_product_rows_shared_group)
    // → ② 製品マーク・設計符号・サイズが上下にずれた行(find_product_rows_offset_mark)。どちらでも読めなければ、製品名があれば現場付け
    var xm = xMarks(lines || []);
    var inX = function (x, y) { return xm.some(function (b) { return x >= b[0] && x <= b[1] && y >= b[2] && y <= b[3]; }); };
    // ×印で消した表の行は、ふつうに読めた行でも除く(2026-11-21 ユーザー指摘「E,F断面が読めていない?」、WB3-3G-10: 3G-X11Y5 の表を大きな×で消して
    // 「WB3-3G-12図へ移動」。製品として読み、D・E・F断面(EV)の板をその製品の立面図の板にしていた)
    rows = rows.filter(function (r) { return !(inX(r.x, r.y) && inX(r.xr, r.y)); });
    // ⓪ 柱の表「設計符号 | 製品マーク | 図示 | N台」(tdf-master-web の柱モード find_rows と同じ。2026-11-20、EB1-0C-04「C1B|HRB130|0C-X16Y3|図示|1台」):
    //    「N台」の左の3つ。3つ目が「図示」なら、図の中の「□-」のサイズの文字のすぐ上に書かれている方が設計符号(どちらにも無ければ並びのとおり 左=設計符号)
    var boxes = texts.filter(function (u) { return /^□\s*[-‐]?\s*[0-9.]+\s*[xX×]\s*[0-9.]+/.test(u.text); });
    var sizeLabels = new Set();
    boxes.forEach(function (r) { texts.forEach(function (q) { if (q !== r && q.y - r.y > 0 && q.y - r.y <= 300 && Math.abs(q.x - r.x) <= 450) sizeLabels.add(q.text); }); });
    var zushiRows = [];
    pending.forEach(function (p) {
      var left = p.same.slice().reverse();   // 左から
      var cells = left.slice(-3);
      if (cells.length < 3 || cells[2].text.replace(/\s/g, '') !== '図示') return;
      var a = cells[0], b = cells[1], code = a, mark = b;
      if (!(sizeLabels.has(a.text) || !sizeLabels.has(b.text))) { code = b; mark = a; }
      p.done = true;
      if (inX(mark.x, mark.y) || inX(p.dai.x, p.dai.y)) return;
      rows.push({ name: mark.text, fugo: code.text, dai: p.n, x: Math.min(a.x, b.x), xr: p.dai.x, y: p.dai.y, main: boxes.length ? boxes[0].text : '', column: true });
      p.cols = { code: code, mark: mark, zushi: cells[2] };
      zushiRows.push(p);
    });
    // 「図示」の行の上下に続く、設計符号と製品マークだけの行(サイズの欄が空)= 同じ図の製品(tdf-master-web の柱モード _zushi_followers と同じ。
    // 2026-11-24、WA1-1C-01: 「1C2|1C-X17Y5|図示|1台」の下の「1C2|1C-X18Y5|1台」「1C2|1C-X19Y5|1台」を現場付けにしていた)
    zushiRows.forEach(function (z) {
      var members = [z], changed = true;
      while (changed) {
        changed = false;
        pending.forEach(function (p) {
          if (p.done || Math.abs(p.dai.x - z.dai.x) > 1) return;
          if (Math.min.apply(null, members.map(function (m) { return Math.abs(p.dai.y - m.dai.y); })) > 400) return;
          var left = p.same.filter(function (u) { return u.x >= Math.min(z.cols.code.x, z.cols.mark.x) - 1; });
          var code = left.find(function (u) { return Math.abs(u.x - z.cols.code.x) <= 1; }), mark = left.find(function (u) { return Math.abs(u.x - z.cols.mark.x) <= 1; });
          if (!code || !mark || code.text !== z.cols.code.text || left.length !== 2) return;
          p.done = true; changed = true; members.push(p);
          if (inX(mark.x, mark.y) || inX(p.dai.x, p.dai.y)) return;
          rows.push({ name: mark.text, fugo: code.text, dai: p.n, x: Math.min(code.x, mark.x), xr: p.dai.x, y: p.dai.y, main: boxes.length ? boxes[0].text : '', column: true });
        });
      }
    });
    var groups = {};
    pending.forEach(function (p) {
      if (p.done) return;
      var mk = p.same.filter(function (u) { return !RE_DAI.test(u.text); })[0];   // same は右から並ぶ → 一番右 = 製品マーク
      if (!mk || (p.same.length >= 3 && RE_MW_SIZE.test(p.same[0].text))) return;
      p.mark = mk;
      var k = mk.x.toFixed(1) + '|' + p.dai.x.toFixed(1);
      (groups[k] = groups[k] || []).push(p);
    });
    Object.keys(groups).forEach(function (k) {
      var g = groups[k].sort(function (a, b) { return a.dai.y - b.dai.y; }), clusters = [[g[0]]];
      g.slice(1).forEach(function (p) { var c = clusters[clusters.length - 1]; if (p.dai.y - c[c.length - 1].dai.y > 3000) clusters.push([p]); else c.push(p); });
      clusters.forEach(function (c) {
        var mx = c[0].mark.x, dx = c[0].dai.x, ys = c.map(function (p) { return p.dai.y; });
        var lo = Math.min.apply(null, ys) - 2, hi = Math.max.apply(null, ys) + 2;
        var line = texts.filter(function (u) { return u.x > mx && u.x < dx && u.y >= lo && u.y <= hi; }).sort(function (a, b) { return a.x - b.x; });
        if (line.length < 2) return;
        var size = line[line.length - 1], code = line[line.length - 2];
        if (!RE_MW_SIZE.test(size.text)) return;
        c.forEach(function (p) {
          p.done = true;
          if (inX(p.mark.x, p.mark.y) || inX(p.dai.x, p.dai.y)) return;   // ×印で消した行
          rows.push({ name: p.mark.text, fugo: code.text, dai: p.n, x: p.mark.x, xr: p.dai.x, y: p.dai.y, main: size.text });
        });
      });
    });
    pending.forEach(function (p) {
      if (p.done) return;
      var om = offsetMarkRow(texts, p.dai, p.n);
      if (om && !inX(om.x, om.y) && !inX(om.xr, om.y)) rows.push(om);
      else if (!om && p.onSite) onSite.push(p.onSite);
    });
    return { rows: rows, onSite: onSite };
  }
  // ×印(削除マーク)の範囲 [x0, x1, y0, y1]: 同じ長方形の対角線になる斜めの線2本(tdf-master-web の find_x_marks と同じ。角の誤差2)
  function xMarks(lines) {
    var diag = lines.filter(function (l) { var a = Math.atan2(l[3] - l[1], l[2] - l[0]) * 180 / Math.PI; a = ((a % 180) + 180) % 180; return !(a < 5 || a > 175 || Math.abs(a - 90) < 5); });
    var used = new Set(), out = [], close = function (p, q) { return Math.abs(p[0] - q[0]) < 2 && Math.abs(p[1] - q[1]) < 2; };
    // 総当たりをやめ、線の始点を2の升目に入れて、近い升目の線だけ比べる(元と同じく、i より後ろで一番若い j と組にする)
    var grid = new Map(), cell = function (x, y) { return Math.floor(x / 2) + ',' + Math.floor(y / 2); };
    diag.forEach(function (b, j) { var k = cell(b[0], b[1]); if (!grid.has(k)) grid.set(k, []); grid.get(k).push(j); });
    var near = function (pt) {
      var gx = Math.floor(pt[0] / 2), gy = Math.floor(pt[1] / 2), r = [];
      for (var dx = -1; dx <= 1; dx++) for (var dy = -1; dy <= 1; dy++) { var c = grid.get((gx + dx) + ',' + (gy + dy)); if (c) r.push.apply(r, c); }
      return r;
    };
    diag.forEach(function (a, i) {
      if (used.has(i)) return;
      var c1 = [a[0], a[3]], c2 = [a[2], a[1]];
      var js = near(c1).concat(near(c2)).filter(function (j) { return j > i; }).sort(function (x, y) { return x - y; });
      for (var m = 0; m < js.length; m++) {
        var j = js[m];
        if (used.has(j) || (m > 0 && js[m - 1] === j)) continue;
        var b = diag[j], p = [b[0], b[1]], q = [b[2], b[3]];
        if ((close(p, c1) && close(q, c2)) || (close(p, c2) && close(q, c1))) {
          used.add(i); used.add(j);
          out.push([Math.min(a[0], a[2]), Math.max(a[0], a[2]), Math.min(a[1], a[3]), Math.max(a[1], a[3])]);
          break;
        }
      }
    });
    return out;
  }

  // tdf-master-web の find_product_rows と同じ読み方(index.html の py-tdf-master-extractor):
  // 「N台」の左の直近3つを、左から 製品マーク・設計符号・サイズ とみなす。サイズだけは形で確かめる(SIZE_PATTERN)。
  // 設計符号とサイズの間に1文字の書き込みがあれば飛ばす。製品マークの文字の形は問わない(2Gc41A-CX1CY8・2G31-W内9 など)
  var RE_MW_SIZE = /^(2LS|2L|BBOX|BCP|BCR|BOX|BH|BT|CT|C|MHY|HFT|HYT|HF|HY|H|I|LH|L|P|SH|TH|[0-9]+φ|\[|角|□)[\-‐]?\s*[0-9]/;
  function masterWebRow(sameDesc, dai, nDai) {
    var row = sameDesc.slice().sort(function (a, b) { return a.x - b.x; });
    if (row.length < 3) return null;
    var sizeT = row[row.length - 1], codeT = row[row.length - 2], markT = row[row.length - 3];
    var before = row.slice(0, -1).filter(function (u) { return u.text.trim().length > 1; });
    if (before.length >= 2 && before.length < row.length - 1) { codeT = before[before.length - 1]; markT = before[before.length - 2]; }
    if (!RE_MW_SIZE.test(sizeT.text.normalize('NFKC').trim())) return null;
    if (RE_DAI.test(markT.text.normalize('NFKC').trim())) return null;
    return { name: markT.text, fugo: codeT.text, dai: nDai, x: markT.x, xr: dai.x, y: dai.y, main: sizeT.text };
  }

  // tdf-master-web の find_product_rows_offset_mark と同じ読み方(2026-11-20、EA1-1B-01):
  // 製品マークが「N台」の行から上下にずれた行や、2行の製品で設計符号・サイズを共有して2行の真ん中に書いた行。
  // 「N台」から左へ(同じ高さの直前の「N台」より右)、上下130以内の文字を見る。サイズとその左の設計符号(サイズと同じ高さ)があり、
  // さらに左で一番近い製品マークらしい文字を製品マークにする。製品マークは、同じ列の「N台」のうちこの「N台」に一番近いこと
  var RE_MARK_LIKE = /^[A-Za-z0-9]+(?:-[A-Za-z0-9]+)+$/;
  function offsetMarkRow(texts, dai, nDai) {
    var dais = texts.filter(function (u) { return RE_DAI.test(u.text); });
    var prev = dais.filter(function (d) { return d.x < dai.x && Math.abs(d.y - dai.y) < 15; }).reduce(function (a, d) { return a === null || d.x > a ? d.x : a; }, null);
    var win = texts.filter(function (u) { return u.x < dai.x && (prev === null || u.x > prev) && Math.abs(u.y - dai.y) <= 130 && !RE_DAI.test(u.text); });
    var sizes = win.filter(function (u) { return RE_MW_SIZE.test(u.text); });
    if (!sizes.length) return null;
    var size = sizes.slice().sort(function (a, b) { return Math.abs(a.y - dai.y) - Math.abs(b.y - dai.y) || b.x - a.x; })[0];
    var codes = win.filter(function (u) { return u.x < size.x && Math.abs(u.y - size.y) < 15; });
    if (!codes.length) return null;
    var code = codes.sort(function (a, b) { return b.x - a.x; })[0];
    var marks = win.filter(function (u) { return u.x < code.x && u !== size && RE_MARK_LIKE.test(u.text) && !RE_MW_SIZE.test(u.text); });
    if (!marks.length) return null;
    var mark = marks.sort(function (a, b) { return b.x - a.x; })[0];
    var col = dais.filter(function (d) { return Math.abs(d.x - dai.x) < 1; });
    var nearest = col.sort(function (a, b) { return Math.abs(a.y - mark.y) - Math.abs(b.y - mark.y); })[0];
    if (nearest !== dai) return null;
    return { name: mark.text, fugo: code.text, dai: nDai, x: mark.x, xr: dai.x, y: dai.y, main: size.text };
  }

  // 断面の見出し「A SEC」
  function sectionTitles(texts) {
    var out = [];
    texts.forEach(function (t) {
      if (t.text !== 'SEC') return;
      // 見出しの文字(A など)は SEC と同じ行(箱の縦の中央の差 0.6H 未満)で、SEC の左にすき間 0.4H〜2.7H(2026-12-19。前は記録の座標で y の差10未満・x の差 80〜260。
      // 回帰の198図面で答えが変わらない範囲: 縦 0.05〜1.2H、すき間の下限 0〜0.8H・上限 2〜3.5H)
      var H = tbH(t), l = texts.find(function (u) { var g = gapLR(u, t); return RE_SECKEY.test(u.text) && rowDy(u, t) < 0.6 * H && g > 0.4 * H && g < 2.7 * H; });
      if (l) out.push({ letter: l.text, x: l.x, y: t.y, sx: t.x, lt: l, st: t });
    });
    return out;
  }
  // 文字の下線(文字の箱の下の端から下へ 0.45H 以内・上へ 0.03H 以内で、文字の下に 0.3H 以上重なる横の線)。板の表記の引出線(leader)と同じ測り方。
  // 図面ごとに1回だけ調べて、L.ul(下線の Set)に入れる
  function markUnderlines(L, T) {
    if (L.ul) return; L.ul = new Set();
    var bs = T.filter(function (u) { return u.tb && u.text; }).map(function (u) { return { b: tbBox(u), h: tbH(u) }; }).sort(function (a, c) { return a.b.y0 - c.b.y0; });
    var hmax = bs.reduce(function (m, o) { return Math.max(m, o.h); }, 0);
    var lo = function (y) { var a = 0, c = bs.length; while (a < c) { var m = (a + c) >> 1; if (bs[m].b.y0 < y) a = m + 1; else c = m; } return a; };
    L.forEach(function (l) {
      if (Math.abs(l[1] - l[3]) >= 0.01) return;
      var y = l[1], x0 = Math.min(l[0], l[2]), x1 = Math.max(l[0], l[2]);
      for (var i = lo(y - 0.03 * hmax); i < bs.length && bs[i].b.y0 <= y + 0.45 * hmax; i++) {
        var o = bs[i], dy = o.b.y0 - y;
        if (dy >= -0.03 * o.h && dy <= 0.45 * o.h && Math.min(x1, o.b.x1) - Math.max(x0, o.b.x0) >= 0.3 * o.h) { L.ul.add(l); return; }
      }
    });
  }
  // 断面の図の範囲(2026-12-19 ユーザー指示「断面の決め方を作り直す」): 見出し(実際の文字の箱)の上にある図の線のまとまり。
  // 見出しの上・従来の窓(上へ2800・横1900)の中の線を、箱どうしのすき間 1H 以内でつなぎ、見出しの中央の真上にあるまとまりのうち一番下のものの外形の箱。
  // 文字の下線(markUnderlines)は図の線に入れない(下線と引出線で、隣の断面の符号の上まで範囲が伸びるため。26-14 N2B-05 の 2FL-304 の線)
  function sectionArea(s) {
    if (s.area !== undefined) return s.area;
    s.area = null;
    if (!s.lines || !s.lt || !s.lt.tb || !s.st.tb) return null;
    var A = tbBox(s.lt), B = tbBox(s.st), H = tbH(s.st);
    var hb = { x0: Math.min(A.x0, B.x0), x1: Math.max(A.x1, B.x1), y0: Math.min(A.y0, B.y0), y1: Math.max(A.y1, B.y1) }, hc = (hb.x0 + hb.x1) / 2;
    s.hb = hb;
    markUnderlines(s.lines, s.texts);
    var c = [];
    s.lines.forEach(function (l) {
      if (s.lines.ul.has(l)) return;
      var x0 = Math.min(l[0], l[2]), x1 = Math.max(l[0], l[2]), y0 = Math.min(l[1], l[3]), y1 = Math.max(l[1], l[3]);
      if (y0 < hb.y1 || y1 > hb.y0 + 2800 || x1 < hc - 1900 || x0 > hc + 1900) return;
      c.push({ x0: x0, x1: x1, y0: y0, y1: y1 });
    });
    var g = H, n = c.length, par = c.map(function (_, i) { return i; });
    var root = function (i) { while (par[i] !== i) { par[i] = par[par[i]]; i = par[i]; } return i; };
    for (var i = 0; i < n; i++) for (var j = i + 1; j < n; j++) {
      var a = c[i], b = c[j];
      if (Math.max(0, a.x0 - b.x1, b.x0 - a.x1) <= g && Math.max(0, a.y0 - b.y1, b.y0 - a.y1) <= g) par[root(i)] = root(j);
    }
    var comp = {};
    c.forEach(function (l, i) { var r = root(i), b = comp[r] || (comp[r] = { x0: Infinity, x1: -Infinity, y0: Infinity, y1: -Infinity });
      b.x0 = Math.min(b.x0, l.x0); b.x1 = Math.max(b.x1, l.x1); b.y0 = Math.min(b.y0, l.y0); b.y1 = Math.max(b.y1, l.y1); });
    var cs = Object.keys(comp).map(function (k) { return comp[k]; }), low = function (e) { return cs.filter(function (b) { return b.x0 <= hc + e && b.x1 >= hc - e; }).sort(function (a, b) { return a.y0 - b.y0; })[0]; };
    s.area = low(0) || low(0.5 * H) || null;   // 真上に無ければ 0.5H まで横にずれたもの(2026-12-21、EB3-3B-13 の「あ SEC」は図の右端 17954・見出しの中央 17955 で1だけ外れていた)
    return s.area;
  }
  // 引出線の先の断面(2026-12-21): 文字の下線(文字の箱の下 0.45H 以内)か、文字のすぐ上の線(箱の上 0.6H 以内。表記の下線の下に書いた符号)から、
  // つながる線(端が 1 以内)を3本までたどり、先の端が入っている断面の図の範囲。先が2つ以上の断面に入るときは決めない
  function leaderSection(t, titles, ok) {
    var hit = leaderHits(t, titles).filter(ok);
    return hit.length === 1 ? hit[0] : null;
  }
  // 引出線の先の図の範囲が入っている断面の一覧(見出しの窓で絞る前。文字ごとに1回だけたどって覚えておく)
  function leaderHits(t, titles) {
    if (!(titles.length && titles[0].lines)) return [];   // 線がまだ無いときは覚えない
    var memo = titles.lh || (titles.lh = new Map()); if (memo.has(t)) return memo.get(t);
    var r = leaderHits0(t, titles); memo.set(t, r); return r;
  }
  // 線の端点を1mmの升目で引く索引。(x, y) から1未満にあり得る線だけを、元の並び順で返す
  function endIndex(L) {
    var ix = new Map();
    L.forEach(function (l, i) { for (var e = 0; e < 4; e += 2) { var k = Math.floor(l[e]) * 4194304 + Math.floor(l[e + 1]), a = ix.get(k); if (a) a.push(i); else ix.set(k, [i]); } });
    return function (x, y) {
      var r = [], fx = Math.floor(x), fy = Math.floor(y);
      for (var dx = -1; dx <= 1; dx++) for (var dy = -1; dy <= 1; dy++) { var a = ix.get((fx + dx) * 4194304 + fy + dy); if (a) for (var i = 0; i < a.length; i++) r.push(a[i]); }
      if (r.length > 1) { r.sort(function (p, q) { return p - q; }); r = r.filter(function (v, i) { return !i || v !== r[i - 1]; }); }
      return r.map(function (i) { return L[i]; });
    };
  }
  function leaderHits0(t, titles) {
    var L = titles.length && titles[0].lines; if (!L) return [];
    var ix = titles.epi;
    if (!ix) {
      ix = titles.epi = new Map();
      L.forEach(function (l, i) { [[l[0], l[1]], [l[2], l[3]]].forEach(function (e) { var k = Math.round(e[0]) + ',' + Math.round(e[1]); (ix.get(k) || ix.set(k, []).get(k)).push(i); }); });
    }
    var near = function (x, y) { var r = []; for (var dx = -1; dx <= 1; dx++) for (var dy = -1; dy <= 1; dy++) { var a = ix.get(Math.round(x + dx) + ',' + Math.round(y + dy)); if (a) r = r.concat(a); } return r; };
    var B = tbBox(t), H = tbH(t);
    var hz = function (l) { return Math.abs(l[1] - l[3]) < 0.01 && Math.min(Math.max(l[0], l[2]), B.x1) - Math.max(Math.min(l[0], l[2]), B.x0) >= 0.3 * H; };
    var HZ = titles.hzs || (titles.hzs = L.map(function (l, i) { return i; }).filter(function (i) { return Math.abs(L[i][1] - L[i][3]) < 0.01; }).sort(function (a, b) { return L[a][1] - L[b][1] || a - b; }));
    var inY = function (y0, y1) {   // 横の線のうち y が y0〜y1 のもの(元の並び順)
      var lo = 0, hi = HZ.length; while (lo < hi) { var m = (lo + hi) >> 1; if (L[HZ[m]][1] < y0) lo = m + 1; else hi = m; }
      var r = []; for (var k = lo; k < HZ.length && L[HZ[k]][1] <= y1; k++) r.push(HZ[k]);
      return r.sort(function (a, b) { return a - b; }).map(function (i) { return L[i]; });
    };
    var uls = inY(B.y0 - 0.45 * H - 1e-9, B.y0 + 0.03 * H + 1e-9).filter(function (l) { var d = B.y0 - l[1]; return hz(l) && d >= -0.03 * H && d <= 0.45 * H; });
    if (!uls.length) uls = inY(B.y1 - 1e-9, B.y1 + 0.6 * H + 1e-9).filter(function (l) { var d = l[1] - B.y1; return hz(l) && d >= 0 && d <= 0.6 * H; });
    if (!uls.length) return [];
    var cand = titles.filter(function (s) { return sectionArea(s); }), hit = [];
    uls.forEach(function (u) {
      var li = titles.lix || (titles.lix = new Map(L.map(function (l, i) { return [l, i]; })));
      var seen = new Set([li.get(u)]), fr = [[u[0], u[1]], [u[2], u[3]]];
      for (var hop = 0; hop < 3 && fr.length; hop++) {
        var nx = [];
        fr.forEach(function (e) {
          near(e[0], e[1]).forEach(function (i) {
            if (seen.has(i)) return; seen.add(i);
            var l = L[i]; if (Math.abs(l[1] - l[3]) < 0.01) return;   // 横の線(ほかの表記の下線・図の線)はたどらない
            var far = Math.hypot(l[0] - e[0], l[1] - e[1]) < 2 ? [l[2], l[3]] : [l[0], l[1]];
            cand.forEach(function (s) { var M = s.area; if (far[0] >= M.x0 && far[0] <= M.x1 && far[1] >= M.y0 && far[1] <= M.y1 && hit.indexOf(s) < 0) hit.push(s); });
            nx.push(far);
          });
        });
        fr = nx;
      }
    });
    return hit;
  }
  // 図と見出しの間の断面(2026-12-21): 文字の箱が断面の図の範囲の下の端より下・見出しの上の端より上にあり、文字の中央が範囲の左右 1H 以内(図の下の寸法・梁の名前)
  function betweenSection(t, titles, ok) {
    var B = tbBox(t), H = tbH(t), mx = (B.x0 + B.x1) / 2;
    var c = titles.filter(function (s) { var M = ok(s) && s.area; return M && mx >= M.x0 - H && mx <= M.x1 + H && B.y1 <= M.y0 && B.y0 >= s.hb.y1; });
    return c.sort(function (a, b) { return (a.area.y0 - B.y1) - (b.area.y0 - B.y1); })[0] || null;
  }
  // 見出しと同じ行の断面(2026-12-21): 文字の箱の縦の中央が見出しの行(見出しの箱の縦の中央との差 0.6H 未満)で、文字の中央が図の範囲の左右 1H 以内(見出しの横に書いた梁・部材の名前)
  function headRowSection(t, titles) {
    var B = tbBox(t), H = tbH(t), mx = (B.x0 + B.x1) / 2, my = (B.y0 + B.y1) / 2;
    if (titles.some(function (s) { return t === s.lt || t === s.st; })) return null;
    var c = titles.filter(function (s) { var M = sectionArea(s); return M && Math.abs(my - (s.hb.y0 + s.hb.y1) / 2) < 0.6 * H && Math.abs(mx - (s.hb.x0 + s.hb.x1) / 2) <= 1900 && mx >= M.x0 - H && mx <= M.x1 + H; });
    return c.length === 1 ? c[0] : null;
  }
  // 重ねて書いた文字のかたまり(2026-12-21): 文字の箱どうしが横に 0.3H 以上重なり、縦のすき間が 0.8H 以内で上下につながる文字(自分を含む)
  function textStack(t, T) {
    var memo = T.stk || (T.stk = new Map()); if (memo.has(t)) return memo.get(t);
    var ys = T.stkY || (T.stkY = T.filter(function (u) { return u.tb && u.text; }).map(function (u) { return { u: u, b: tbBox(u) }; }).sort(function (a, b) { return a.b.y0 - b.b.y0; }));
    var maxH = T.stkH || (T.stkH = ys.reduce(function (m, o) { return Math.max(m, o.b.y1 - o.b.y0); }, 0));
    var out = [t], inOut = new Set([t]), q = [t];
    while (q.length) {
      var a = q.pop(), A = tbBox(a), H = tbH(a);
      // 縦のすき間の条件(-0.1H〜0.8H)に入りうるのは、箱の下の端が A の上の端 + 0.8H 以下で、上の端が A の下の端 - 0.8H 以上のものだけ
      var lo = 0, hi = ys.length, y0min = A.y0 - 0.8 * H - maxH - 1;
      while (lo < hi) { var m = (lo + hi) >> 1; if (ys[m].b.y0 < y0min) lo = m + 1; else hi = m; }
      for (var k = lo; k < ys.length && ys[k].b.y0 <= A.y1 + 0.8 * H + 1; k++) (function (u, U) {
        if (inOut.has(u)) return;
        var g = Math.max(U.y0 - A.y1, A.y0 - U.y1);
        if (g >= -0.1 * H && g <= 0.8 * H && Math.min(A.x1, U.x1) - Math.max(A.x0, U.x0) >= 0.3 * H) { out.push(u); inOut.add(u); q.push(u); }
      })(ys[k].u, ys[k].b);
    }
    out.forEach(function (u) { memo.set(u, out); });   // 同じかたまりの文字は同じ答え(図面ごとに1回だけ数える)
    return out;
  }
  // 重ねて書いた文字の引出線の断面(2026-12-21): かたまりの中のほかの文字の引出線の先の断面が1つだけなら、その断面(表記の上・下に書き足した「捨てPL」「(2面取付)」。26-14 N3B-16・N1C-11)
  function stackSection(t, titles, ok) {
    var T = titles.length && titles[0].texts, hit = []; if (!T) return null;
    textStack(t, T).forEach(function (u) { if (u === t) return; var s = leaderSection(u, titles, ok); if (s && hit.indexOf(s) < 0) hit.push(s); });
    return hit.length === 1 ? hit[0] : null;
  }
  // 図の横の書き込みの断面(2026-12-21): 図の範囲の左か右に、左端をそろえて3行以上重ねて書いた文字のかたまり(図の横に並べた部材の説明。26-14 N1P-1・N1P-2 のベースPL)。
  // かたまりの文字の縦の中央がすべて範囲の上下の中にあり、範囲とのすき間が 8H 以内で、そのすき間を横切る線が無いとき、その断面
  function sideSection(t, titles, ok) {
    var T = titles.length && titles[0].texts, L = titles.length && titles[0].lines; if (!T || !L) return null;
    var B = tbBox(t), H = tbH(t);
    var all = T.boxes || (T.boxes = T.filter(function (u) { return u.tb && u.text; }).map(function (u) { return { b: tbBox(u), h: tbH(u) }; }));
    var col = all.filter(function (o) { return Math.abs(o.b.x0 - B.x0) < 0.5 * H && Math.abs(o.h - H) < 0.1 * H; })
      .map(function (o) { return o.b; }).sort(function (a, b) { return a.y0 - b.y0; });
    var k = col.findIndex(function (b) { return Math.abs(b.y0 - B.y0) < 0.01 && Math.abs(b.x1 - B.x1) < 0.01; }); if (k < 0) return null;
    var lo = k, hi = k;
    while (lo > 0 && col[lo].y0 - col[lo - 1].y1 <= 0.8 * H) lo--;
    while (hi < col.length - 1 && col[hi + 1].y0 - col[hi].y1 <= 0.8 * H) hi++;
    if (hi - lo < 2) return null;
    var blk = col.slice(lo, hi + 1), bx0 = Math.min.apply(null, blk.map(function (b) { return b.x0; })), bx1 = Math.max.apply(null, blk.map(function (b) { return b.x1; }));
    var c = titles.filter(function (s) {
      var M = ok(s) && s.area; if (!M) return false;
      if (!blk.every(function (b) { var my = (b.y0 + b.y1) / 2; return my >= M.y0 && my <= M.y1; })) return false;
      var gx0 = M.x1 < bx0 ? M.x1 : bx1, gx1 = M.x1 < bx0 ? bx0 : M.x0;
      if (gx1 - gx0 <= 0 || gx1 - gx0 > 8 * H) return false;
      var ex = 0.01;
      return !L.some(function (l) { return blk.some(function (b) {
        var x0 = Math.min(l[0], l[2]), x1 = Math.max(l[0], l[2]), y0 = Math.min(l[1], l[3]), y1 = Math.max(l[1], l[3]);
        return x1 > gx0 + ex && x0 < gx1 - ex && y1 >= b.y0 && y0 <= b.y1;
      }); });
    });
    return c.length === 1 ? c[0] : null;
  }
  // 断面図の中の表記がどの断面かを決める(見出しは図の下にある)
  // 1. 文字(実際の文字の箱の中央)が断面の図の範囲(sectionArea)に入っていれば、その断面。範囲が重なる断面どうし(2つの図が線でつながっている)は、
  //    見出しの中央に横で近いほう(2026-12-19 ユーザー指示「断面の決め方を作り直す」。26-12 OSR 3G-03 の X断面の左の余白の符号・26-14 N2B-05 の D断面の <ABR1>)
  // 2. 範囲のすぐ外(文字の箱と範囲のすき間が文字の高さ 1H 以内)の文字は、その断面(2026-12-21 ユーザー指示「断面の範囲に入らない文字を減らす」)。
  //    図の横・上下に書いた寸法の数字や、引出線で図を指す表記・その下の符号。すき間が一番小さい範囲、同じなら見出しの中央に横で近いほう。
  //    従来の窓(見出しから上へ2800・横1900)の中の文字だけ(図の範囲が立面図までつながった断面〈3G-08 の B・3B-13 の R〉が、立面図の寸法を拾うため)。
  //    回帰の198図面で結果が変わらない範囲は 0.25〜6H(3G-03 の右の OGALR27・PL-9 → X断面、2L-65x65x6 → S断面 で L-65x65x6 の備考が ACW下地 だけになる。10H で 3G-08 が変わる)
  //    文字の無い点(線の中点・引出線の先・表記の位置など)も、範囲とのすき間がその断面の見出しの文字の高さ 1H 以内なら、その断面(2026-12-21。
  //    回帰の198図面は 0.25〜25H で結果が変わらない。判定が別の断面に変わる点は4つで、絵で見てすべて引出線の先の図の断面)
  // 3. 範囲から離れた文字は、表記の下線から引出線をたどった先の図の断面(leaderSection)、なければ図の下の端と見出しの間にある文字はその断面(betweenSection)
  //    (2026-12-21 ユーザー指示「引出線をたどる決まりと図と見出しの間の決まり」。どちらも従来の窓の中の断面だけ。判定が変わったのは11図面・16か所で、
  //    絵で見てすべて引出線の先の図の断面。回帰の198図面は全件一致)
  //    続けて、見出しと同じ行で図の真下の文字(headRowSection)、重ねて書いた文字の引出線の先(stackSection)、図の横に左端をそろえて3行以上書いたかたまり(sideSection)
  //    (2026-12-21 ユーザー指示「残りの文字を『どの断面でもない』にする」。判定が変わったのは図面の絵で見てすべて新しいほうが正しい)
  // 4. 文字の箱のある文字は、どれにも当たらなければ「どの断面でもない」(null。立面図・平面図の文字、製品の行、旗など。2026-12-21 に従来の近さの決め方をやめた)。
  // 5. 文字の無い点は、文字の書き始めの位置ちょうどならその文字の断面、そうでなければ null(2026-12-21 に従来の近さの決め方をやめた)。
  //    文字の箱の無い写しも、同じ位置の同じ文字があればその文字の断面(2026-12-21)。無ければ同じ位置の別の文字の断面、それも無ければ null(2026-12-22)
  // 点・写しと同じ書き始めの位置にある文字の箱のある文字(文字の無い点はどの文字でも、写しは同じ文字か <文字>)
  function textAtStart(t, titles) {
    if (t.tb) return null;
    var TT = titles.length && titles[0].texts; if (!TT) return null;
    var at = TT.startAt || (TT.startAt = new Map());   // 書き始めの位置 → 文字
    if (!at.size) TT.forEach(function (u) { if (u.tb && u.text) { var k = Math.round(u.x) + ',' + Math.round(u.y); (at.get(k) || at.set(k, []).get(k)).push(u); } });
    return (at.get(Math.round(t.x) + ',' + Math.round(t.y)) || []).filter(function (u) {
      return Math.abs(u.x - t.x) < 0.5 && Math.abs(u.y - t.y) < 0.5 && (!t.text || u.text === t.text || u.text === '<' + t.text + '>');
    })[0] || null;
  }
  function sectionOf(t, titles) {
    if (!(titles.length && titles[0].lines)) return sectionOf0(t, titles);
    var memo = titles.so || (titles.so = { obj: new Map(), key: new Map() });
    if (t.tb) { if (memo.obj.has(t)) return memo.obj.get(t); var r = sectionOf0(t, titles); memo.obj.set(t, r); return r; }
    var k = t.x + ',' + t.y + ',' + (t.text || '');
    if (memo.key.has(k)) return memo.key.get(k);
    var r2 = sectionOf0(t, titles); memo.key.set(k, r2); return r2;
  }
  function sectionOf0(t, titles) {
    var p = t.text && t.tb ? tbMid(t) : { x: t.x + (t.text ? 18 * t.text.length : 0), y: t.y };
    var ok = function (s) { return sectionArea(s) && p.y > s.hb.y1; };
    var ins = titles.filter(function (s) { var M = ok(s) && s.area; return M && p.x >= M.x0 && p.x <= M.x1 && p.y >= M.y0 && p.y <= M.y1; });
    if (ins.length) {
      var set = ins.slice();
      ins.forEach(function (s) { titles.forEach(function (u) {
        if (set.indexOf(u) < 0 && ok(u) && Math.min(s.area.x1, u.area.x1) > Math.max(s.area.x0, u.area.x0) && Math.min(s.area.y1, u.area.y1) > Math.max(s.area.y0, u.area.y0)) set.push(u);
      }); });
      var hcx = function (s) { return (s.hb.x0 + s.hb.x1) / 2; };
      return set.sort(function (a, b) { return Math.abs(p.x - hcx(a)) - Math.abs(p.x - hcx(b)) || (p.y - a.hb.y1) - (p.y - b.hb.y1); })[0];
    }
    if (t.text && t.tb) {
      var B = tbBox(t), g = tbH(t), cw = t.x + 18 * t.text.length;
      var near = titles.filter(function (s) {
        var M = ok(s) && s.area, dw = t.y - s.y;
        return M && dw > 0 && dw <= 2800 && Math.abs(cw - (s.x + s.sx) / 2) <= 1900 && B.x1 >= M.x0 - g && B.x0 <= M.x1 + g && B.y1 >= M.y0 - g && B.y0 <= M.y1 + g;
      });
      if (near.length) {
        var gap = function (s) { var M = s.area; return Math.max(0, M.x0 - B.x1, B.x0 - M.x1, M.y0 - B.y1, B.y0 - M.y1); };
        var hx = function (s) { return (s.hb.x0 + s.hb.x1) / 2; };
        return near.sort(function (a, b) { return gap(a) - gap(b) || Math.abs(p.x - hx(a)) - Math.abs(p.x - hx(b)); })[0];
      }
    }
    if (!t.text) {
      var nearP = titles.filter(function (s) {
        var M = ok(s) && s.area, dw = t.y - s.y, gp = tbH(s.st);
        return M && dw > 0 && dw <= 2800 && Math.abs(t.x - (s.x + s.sx) / 2) <= 1900 && p.x >= M.x0 - gp && p.x <= M.x1 + gp && p.y >= M.y0 - gp && p.y <= M.y1 + gp;
      });
      if (nearP.length) {
        var gapP = function (s) { var M = s.area; return Math.max(0, M.x0 - p.x, p.x - M.x1, M.y0 - p.y, p.y - M.y1); };
        return nearP.sort(function (a, b) { return gapP(a) - gapP(b) || Math.abs(p.x - (a.hb.x0 + a.hb.x1) / 2) - Math.abs(p.x - (b.hb.x0 + b.hb.x1) / 2); })[0];
      }
    }
    if (t.text && t.tb) {
      var cw3 = t.x + 18 * t.text.length;
      var okw = function (s) { var dw = t.y - s.y; return ok(s) && dw > 0 && dw <= 2800 && Math.abs(cw3 - (s.x + s.sx) / 2) <= 1900; };   // 従来の窓の中の断面だけ
      var s3 = leaderSection(t, titles, okw) || betweenSection(t, titles, okw) || headRowSection(t, titles) || stackSection(t, titles, okw) || sideSection(t, titles, okw);
      return s3;   // 文字の箱のある文字は、ここまでの決まりのどれにも当たらなければ「どの断面でもない」(2026-12-21。従来の見出しからの近さはもう使わない)
    }
    // 文字の無い点は、文字の書き始めの位置ちょうど(板の表記の位置 lb.sx・sy など)ならその文字の断面、そうでなければ「どの断面でもない」
    // (2026-12-21 ユーザー指示「文字の無い点の古い決め方をやめる」。古い近さで決めていた点 約2,500 のうち、判定が別の断面に変わったのは21か所で、
    //  どれも表記の位置〈N3G-23・N2G-10 の PL-9x200、4G-08 の PL-6x115、3G-03 の右の PL-9 など〉。絵で見てすべて引出線の先の図の断面。回帰の198図面は全件一致)
    var tx = textAtStart(t, titles);
    if (!t.text) return tx ? sectionOf(tx, titles) : null;
    // 文字の箱の無い写しの文字(板の符号の写し {x, y, text: lb.mark})は、同じ位置の同じ文字(<符号> の書き方も)があれば、その文字の断面
    // (2026-12-21 ユーザー指示「板の符号の写しに文字の箱を付ける」。写し 2,888か所のうち判定が別の断面に変わったのは39か所で、#2060 で絵で確かめた符号の文字と同じ。
    //  結果が変わったのは 26-12 OSR 3B-14 の PL-6 OBRY79 だけ: DK1断面〈デッキ受け〉の数で5枚 → A断面の1枚。ユーザー回答「OBRY79 は1枚。5枚が間違い。
    //  DK1断面はリブPLの断面で OBBY6 が5枚」)
    if (tx) return sectionOf(tx, titles);
    // 同じ文字が見つからない写し(書き始めを別の文字に合わせた写し)は、その位置ちょうどに書き始めのある文字の断面。無ければ「どの断面でもない」
    // (2026-12-22 ユーザー指示「元の文字が見つからない板の符号の写し7件を直して」。従来の見出しの中央からの近さをやめた。回帰202図面で9か所:
    //  3B-01・3B-04 の縦に並んだ符号〈OBBY92〜95 など。位置は一番下の符号〉、N1C-4・N1C-7 の AC1S〈位置は <AC1>〉、N3G-16 の AGSA4〈位置は サイドPL-25〉。
    //  どれも従来の近さと同じ断面〈DK1・DK2・DK3・null〉で、結果は変わらない)
    var ty = textAtStart({ x: t.x, y: t.y, text: '' }, titles);
    return ty ? sectionOf(ty, titles) : null;
  }

  // 板の表記(GPL-9 と KG1 の組)。表記は引出線の上にあり、符号は線の下か線の端の近くにある。
  // 線(なければ表記の位置)と符号の中心の距離が近いもの同士を1対1で組にする。(めっき)は線の下にあればその板
  function plateLabels(texts, hlines, titles, allLines) {
    function leader(s) {
      // 文字と同じ高さに引いた引出線も(2026-11-27、26-14 N2G-03 の右端の「サイドPL-28」は引出線が文字の高さちょうど)
      // 引出線が文字の左だけにあり、文字の書き始めで終わるもの(N2G-13 の「L=129.8 捨てPL-12x120」)も
      // 実際の文字の箱で測る(2026-12-19): 線が文字の下の端から下へ高さの0.45倍以内にあり、文字の下に高さの0.3倍以上重なるもの
      var b = tbBox(s), H = tbH(s);
      var c = hlines.filter(function (h) {
        var dy = b.y0 - h.y; if (dy < (s.pre ? -0.02 : 0.03) * H || dy > 0.45 * H) return false;
        if (Math.min(h.x1, b.x1) - Math.max(h.x0, b.x0) >= 0.3 * H) return true;
        return s.pre && h.x1 >= b.x0 - 0.06 * H && h.x1 <= b.x0 + 0.3 * H;
      }).sort(function (a, c2) { return (b.y0 - a.y) - (b.y0 - c2.y); });
      return c[0] || null;
    }
    function center(t) { return tbMid(t); }
    // 符号の中心から、表記の引出線(なければ表記の文字の箱)までの距離
    function dSeg(p, h, s) { return h ? ptSegGap(p, h) : ptBoxGap(p, tbBox(s)); }
    // 頭に言葉の付いた板(2026-11-27 ユーザー指示「頭の言葉を外して PL-9 などで拾う」、26-14 の梁: リブPL-9・返しPL-6・サイドPL-28・カバーPL-9・Cov.PL-9・捨てPL-12x120)
    var sizes = texts.map(function (t) { if (/^G\.PL-/.test(t.text)) return Object.assign({}, t, { text: 'GPL-' + t.text.slice(5), pre: 'G.', orig: t });   // 「G.PL-9」= GPL-9(N2G-22 目隠しルーバー <AGA30M>)
      var a = /^(リブ|返し|サイド|カバー|Cov\.|捨て|ファスナー)((?:[0-9]+)?G?PL-.+)$/.exec(t.text); return a && RE_PLATE.test(a[2]) ? Object.assign({}, t, { text: a[2], pre: a[1], orig: t }) : t; })
      .filter(function (t) { return RE_PLATE.test(t.text); }).map(function (s) { return { t: s, h: leader(s) }; });
    // 「PL-12x120」のすぐ横(同じ高さ・600以内)の「L=129.8」は長さ(N2G-13 の 捨てPL-12x120 <AGAR45>)
    function withLen(t) {
      var sz = plateSize(t.text);
      if (!/^G?PL-[0-9.]+x[0-9.]+$/.test(sz)) return sz;
      var lq = lenLabelOf(texts, t.orig || t);
      return lq ? sz + 'x' + lenVal(lq) : sz;
    }
    // サイドPL は1つの端部でフランジ面に2か所 × 上下 = 4枚(2026-11-27 ユーザー指示、<AGSA1>)
    function cntOf(t) { return t.pre === 'サイド' ? 4 : plateCount(t.text); }
    // 山括弧の符号(2026-11-27、26-14 N2G-01 の A断面の「GPL-9 <AG28>」、平面図の <AGSA1> など): 括弧を外して符号として読む
    // (「<TS190>」はサヤ管の長さの凡例(2G-01)で金物の符号ではない)
    var marks = texts.map(function (t) { var a = /^<([A-Z][A-Z0-9]*(?:-[A-Z0-9]+)*)>$/.exec(t.text); return a && !/^TS[0-9]/.test(a[1]) ? Object.assign({}, t, { text: a[1] }) : t; })
      // 「EV-2」は平面図の EV の位置の四角の名前で、符号ではない(2026-12-01、26-16 EB3-3B-11)
      .filter(function (t) { return RE_MARK.test(t.text) && !RE_NOT_MARK.test(t.text) && !RE_PLATE.test(t.text) && !/^EV-[0-9]+$/.test(t.text); });
    // 斜めの線で消した符号(中止)は、そば(1500以内)に代わりの符号(同じ符号 + 英字1文字)があれば使わない
    // (2026-12-01 ユーザー回答「ABE10 は斜め線が入っているので拾わなくて良い(中止になったもの)」、26-14 N2B-16 の c・d断面 → ABE10A)
    // 代わりの符号が1つだけ書いてあり、消した符号が2つあるときは、どちらも代わりの符号の板(ユーザー回答「マークは1つになっているが枚数は2枚」)
    if (allLines) marks = marks.map(function (m) {
      var mc = tbMid(m), H = tbH(m);   // 斜めの線の真ん中が符号の文字の中心のそば(横は高さの1.7倍、縦は高さの0.9倍未満)
      var dgs = allLines.dgStrike || (allLines.dgStrike = allLines.filter(function (l) { var n = Math.hypot(l[2] - l[0], l[3] - l[1]); return !(n < 200 || n > 700 || Math.abs(l[2] - l[0]) < 100 || Math.abs(l[3] - l[1]) < 50); }));
      var struck = dgs.some(function (l) {
        return Math.abs((l[0] + l[2]) / 2 - mc.x) < 1.7 * H && Math.abs((l[1] + l[3]) / 2 - mc.y) < 0.9 * H;
      });
      var rep = struck && marks.filter(function (o) { return o.text.length === m.text.length + 1 && o.text.indexOf(m.text) === 0 && /[A-Z]$/.test(o.text) && dist(o, m) < 1500; })[0];
      return rep ? Object.assign({}, m, { text: rep.text }) : m;
    });
    var mekkis = texts.filter(function (t) { return /めっき/.test(t.text); });
    var pairs = [];
    // (「文字と同じ高さで書き始めから右へ伸びる下線でも測る」〈2026-12-14、26-14 N3G-11 の <AGAR34>〉は、符号の中心を実際の文字の位置で測ると要らなくなったので外した。2026-12-19)
    // 組にする近さ: 符号の文字の中心から、表記の引出線(なければ表記の文字の箱)まで、表記の文字の高さの5倍(90 → 450)未満
    // (2026-12-19 実際の文字の位置に置き換え。前は「左下基準のつもりの x + 18 × 文字数」から 420 未満。回帰の198図面で 430〜490 なら同じ結果)
    sizes.forEach(function (s) { marks.forEach(function (m) { var d = dSeg(center(m), s.h, s.t); if (d < 5 * tbH(s.t)) pairs.push({ s: s, m: m, d: d }); }); });
    pairs.sort(function (a, b) { return a.d - b.d; });
    var us = new Set(), um = new Set(), out = [];
    // 近い順に組にすると相手の無くなる符号があるときは、組を1つ付け替えて組を増やす(2026-12-01、26-14 N2B-03 N3: ABG11K が「PL-16x200」と組になり ABG6 が漏れていた。
    // ABG6 = PL-16x200・ABG11K = PL-16x545)。付け替えるのは、取られた表記の相手の符号が、まだ空いている別の表記(上の近さの範囲内)と組になれるときだけ
    (function () {
      var bySz = new Map(), taken = new Set(), tm = new Set();
      pairs.forEach(function (p) { if (taken.has(p.s) || tm.has(p.m)) return; taken.add(p.s); tm.add(p.m); bySz.set(p.s, p); });
      var fix = [];
      marks.forEach(function (m) {
        if (tm.has(m)) return;
        pairs.filter(function (p) { return p.m === m; }).some(function (p) {
          var cur = bySz.get(p.s); if (!cur) return false;
          // 英字の頭が同じ符号どうしだけ(WB3-3G-12: 「EV-5」が MG225 の GPL-12 を取っていた)
          // 英字の頭2文字で比べる(2026-12-01、26-16 EB3-3B-11 の NBE13(GPL)と NBER26(PL)。頭の違う EV と MG などは今までどおり付け替えない)
          var hd = function (t) { return (/^[A-Z]{1,2}/.exec(t) || [''])[0]; };
          if (hd(m.text) !== hd(cur.m.text)) return false;
          // (「今の組の符号が引出線のすぐそば〈100未満〉なら付け替えない」〈2026-12-14、26-14 N3G-11 の <AGAR34>〉は、実際の文字の位置で測ると要らなくなったので外した。2026-12-19)
          var alt = pairs.filter(function (q) { return q.m === cur.m && !taken.has(q.s); })[0];
          if (!alt) return false;
          bySz.set(p.s, p); bySz.set(alt.s, alt); taken.add(alt.s); tm.add(m); fix.push(p, alt); return true;
        });
      });
      if (fix.length) { var keep = pairs.filter(function (p) { return bySz.get(p.s) === p; }); pairs.length = 0; keep.forEach(function (p) { pairs.push(p); }); }
    })();
    // 2つの組の相手を入れ替えると近さの合計が短くなるなら入れ替える(2026-12-15 ユーザー指摘「A断面の ABE4 は GPL-16」、26-14 N3B-31:
    // 近い順だと ABE4 が上の「PL-16」の線の端(181)に取られ、PL-16 の上の ABR34 が GPL-16(403)へ回っていた。入れ替えると 584 → 496)
    (function () {
      var hd = function (t) { return (/^[A-Z]{1,2}/.exec(t) || [''])[0]; };
      var cho = [], cs = new Set(), cm = new Set();
      pairs.forEach(function (p) { if (cs.has(p.s) || cm.has(p.m)) return; cs.add(p.s); cm.add(p.m); cho.push(p); });
      var find = function (s, m) { return pairs.filter(function (q) { return q.s === s && q.m === m; })[0]; };
      var sw = 0;
      for (var i = 0; i < cho.length; i++) for (var j = i + 1; j < cho.length; j++) {
        var a = cho[i], b = cho[j];
        if (hd(a.m.text) !== hd(b.m.text)) continue;
        var a2 = find(a.s, b.m), b2 = find(b.s, a.m);
        if (!a2 || !b2 || a2.d + b2.d >= a.d + b.d) continue;
        cho[i] = a2; cho[j] = b2; sw++;
      }
      if (sw) { pairs.length = 0; cho.forEach(function (p) { pairs.push(p); }); }
    })();
    pairs.forEach(function (p) {
      if (us.has(p.s) || um.has(p.m)) return;
      us.add(p.s); um.add(p.m);
      var h = p.s.h, mek;
      if (h) mek = mekkis.some(function (k) { var dy = h.y - k.y; return (dy > 0 ? dy < 160 : -dy <= 155) && k.x >= h.x0 - 30 && k.x <= h.x1; });
      else mek = mekkis.some(function (k) { return dist(k, p.m) < 150; });
      out.push({ size: withLen(p.s.t), cnt: cntOf(p.s.t), mark: p.m.text, x: p.m.x, y: p.m.y, sx: p.s.t.x, sy: p.s.t.y, mekki: mek });
    });
    // まだ組にならない表記と符号(2026-12-15 まとめ直し。決まりを図面ごとに足していた12の決まりを、引出線をたどる1つの読み方にした):
    // 表記の範囲 = 文字の箱 + 文字に触れる横の線(引出線・文字の下線・書き始めで終わる線)。
    // 空いている符号の文字の箱から範囲までの近さで、互いに一番近い相手どうしを近い順に組にする。組にする範囲(H = 表記の文字の高さ。多くは90):
    //  横 5H 未満。縦は、符号が線の真上・真下(横に重なる)なら符号の中心まで 3H 未満、横にずれていれば上 3H 未満・下 2H 未満
    //  (2026-12-19 実際の文字の位置に置き換え。前は文字数 × 36 の幅と記録の座標で 横700・縦350・上300・下200。
    //   置き換え後は上の組(近さ 5H 未満)でほとんどが組になり、ここで組になるのは回帰の198図面で14組。横 300〜720・縦 90〜360 なら同じ結果)
    //  組にしないもの: 継手の DJ18・梁の TB489 は符号の形でないもの(RE_NOT_MARK)にした(2026-12-19)。HBJ194 は範囲の外
    // 元の決まりの図面: 2G-01・WB3-3G-12・EB3-RG-14・NM2B-04/05・NM3B-01/06・N2B-07・N2B-34・N2B-16・N2B-27・N2B-05・N3G-07・N3G-24・N3G-11・N3G-13・NM3B-02・N3G-17・N3G-21・N3G-25
    // (2026-12-19 実際の文字の位置に置き換え: 範囲の文字は文字の箱、符号は文字の箱の横の範囲と中心の高さ)
    function zoneOf(sz) {
      var t = sz.t, b = tbBox(t), H = tbH(t), segs = [{ x0: b.x0, x1: b.x1, y: b.y0 }];
      hlines.forEach(function (l) {
        var dy = b.y0 - l.y;   // 文字の下の端から下へ高さの0.45倍以内の線
        if (dy < -0.02 * H || dy > 0.45 * H || l.x1 - l.x0 < 100 || l.x1 < b.x0 - 5 || l.x0 > b.x1) return;
        segs.push({ x0: l.x0, x1: l.x1, y: l.y });
      });
      return segs;
    }
    function gapTo(k, segs, H) {
      var RX = 5 * H, RY = 3 * H, RUP = 3 * H, RDN = 2 * H;
      var kb = tbBox(k), ky = (kb.y0 + kb.y1) / 2, best = null;
      segs.forEach(function (s) {
        var dx = boxSegDx(kb, s), dy = Math.abs(ky - s.y);
        if (dx >= RX || (dx > 0 ? (ky - s.y >= RUP || s.y - ky >= RDN) : dy >= RY)) return;
        var d = Math.hypot(dx, dy); if (best === null || d < best) best = d;
      });
      return best;
    }
    (function () {
      var free = sizes.filter(function (s) { return !us.has(s); }).map(function (s) { return { s: s, z: zoneOf(s) }; });
      var cand = [];
      free.forEach(function (f) { marks.forEach(function (k) { if (um.has(k)) return; var d = gapTo(k, f.z, tbH(f.s.t)); if (d !== null) cand.push({ f: f, k: k, d: d }); }); });
      cand.sort(function (a, b) { return a.d - b.d; });
      var changed = true;
      while (changed) {
        changed = false;
        var live = cand.filter(function (c) { return !us.has(c.f.s) && !um.has(c.k); });
        for (var i = 0; i < live.length; i++) {
          var c = live[i];
          var bestK = live.filter(function (o) { return o.f === c.f; })[0], bestF = live.filter(function (o) { return o.k === c.k; })[0];
          if (bestK !== c || bestF !== c) continue;
          us.add(c.f.s); um.add(c.k); changed = true;
          out.push({ size: withLen(c.f.s.t), cnt: cntOf(c.f.s.t), mark: c.k.text, x: c.k.x, y: c.k.y, sx: c.f.s.t.x, sy: c.f.s.t.y, mekki: false });
          break;
        }
      }
    })();
    // 文字と同じ高さの引出線(文字の書き始めから右へ)の右端から斜めの線が2本以上出ていれば、その本数を枚数にする
    // (2026-11-27 ユーザー指摘「AGAR34 は8枚。2か所から引っ張ってる」、26-14 N2G-09 の A・B・D・E断面「PL-9x200x140.5」)。表記に枚数(2PL-9)があるものは数えない
    if (allLines) out.forEach(function (o) {
      if (/^[0-9]+/.test(o.size)) return;
      var multi = o.cnt !== 1;
      // 表記に枚数があるもの(「2PL-9」)は、文字の右端で終わる引出線(右寄せの文字)の端から斜めの線が2本以上出ていれば、枚数 x 本数
      // (2026-11-30 ユーザー指摘「C断面に 2PL-9 の AGAR5K。2か所から引き出しているのでそこで4枚」、26-14 N2G-19)
      var h = multi ? hlines.filter(function (l) { return Math.abs(l.y - o.sy) < 2 && Math.abs(l.x1 - o.sx) < 2 && l.x1 - l.x0 > 200; })[0]
        : hlines.filter(function (l) { return Math.abs(l.y - o.sy) < 2 && Math.abs(l.x0 - o.sx) < 2 && l.x1 - l.x0 > 200; })[0];
      // 線が文字の左にあり、文字の書き始めで終わるもの(その端から斜めの線)も(2026-12-17、桜島 3B-10: 左の柱の足元の「──── PL-12x50 / OBEY75」は
      // 線の右端から✕の箱2つへ。右の柱は線が文字の下で2枚と読めていた)
      if (!h && !multi) h = hlines.filter(function (l) { return Math.abs(l.y - o.sy) < 2 && Math.abs(l.x1 - o.sx) < 2 && l.x1 - l.x0 > 200; })[0];
      if (!h) return;
      // 左端(文字の書き始め)から分かれるものも(2026-11-27 ユーザー指摘、26-14 N2G-11 の拡大図「PL-9 <AGAR5K>」は左端から2本)
      var tips = [];
      var n = Math.max.apply(null, [h.x1, h.x0].map(function (ex) {
        var ds = (allLines.endIx || (allLines.endIx = endIndex(allLines)))(ex, h.y).filter(function (l) {
          if (Math.abs(l[1] - l[3]) < 0.5) return false;
          return Math.hypot(l[0] - ex, l[1] - h.y) < 1 || Math.hypot(l[2] - ex, l[3] - h.y) < 1;
        });
        if (ds.length >= 2) ds.forEach(function (l) { tips.push(Math.hypot(l[0] - ex, l[1] - h.y) < 1 ? { x: l[2], y: l[3] } : { x: l[0], y: l[1] }); });
        return ds.length;
      }));
      if (multi) { if (n >= 2) o.cnt = o.cnt * n; return; }
      if (n >= 2) o.cnt = n;
      // 引出線の先が✕の入った箱(対角線の引いてある板)なら、その箱の幅・高さを覚える(立面図に同じ形が縮尺違いで何か所あるかを数えるため)
      if (n >= 2) {
        var bx = null;
        tips.some(function (tp) {
          return allLines.some(function (l) {
            var x0 = Math.min(l[0], l[2]), x1 = Math.max(l[0], l[2]), y0 = Math.min(l[1], l[3]), y1 = Math.max(l[1], l[3]);
            if (x1 - x0 < 5 || y1 - y0 < 5 || tp.x < x0 - 3 || tp.x > x1 + 3 || tp.y < y0 - 3 || tp.y > y1 + 3) return false;
            var side = allLines.some(function (q) { return Math.abs(q[0] - q[2]) < 0.5 && (Math.abs(q[0] - x0) < 1 || Math.abs(q[0] - x1) < 1) && Math.abs(Math.abs(q[1] - q[3]) - (y1 - y0)) < 1; });
            if (side) { bx = { w: x1 - x0, h: y1 - y0 }; return true; }
            return false;
          });
        });
        if (bx) o.xbox = bx;
      }
    });
    // 板の表記と同じ引出線の文字のまとまり(sameTextGroup)に「捨てPL」とだけ書かれていれば備考 捨てPL
    // (2026-11-30 ユーザー指示、26-14 N2B-07 の A〜E断面「PL-12x140x200 / 捨てPL / ABR3」)
    out.forEach(function (o) {
      if (o.note) return;
      if (allLines && texts.some(function (u) { return u.text === '捨てPL' && sameTextGroup(allLines, textAt(texts, o.sx, o.sy), u); })) o.note = '捨てPL';
    });
    // 符号の無い「サイドPL-25」(端部の板。図面の符号の書き忘れ): 同じ図面のもう一方の端部の同じサイズのサイドPL の符号がただ1つなら、その符号で4枚
    // (2026-12-14 ユーザー指摘「再度PL-25の右端部がマークが漏れている」、26-14 N3G-16: 左端は「サイドPL-25 <AGSA4>」、右端は「サイドPL-25」だけ)
    sizes.forEach(function (sz) {
      if (sz.t.pre !== 'サイド' || out.some(function (o) { return Math.abs(o.sx - sz.t.x) < 1 && Math.abs(o.sy - sz.t.y) < 1; })) return;
      var ms = {};
      sizes.forEach(function (o2) {
        if (o2 === sz || o2.t.pre !== 'サイド' || plateSize(o2.t.text) !== plateSize(sz.t.text)) return;
        out.forEach(function (o) { if (Math.abs(o.sx - o2.t.x) < 1 && Math.abs(o.sy - o2.t.y) < 1) ms[o.mark] = 1; });
      });
      var mk = Object.keys(ms); if (mk.length !== 1) return;
      out.push({ size: withLen(sz.t), cnt: cntOf(sz.t), mark: mk[0], x: sz.t.x, y: sz.t.y, sx: sz.t.x, sy: sz.t.y, mekki: false });
    });
    return out;
  }

  // ---------- メイン ----------
  // ---------- 断面図だけの図面(2026-12-09 ユーザー指示「A付に製品名が無い場合は断面の図面と判断」、26-xx 桜島 3G-17A) ----------
  // = 製品の行(「製品名 符号 N台」)が無く、断面の見出し(「A SEC」など)が2つ以上ある図面(extract の sectionOnly)。キープランの製品名は製品の行ではない
  // 付いている元の図面の図番の候補: 末尾の英字・ひらがな・カタカナ(1〜2文字)を取ったもの(3G-17A → 3G-17。A・B・C・a・b・あ・い など。ユーザー説明)
  function parentZubanOf(zuban) {
    var m = /^(.*?[0-9])(?:[A-Za-z]|[ぁ-ゖ]|[ァ-ヶ]){1,2}$/.exec(String(zuban || '').trim());
    return m ? m[1] : '';
  }
  // 断面図だけの図面の文字と線を、元の図面の下に並べる(同じファイルの中に断面図がある図面 3G-16 などと同じ形にして読む)。
  // 表題欄(「変更日」の行より下)・キープラン(「KEY PLAN」と通り芯の記号の範囲)・図面の枠(15000より長い線)は持ち込まない。レイヤは名前で合わせる
  function attachSections(P, Q) {
    var tb = Q.texts.filter(function (t) { return t.text === '変更日'; }).map(function (t) { return t.y + 200; });
    var tbTop = tb.length ? Math.max.apply(null, tb) : -Infinity;
    var kp = Q.texts.find(function (t) { return /^KEY ?PLAN$/i.test(t.text); }), box = null;
    if (kp) {
      var g = Q.texts.filter(function (t) { return /^C[XY][0-9]+$/.test(t.text) && dist(t, kp) < 6000; }).concat([kp]);
      box = { x0: Math.min.apply(null, g.map(function (t) { return t.x; })) - 600, x1: Math.max.apply(null, g.map(function (t) { return t.x; })) + 1500,
        y0: Math.min.apply(null, g.map(function (t) { return t.y; })) - 600, y1: Math.max.apply(null, g.map(function (t) { return t.y; })) + 800 };
    }
    var drop = function (x, y) { return y < tbTop || (box && x > box.x0 && x < box.x1 && y > box.y0 && y < box.y1); };
    var lay = function (n) {
      if (n < 1 || !Q.layers[n - 1]) return n;
      var k = P.layers.indexOf(Q.layers[n - 1]);
      if (k < 0) { P.layers.push(Q.layers[n - 1]); k = P.layers.length - 1; }
      return k + 1;
    };
    var ys = P.lines.map(function (l) { return Math.min(l[1], l[3]); }).concat(P.texts.map(function (t) { return t.y; }));
    var qy = Q.lines.map(function (l) { return Math.max(l[1], l[3]); }).concat(Q.texts.map(function (t) { return t.y; }));
    var dy = Math.min.apply(null, ys) - Math.max.apply(null, qy) - 3000;
    Q.texts.forEach(function (t) { if (!drop(t.x, t.y)) P.texts.push({ text: t.text, id: t.id, x: t.x, y: t.y + dy, lay: lay(t.lay), tb: t.tb }); });
    Q.lines.forEach(function (l) {
      if (Math.hypot(l[2] - l[0], l[3] - l[1]) > 15000 || (drop(l[0], l[1]) && drop(l[2], l[3]))) return;
      P.lines.push([l[0], l[1] + dy, l[2], l[3] + dy, lay(l[4])]);
    });
  }

  // attach = 断面図だけの図面(ArrayBuffer)の並び。元の図面の下に並べて1枚として読む
  // 表記に付く長さ「L=…」(2026-12-15 まとめ直し。図面ごとに足した見る範囲〈右300・左下600x150・右下600x180・左600・真下200・左右800・900 …〉を1つにした。
  // 2026-12-19 実際の文字の箱で測る形に置き換え。それまでは記録の座標〈基準の位置〉で「横900以内・同じ高さ〈差40未満〉か下200未満」):
  // L= の文字の箱が、表記の文字の箱と横に重なるか横のすき間 2H 以内で、表記の箱の下端から下へ 2H 以内(同じ行〈上へ 1.2H〉まで)。H = 表記の文字の高さ。
  // 近さは文字の箱の中心どうしの距離。ほかの形鋼・板・管の表記のほうが近い L= はその表記のもの
  // (回帰の198図面で、拾った L= 236組はすべて表記の箱と横に重なり、下へのすき間は最大 0.78H〈N2B-35 FB-6x65 L=205〉。結果が変わらない幅〈文字の幅を記録の値にした後で実測〉: 横 0〜50H、上 0.1H〜10H 以上、下 0.8H〜8H 以上)
  var RE_LEN = /^\(?L=([0-9.]+)\)?$/;
  function lenOwner(u) { return RE_SHAPE.test(u.text.replace(/X/g, 'x')) || RE_CHAN.test(u.text) || /^[0-9]*(?:FB|G?PL|P|L|\[)-[0-9]/.test(u.text); }
  function lenRel(t, u) {
    var a = tbBox(t), b = tbBox(u), H = tbH(t), dv = a.y0 - b.y1;
    if (boxSegDx(b, a) > 2 * H || dv < -1.2 * H || dv > 2 * H) return null;
    var m = tbMid(t), n = tbMid(u); return Math.hypot(n.x - m.x, n.y - m.y);
  }
  var lenCache = typeof WeakMap === 'function' ? new WeakMap() : null;
  function lenLabelOf(T, t) {
    var C = lenCache && lenCache.get(T);
    if (!C) { C = { lens: T.filter(function (u) { return RE_LEN.test(u.text); }), owners: T.filter(lenOwner) }; if (lenCache) lenCache.set(T, C); }
    var c = C.lens.map(function (u) { return { u: u, d: lenRel(t, u) }; }).filter(function (o) { return o.d !== null; }).sort(function (a, b) { return a.d - b.d; });
    for (var i = 0; i < c.length; i++) {
      var o = c[i];
      if (!C.owners.some(function (w) { if (w === t) return false; var d = lenRel(w, o.u); return d !== null && d < o.d; })) return o.u;
    }
    return null;
  }
  function lenVal(u) { return parseFloat(RE_LEN.exec(u.text)[1]); }
  // 同じ引出線の文字のまとまり(2026-12-15 まとめ直し。表記のそばの言葉〈下がり止め・捨てPL・袖壁取合・ALC下地・…下地・デッキ受け〉を備考にする決まりに使う):
  // 2026-12-19 実際の文字の箱(tbBox)で測るように置き換え(結果は変えない。H = 文字の高さ)。
  // ① 縦に重ねて書いた: 箱が横に重なり、上下のすき間が 0.3H 以内(正しい組は最大 0.2H、別の表記の言葉〈N2B-16 の捨てPL〉は 0.43H)
  // ② 同じ下線の上に書いた ③ 片方の下線のすぐ下にもう片方が書いてある(箱の上端が線の下 −0.25H〜1.8H。正しい組は最大 1.08H)
  // 下線 = 箱の下端のすぐ下(−0.25H〜0.7H)の横の線(長さ100以上)で、箱と横に重なる(すき間 0.5H 以内)
  // (測った位置: 下がり止め 表記の真上、捨てPL 表記の下線の下 0.36H、袖壁取合・ALC下地 同じ下線、間仕切り下地 言葉の下線の下に形鋼の表記)
  // 表記の位置(sx・sy)の文字そのもの(実際の文字の箱で測るため)。見つからなければ位置だけ
  function textAt(T, x, y) { return T.find(function (u) { return Math.abs(u.x - x) < 1 && Math.abs(u.y - y) < 1; }) || { x: x, y: y }; }
  function sameTextGroup(LN, a, b) {
    var A = a.tb ? tbBox(a) : { x0: a.x, x1: a.x, y0: a.y, y1: a.y }, B = b.tb ? tbBox(b) : { x0: b.x, x1: b.x, y0: b.y, y1: b.y };
    var ha = tbH(a), hb = tbH(b), H = Math.max(ha, hb);
    if (Math.max(0, B.x0 - A.x1, A.x0 - B.x1) === 0 && Math.max(0, A.y0 - B.y1, B.y0 - A.y1) <= 0.3 * H) return true;
    var seg = function (l) { return { x0: Math.min(l[0], l[2]), x1: Math.max(l[0], l[2]) }; };
    var ul = function (X, h) { return (LN.hz || (LN.hz = LN.filter(function (l) { return Math.abs(l[1] - l[3]) < 0.5 && Math.abs(l[0] - l[2]) >= 100; }))).filter(function (l) { return Math.abs(l[1] - l[3]) < 0.5 && Math.abs(l[0] - l[2]) >= 100 && X.y0 - l[1] >= -0.25 * h && X.y0 - l[1] <= 0.7 * h && boxSegDx(X, seg(l)) <= 0.5 * h; }); };
    var ua = ul(A, ha), ub = ul(B, hb);
    if (ua.some(function (l) { return ub.some(function (m) { return Math.abs(l[1] - m[1]) < 0.5 && Math.min(l[0], l[2]) <= Math.max(m[0], m[2]) + 1 && Math.min(m[0], m[2]) <= Math.max(l[0], l[2]) + 1; }); })) return true;
    var hang = function (us, Q) { return us.some(function (l) { var d = l[1] - Q.y1; return d > -0.25 * H && d < 1.8 * H && boxSegDx(Q, seg(l)) <= H; }); };
    return hang(ua, B) || hang(ub, A);
  }

  // ごくわずかな勾配で描かれた梁の図(2026-12-16 ユーザー指摘「3B-02 と同じような図面で金物が反対側に取り付くタイプ。抽出が不十分」、桜島 3B-06:
  // 平面図・立面図の横の線だけが 12459 で約35 傾き〈勾配 −0.28%。梁の両端の高さ −400・−390〉、縦の線は真っすぐ。断面図・表題欄は水平)は、
  // 水平・垂直を前提にした読み方(✕の箱・溝形鋼・山形鋼など)が合わないので、その図の範囲だけ横の線の勾配を0に戻してから読む(縦の位置だけずらす)。
  // 勾配 0.05〜0.5% の長い線(3000以上)が10本以上そろうときだけ(屋根の梁の勾配 1.3〜1.7%・NM2B-02 の 1.4% は今までどおり)
  function flattenSlope(P) {
    var cnt = {};
    P.lines.forEach(function (l) {
      var dx = l[2] - l[0], dy = l[3] - l[1];
      if (Math.hypot(dx, dy) < 3000 || Math.abs(dx) < Math.abs(dy)) return;
      var sl = dy / dx; if (Math.abs(sl) < 0.0005 || Math.abs(sl) > 0.005) return;
      var k = sl.toFixed(4); cnt[k] = (cnt[k] || 0) + 1;
    });
    var best = Object.keys(cnt).sort(function (a, b) { return cnt[b] - cnt[a]; })[0];
    if (!best || cnt[best] < 10) return;
    var s = parseFloat(best), bx = [Infinity, Infinity, -Infinity, -Infinity], sum = 0, n = 0;
    P.lines.forEach(function (l) {
      var dx = l[2] - l[0], dy = l[3] - l[1];
      if (Math.hypot(dx, dy) < 3000 || Math.abs(dx) < Math.abs(dy) || Math.abs(dy / dx - s) > 0.0001) return;
      bx = [Math.min(bx[0], l[0], l[2]), Math.min(bx[1], l[1], l[3]), Math.max(bx[2], l[0], l[2]), Math.max(bx[3], l[1], l[3])];
      sum += dy / dx; n++;
    });
    s = sum / n;
    // 範囲: 横 ±1500・縦 ±1000(図の左の BT の符号・右のデッキ受けの書き込みまで。下の製品の行は入れない)。範囲の左右の外側は端と同じだけずらす
    var MX = 1500, MY = 1000, x0 = (bx[0] + bx[2]) / 2, ym = (bx[1] + bx[3]) / 2;
    var inBox = function (x, y) { return x > bx[0] - MX && x < bx[2] + MX && y > bx[1] - MY && y < bx[3] + MY; };
    var dyAt = function (x) { return s * (Math.max(bx[0], Math.min(bx[2], x)) - x0); };
    P.lines.forEach(function (l) {
      if (!inBox((l[0] + l[2]) / 2, (l[1] + l[3]) / 2)) return;
      if (Math.abs(l[1] - l[3]) < 0.01 && Math.abs(l[2] - l[0]) > 3000) return;   // 図に重ねた水平の長い線(床の高さの線 C3FL)はそのまま
      // 図形ごと回転して描かれた部品(✕の箱・溝形鋼の線。縦の線も dx/dy = −勾配 で傾く)の縦の線は、図の中ほどの高さ(ym)での位置に立て直す
      var ldx = l[2] - l[0], ldy = l[3] - l[1];
      if (Math.abs(ldy) >= 20 && Math.abs(ldx / ldy + s) < 0.0005) { var xr = l[0] + (ym - l[1]) * ldx / ldy; l[0] = l[2] = xr; }
      var d0 = dyAt(l[0]), d2 = dyAt(l[2]);
      // 範囲の外側にかかる水平の線(BT の引出線)は傾けない
      if (Math.abs(l[1] - l[3]) < 0.01) d0 = d2 = dyAt(Math.max(l[0], l[2]));
      l[1] -= d0; l[3] -= d2;
    });
    P.texts.forEach(function (t) { if (inBox(t.x, t.y)) t.y -= dyAt(t.x); });
    P.flat = true;
  }

  function extract(buf, fileName, attach) {
    var P = parse(buf);
    var info = titleInfo(P.texts);   // 図番・工事名は元の図面の表題欄から
    (attach || []).forEach(function (b) { attachSections(P, parse(b)); });
    flattenSlope(P);
    var T = P.texts, L = P.lines;
    // 勾配を戻した図は、傾いたまま描かれた小さな図形(✕の箱の縦の辺が490で1.4ずれる)があるので、形の照合の許容を 1 → 2 にする
    var TOLF = P.flat ? 2 : 1;
    // サイズの表記の全角の「×」を「x」にそろえる(2026-11-30、26-14 NM2B-02〜05: 「GPL-12×95×140」「PL-6×110×163」「P-60.5φ×3.2」を板・管として読めていなかった)
    // 「ファスナーPL-16×350」「捨てPL-12×…」も(2026-12-01、26-14 N2B-13・15・31: ABER8・ABER3・ABER15・ABER6 が漏れていた)
    T.forEach(function (t) { if (/^(G\.?PL|PL|FB|P|L|C|\[|H|BH|BT|2PL|2L|リブPL|ファスナーPL|捨てPL)-?[0-9.]+φ?×[0-9.]/.test(t.text)) t.text = t.text.replace(/×/g, 'x'); });
    // 板の表記の「PL」のあとの長音記号・ダッシュ「ー」「―」「−」「‐」も「-」にそろえる(2026-12-14 ユーザー指摘「抽出漏れがある」、26-14 NM3B-02 a断面〈止水PL〉:
    // 「返しPLー6」「PLー6」を板として読めず、ABZ15M・ABZ16M・ABZ17M が全部漏れていた)
    T.forEach(function (t) { if (/PL[ー―−‐‑–][0-9]/.test(t.text)) t.text = t.text.replace(/(PL)[ー―−‐‑–](?=[0-9])/g, '$1-'); });
    // 板の表記の後ろにボルトの書き込みが続くもの「GPL-9 2-M16」は板の表記だけにする(2026-12-16、桜島 3B-02 F断面の OBWY23 が漏れていた)
    T.forEach(function (t) { var m = /^((?:[0-9]+)?G?PL-[0-9.]+(?:x[0-9.]+)*)\s+[0-9]+-M[0-9]+$/.exec(t.text); if (m) t.text = m[1]; });
    // 「止水PL-6」(板の名前 + 板の表記)は板の表記として読み、備考を 止水PL にする(2026-12-16、桜島 3B-02 イ断面の OBZY49)。
    // 名前は t.pre に残す。上下400以内・横600以内に符号があるときだけ(3B-02 は符号が上)
    T.forEach(function (t) {
      var m = /^止水(PL-[0-9.]+(?:x[0-9.]+)*)$/.exec(t.text); if (!m) return;
      if (!T.some(function (u) { return RE_MARK.test(u.text) && !RE_NOT_MARK.test(u.text) && Math.abs(t.y - u.y) < 400 && Math.abs(u.x - t.x) < 600; })) return;
      t.text = m[1]; t.pre = '止水PL';
    });
    // 「塞ぎPL-6(曲げ)」も板の表記として読み、備考を 塞ぎPL(曲げ) にする(2026-12-22、桜島 3B-25 の B断面 OBZY52K・H断面 OBZY53K・OBZY54K。止水PL と同じ扱い)
    T.forEach(function (t) {
      var m = /^塞ぎ(PL-[0-9.]+(?:x[0-9.]+)*)(\(曲げ\))?$/.exec(t.text); if (!m) return;
      if (!T.some(function (u) { return RE_MARK.test(u.text) && !RE_NOT_MARK.test(u.text) && Math.abs(t.y - u.y) < 400 && Math.abs(u.x - t.x) < 600; })) return;
      t.text = m[1]; t.pre = '塞ぎPL' + (m[2] || '');   // 備考は「塞ぎPL(曲げ)」(2026-12-22 ユーザー回答)
    });
    // 「ねじれ止めPL-12」も板の表記として読み、備考を ねじれ止めPL にする(2026-12-22、桜島 3B-31 の N断面 OBY260・E断面 OBY261・2断面 OBY265。止水PL と同じ扱い)
    T.forEach(function (t) {
      var m = /^ねじれ止め(PL-[0-9.]+(?:x[0-9.]+)*)$/.exec(t.text); if (!m) return;
      if (!T.some(function (u) { return RE_MARK.test(u.text) && !RE_NOT_MARK.test(u.text) && Math.abs(t.y - u.y) < 400 && Math.abs(u.x - t.x) < 600; })) return;
      t.text = m[1]; t.pre = 'ねじれ止めPL';
    });
    var titles = sectionTitles(T);
    titles.forEach(function (s) { s.lines = L; s.texts = T; });   // 断面の図の範囲(sectionArea)用
    var pr = productRows(T, L);
    var sectionOnly = !(attach || []).length && pr.rows.length === 0 && titles.length >= 2;
    // 製品の行を、図(立面図・平面図)ごとにまとめる。行の高さが近く(600以内)、横にも近い(5000以内)ものは同じ図。
    // 図の範囲: 縦 = 製品の行より上で、上の図の行まで。横 = 左右に並ぶ図の間で分け、右に断面図があればその手前まで
    var prods = pr.rows.slice().sort(function (a, b) { return b.y - a.y || a.x - b.x; });
    var views = [];
    // 同じ高さの行で、別の製品の行から1500より離れて並ぶ製品は、左右に並ぶ別の図(図の間が5000より狭い図面がある。WR-2G-9 は間隔約3450。2026-11-20)
    // 1つの図の下に製品の行が横に並ぶ図面(検証図面A の J9・J12。間隔約390)は同じ図のまま
    prods.forEach(function (p) {
      var v = views.find(function (v) {
        var gaps = v.products.filter(function (q) { return Math.abs(q.y - p.y) < 15; }).map(function (q) { return Math.max(p.x - q.xr, q.x - p.xr); });
        if (gaps.length && Math.min.apply(null, gaps) > 800) return false;   // 一番近い行との間隔で決める(1500 → 800。2026-11-30、26-14 NM2B-03・04: 左右に並ぶ小梁の図の行の間が約1160〜1320。1つの図の下に並ぶ表は約390)
        // 高さの違う行でも、横に重ならず1500より離れていれば別の図(2026-11-20、EA1-3B-02: 下の段の左の図の表 -16・-9 と中央の図の表 -8 が
        // 高さ約500違いで横に約2900離れて並び、1つの図にまとめて A・B 両方の板を3製品に入れていた)
        var hg = v.products.map(function (q) { return Math.max(p.x - q.xr, q.x - p.xr); });
        if (Math.min.apply(null, hg) > 800) return false;
        return Math.abs(v.labelY - p.y) < 600 && p.x - v.xr < 5000 && v.x - p.xr < 5000;
      });
      if (v) { v.products.push(p); v.labelY = Math.min(v.labelY, p.y); v.labelTop = Math.max(v.labelTop, p.y); v.x = Math.min(v.x, p.x); v.xr = Math.max(v.xr, p.xr); }
      else views.push({ products: [p], labelY: p.y, labelTop: p.y, x: p.x, xr: p.xr });
    });
    views.forEach(function (v) {
      // 左右に並ぶ図(2026-11-27、26-14 N2G-03: 左の N2NA と右の N2NC の製品の行が約900ずれ、右の図を左の図の上の図とみなしていた):
      // 製品の行が横に重ならず、高さの差が1500未満なら、上の図ではなく同じ段の図
      // 行の高さの差が1500以上でも、図の一番上の長い横線(梁の全長の寸法線など。長さ3000以上・製品の行の書き始めの上)の高さが同じ(50以内)なら同じ段
      // (2026-12-17、桜島 3B-09: 左の 3Sb60N-3 と右の 3Sb60N-4 の図の上端はどちらも 9000 の寸法線で同じ高さ。製品の行は約3070ずれ、左の図を右の図の上の図とみなして
      //  右の図の平面図・旗を -3 にも入れ、-3・-4 に同じ金物が入っていた)
      var topOf = function (w) {
        if (w.topY !== undefined) return w.topY;
        var t = null;
        L.forEach(function (l) { if (Math.abs(l[1] - l[3]) > 0.5) return; var x0 = Math.min(l[0], l[2]), x1 = Math.max(l[0], l[2]); if (x1 - x0 >= 3000 && x0 <= w.x && x1 >= w.x && l[1] > w.labelTop && l[1] < w.labelTop + 15000 && (t === null || l[1] > t)) t = l[1]; });
        w.topY = t; return t;
      };
      var side = function (u) { return u !== v && (u.xr < v.x || u.x > v.xr) && (Math.abs(u.labelY - v.labelY) < 1500 || (Math.abs(u.labelY - v.labelY) < 5000 && topOf(u) !== null && topOf(v) !== null && Math.abs(topOf(u) - topOf(v)) < 50 && Math.min(Math.abs(u.x - v.xr), Math.abs(v.x - u.xr)) > 3000)); };
      var above = views.filter(function (u) { return u !== v && !side(u) && u.labelY > v.labelTop + 600 && u.x < v.xr + 5000 && u.xr > v.x - 5000; });
      v.yMin = v.labelTop; v.yMax = above.length ? Math.min.apply(null, above.map(function (u) { return u.labelY; })) : Infinity;
      // 同じ段 = 行の高さの差600以内。または表の上下の範囲が600以内に近いもの(2026-11-20、EA1-3B-02: 2行の表と1行の表が下端で720ずれていた)
      var row = views.filter(function (u) { return side(u) || Math.abs(u.labelY - v.labelY) < 600 || (u.labelY <= v.labelTop + 600 && v.labelY <= u.labelTop + 600 && (u.labelTop > u.labelY || v.labelTop > v.labelY)); }).sort(function (a, b) { return a.x - b.x; });
      var i = row.indexOf(v);
      v.x0 = v.x0Fixed ? v.x0 : i > 0 ? (row[i - 1].xr + v.x) / 2 : -Infinity;
      v.x1 = i < row.length - 1 ? (v.xr + row[i + 1].x) / 2 : Infinity;
      v.rightOf = i < row.length - 1 ? row[i + 1] : null;
      // 図の右端は英字1文字の断面(A SEC など)で決める(DK・カタカナの断面は2026-11-19に追加したもので、図の範囲は今までどおり)
      // 見出しが図の下でも、断面図(見出しの上2000まで)が図の高さに重なれば(2026-11-27、26-14 N2G-22: 右の製品 2CG5K の右の c・d断面)
      // 「2階外装ファスナー先端要領図」の枠の中の a・b断面(見出しの下8000以内・横2500以内)は、図の右端にしない(2026-12-01、26-14 N2B-05: N10 の右の「下がり止め L=100 FB-9x25」が図の外になっていた)
      var inYoryo = function (s) { return T.some(function (u) { return /要領図$/.test(u.text) && Math.abs(u.x - s.x) < 2500 && u.y > s.y && u.y - s.y < 8000; }); };
      // 見出しが図の下で、その下の段の製品(表の行が見出しより下)の高さに入る断面は、下の段のもの(2026-12-01、26-16 EB3-3B-08: B792 の段の K断面で
      // B900A の右端が縮み、B900A の旗 D とサヤ管が図の外になっていた)
      var lowerRow = function (s) { return s.y < v.yMin && views.some(function (u) { return u !== v && u.labelY < v.labelY - 600 && s.y > u.labelTop && u.xr > v.x && u.x < v.xr; }); };   // 上下に重なる製品だけ(N2G-22 の左隣の製品は除く)
      // 図の右端は、製品の行の上の長い横線(梁のフランジ・寸法線。長さ3000以上で、製品の行の範囲から始まるもの)の右端より左にしない(2026-12-14 ユーザー指摘、桜島 5G-17:
      // 下の段の J断面の見出しが製品の行より 1988 下で「見出しの上2000まで」に入り、梁の右端 15802 より左の 13696 で図を切って、K・P の旗・FB-6x100・U断面などを図の外にしていた)
      var beamR = -Infinity;
      L.forEach(function (l) { if (Math.abs(l[1] - l[3]) > 0.5) return; var x0 = Math.min(l[0], l[2]), x1 = Math.max(l[0], l[2]); if (x1 - x0 >= 3000 && l[1] > v.yMin && l[1] < v.yMin + 5000 && x0 < v.xr && x1 > v.x) beamR = Math.max(beamR, x1); });
      // 製品の行のすぐ上(1000以内)の見出しも、梁の右端より左なら図の右端にしない(2026-12-22、桜島 3B-19 の 3Sb596-22: 梁の右端の S断面〈親梁の取合い〉の見出しで
      // 梁の途中の 519297 で図を切り、L-100x75x7 1080.7 と右端のサヤ管1つを図の外にしていた)
      // 右隣の図との境目(製品の行どうしの中点)が梁の右端より左なら、梁の右端と右隣の製品の行の書き始めの中点にする(2026-12-22 ユーザー指摘、桜島 3B-30:
      // 左の 3Sb58M-3〈梁の右端 798173〉と右の短い 3Sb58M-4〈製品の行 799497〉の境目が 797115 になり、-3 の右端の BT の符号・OBBY150・151 を -4 に入れていた)
      // 右隣の図の線(長さ1000以上の横線)が、右隣の製品の行の書き始めより右から始まるときだけ(梁を左右の製品に分けた図 26-14 N2G-05 などは、右の図の梁が行より左から始まる)
      if (v.rightOf && beamR > v.x1 && beamR < v.rightOf.x) {
        var ro = v.rightOf, rStart = Infinity;
        L.forEach(function (l) { if (Math.abs(l[1] - l[3]) > 0.5) return; var x0 = Math.min(l[0], l[2]), x1 = Math.max(l[0], l[2]); if (x1 - x0 >= 1000 && l[1] > ro.labelTop && l[1] < ro.labelTop + 5000 && x0 > beamR && x0 < ro.xr) rStart = Math.min(rStart, x0); });
        if (rStart > ro.x && rStart < Infinity) { v.x1 = (beamR + ro.x) / 2; ro.x0 = v.x1; ro.x0Fixed = true; }
      }
      titles.forEach(function (s) { if (/^[A-Za-z]$/.test(s.letter) && s.y + 2000 > v.yMin && s.y < v.yMax && s.x > v.xr && !inYoryo(s) && !lowerRow(s) && !(s.y < v.yMin + 1000 && s.x - 1200 < beamR)) v.x1 = Math.min(v.x1, s.x - 1200); });
      // すべての断面(DK・カタカナも)で決めた右端。名前だけの断面図(外装ALC下地)を探すときだけ使う
      v.x1s = v.x1;
      titles.forEach(function (s) { if (s.y > v.yMin && s.y < v.yMax && s.x > v.xr) v.x1s = Math.min(v.x1s, s.x - 1200); });
    });
    // 継手のすき間 = 梁の線(同じ高さ・同じレイヤの長さ500以上の横線)が左で終わり、すき間 10(±1。「10」の寸法そのもの)をあけて右で始まる所が、高さの違う2組以上
    // (梁の上下のフランジなど。3B-14 は寸法線1本だけが「10」の左右で切れていた)。xa〜xb の中で探し、すき間の中央(組の平均)を返す。無ければ null
    // (2026-12-19 実際の文字の位置に置き換え。前は「10」の記録の座標 + 20 の左右40以内に線の端があるか。3B-02 の下の段の「10」は右基準で、
    //  文字の実際の箱はすき間より左にある〈寸法が短いので文字を外に出した書き方〉ため、文字の位置ではなく線のすき間で継手の位置を決める)
    var jointIn = function (xa, xb, y0, y1) {
      var hz = L.filter(function (l) { return Math.abs(l[1] - l[3]) < 0.5 && Math.abs(l[0] - l[2]) >= 500 && l[1] > y0 && l[1] < y1; });
      var hit = [];
      hz.forEach(function (l) {
        var e = Math.max(l[0], l[2]); if (e < xa || e > xb) return;
        var r = hz.filter(function (q) { var s0 = Math.min(q[0], q[2]); return q[4] === l[4] && Math.abs(q[1] - l[1]) < 1 && Math.abs(s0 - e - 10) <= 1; })
          .sort(function (p, q) { return Math.min(p[0], p[2]) - Math.min(q[0], q[2]); })[0];
        if (r && !hit.some(function (h) { return Math.abs(h.y - l[1]) < 1; })) hit.push({ y: l[1], x: (e + Math.min(r[0], r[2])) / 2 });
      });
      return hit.length >= 2 ? hit.reduce(function (s0, h) { return s0 + h.x; }, 0) / hit.length : null;
    };
    // 継手のすき間の「10」が縦に2つ以上並ぶ列(文字の箱の横のすき間が高さ未満)で、一番多いもの。無ければ null
    // (2026-12-19。前は記録の座標の差50未満。回帰の198図面で 0〜2.5H なら同じ答え)
    var tenColumn = function (tens) {
      var best = null;
      tens.forEach(function (a) { var A = tbBox(a); var g = tens.filter(function (b) { var B = tbBox(b); return Math.max(A.x0, B.x0) - Math.min(A.x1, B.x1) < Math.max(tbH(a), tbH(b)); }); if (g.length >= 2 && (!best || g.length > best.length)) best = g; });
      return best;
    };
    // 列の「10」の文字の箱の横の範囲(左右に高さの分だけ広げる。回帰の198図面で 0〜4H 以上なら同じ答え)で継手のすき間を探す
    var jointOfCol = function (col, y0, y1) {
      var xa = Infinity, xb = -Infinity, H = 0;
      col.forEach(function (t) { var B = tbBox(t); xa = Math.min(xa, B.x0); xb = Math.max(xb, B.x1); H = Math.max(H, tbH(t)); });
      return jointIn(xa - H, xb + H, y0, y1);
    };
    // 1本の梁を継手で2つの製品に分けた図(2026-12-16 ユーザー指摘「2つの製品がジョイントされる梁で、金物だけが不十分」、桜島 3B-02:
    // 製品の行 3Sb692-1A・3Sb692-1 が梁の下に左右に並び、梁の寸法の行の「10」(製品と製品の隙間)が2つの行の間にある)。
    // 図を継手の位置で製品ごとに分け、旗・平面図の金物をそれぞれの製品の側だけで数える(今までは図全体の金物を両方の製品に入れていた)
    (function () {
      var out = [];
      views.forEach(function (v) {
        var ps = v.products.slice().sort(function (a, b) { return a.x - b.x; });
        if (ps.length < 2 || ps.some(function (p) { return Math.abs(p.y - ps[0].y) > 15; })) { out.push(v); return; }
        var cuts = [];
        for (var i = 0; i + 1 < ps.length; i++) {
          // 「10」が2つ以上、同じ横位置(文字の箱が横に重なる)に縦に並び(下段は 31548 の中央基準と 31511 の右基準)、左右の製品の行の書き始めの間にあるもの
          var tens = T.filter(function (t) { var m = tbMid(t); return t.text === '10' && m.x > ps[i].x + 1000 && m.x < ps[i + 1].x && m.y > v.yMin && m.y < v.yMax && m.x > v.x0 && m.x < v.x1; });
          var best = tenColumn(tens);
          if (!best) { cuts = null; break; }
          // 梁の線がすき間の左で終わり右で始まる所だけ(2026-12-18、桜島 3B-14: 柱側の「10」で切っていた)
          var c0 = jointOfCol(best, v.yMin, v.yMax);
          if (c0 === null) { cuts = null; break; }
          cuts.push(c0);
        }
        if (!cuts) { out.push(v); return; }
        ps.forEach(function (p, i) {
          var w = Object.assign({}, v, { products: [p], x: p.x, xr: p.xr, joined: true });
          if (i > 0) w.x0 = cuts[i - 1];
          if (i < ps.length - 1) w.x1 = Math.min(v.x1, cuts[i]);
          out.push(w);
        });
      });
      views = out;
    })();
    // 製品の行どうしが離れていて、はじめから別々の図になった2つの製品(左右に並ぶ)も、梁の寸法の「10」(継手のすき間)が縦に2つ以上並んでいれば、
    // 図の境目をその継手にする(2026-12-16 ユーザー指摘「3B-02 と似ているが A断面の旗2つを拾いきれない」、桜島 3B-05: 製品の行 3Sb692A-1A・3Sb692A-1 が約5800離れ、
    // 境目が行と行の間(継手より約1000右)になり、継手のすぐ右の旗 A が左の製品の図に入って「梁の外の旗」として捨てられていた)
    (function () {
      var one = views.filter(function (v) { return v.products.length === 1; });
      one.forEach(function (a) {
        var pa = a.products[0];
        var b = one.filter(function (w) { return w !== a && Math.abs(w.products[0].y - pa.y) <= 15 && w.products[0].x > pa.x && Math.abs(w.x0 - a.x1) < 1; })
          .sort(function (p, q) { return p.products[0].x - q.products[0].x; })[0];
        if (!b) return;
        var pb = b.products[0], y0 = Math.max(a.yMin, b.yMin), y1 = Math.min(a.yMax, b.yMax);
        var tens = T.filter(function (t) { var m = tbMid(t); return t.text === '10' && m.x > pa.x + 1000 && m.x < pb.x && m.y > y0 && m.y < y1; });
        var best = tenColumn(tens);
        if (!best) return;
        // 継手 = 梁の線(同じ高さ・同じレイヤの長さ500以上の横線)が、すき間の左で終わり右で始まる所だけ(2026-12-18、桜島 3B-14: 左右に並ぶ短い小梁
        // 3Sb596-3・-4 の、-3 の梁の左端〈柱側〉の寸法「10」を継手と見て -3 の図の中で切り、-3 の LGS下地 [-75 を -4 に入れていた。そこには左の梁の線が無い)
        var cut = jointOfCol(best, y0, y1);
        if (cut === null) return;
        a.x1 = cut; b.x0 = cut;
      });
    })();
    // 上の段から順、同じ段(高さの差600以内)は左から
    views.sort(function (a, b) { return Math.abs(a.labelY - b.labelY) >= 600 ? b.labelY - a.labelY : a.x - b.x; });
    var inView = function (v, o) { return o.y > v.yMin && o.y < v.yMax && o.x > v.x0 && o.x < v.x1; };
    // 図の範囲の上のほうに断面の見出しがあり、その記号の旗がほかの製品の図にだけあれば、この図の上の端は見出しの下まで(2026-12-01、26-16 EB3-3B-10:
    // B35-3 の旗 E の E断面が TB587-7 の図の範囲の上端に描かれ、NBR75・NB126 を TB587-7 の板にしていた)
    titles.forEach(function (s) {
      views.forEach(function (v) {
        if (!inView(v, s) || s.y < v.labelTop + 3000) return;
        var fl = T.filter(function (t) { return t.text === s.letter && Math.hypot(t.x - s.x, t.y - s.y) > 50; });
        if (fl.some(function (t) { return inView(v, t); })) return;
        if (fl.some(function (t) { return views.some(function (u) { return u !== v && inView(u, t); }); })) v.yMax = Math.min(v.yMax, s.y - 50);
      });
    });
    var isLeft = function (o) { return views.some(function (v) { return inView(v, o); }); };

    // 断面の副題「(EV鉄骨取合)」
    // 「めっき範囲」は下の図の範囲を示す書き込みで、副題ではない(2026-11-24 ユーザー指摘、WA2-3G-06: A断面のすぐ下の「めっき範囲」は D断面の上の書き込み。MG124・MGR50 はめっき範囲ではない)
    titles.forEach(function (s) {
      // 候補が2つ以上なら見出しに一番近いもの(2026-12-10 ユーザー指摘「C断面の備考は材質ではない」、桜島 3G-14: 見出しの下142の「ACW下地」でなく、312下の表題欄の「材  質」を取っていた)
      // 見出しの下 250 まで(320 → 250。2026-12-14 ユーザー指摘「F断面の備考が間違い」、桜島 5G-17: F断面の見出しの 309 下の表題欄の「ボルト径」を副題にしていた。副題は 130〜150 下)
      var sub = T.filter(function (t) { return s.y - t.y > 60 && s.y - t.y < 250 && Math.abs(t.x - (s.x + s.sx) / 2) < 400 && !/^[A-Za-z]$/.test(t.text) && t.text !== 'SEC' && !/範囲$/.test(t.text) && !/^[0-9.]+$/.test(t.text) && !/^変更(事項|日)$/.test(t.text) && !/^[0-9]+-[0-9.]+φ/.test(t.text); })   // スタッドの「1-16φ(H=110)」も副題にしない(2026-12-14、桜島 5G-17: E断面の見出しの 209 下は上の B断面のスタッドの書き込み)。表題欄の「変更事項」も副題にしない(2026-12-11、桜島 4G-17 A断面)。寸法の数字(「300」)は副題にしない(2026-12-01、26-16 EB3-3B-08 の D断面)
        .sort(function (a, b) { return (s.y - a.y) - (s.y - b.y); })[0];
      s.sub = sub ? stripParen(sub.text) : '';
    });

    // 断面ごとの板の表記・形鋼の表記・継手の表記・寸法の数字
    var vlines = L.filter(function (l) { return Math.abs(l[0] - l[2]) < 0.5 && Math.abs(l[1] - l[3]) > 20; })
      .map(function (l) { return { x: l[0], y0: Math.min(l[1], l[3]), y1: Math.max(l[1], l[3]), lay: l[4] }; });
    var hlines = L.filter(function (l) { return Math.abs(l[1] - l[3]) < 0.5 && Math.abs(l[0] - l[2]) > 20; })
      .map(function (l) { return { y: l[1], x0: Math.min(l[0], l[2]), x1: Math.max(l[0], l[2]) }; });
    var labels = plateLabels(T, hlines, titles, L);
    // 「PL-16 <テマエ側>」のように側だけ書いて符号の無い板の表記は、同じ断面に同じサイズで反対の側の符号付きの表記(「PL-16 <オク側> OBRY194」)があれば、
    // その符号の板1枚(2026-12-16 ユーザー指示「E のテマエ側は OBRY194 で数えて」、桜島 3B-02 E断面)
    (function () {
      var sideOf = function (t) { var u = T.filter(function (w) { return /^<(テマエ|オク)側>$/.test(w.text) && t.y - w.y > 0 && t.y - w.y < 150 && Math.abs(w.x - t.x) < 300; })[0]; return u ? u.text : null; };
      T.forEach(function (t) {
        if (!RE_PLATE.test(t.text) || labels.some(function (lb) { return Math.abs(lb.sx - t.x) < 1 && Math.abs(lb.sy - t.y) < 1; })) return;
        var sd = sideOf(t), s0 = sd && sectionOf(t, titles); if (!s0) return;
        var mate = labels.filter(function (lb) {
          var st = T.find(function (u) { return Math.abs(u.x - lb.sx) < 1 && Math.abs(u.y - lb.sy) < 1; });
          return st && st.text === t.text && lb.size === plateSize(t.text) && sectionOf(st, titles) === s0 && sideOf(st) && sideOf(st) !== sd;
        })[0];
        if (mate) labels.push({ size: mate.size, cnt: plateCount(t.text), mark: mate.mark, x: t.x, y: t.y - 100, sx: t.x, sy: t.y, mekki: mate.mekki });
      });
    })();
    // BT の表記の下に、末尾 W・FK の無い符号が縦に2つ並ぶもの(2026-12-16 ユーザー指示「OBBY97・OBBY96 は備考は空欄、注文書で板厚を合致させて」、
    // 桜島 3B-02 AC3断面の BT-84x300x9x12): どちらがウェブ・フランジか図面では決められないので、各1枚・サイズの候補は「PL-ウェブ厚/フランジ厚」とし、
    // 画面で注文書(切板CSV)の板厚が候補にあればそのサイズにする(app.js の setOrderThick。行の印 tOpts)
    var btOpts = {};
    T.forEach(function (bt) {
      var m = /^BT-[0-9.]+x[0-9.]+x([0-9.]+)x([0-9.]+)$/.exec(bt.text); if (!m || m[1] === m[2]) return;   // ウェブとフランジが同じ厚さ(N3B-34 の BT-100x100x9x9)は今までの読み方
      // 「PL-12」などの板の表記は符号ではない(桜島 5B-26 の B断面: BT-454x199x9x12 の右下の、隣の C断面の「PL-12」「OBRY249」を BT の符号と読んでいた)
      var ms = T.filter(function (u) { return RE_MARK.test(u.text) && !RE_NOT_MARK.test(u.text) && !RE_SECKEY.test(u.text) && !RE_PLATE.test(u.text) && bt.y - u.y > 0 && bt.y - u.y < 400 && Math.abs(u.x - bt.x) < 800 &&
        !labels.some(function (lb) { return lb.mark === u.text && Math.abs(lb.x - u.x) < 1 && Math.abs(lb.y - u.y) < 1; }); });
      if (ms.length !== 2 || Math.abs(ms[0].x - ms[1].x) > 30) return;
      ms.forEach(function (u) {
        labels.push({ size: 'PL-' + m[1] + '/' + m[2], cnt: 1, mark: u.text, x: u.x, y: u.y, sx: bt.x, sy: bt.y, mekki: false, btV: true });
        btOpts[u.text] = [parseFloat(m[1]), parseFloat(m[2])];
      });
    });
    // BT の表記の引出線(表記の書き始めで終わる長い横線)の反対の端の下に、符号が縦に2つ並ぶもの(2026-12-16、桜島 3B-06: 梁の左端の
    // 「BT-381.5~381.7x300x9x9」(せいが変わる BT)の引出線の左の端の下に OBBY108・OBBY109。符号は表記から約1000左): ウェブ・フランジ各1枚。
    // 板厚が同じならそのサイズ(PL-9)、違えば上と同じ「PL-ウェブ厚/フランジ厚」
    T.forEach(function (bt) {
      var m = /^BT-[0-9.]+(?:~[0-9.]+)?x[0-9.]+x([0-9.]+)x([0-9.]+)$/.exec(bt.text); if (!m) return;
      var h = hlines.filter(function (q) { return Math.abs(q.y - bt.y) < 3 && Math.abs(q.x1 - bt.x) < 5 && q.x1 - q.x0 > 500; })[0];
      if (!h) return;
      var ms = T.filter(function (u) { return RE_MARK.test(u.text) && !RE_NOT_MARK.test(u.text) && !RE_SECKEY.test(u.text) && h.y - u.y > 0 && h.y - u.y < 300 && u.x > h.x0 - 50 && u.x < h.x0 + 600 &&
        !labels.some(function (lb) { return lb.mark === u.text && Math.abs(lb.x - u.x) < 1 && Math.abs(lb.y - u.y) < 1; }); });
      if (ms.length !== 2 || Math.abs(ms[0].x - ms[1].x) > 30) return;
      ms.forEach(function (u) {
        labels.push({ size: m[1] === m[2] ? 'PL-' + m[1] : 'PL-' + m[1] + '/' + m[2], cnt: 1, mark: u.text, x: u.x, y: u.y, sx: bt.x, sy: bt.y, mekki: false });
        if (m[1] !== m[2]) btOpts[u.text] = [parseFloat(m[1]), parseFloat(m[2])];
      });
    });
    // BT の表記の下線(表記の書き始めから右へ伸びる横線)のそば(横は書き始めから線の右の端の先500まで・下300〜上450)に、符号が縦に2つ並ぶもの(2026-12-16 ユーザー指摘
    // 「立面図に BT-250x300x6x6 のマークあり OBBY110,111」、桜島 3B-07: 梁の右端の外に「BT-250x300x6x6 ──」、その右に OBBY110・OBBY111。
    // 3B-08: 「BT-246x200x19x19 ──」の線の上に OBBY112・OBBY113K):
    // ウェブ・フランジ各1枚。BT の数は、立面図の✕の箱(高さ = BT のせい、またはせい − フランジ厚)の数(lb.btH。下の数え方)
    T.forEach(function (bt) {
      var m = /^BT-([0-9.]+)x[0-9.]+x([0-9.]+)x([0-9.]+)$/.exec(bt.text); if (!m) return;
      var h = hlines.filter(function (q) { return Math.abs(q.y - bt.y) < 3 && Math.abs(q.x0 - bt.x) < 5 && q.x1 - q.x0 > 500; })[0];
      // 表記が下線から少し浮いて書かれたもの(2026-12-22、桜島 3B-29 の 3Sb58M-1: 「デッキ受け / BT-250x300x9x16」の下線は表記の書き始めの 6 左・10 下から右へ伸び、
      // 左の端で矢印の引出線につながる。線の右の端の上に OBBY148・OBBY149 = 注文書でフランジ PL-16・ウェブ PL-9): 今までの線が無いときだけ
      if (!h) h = hlines.filter(function (q) { return bt.y - q.y > 0 && bt.y - q.y < 12 && Math.abs(q.x0 - bt.x) < 10 && q.x1 - q.x0 > 500; })[0];
      // 寸法の行の端に書かれた BT(2026-12-23、桜島 4B-27・28 の「567 | 3388 ── BT-454x199x9x12」: 線は梁の端から表記の下を通って右へ伸び、書き始めが表記より左):
      // 表記の下を通る横線を、表記の書き始めから右の下線として読む。4B-14 の「デッキ受け / BT-250x200x9x16」の符号は書き始めより少し左・約430下
      var wideL = 0;
      if (!h) {
        var hw = hlines.filter(function (q) { return bt.y - q.y > -3 && bt.y - q.y < 20 && q.x0 < bt.x && q.x1 - bt.x > 400; })[0];
        // 4B-14 は寸法の行の線が梁の右端で終わり、その先(800以内)に「デッキ受け BT-250x200x9x16」だけが書かれる
        if (!hw && T.some(function (u) { return u.text === 'デッキ受け' && Math.abs(u.y - bt.y) < 5 && bt.x - u.x > 0 && bt.x - u.x < 500; })) {
          var hq = hlines.filter(function (q) { return Math.abs(q.y - bt.y) < 3 && q.x1 < bt.x && bt.x - q.x1 < 800; })[0];
          if (hq) hw = { x1: bt.x + 700, y: hq.y };
        }
        if (hw) { h = { x0: bt.x, x1: hw.x1, y: hw.y }; wideL = 400; }
      }
      if (!h) return;
      // 板厚だけの表記(PL-9 など。BT のウェブ・フランジと同じ板厚)と組になった符号も BT の符号として読み直す(2026-12-22、桜島 3B-30 の 3Sb58M-3:
      // BT-250x300x9x16 の下の「PL-9」の表記〈引出線は寸法 87 の所〉が、BT の符号 OBBY169 と先に組になり、OBBY168 が1つ残って拾われなかった)
      var plainOf = function (u, mm) { return labels.filter(function (lb) { return lb.mark === u.text && Math.abs(lb.x - u.x) < 1 && Math.abs(lb.y - u.y) < 1; })
        .every(function (lb) { var q = /^PL-([0-9.]+)$/.exec(lb.size); return q && mm && (q[1] === mm[2] || q[1] === mm[3]); }); };
      var cands = function (lo, hi, mm) { return T.filter(function (u) { return RE_MARK.test(u.text) && !RE_NOT_MARK.test(u.text) && !RE_SECKEY.test(u.text) && !RE_PLATE.test(u.text) && u.y - h.y > lo && u.y - h.y < hi && u.x > h.x0 - wideL && u.x < h.x1 + 500 &&
        (!labels.some(function (lb) { return lb.mark === u.text && Math.abs(lb.x - u.x) < 1 && Math.abs(lb.y - u.y) < 1; }) || plainOf(u, mm)); }); };
      var push2 = function (ms, mm, src) {
        if (ms.length !== 2 || Math.abs(ms[0].x - ms[1].x) > 30 || ms[0].text === ms[1].text) return;
        labels = labels.filter(function (lb) { return !ms.some(function (u) { return lb.mark === u.text && Math.abs(lb.x - u.x) < 1 && Math.abs(lb.y - u.y) < 1; }); });
        ms.forEach(function (u) {
          labels.push({ size: mm[2] === mm[3] ? 'PL-' + mm[2] : 'PL-' + mm[2] + '/' + mm[3], cnt: 1, mark: u.text, x: u.x, y: u.y, sx: src.x, sy: src.y, mekki: false,
            btH: [parseFloat(mm[1]), parseFloat(mm[1]) - parseFloat(mm[3])] });
          if (mm[2] !== mm[3]) btOpts[u.text] = [parseFloat(mm[2]), parseFloat(mm[3])];
        });
      };
      // 下線の上に別の BT の表記が重ねて書かれているとき(2026-12-17 ユーザー指摘「BT が2種類、平面と立面のところにマークがある」、桜島 3B-12:
      // 「BT-250x200x9x9」の下に「BT-250x200x19x19 ──」。符号は 9x9 の上に OBBY117・OBBY118、線の下に OBBY115・OBBY116K):
      // 線の下の2つは線の上の表記(19x19)、上の表記より上の2つは上の表記(9x9)の板
      var up = T.filter(function (u) { return u !== bt && Math.abs(u.x - bt.x) < 5 && u.y - bt.y > 50 && u.y - bt.y < 200; })
        .map(function (u) { return { t: u, m: /^BT-([0-9.]+)x[0-9.]+x([0-9.]+)x([0-9.]+)$/.exec(u.text) }; }).filter(function (q) { return q.m; })[0];
      if (up) { push2(cands(-300, 0, m), m, bt); push2(cands(up.t.y - h.y, up.t.y - h.y + 450, up.m), up.m, up.t); return; }
      // 線の下に縦に並ぶ2つが -300 を少し超えるもの(2026-12-22、桜島 3B-30 の BT-250x300x6x6: OBBY151 が線の 188 下・OBBY150 が 331 下)は、-400 まで見る
      var c2 = cands(-300, wideL ? 480 : 450, m); if (c2.length < 2) c2 = cands(wideL ? -480 : -400, 450, m);
      // 2種類の BT の表記が近くに並ぶとき(2026-12-23、桜島 4B-06: BT-250x300x6x6 の上に OBBY150・151、すぐ右下の BT-250x300x9x9 の下に OBBY170・171。どちらの範囲にも
      // もう一方の符号が1つ入って3つになり、4つとも拾われなかった): 縦に2つそろって並ぶ組が1つだけなら、その組
      if (c2.length > 2) {
        var st2 = []; c2.forEach(function (u) { var g = st2.filter(function (q) { return Math.abs(q[0].x - u.x) <= 30; })[0]; if (g) g.push(u); else st2.push([u]); });
        st2 = st2.filter(function (q) { return q.length === 2 && Math.abs(q[0].y - q[1].y) < 250; }); 
        // 組が2つあれば、間に別の BT の表記がある組は、その BT のもの(桜島 5B-06: BT-250x300x9x9 の上に BT-250x300x6x6、そのまた上に OBBY150・151)
        if (st2.length > 1) st2 = st2.filter(function (q) { return !T.some(function (u) { return u !== bt && u.text !== bt.text && /^BT-[0-9.]+x[0-9.]+x/.test(u.text) && Math.abs(u.x - bt.x) < 1000 && (u.y - bt.y) * (u.y - q[0].y) < 0 && (u.y - bt.y) * (u.y - q[1].y) < 0; }); });
        if (st2.length === 1) c2 = st2[0];
      }
      // どちらの範囲にも無ければ、600 上まで(桜島 5B-22 の BT-250x300x6x6: OBBY151 が 368 上・OBBY150 が 514 上)
      if (c2.length < 2 && !wideL) { var c3 = cands(300, 600, m); if (c3.length === 2 && /^[A-Z]+/.exec(c3[0].text)[0] === (/^[A-Z]+/.exec(c3[1].text) || [])[0]) c2 = c3; }
      push2(c2, m, bt);
    });
    // 立面図の BT の✕の箱のすぐ横に、符号が縦に2つ並ぶもの(2026-12-22、桜島 3B-34 の 3Sb582-6: 右端の表記は「BT-250x300x9x9」「BT-250x300x12x12」の2段で、
    // 符号は表記から離れた箱の横〈OBBY152・153 は 199x238 の箱の左、OBBY158・159 は 174.5x241 の箱の右〉。前は拾っていなかった):
    // 箱の高さが せい − フランジ厚(±0.6)に合う BT が図面に1種類だけなら、その BT のウェブ・フランジ各1枚
    (function () {
      var bts = {};
      T.forEach(function (u) { var m = /^BT-([0-9.]+)x[0-9.]+x([0-9.]+)x([0-9.]+)$/.exec(u.text); if (m) (bts[u.text] = bts[u.text] || { m: m, ts: [] }).ts.push(u); });
      if (!Object.keys(bts).length) return;
      var dg = L.filter(function (l) { return Math.abs(l[2] - l[0]) > 20 && Math.abs(l[3] - l[1]) > 20; }), boxes = [];
      dg.forEach(function (a, i) {
        var w = Math.abs(a[2] - a[0]), h = Math.abs(a[3] - a[1]), x = (a[0] + a[2]) / 2, y = (a[1] + a[3]) / 2;
        var ks = Object.keys(bts).filter(function (k) { return Math.abs(parseFloat(bts[k].m[1]) - parseFloat(bts[k].m[3]) - h) < 0.6; });
        if (ks.length !== 1) return;
        if (dg.some(function (c, j) { return j > i && Math.abs((c[0] + c[2]) / 2 - x) < 1 && Math.abs((c[1] + c[3]) / 2 - y) < 1 && Math.abs(Math.abs(c[2] - c[0]) - w) < 1 && Math.abs(Math.abs(c[3] - c[1]) - h) < 1 &&
          (a[2] - a[0]) * (a[3] - a[1]) * (c[2] - c[0]) * (c[3] - c[1]) < 0; })) boxes.push({ x0: x - w / 2, x1: x + w / 2, y0: y - h / 2, y1: y + h / 2, bt: bts[ks[0]] });
      });
      if (!boxes.length) return;
      var free = T.filter(function (u) { return u.tb && /^GEN$/.test(P.layers[u.lay - 1] || '') && RE_MARK.test(u.text) && !RE_NOT_MARK.test(u.text) && !RE_SECKEY.test(u.text) && !RE_PLATE.test(u.text) &&
        !labels.some(function (lb) { return lb.mark === u.text && Math.abs(lb.x - u.x) < 1 && Math.abs(lb.y - u.y) < 1; }); });
      // 符号の文字の箱と✕の箱の横のすき間(縦は文字の中ほどが箱の高さの中。上下50まで)
      var gapOf = function (u, b) {
        var q = tbBox(u), my = tbMid(u).y; if (my < b.y0 - 50 || my > b.y1 + 50) return 1e9;
        return Math.max(b.x0 - q.x1, q.x0 - b.x1);
      };
      var got = boxes.map(function (b) {
        return free.filter(function (u) { var g = gapOf(u, b); return g > -1 && g < 700 && boxes.every(function (c) { return c === b || gapOf(u, c) > g; }); });
      });
      // 箱の真上(450まで)に書かれたもの(桜島 5B-11: 右の箱の OBBY158・159 が梁の上の線より上)
      var used = got.reduce(function (a, g) { return a.concat(g); }, []);
      boxes.forEach(function (b, i) {
        if (got[i].length) return;
        var g = free.filter(function (u) { return used.indexOf(u) < 0 && u.y > b.y1 && u.y - b.y1 < 450 && u.x > b.x0 - 100 && u.x < b.x1 + 200; });
        if (g.length === 2) got[i] = g;
      });
      boxes.forEach(function (b, i) {
        var ms = got[i]; if (ms.length !== 2 || Math.abs(ms[0].x - ms[1].x) > 30 || Math.abs(ms[0].y - ms[1].y) > 250 || ms[0].text === ms[1].text) return;
        var m = b.bt.m, src = b.bt.ts.slice().sort(function (p, q) { return Math.hypot(p.x - b.x0, p.y - b.y0) - Math.hypot(q.x - b.x0, q.y - b.y0); })[0];
        ms.forEach(function (u) {
          labels.push({ size: m[2] === m[3] ? 'PL-' + m[2] : 'PL-' + m[2] + '/' + m[3], cnt: 1, mark: u.text, x: u.x, y: u.y, sx: src.x, sy: src.y, mekki: false });
          if (m[2] !== m[3]) btOpts[u.text] = [parseFloat(m[2]), parseFloat(m[3])];
        });
      });
    })();
    // 引出線が2本以上に分かれて2枚の板を指す表記の下に、符号が2つ縦に並ぶもの(2026-12-10、桜島 3G-01 W・X断面「PL-12x75」→ OGALR52・OGALR51K):
    // 組になった符号のすぐ下(200以内・横60以内)の組になっていない符号も、同じ表記の板1枚
    labels.slice().forEach(function (lb) {
      var st = T.find(function (u) { return Math.abs(u.x - lb.sx) < 1 && Math.abs(u.y - lb.sy) < 1; });
      if (!st || !/^G?PL-[0-9.]+x[0-9.]+$/.test(st.text)) return;
      var u2 = T.filter(function (u) { return RE_MARK.test(u.text) && !RE_NOT_MARK.test(u.text) && !RE_PLATE.test(u.text) && u.text !== lb.mark && Math.abs(u.x - lb.x) < 60 && lb.y - u.y > 0 && lb.y - u.y < 200 &&
        !labels.some(function (q) { return q.mark === u.text && Math.abs(q.x - u.x) < 1 && Math.abs(q.y - u.y) < 1; }); })[0];
      if (!u2) return;
      var nb = 0;
      hlines.forEach(function (h) {
        if (st.y - h.y < -2 || st.y - h.y > 40 || h.x0 > st.x + 25 || h.x1 < st.x - 5) return;
        [[h.x0, h.y], [h.x1, h.y]].forEach(function (e) {
          var c = L.filter(function (m) { return Math.abs(m[1] - m[3]) >= 10 && (Math.hypot(m[0] - e[0], m[1] - e[1]) < 5 || Math.hypot(m[2] - e[0], m[3] - e[1]) < 5); }).length;
          if (c > nb) nb = c;
        });
      });
      if (nb < 2) return;
      labels.push({ size: lb.size, cnt: 1, mark: u2.text, x: u2.x, y: u2.y, sx: lb.sx, sy: lb.sy, mekki: false });
    });
    // 符号の右(文字の端から300以内)から同じ高さの横線が伸び、線の右端に板の表記が書いてあるもの(2026-12-15 ユーザー指摘「取込めていない切板」、
    // 26-14 N3B-03 の「ABG76 ──── PL-16x200」「ABG81K ──── PL-16x545」: 表記は線の右端から書き始め、線は表記の下に無い)
    T.forEach(function (m) {
      if (!RE_MARK.test(m.text) || RE_NOT_MARK.test(m.text) || RE_PLATE.test(m.text)) return;
      if (labels.some(function (lb) { return lb.mark === m.text && Math.abs(lb.x - m.x) < 1 && Math.abs(lb.y - m.y) < 1; })) return;
      var ex = m.x + 36 * m.text.length;
      var h = hlines.filter(function (q) { return m.y - q.y >= -1 && m.y - q.y <= 40 && q.x0 - ex > -40 && q.x0 - ex < 300 && q.x1 - q.x0 > 300; })[0]; if (!h) return;
      var pt = T.filter(function (u) { return RE_PLATE.test(u.text) && Math.abs(u.x - h.x1) < 30 && u.y - h.y >= -1 && u.y - h.y <= 40 &&
        !labels.some(function (lb) { return Math.abs(lb.sx - u.x) < 1 && Math.abs(lb.sy - u.y) < 1; }); })[0];
      if (!pt) return;
      labels.push({ size: plateSize(pt.text), cnt: plateCount(pt.text), mark: m.text, x: m.x, y: m.y, sx: pt.x, sy: pt.y, mekki: false });
    });
    // BT・BH の組立の板(2026-11-27 ユーザー指示、26-14 の梁 N2G-14 b・c断面の「BT-150x100x9x9」と <AGABT1W>・<AGABT1FK>):
    //  - 符号の末尾 W = ウェブの板、FK = フランジの板。板厚は BT・BH のサイズの3つ目(ウェブ)・4つ目(フランジ)
    //  - 枚数は BT の W・FK と BH の W が1枚、BH の FK が2枚
    //  - サイズは符号のすぐ上(上250以内・左右1200以内)の BT・BH の表記。無ければ同じ断面の BT・BH の表記
    //    (N2G-14 の <AGBH1W>・<AGBH1FK> は「2PL-9」の引出線の下に書かれているが BH の板。2PL-9 は符号が無い = マーク漏れ、ユーザー確認)
    //  - 「PL-9x100」の表記の下の FK(N2G-15 の <AGABT5FK>)は、その表記のサイズのまま
    (function () {
      var buT = T.filter(function (t) { return /^(BT|BH)-[0-9.]+x[0-9.]+x[0-9.]+x[0-9.]+/.test(t.text); });
      var bm = T.filter(function (t) { return /^<[A-Z]*(BT|BH)[0-9]+[A-Z]*(W|FK)>$/.test(t.text); });
      var noMark = [];
      bm.forEach(function (m) {
        var name = m.text.slice(1, -1), kind = /BH[0-9]/.test(name) ? 'BH' : 'BT', web = /W$/.test(name);
        var cur = labels.find(function (lb) { return lb.mark === name && Math.abs(lb.x - m.x) < 1 && Math.abs(lb.y - m.y) < 1; });
        var near = buT.filter(function (t) { return t.text.indexOf(kind) === 0 && t.y - m.y > 0 && t.y - m.y < 250 && Math.abs(t.x - m.x) < 1200; }).sort(function (a, b) { return dist(a, m) - dist(b, m); })[0];
        if (!near && cur && !/^2/.test(T.find(function (u) { return Math.abs(u.x - cur.sx) < 1 && Math.abs(u.y - cur.sy) < 1; }).text || '')) return;   // PL-9x100 などの表記の板
        // 符号のすぐ上(上150以内・左100〜右700)に板の表記(PL-9x100)があれば、その表記の板(N2G-15 の <AGABT5FK>、N2G-19 の <AGABT10FK>)
        if (!near && !cur) {
          var pt = T.filter(function (u) { return /^G?PL-[0-9]/.test(u.text) && u.y - m.y > 0 && u.y - m.y < 150 && u.x - m.x > -100 && u.x - m.x < 700; }).sort(function (a, b) { return dist(a, m) - dist(b, m); })[0];
          if (pt) { labels.push({ size: plateSize(pt.text), cnt: plateCount(pt.text), mark: name, x: m.x, y: m.y, sx: pt.x, sy: pt.y, mekki: false }); return; }
          // 「PL-9x100」の文字の書き始めで終わる左向きの線の左端の左上の符号も、その表記の板(26-14 N3G-17 b断面の <AGABT5FK>。上の板の組の読み方と同じ)
          var pl = T.filter(function (u) {
            if (!/^G?PL-[0-9.]+x[0-9]/.test(u.text) || labels.some(function (lb) { return Math.abs(lb.sx - u.x) < 1 && Math.abs(lb.sy - u.y) < 1; })) return false;
            var h = hlines.filter(function (l) { return Math.abs(l.y - u.y) < 2 && Math.abs(l.x1 - u.x) < 2 && l.x1 - l.x0 > 200; })[0]; if (!h) return false;
            // 符号の右端が線の左端より右にかかっていてもよい(2026-12-14 ユーザー指摘「PL-9x100 とは？？」、26-14 N3G-19 b断面の <AGABT5FK> は線の左端の真上。N2G-17 と同じ PL-9x100 4)
            // 2026-12-19 実際の文字の箱で: 線の左端が符号の左端 −1.5H より右で、符号の右端 +10H より左(正しい組は右端 −632〜+30、別の符号は +1870)
            var mb = tbBox(m), mh = tbH(m);
            return h.x0 - mb.x0 >= -1.5 * mh && h.x0 - mb.x1 < 10 * mh && m.y - h.y > 30 && m.y - h.y < 250;
          });
          if (pl.length === 1) { labels.push({ size: plateSize(pl[0].text), cnt: plateCount(pl[0].text), mark: name, x: m.x, y: m.y, sx: pl[0].x, sy: pl[0].y, mekki: false }); return; }
        }
        if (!near) {
          var s0 = sectionOf(m, titles);
          near = buT.filter(function (t) { return t.text.indexOf(kind) === 0 && (s0 ? sectionOf(t, titles) === s0 : dist(t, m) < 1500); }).sort(function (a, b) { return dist(a, m) - dist(b, m); })[0];
        }
        if (!near) return;
        var d = /^(?:BT|BH)-[0-9.]+x[0-9.]+x([0-9.]+)x([0-9.]+)/.exec(near.text);
        if (cur) {
          var st = T.find(function (u) { return Math.abs(u.x - cur.sx) < 1 && Math.abs(u.y - cur.sy) < 1; });
          if (st && /^[0-9]+G?PL-/.test(st.text) && noMark.indexOf(st) < 0) noMark.push(st);
          labels.splice(labels.indexOf(cur), 1);
        }
        labels.push({ size: 'PL-' + (web ? d[1] : d[2]), cnt: !web && kind === 'BH' ? 2 : 1, mark: name, x: m.x, y: m.y, sx: near.x, sy: near.y, mekki: false, bh: kind === 'BH' });
      });
      // 小梁の取り合いの部品(断面の「継手名 ESPJ200 / 部品名 ESP2 / サイズ □-200x200x12」の3段。ESP・SP・EP と継手)は拾わない
      // (2026-11-27 ユーザー指示「N2G-05 の R の ESP2・ESPJ200 は拾わなくて良い」→ 3段の部品は全図面で外す。以前は拾っていた)
      // どの表記とも組にならなかった山括弧の符号は、400以内(同じ高さなら横900以内)で一番近い板の表記(PL・FB)と組にする
      // (2026-11-27、26-14 N2G-18 b断面の「FB-6x100 <AGAR20>」、N2G-22 b断面の「GPL-12 … <AGA20M>」は横に約670)
      T.forEach(function (m) {
        var a = /^<([A-Z][A-Z0-9]*)>$/.exec(m.text); if (!a || /^TS[0-9]/.test(a[1])) return;
        if (labels.some(function (lb) { return lb.mark === a[1] && Math.abs(lb.x - m.x) < 1 && Math.abs(lb.y - m.y) < 1; })) return;
        // 板の表記が書き忘れで、符号の右(文字の端から500以内・同じ高さ)の1点から斜めの線が2本以上板へ出ているだけのもの:
        // 同じ符号がほかの断面で表記と組になっていればそのサイズで、線の本数 = 枚数
        // (2026-12-14 ユーザー指摘「H断面は図面間違いで PL-9x200x140.5 が漏れ、切板マークだけを強引に2本引き出して AGAR34。本来 AGAR34×12枚」、26-14 N3G-15)
        var known = labels.filter(function (lb) { return lb.mark === a[1] && RE_PLATE.test(lb.size); })[0];
        if (known) {
          var rx = m.x + 36 * a[1].length, ends = {};
          L.forEach(function (l) {
            if (Math.abs(l[1] - l[3]) < 0.5 || Math.abs(l[0] - l[2]) < 0.5) return;
            [[l[0], l[1]], [l[2], l[3]]].forEach(function (p) {
              if (p[0] - rx < 0 || p[0] - rx > 500 || Math.abs(p[1] - m.y) > 100) return;
              var k = Math.round(p[0]) + ',' + Math.round(p[1]); ends[k] = (ends[k] || 0) + 1;
            });
          });
          var ek = Object.keys(ends).filter(function (k) { return ends[k] >= 2; });
          if (ek.length === 1) {
            var ep = ek[0].split(',').map(Number);
            var hasH = hlines.some(function (h) { return Math.abs(h.y - ep[1]) < 2 && h.x0 - 1 <= ep[0] && h.x1 + 1 >= ep[0]; });
            if (!hasH) { labels.push({ size: known.size, cnt: ends[ek[0]], mark: a[1], x: m.x, y: m.y, sx: ep[0], sy: ep[1], mekki: false }); return; }
          }
        }
        var pt = T.filter(function (u) { return /^(?:[0-9]+)?(G?PL|FB)-[0-9.]+(x[0-9.]+)*$/.test(u.text) && (dist(u, m) < 400 || (Math.abs(u.y - m.y) < 80 && Math.abs(u.x - m.x) < 900)) && !labels.some(function (lb) { return Math.abs(lb.sx - u.x) < 1 && Math.abs(lb.sy - u.y) < 1; }); })
          .sort(function (x, y) { return dist(x, m) - dist(y, m); })[0];
        if (pt) {
          var nl = { size: plateSize(pt.text), cnt: plateCount(pt.text), mark: a[1], x: m.x, y: m.y, sx: pt.x, sy: pt.y, mekki: false };
          // 拡大図の板(2026-12-14 ユーザー指摘「AGAR5AK の数え方、断面の捉え方を再調整」、26-14 N3G-13: 拡大図「PL-9 <AGAR5AK>」の線は文字と同じ高さで、
          // 文字の書き始めから斜めの線が2本出て✕の入った箱(角を落とした板)を指す): 2本 = 2枚とし、箱の大きさを覚える(立面図の同じ形の箱の数で数える。N2G-11 の AGAR5K と同じ)
          (function () {
            if (plateCount(pt.text) !== 1) return;
            var h = hlines.filter(function (l) { return Math.abs(l.y - pt.y) < 2 && Math.abs(l.x0 - pt.x) < 2 && l.x1 - l.x0 > 200; })[0]; if (!h) return;
            var tips = [];
            L.forEach(function (l) {
              if (Math.abs(l[1] - l[3]) < 0.5) return;
              if (Math.hypot(l[0] - h.x0, l[1] - h.y) < 1) tips.push({ x: l[2], y: l[3] }); else if (Math.hypot(l[2] - h.x0, l[3] - h.y) < 1) tips.push({ x: l[0], y: l[1] });
            });
            if (tips.length !== 2) return;
            var bx = null;
            tips.forEach(function (tp) {
              if (bx) return;
              L.forEach(function (l) {
                if (bx) return;
                var x0 = Math.min(l[0], l[2]), x1 = Math.max(l[0], l[2]), y0 = Math.min(l[1], l[3]), y1 = Math.max(l[1], l[3]);
                if (x1 - x0 < 5 || y1 - y0 < 5 || tp.x < x0 - 3 || tp.x > x1 + 3 || tp.y < y0 - 3 || tp.y > y1 + 3) return;
                if (L.some(function (q) { return Math.abs(q[0] - q[2]) < 0.5 && (Math.abs(q[0] - x0) < 1 || Math.abs(q[0] - x1) < 1) && Math.abs(Math.abs(q[1] - q[3]) - (y1 - y0)) < 1; })) bx = { w: x1 - x0, h: y1 - y0 };
              });
            });
            if (!bx) return;
            nl.cnt = 2; nl.xbox = bx;
          })();
          // 表記に枚数があるもの(「2PL-9」)で、文字の書き始めで終わる引出線の端から斜めの線が2本以上出ていれば、枚数 × 本数
          // (2026-12-14 ユーザー指摘「B断面の AGAR5AK は6枚」、26-14 N3G-21: 「<AGAR5AK> ── 2PL-9」の線の右端から✕の箱2つへ = 4枚。N2G-19 と同じ数え方)
          if (plateCount(pt.text) > 1 && !nl.xbox) {
            var h2 = hlines.filter(function (l) { return Math.abs(l.y - pt.y) < 2 && Math.abs(l.x1 - pt.x) < 2 && l.x1 - l.x0 > 200; })[0];
            if (h2) {
              var nd = L.filter(function (l) { return Math.abs(l[1] - l[3]) >= 0.5 && (Math.hypot(l[0] - h2.x1, l[1] - h2.y) < 1 || Math.hypot(l[2] - h2.x1, l[3] - h2.y) < 1); }).length;
              if (nd >= 2) nl.cnt = plateCount(pt.text) * nd;
            }
          }
          labels.push(nl); return;
        }
        // 1つの板の表記に符号が2つ付いている(2026-11-27 ユーザー指示、26-14 N2G-06 R の F断面「PL-9 <AGR8>」の左下に <AGR65>):
        // 300以内の表記がもう別の符号と組なら、この符号も同じ表記と組にする。ほかの断面で同じサイズに付いていない側の符号は備考「図面の符号？？」
        // 300 → 400(2026-12-10 ユーザー指示「-17でも <K16> がダブっているので同様の処置」、桜島 3G-17: 下がり止めの <K16> と PL-19 は約345離れている。3G-16 の <K14> は約160)
        // 表記の引出線(表記のすぐ下の横線)の端に書かれた符号も、線までの近さで見る(2026-12-14 ユーザー指摘「A断面の AG104×2枚が未抽出。AG21×2 と重複」、
        // 26-14 N3G-08: A断面の「GPL-9 / <AG21>」の引出線が左へ伸び、その左端の上に <AG104>。表記の文字からは約880離れている)
        var mc = { x: m.x + 18 * a[1].length, y: m.y };
        var dLab = function (u) {
          var dl = hlines.filter(function (h) { return u.y - h.y >= -1 && u.y - h.y <= 40 && h.x0 <= u.x + 25 && h.x1 >= u.x + 25; })
            .map(function (h) { return Math.hypot(mc.x - Math.max(h.x0, Math.min(h.x1, mc.x)), mc.y - h.y); });
          return Math.min.apply(null, [dist(u, m)].concat(dl));
        };
        var ut = T.filter(function (u) { return /^(?:[0-9]+)?(G?PL|FB)-[0-9.]+(x[0-9.]+)*$/.test(u.text) && dLab(u) < 400; })
          .sort(function (x, y) { return dLab(x) - dLab(y); })[0];
        var other = ut && labels.filter(function (lb) { return Math.abs(lb.sx - ut.x) < 1 && Math.abs(lb.sy - ut.y) < 1 && lb.mark && lb.mark !== a[1] && !lb.note; });
        if (!other || other.length !== 1) return;
        var mine = { size: plateSize(ut.text), cnt: plateCount(ut.text), mark: a[1], x: m.x, y: m.y, sx: ut.x, sy: ut.y, mekki: false };
        var seen = function (name, size) { return labels.some(function (lb) { return lb.mark === name && lb.size === size && (Math.abs(lb.sx - ut.x) >= 1 || Math.abs(lb.sy - ut.y) >= 1); }); };
        // 同じ書き方(符号2つ)が別の場所にもう1つあっても数える(2026-12-10 ユーザー回答「-16も２枚です」、桜島 3G-16 <K14>・3G-17 <K16> は左右の下がり止めの2か所)
        var mineSeen = labels.some(function (lb) { return lb.mark === a[1] && lb.size === mine.size && lb.note !== '図面NG(符号2つ)' && (Math.abs(lb.sx - ut.x) >= 1 || Math.abs(lb.sy - ut.y) >= 1); }), otherSeen = seen(other[0].mark, other[0].size);
        if (mineSeen === otherSeen) return;
        if (mineSeen) other[0].note = '図面NG(符号2つ)'; else mine.note = '図面NG(符号2つ)';
        labels.push(mine);
      });
      // 袖壁取合の板(2026-11-27、26-14 N2G-22 の <AGASD1>・<AGASD2>): 近くに表記の無い符号で、「PL-12x200x190 袖壁取合」の最後の数字(190)と
      // 同じ寸法が符号の高さの横(上下150以内・左右2500以内)にあれば、その表記の板。符号1つ = 1枚、備考 袖壁取合
      var sdT = T.filter(function (u) { return /^G?PL-[0-9.]+x[0-9.]+x[0-9.]+$/.test(u.text) && T.some(function (w) { return w.text === '袖壁取合' && Math.abs(w.y - u.y) < 30 && w.x > u.x && w.x - u.x < 1200; }); });
      if (sdT.length) {
        var rest = {};
        T.forEach(function (m) {
          var a = /^<([A-Z][A-Z0-9]*)>$/.exec(m.text); if (!a || /^TS[0-9]/.test(a[1])) return;
          if (labels.some(function (lb) { return lb.mark === a[1]; })) return;
          (rest[a[1]] = rest[a[1]] || []).push(m);
        });
        Object.keys(rest).forEach(function (name) {
          var best = null, bs = 150;
          sdT.forEach(function (u) {
            var len = /x([0-9.]+)$/.exec(u.text)[1];
            T.forEach(function (d) {
              if (d.text !== len) return;
              rest[name].forEach(function (m) { var dy = Math.abs(d.y - m.y); if (Math.abs(d.x - m.x) < 2500 && dy < bs) { bs = dy; best = u; } });
            });
          });
          if (best) rest[name].forEach(function (m) { labels.push({ size: best.text, cnt: 1, mark: name, x: m.x, y: m.y, sx: m.x, sy: m.y, mekki: false, note: '袖壁取合' }); });
        });
      }
      // 符号の無い「2PL-9」(BH の符号の上に書かれていた表記)は、符号の欄を空けて マーク漏れ
      noMark.forEach(function (st) { labels.push({ size: plateSize(st.text), cnt: plateCount(st.text), mark: '', x: st.x, y: st.y, sx: st.x, sy: st.y, mekki: false, note: 'マーク漏れ' }); });
    })();
    // 表記の引出線の先(2026-12-15 まとめ直し。場所ごとに書いていた探し方〈下40・下80、横+25・+5・±50〉を1つにした):
    // 表記の下(0〜80)の、文字の書き始めにかかる横線(一番近いもの)の両端から出る斜めの線の、もう一方の端。
    // { h: 横線, tips: [{x, y}] }。横線が無ければ null
    var endsAt = null;
    function leaderTips(t, sameRow) {
      var h = hlines.filter(function (q) { return t.y - q.y >= 3 && t.y - q.y <= 80 && q.x0 <= t.x + 50 && q.x1 >= t.x - 50; })
        .sort(function (a, b) { return (t.y - a.y) - (t.y - b.y); })[0];
      // 線が文字と同じ高さで、文字の書き始めから伸びる形(溝形鋼は右・左とも: NM2B-03・04「[-150x75x6.5x10 ── L=255」・NM2B-06「L=154 ──[-150…」。山形鋼は左だけ: N2B-05「──L-90×90×10」)
      if (!h && sameRow && /^(\[|L)-/.test(t.text)) h = hlines.filter(function (q) { return Math.abs(t.y - q.y) < 3 && (Math.abs(q.x1 - t.x) < 5 || (/^\[/.test(t.text) && Math.abs(q.x0 - t.x) < 5)) && q.x1 - q.x0 > 300; })[0];
      if (!h) return null;
      var tips = [];
      [[h.x0, h.y], [h.x1, h.y]].forEach(function (e) {
        (endsAt || (endsAt = endIndex(L)))(e[0], e[1]).forEach(function (l) {
          if (Math.abs(l[1] - l[3]) < 0.5) return;
          if (Math.hypot(l[0] - e[0], l[1] - e[1]) < 1) tips.push({ x: l[2], y: l[3], l: l }); else if (Math.hypot(l[2] - e[0], l[3] - e[1]) < 1) tips.push({ x: l[0], y: l[1], l: l });
        });
      });
      return { h: h, tips: tips };
    }
    // 山形鋼を横から見た絵の長さ(2026-12-15 まとめ直し。N1C-13 X-X と N1C-6・12・13 の断面図で別々に書いていた同じ読み方を1つにした):
    // 表記の位置(30以内)から出る斜めの線(縦100以上)の先のそば(縦は脚+5以内・横40以内)の、同じ長さで端のそろった横線2本(間 = 板厚)の長さ。無ければ 0
    //  (引出線の先が脚の反対側の線のこともある: N1C-13 f・g断面は板厚の2本から脚の長さ 75 下)
    function angleSideLen(t, shape) {
      var mm = /^L-([0-9.]+)x[0-9.]+x([0-9.]+)$/.exec(shape); if (!mm) return 0;
      var legR = parseFloat(mm[1]) + 5, thk = parseFloat(mm[2]), len = 0;
      L.forEach(function (l) {
        if (len || Math.abs(l[1] - l[3]) < 100) return;
        var a = [l[0], l[1]], b = [l[2], l[3]];
        if (Math.hypot(b[0] - t.x, b[1] - t.y) < Math.hypot(a[0] - t.x, a[1] - t.y)) { var c = a; a = b; b = c; }
        if (Math.hypot(a[0] - t.x, a[1] - t.y) > 30) return;
        L.some(function (m) {
          if (Math.abs(m[1] - m[3]) >= 0.5 || Math.abs(m[0] - m[2]) < 100 || Math.abs(m[1] - b[1]) > legR || b[0] < Math.min(m[0], m[2]) - 40 || b[0] > Math.max(m[0], m[2]) + 40) return false;
          var w = Math.abs(m[0] - m[2]);
          return L.some(function (k) {
            if (k === m || Math.abs(k[1] - k[3]) >= 0.5 || Math.abs(Math.abs(k[0] - k[2]) - w) > 0.5 || Math.abs(Math.min(k[0], k[2]) - Math.min(m[0], m[2])) > 0.5) return false;
            if (Math.abs(Math.abs(k[1] - m[1]) - thk) > 0.6) return false;
            len = Math.round(w * 10) / 10; return true;
          });
        });
      });
      return len;
    }
    // 引出線の先の長方形(材を横か上から見た絵)の長いほうの辺(2026-12-15 まとめ直し。EA2-RG-05 の FB・断面図の「2L-」で別々に書いていた見つけ方を1つにした)。
    // 長方形 = 短い辺が w(FB の幅・山形鋼の脚)のもの。見つけ方は次の2つのどちらか(長いほう)。無ければ 0
    //  ① 先端のそば(20以内)の、長さ w の線と、その端から直角に出る線(50〜2000)
    //  ② 先端が乗る線(2以内)と、w だけ離れた、端のそろった平行な線
    var rlIdx = null;   // 線の長さと、端の位置(四捨五入)→ 線 の索引(rectLenAt 用。総当たりの代わり)
    function rectLenAt(tip, w) {
      var best = 0, tx = tip.x, ty = tip.y;
      if (!rlIdx) {
        rlIdx = { len: L.map(function (l) { return Math.hypot(l[2] - l[0], l[3] - l[1]); }), ep: new Map() };
        L.forEach(function (l, i) { [[l[0], l[1]], [l[2], l[3]]].forEach(function (e) { var k = Math.round(e[0]) + ',' + Math.round(e[1]); (rlIdx.ep.get(k) || rlIdx.ep.set(k, []).get(k)).push(i); }); });
      }
      L.forEach(function (a, ia) {
        var la = rlIdx.len[ia]; if (Math.abs(la - w) > 1.5) return;
        var near = Math.min(Math.hypot(a[0] - tx, a[1] - ty), Math.hypot(a[2] - tx, a[3] - ty));
        var cb = new Set();   // a と端を共有しうる線(端の差が1未満 = 四捨五入の升目で±1)
        [[a[0], a[1]], [a[2], a[3]]].forEach(function (e) { for (var dx = -1; dx <= 1; dx++) for (var dy = -1; dy <= 1; dy++) { var c = rlIdx.ep.get((Math.round(e[0]) + dx) + ',' + (Math.round(e[1]) + dy)); if (c) c.forEach(function (j) { cb.add(j); }); } });
        cb.forEach(function (jb) { var b = L[jb];
          var lb = Math.hypot(b[2] - b[0], b[3] - b[1]); if (lb < 50 || lb > 2000) return;
          var sh = [[a[0], a[1]], [a[2], a[3]]].some(function (e) { return [[b[0], b[1]], [b[2], b[3]]].some(function (f) { return Math.hypot(e[0] - f[0], e[1] - f[1]) < 1; }); });
          var perp = Math.abs((a[2] - a[0]) * (b[2] - b[0]) + (a[3] - a[1]) * (b[3] - b[1])) < 0.05 * la * lb;
          var dTip = Math.min(near, Math.hypot(b[0] - tx, b[1] - ty), Math.hypot(b[2] - tx, b[3] - ty));
          if (sh && perp && dTip < 20 && lb > best) best = lb;
        });
      });
      hlines.forEach(function (h) {
        if (Math.abs(h.y - ty) >= 2 || h.x0 - 2 > tx || h.x1 + 2 < tx) return;
        if (hlines.some(function (g) { return g !== h && Math.abs(Math.abs(g.y - h.y) - w) < 0.8 && Math.abs(g.x0 - h.x0) < 1 && Math.abs(g.x1 - h.x1) < 1; }) && h.x1 - h.x0 > best) best = h.x1 - h.x0;
      });
      return Math.round(best * 10) / 10;
    }
    // 引出線の先の✕の入った箱(板・材の絵。対角線2本と同じ範囲)の幅・高さ(2026-12-15。N1C-2 の板の読み方を関数にし、表記の下の線から出る引出線の先も見るようにした。
    // N3G-20 の FB〈✕の2本の範囲が10ずれ、先が箱の10上〉はこの見方では読めず、N1C-5 を崩さずに広げられないので、そちらは元の読み方のまま)。
    // 引出線 = 表記の位置(60以内)から出る斜めの線、または表記の下の線の端から出る斜めの線。先が箱の角(10以内)か辺の上(2以内)。{ w, h } か null
    function xBoxAtLeader(t) {
      var dg = L.filter(function (l) { return Math.abs(l[0] - l[2]) > 10 && Math.abs(l[1] - l[3]) > 10; });
      var ends = dg.map(function (l) {
        if (Math.hypot(l[0] - t.x, l[1] - t.y) < 60) return [l[2], l[3]];
        if (Math.hypot(l[2] - t.x, l[3] - t.y) < 60) return [l[0], l[1]];
        return null;
      }).filter(Boolean);
      var lt = leaderTips(t); if (lt) lt.tips.forEach(function (q) { ends.push([q.x, q.y]); });
      var res = null;
      ends.some(function (e) {
        return dg.some(function (a, i) {
          var b0 = [Math.min(a[0], a[2]), Math.min(a[1], a[3]), Math.max(a[0], a[2]), Math.max(a[1], a[3])];
          var corner = [[b0[0], b0[1]], [b0[0], b0[3]], [b0[2], b0[1]], [b0[2], b0[3]]].some(function (c) { return Math.hypot(c[0] - e[0], c[1] - e[1]) < 10; });   // N1C-5 の <ACAR14K> は角の 9 上
          if (!corner) corner = e[0] >= b0[0] - 2 && e[0] <= b0[2] + 2 && e[1] >= b0[1] - 2 && e[1] <= b0[3] + 2 &&   // 辺の上(N1C-8 の <ACAR14K>: 角から16)
            (Math.abs(e[0] - b0[0]) < 2 || Math.abs(e[0] - b0[2]) < 2 || Math.abs(e[1] - b0[1]) < 2 || Math.abs(e[1] - b0[3]) < 2);
          if (!corner) return false;
          if (!dg.some(function (c, j) { return j !== i && Math.abs(Math.min(c[0], c[2]) - b0[0]) < 1 && Math.abs(Math.min(c[1], c[3]) - b0[1]) < 1 && Math.abs(Math.max(c[0], c[2]) - b0[2]) < 1 && Math.abs(Math.max(c[1], c[3]) - b0[3]) < 1; })) return false;
          res = { w: Math.round((b0[2] - b0[0]) * 10) / 10, h: Math.round((b0[3] - b0[1]) * 10) / 10 };
          return true;
        });
      });
      return res;
    }
    // 形鋼の表記の引出線の先: 表記のすぐ下の横線の端から出る斜めの線の、もう一方の端(無ければ表記の位置)
    function shapeAnchor(t) {
      var lt = leaderTips(t, true); if (!lt) return t;
      var best = null;
      lt.tips.forEach(function (o) { if (Math.abs(o.x - t.x) > 50 && (!best || Math.abs(o.x - t.x) > Math.abs(best.x - t.x))) best = { x: o.x, y: o.y, text: '' }; });
      return best || t;
    }
    var secInfo = {};
    titles.forEach(function (s) { secInfo[s.letter] = { title: s, plates: {}, plateT: new Set(), shapes: [], joint: false, dims: [], nested: [] }; });
    // 符号の無い拡大図の板(2026-12-14 ユーザー指摘「B断面の AGAR5AK は6枚。右側の拡大図はマーク漏れ」、26-14 N3G-21): 文字の書き始めから斜めの線が2本出て
    // ✕の入った箱を指す「PL-9」で、同じサイズの符号付きの板の引出線の先の✕の箱と同じ形(縮尺違い 1.5〜6倍)なら、その符号で2枚・箱の形を覚える(N3G-13 と同じ数え方)
    (function () {
      var tipsAt = function (ex, ey) {
        var r = [];
        L.forEach(function (l) {
          if (Math.abs(l[1] - l[3]) < 0.5) return;
          if (Math.hypot(l[0] - ex, l[1] - ey) < 1) r.push({ x: l[2], y: l[3] }); else if (Math.hypot(l[2] - ex, l[3] - ey) < 1) r.push({ x: l[0], y: l[1] });
        });
        return r;
      };
      var boxAt = function (tp) {
        var bx = null;   // 指す点を含む一番小さい箱
        L.forEach(function (l) {
          var x0 = Math.min(l[0], l[2]), x1 = Math.max(l[0], l[2]), y0 = Math.min(l[1], l[3]), y1 = Math.max(l[1], l[3]);
          if (x1 - x0 < 5 || y1 - y0 < 5 || tp.x < x0 - 3 || tp.x > x1 + 3 || tp.y < y0 - 3 || tp.y > y1 + 3) return;
          if (bx && (x1 - x0) * (y1 - y0) >= bx.w * bx.h) return;
          if (L.some(function (q) { return Math.abs(q[0] - q[2]) < 0.5 && (Math.abs(q[0] - x0) < 1 || Math.abs(q[0] - x1) < 1) && Math.abs(Math.abs(q[1] - q[3]) - (y1 - y0)) < 1; })) bx = { w: x1 - x0, h: y1 - y0 };
        });
        return bx;
      };
      T.filter(function (t) { return /^PL-[0-9.]+$/.test(t.text); }).map(function (t) { return { t: t }; }).forEach(function (sz) {
        if (labels.some(function (o) { return Math.abs(o.sx - sz.t.x) < 1 && Math.abs(o.sy - sz.t.y) < 1; })) return;
        var h = hlines.filter(function (l) { return Math.abs(l.y - sz.t.y) < 2 && Math.abs(l.x0 - sz.t.x) < 2 && l.x1 - l.x0 > 200; })[0]; if (!h) return;
        var tp = tipsAt(h.x0, h.y); if (tp.length !== 2) return;
        var big = boxAt(tp[0]); if (!big) return;
        var ms = {};
        labels.forEach(function (o) {
          if (plateSize(o.size) !== plateSize(sz.t.text) || o.xbox) return;
          var hs = hlines.filter(function (l) { return Math.abs(l.y - o.sy) < 2 && (Math.abs(l.x0 - o.sx) < 2 || Math.abs(l.x1 - o.sx) < 2) && l.x1 - l.x0 > 200; });
          hs.forEach(function (l) {
            [l.x0, l.x1].forEach(function (ex) {
              tipsAt(ex, l.y).forEach(function (t2) {
                var sb = boxAt(t2); if (!sb) return;
                var k = big.w / sb.w; if (k >= 1.5 && k <= 6 && Math.abs(big.h / sb.h - k) <= k * 0.03) ms[o.mark] = 1;
              });
            });
          });
        });
        var mk = Object.keys(ms); if (mk.length !== 1) return;
        labels.push({ size: sz.t.text, cnt: 2, mark: mk[0], x: sz.t.x, y: sz.t.y, sx: sz.t.x, sy: sz.t.y, mekki: false, xbox: big });
      });
    })();
    var elevLabels = [], sagLabels = [];
    // BH の表記から作った板の符号(2026-12-10 ユーザー指示「BH で手配されて切板対応しない場合がある」→ 注文書に無ければ備考「要確認(BH手配)」。
    // 照合はアプリが注文書を読んでから行う。ここでは出力の行に bh: true を付けるだけ)。ほかで板の表記と組になった符号(切板と分かるもの)は除く
    var bhSrc = new Set(), bhOnlyMemo = null;
    function isBhOnly(name) {
      if (!bhOnlyMemo) {
        var plain = new Set(), bh = new Set(bhSrc);
        labels.concat(elevLabels).forEach(function (lb) { if (!lb.mark) return; (lb.bh ? bh : plain).add(lb.mark); });
        bhOnlyMemo = new Set(Array.from(bh).filter(function (m) { return !plain.has(m); }));
      }
      return typeof name === 'string' && name !== '' && bhOnlyMemo.has(name);
    }
    // 孔の印(短い線が十字に交わる「+」や「✳」)の中心(2026-11-24、EB3-RG-07)
    var holeMarks = (function () {
      var sh = L.filter(function (l) { var n = Math.hypot(l[2] - l[0], l[3] - l[1]); return n >= 6 && n <= 60; })
        .map(function (l) { return { cx: (l[0] + l[2]) / 2, cy: (l[1] + l[3]) / 2, a: Math.atan2(l[3] - l[1], l[2] - l[0]) }; });
      var out = [];
      // 総当たりをやめ、中心を1.5の升目に入れて、近い升目の線だけ比べる(元と同じく、i より後ろの線を若い順に見る)
      var grid = new Map();
      sh.forEach(function (b, j) { var k = Math.floor(b.cx / 1.5) * 4194304 + Math.floor(b.cy / 1.5); if (!grid.has(k)) grid.set(k, []); grid.get(k).push(j); });
      sh.forEach(function (a, i) {
        var gx = Math.floor(a.cx / 1.5), gy = Math.floor(a.cy / 1.5), js = [];
        for (var dx = -1; dx <= 1; dx++) for (var dy = -1; dy <= 1; dy++) { var c = grid.get((gx + dx) * 4194304 + gy + dy); if (c) c.forEach(function (j) { if (j > i) js.push(j); }); }
        js.sort(function (x, y) { return x - y; });
        for (var m = 0; m < js.length; m++) {
          var b = sh[js[m]];
          if (Math.abs(a.cx - b.cx) > 1.5 || Math.abs(a.cy - b.cy) > 1.5) continue;
          var d = Math.abs(Math.sin(a.a - b.a)); if (d > 0.5) { out.push({ x: a.cx, y: a.cy }); break; }
        }
      });
      return out;
    })();
    // ガセット(GPL)の表記なのに、符号にスチフナの「R」があり、引出線の先の板に孔の印も無い(2026-11-24 ユーザー指示、EB3-RG-07: B断面の「GPL-16 NGR23」は孔の無い板=図面間違い)→ 備考「孔確認」
    function gplNoHole(lb) {
      if (!/^GPL-/.test(lb.size)) return false;
      // スチフナの符号には「R」がある(NGR23 など。2026-11-24 ユーザー説明)。GPL なのに符号の英字に R がある板だけ見る
      if (!/R/.test((/^[A-Z-]+/.exec(lb.mark) || [''])[0])) return false;
      var h = hlines.filter(function (q) { return lb.sy - q.y >= 3 && lb.sy - q.y <= 40 && q.x0 <= lb.sx + 25 && q.x1 >= lb.sx + 25; })
        .sort(function (a, b) { return (lb.sy - a.y) - (lb.sy - b.y); })[0];
      if (!h) return false;
      var tips = [];
      [[h.x0, h.y], [h.x1, h.y]].forEach(function (e) {
        L.forEach(function (l) {
          if (Math.abs(l[1] - l[3]) < 0.5) return;
          if (Math.hypot(l[0] - e[0], l[1] - e[1]) < 1) tips.push([l[2], l[3]]);
          else if (Math.hypot(l[2] - e[0], l[3] - e[1]) < 1) tips.push([l[0], l[1]]);
        });
      });
      if (!tips.length) return false;
      // 板が大きいと孔は引出線の先から離れる(B1M2G-01 の KG35・2G-01 の OG113 は約500)ので700まで。ただしウェブの反対側の孔(別の板)は見ない(先が断面の中心から100以内なら左右は見ない=D1M3G-01 の KGEVG1)
      // 符号で断面が決まらなければ板の表記の位置で(2026-12-21、EB3-RG-07 の NGR23: 符号の文字は B断面の図から離れ、表記 GPL-16 の引出線が B断面を指す)
      var s0 = sectionOf({ x: lb.x, y: lb.y, text: lb.mark }, titles) || sectionOf({ x: lb.sx, y: lb.sy, text: '' }, titles);
      var c = s0 ? (s0.x + s0.sx + 54) / 2 : null;
      return !tips.some(function (p) {
        return holeMarks.some(function (m) { return Math.hypot(m.x - p[0], m.y - p[1]) <= 700 && (c === null || Math.abs(p[0] - c) < 100 || (m.x - c) * (p[0] - c) > 0); });
      });
    }
    // 見出しから上へ2800より離れた大きな詳細図の中の板(2026-11-27、26-14 N2G-19 の C断面: 見出しから約4500上の <AGAR61>・<AGAR60K> など)。
    // 近くに断面が無いときだけ、上へ5000・横1900まで
    function sectionOfFar(lb) {
      var best = null, bs = Infinity, cx = lb.x + 18 * lb.mark.length;
      // 「下がり止め(工場取付)」の詳細図の中の板(見出しの下2500以内・横1000以内)は、遠くの断面の板にしない
      // (2026-12-14 ユーザー指摘「PL-9x60x250 AGA19 の備考は空欄」、26-14 N3G-18: 詳細図の <AGA19> を約3900下の a断面〈止水PL〉にしていた)
      if (T.some(function (k) { return /^下がり止め.*工場/.test(k.text) && k.y - lb.y > 0 && k.y - lb.y < 2500 && Math.abs(k.x - lb.x) < 1000; })) return null;
      // 横に長い平面図の中の板(2026-12-10 ユーザー指摘「OGALR24K が1枚多い」、桜島 3G-03 の B断面(平面図): 見出しから横2500離れた <OGALR24K> を、
      // 平面図の下の ウ・オ断面にしていた): 符号と見出しの間に、両方の横の位置にかかる横線(平面図の枠・寸法線)がある見出しを先に使う
      var frame = titles.filter(function (s) {
        var dy = lb.y - s.y, sc = (s.x + s.sx) / 2; if (dy <= 0 || dy > 2800 || Math.abs(cx - sc) > 5000) return false;
        var xa = Math.min(cx, sc), xb = Math.max(cx, sc);
        // 線は寸法の点などで分かれて描かれていることがあるので、同じ高さでつながる線の両端まで伸ばして見る(2026-12-10、桜島 3G-06 の <OGALR28K>)
        return hlines.some(function (h) {
          if (!(h.y > s.y && h.y < lb.y && h.x0 <= xb && h.x1 >= xa)) return false;
          var r0 = h.x0, r1 = h.x1, grown = true;
          while (grown && (r0 > xa || r1 < xb)) { grown = false; hlines.forEach(function (g) { if (Math.abs(g.y - h.y) >= 0.5) return; if (g.x0 <= r1 + 1 && g.x1 > r1) { r1 = g.x1; grown = true; } if (g.x1 >= r0 - 1 && g.x0 < r0) { r0 = g.x0; grown = true; } }); }
          return r0 <= xa && r1 >= xb;
        });
      }).sort(function (a, b) { return (lb.y - a.y) - (lb.y - b.y); })[0];
      if (frame) return frame;
      titles.forEach(function (s) {
        var dy = lb.y - s.y, dx = Math.abs(cx - (s.x + s.sx) / 2);
        if (dy <= 0 || dy > 5000 || dx > 1900) return;
        var sc = dy + 2 * dx; if (sc < bs) { bs = sc; best = s; }
      });
      return best;
    }
    // 板の表記の横に符号が縦に3つ以上(間隔100〜200・横5以内・英字が同じで番号が1つずつ増える)並ぶもの = 場所ごとに違う符号(テーパーの BT の高さで板が変わる)
    // (2026-12-15 ユーザー確認、桜島 3B-01 DK1断面〈デッキ受け〉: 上の PL-9 の左右に「OBBY92〜95」が縦に並ぶ。DK1 の場所4か所に左から OBBY92・93・94・95 を1つずつ、左右で各2枚。
    //  符号を1つずつ別の板の表記と組にして OBBY95 8・OBBY94 4、下の PL-9 の OBBY91 を 4 にしていた → OBBY91 8)
    (function () {
      var mk = T.filter(function (u) { return RE_MARK.test(u.text) && !RE_NOT_MARK.test(u.text) && !RE_PLATE.test(u.text); });
      var numOf = function (u) { var m = /^([A-Z]+)([0-9]+)$/.exec(u.text); return m ? { p: m[1], n: parseInt(m[2], 10) } : null; };
      var stacks = [], inStack = new Set();
      mk.forEach(function (u) {
        if (inStack.has(u) || !numOf(u)) return;
        var col = [u], cur = u;
        for (;;) {   // 下へ、番号が1つ増える符号をたどる
          var a = numOf(cur);
          var nx = mk.find(function (w) { var b = numOf(w); return b && b.p === a.p && b.n === a.n + 1 && Math.abs(w.x - cur.x) < 10 && cur.y - w.y >= 100 && cur.y - w.y <= 200; });
          if (!nx) break; col.push(nx); cur = nx;
        }
        if (col.length < 2 || mk.some(function (w) { var b = numOf(w), a = numOf(u); return b && b.p === a.p && b.n === a.n - 1 && Math.abs(w.x - u.x) < 10 && w.y - u.y >= 100 && w.y - u.y <= 200; })) return;
        col.forEach(function (w) { inStack.add(w); });
        stacks.push(col);
      });
      // 符号が2つだけの並びは、同じ並び(同じ符号)が左右に2つあるものだけ(2026-12-16、桜島 3B-04 DK2 の OBBY101・102。
      //  BT の表記の下の OBBY106・107(ウェブ・フランジ。3B-02 の決まり)は1つだけなので並びにしない)
      var key = function (col) { return col.map(function (w) { return w.text; }).join(','); };
      stacks = stacks.filter(function (col) { return col.length >= 3 || stacks.some(function (c2) { return c2 !== col && key(c2) === key(col) && Math.abs(c2[0].x - col[0].x) > 300 && Math.abs(c2[0].x - col[0].x) < 3000 && Math.abs(c2[0].y - col[0].y) < 600; }); });
      inStack = new Set(); stacks.forEach(function (col) { col.forEach(function (w) { inStack.add(w); }); });
      if (!stacks.length) return;
      var isSt = function (lb) { return stacks.some(function (col) { return col.some(function (w) { return w.text === lb.mark && Math.abs(w.x - lb.x) < 1 && Math.abs(w.y - lb.y) < 1; }); }); };
      stacks.forEach(function (col) {
        var top = col[0], bot = col[col.length - 1];
        // 符号の並びの持ち主 = 高さが並びの範囲(上下100)に入る板の表記のうち横に一番近いもの(1000以内)
        var ownIn = function (up) {
          return T.filter(function (u) { return RE_PLATE.test(u.text) && u.y >= bot.y - 300 && u.y <= top.y + up && Math.abs(u.x - bot.x) < 1000; })
            .sort(function (a, b) { return Math.abs(a.x - bot.x) - Math.abs(b.x - bot.x); })[0];
        };
        // 100以内に無ければ、符号の行の間隔と同じ200まで上を見る(2026-12-24、桜島 4B-31 の A断面: 右の「PL-9」が OBRY127 の 105 上で漏れ、OBRY127・128 が各1枚になっていた。正しくは各2)
        var own = ownIn(100) || ownIn(200);
        if (!own) return;
        var freed = [];
        labels = labels.filter(function (lb) {
          var st = isSt(lb), mine = Math.abs(lb.sx - own.x) < 1 && Math.abs(lb.sy - own.y) < 1;
          if (st && !mine) freed.push({ x: lb.sx, y: lb.sy });
          return !st && !mine;
        });
        labels.push({ size: plateSize(own.text), cnt: plateCount(own.text), mark: top.text, variants: col.map(function (w) { return w.text; }), x: bot.x, y: bot.y, sx: own.x, sy: own.y, mekki: false });
        // 並びの符号と組にされていたほかの板の表記は、組になっていない一番近い符号(800以内)と組み直す(右の下の PL-9 と OBBY91)
        freed.forEach(function (f) {
          var pt = T.find(function (u) { return RE_PLATE.test(u.text) && Math.abs(u.x - f.x) < 1 && Math.abs(u.y - f.y) < 1; }); if (!pt) return;
          if (labels.some(function (lb) { return Math.abs(lb.sx - pt.x) < 1 && Math.abs(lb.sy - pt.y) < 1; })) return;
          var m = mk.filter(function (w) { return !inStack.has(w) && !labels.some(function (lb) { return lb.mark === w.text && Math.abs(lb.x - w.x) < 1 && Math.abs(lb.y - w.y) < 1; }) && dist(w, pt) < 800; })
            .sort(function (a, b) { return dist(a, pt) - dist(b, pt); })[0];
          if (m) labels.push({ size: plateSize(pt.text), cnt: plateCount(pt.text), mark: m.text, x: m.x, y: m.y, sx: pt.x, sy: pt.y, mekki: false });
        });
      });
    })();
    // 引出線が2本の板の表記で、組になった符号のすぐ上か下(横10以内・縦100〜200)にどこにも使われていない符号がもう1つあれば、2枚に別々の符号(1枚ずつ)
    // (2026-12-22、桜島 3B-23 の 3Sb596A-15: 左の筋かいの「PL-9x80」の引出線が上下の三角の板2枚を指し、符号は「OBRY228 / OBRY229」と縦に2つ。
    //  OBRY229 だけを組にして OBRY228 が漏れていた)
    (function () {
      var used = function (u) { return labels.some(function (lb) { return lb.mark === u.text && Math.abs(lb.x - u.x) < 1 && Math.abs(lb.y - u.y) < 1; }); };
      labels.slice().forEach(function (lb) {
        if (lb.variants || lb.cnt !== 1) return;
        var pt = T.find(function (u) { return RE_PLATE.test(u.text) && Math.abs(u.x - lb.sx) < 1 && Math.abs(u.y - lb.sy) < 1; }); if (!pt || plateCount(pt.text) !== 1) return;
        var lt = leaderTips(pt); if (!lt || lt.tips.length !== 2) return;
        var m = T.find(function (u) { return u.text === lb.mark && Math.abs(u.x - lb.x) < 1 && Math.abs(u.y - lb.y) < 1; }); if (!m) return;
        var m2 = T.filter(function (u) {
          var dy = Math.abs(u.y - m.y);
          return u !== m && u.lay === m.lay && RE_MARK.test(u.text) && !RE_NOT_MARK.test(u.text) && !RE_PLATE.test(u.text) && u.text !== m.text && Math.abs(u.x - m.x) < 10 && dy >= 100 && dy <= 200 && !used(u);
        });
        if (m2.length !== 1) return;
        labels.push({ size: lb.size, cnt: 1, mark: m2[0].text, x: m2[0].x, y: m2[0].y, sx: lb.sx, sy: lb.sy, mekki: lb.mekki });
      });
    })();
    labels.forEach(function (lb) {
      // 図の範囲は、ひらがな・カタカナの断面図(か SEC など)の手前まで(x1s)で見る(2026-11-21 ユーザー指摘「2もコン止め」、EA2-3G-08: か断面の NNGNR2 を立面図の書き込みにしていた)
      //  ただし、見出しのすぐ上(1500以内・横1000以内)の表記だけ(2G-01 の外装ALC下地(名前だけの断面図)の板は今までどおり)
      var inLeftS = function (o) { return views.some(function (v) { return o.y > v.yMin && o.y < v.yMax && o.x > v.x0 && o.x < v.x1s; }); };
      var kanaSec = function () {
        var s0 = sectionOf({ x: lb.x, y: lb.y, text: lb.mark }, titles);
        return s0 && !/^[A-Za-z]$/.test(s0.letter) && lb.y - s0.y < 1500 && Math.abs(lb.x + 18 * lb.mark.length - (s0.x + s0.sx) / 2) < 1000 && !inLeftS(lb);
      };
      // 拡大図の板(引出線の先が✕の入った箱)は断面図のそばに描かれていても立面図の板(2026-11-27、26-14 N2G-15 の AGAR5K が a断面の板になっていた)
      if (lb.xbox && views.length === 1) { elevLabels.push(lb); return; }
      if (isLeft(lb) && isLeft({ x: lb.sx, y: lb.sy }) && !kanaSec()) { elevLabels.push(lb); return; }
      // 「"a"詳細」の詳細図の中の板(2026-11-24 ユーザー指摘「MGC1は何枚？」、WA2-3G-06: 詳細図に「PL-9x200 / MGC1」、立面図(平面図)には符号の無い「PL-9x200」が4か所):
      // 詳細図の見出しが下(2500以内・横1500以内)にあり、図の中に同じサイズの組にならない表記があれば、その表記1つにつき1枚(備考なし)。き断面(コン止め)の板にしない
      if (!isLeft(lb) && T.some(function (u) { return /^"[A-Za-z]"詳細$/.test(u.text) && lb.y - u.y > 0 && lb.y - u.y < 2500 && Math.abs(u.x - lb.x) < 1500; })) {
        var same = T.filter(function (u) {
          return RE_PLATE.test(u.text) && plateSize(u.text) === lb.size && isLeft(u) &&
            !labels.some(function (o) { return Math.abs(o.sx - u.x) < 1 && Math.abs(o.sy - u.y) < 1; });
        });
        if (same.length) { same.forEach(function (u) { elevLabels.push({ size: lb.size, mark: lb.mark, cnt: plateCount(u.text), x: u.x, y: u.y, sx: u.x, sy: u.y }); }); return; }
      }
      // 符号が断面の範囲(見出しから横1900)の外でも、板の表記が範囲の中ならその断面(2026-11-27、26-14 N2G-13 F断面の <AGR11>)
      // 断面の見出しが近くに無く、カタカナ1文字の名前の詳細図(枠の左下に「イ」「ア」。平面図にも同じ文字)の中の板は、遠くの断面にせず図の板
      // (2026-12-11、桜島 4G-17: 詳細図 イ・ア の OG147K・OG175・OG176 を3800以上下の T・U断面〈ALC下地〉の板にしていた。ユーザー回答「備考は空欄」)
      if (!sectionOf({ x: lb.x, y: lb.y, text: lb.mark }, titles) && !sectionOf({ x: lb.sx, y: lb.sy, text: '' }, titles) && T.some(function (k) {
        if (!/^[ア-ン]$/.test(k.text) || lb.x - k.x <= 0 || lb.x - k.x > 4500 || lb.y - k.y <= 0 || lb.y - k.y > 2500) return false;
        var fr = L.some(function (l) { return Math.abs(l[0] - l[2]) < 0.5 && Math.abs(l[0] - k.x) < 150 && Math.min(l[1], l[3]) < k.y + 200 && Math.max(l[1], l[3]) > lb.y; });
        return fr && T.some(function (k2) { return k2 !== k && k2.text === k.text && Math.hypot(k2.x - k.x, k2.y - k.y) > 2500; });
      })) { lb.kanaFig = true; elevLabels.push(lb); return; }
      // 符号も表記も断面の見出しより下(どの断面の図にも入らない)ときは、引出線の先(表記の書き始めで終わる線から出る斜めの線が1本だけ)の断面
      // (2026-12-14 ユーザー指摘「抽出漏れがある」、26-14 NM3B-06 B断面: 「──── GPL-9 / AB78」が見出し「B SEC」の下に書かれ、引出線は B断面の図の板を指す)
      var tipSec = function () {
        var h = hlines.filter(function (q) { return Math.abs(lb.sy - q.y) < 2 && Math.abs(q.x1 - lb.sx) < 2 && q.x1 - q.x0 > 200; })[0];
        // 表記の下の横線(表記が線の上に書かれ、線の右の端から斜めの線)も(2026-12-16、桜島 3B-06 A断面: 見出し「A SEC」の左下の「PL-9 / OBRY170」。
        //  引出線は上の A断面の図の✕の板を指す。今までは どの断面にも入らず漏れていた)
        var under = !h && hlines.filter(function (q) { return lb.sy - q.y >= 0 && lb.sy - q.y <= 40 && q.x0 <= lb.sx + 5 && q.x1 > lb.sx + 50 && q.x1 - q.x0 > 50; })[0];
        if (!h && !under) return null;
        var ends = h ? [h.x1] : [under.x1], hy = h ? h.y : under.y;
        var tips = [];
        L.forEach(function (l) {
          if (Math.abs(l[1] - l[3]) < 10) return;
          ends.forEach(function (ex) {
            if (Math.hypot(l[0] - ex, l[1] - hy) < 1) tips.push({ x: l[2], y: l[3] }); else if (Math.hypot(l[2] - ex, l[3] - hy) < 1) tips.push({ x: l[0], y: l[1] });
          });
        });
        return tips.length === 1 && tips[0].y > lb.sy ? sectionOf({ x: tips[0].x, y: tips[0].y, text: '' }, titles) : null;
      };
      var s = sectionOf({ x: lb.x, y: lb.y, text: lb.mark }, titles) || sectionOf({ x: lb.sx, y: lb.sy, text: '' }, titles) || tipSec() || sectionOfFar(lb);
      if (!s && T.some(function (k) { return /^下がり止め.*工場/.test(k.text) && k.y - lb.y > 0 && k.y - lb.y < 2500 && Math.abs(k.x - lb.x) < 1000; })) { sagLabels.push(lb); return; }
      if (!s) return;
      // 板の表記がある断面の見出しのすぐ下(80以内)に符号が書かれていれば、表記の断面(2026-12-01、26-14 N2B-05 の「PL-12」の下、「E SEC」の右の ABG45・ABG46 を下の A・B断面にしていた)
      var sL = sectionOf({ x: lb.sx, y: lb.sy, text: '' }, titles);
      if (sL && sL !== s && lb.y <= sL.y && sL.y - lb.y < 80 && lb.sy > sL.y) s = sL;
      // 符号が隣の断面の見出しに近くても、表記(引出線の元)が断面の図の中にあれば表記の断面(2026-12-01、26-14 N2B-13: A断面の「GPL-9 ── AB29」の AB29 を右の B断面にしていた)
      // (表記と表記の断面の見出しが符号の同じ側、符号の断面の見出しが反対側にあるときだけ)
      else if (sL && sL !== s && /^[A-Za-z]$/.test(sL.letter) && /^[A-Za-z]$/.test(s.letter) && Math.abs(lb.sy - lb.y) < 300) {
        var sg = function (x) { return x > lb.x ? 1 : -1; };
        if (sg(lb.sx) === sg((sL.x + sL.sx) / 2) && sg((s.x + s.sx) / 2) !== sg(lb.sx) && ((Math.abs(lb.x - lb.sx) < 600 && Math.abs(lb.x - (s.x + s.sx) / 2) > 1200) || (Math.abs(lb.y - lb.sy) < 30 && Math.abs(lb.x - lb.sx) < 1000 && Math.abs(lb.x - (s.x + s.sx) / 2) > 1000))) s = sL;
        // 同じ高さの表記は 1000 まで・符号の見出しから 1000 より遠ければ(2026-12-15 ユーザー指摘「枚数が不足」、26-14 N3B-03 B・C断面の「PL-12x150 L=545 ── ABGR46」: 表記から約890、右の断面の見出しから約1190)
      }
      // 符号が隣の断面の見出しに近くても、その断面の図に板の表記が1つも無く(形鋼だけの 間仕切用捨てPL など)、表記が別の英字の断面の中にあれば表記の断面
      // (2026-12-14 ユーザー指摘「d断面のリブPLの枚数が不足」、26-14 N3G-10: d断面〈塞ぎPL〉の左の <AGAR21>・<AGAR16> が左の c断面〈間仕切用捨てPL。C-100 だけ〉に
      //  わずかに近く、c断面の板にしていた)
      if (sL && sL !== s && /^[A-Za-z]$/.test(sL.letter) && /^[A-Za-z]$/.test(s.letter) &&
        !T.some(function (u) { return RE_PLATE.test(u.text.replace(/^(リブ|返し|サイド|カバー|Cov\.|捨て|ファスナー)/, '')) && sectionOf(u, titles) === s; })) s = sL;
      // 引出線の先が別の断面の図の中にあれば、その断面(2026-12-10、桜島 3G-08: F断面の「PL-6x115 (オク側) / OGAR83」は文字が右の A断面の見出しに近く、
      // A断面の板にしていた。引出線は F断面の図の中の✕の板を指している)。表記の引出線(横線)の端から出る斜めの線が1本だけのときの、その先
      (function () {
        // 符号が見出しから横に遠い(1500より)とき、または引出線の先が符号の断面の見出しより下(= その断面の図の外)のとき。引出線は表記の下の線か、表記の左で終わる線
        // (2026-12-10 ユーザー指摘、桜島 3G-08: W断面の「PL-9 / OGALR27」は文字が S断面の見出しのすぐ右上で横に約870しか離れず、S断面〈ACW下地・旗1〉の板にしていた。
        //  引出線は下の W断面〈ALC下地・旗2〉の板を指す → 1→2。3G-03 の X断面の OGALR27 も R断面にしていた → 備考「ALC下地・ACW下地」→「ALC下地」)
        var far = Math.abs(lb.x + 18 * lb.mark.length - (s.x + s.sx) / 2) > 1500;
        var h = hlines.filter(function (q) { return lb.sy - q.y >= -1 && lb.sy - q.y <= 40 && ((q.x0 <= lb.sx + 25 && q.x1 >= lb.sx + 25) || Math.abs(q.x1 - lb.sx) < 5); }).sort(function (a, b) { return (lb.sy - a.y) - (lb.sy - b.y); })[0];
        if (!h) return;
        var tips = [];
        [h.x0, h.x1].forEach(function (ex) {
          (endsAt || (endsAt = endIndex(L)))(ex, h.y).forEach(function (l) {
            if (Math.abs(l[1] - l[3]) < 0.5 || Math.abs(l[0] - l[2]) < 0.5) return;
            if (Math.hypot(l[0] - ex, l[1] - h.y) < 1) tips.push({ x: l[2], y: l[3] }); else if (Math.hypot(l[2] - ex, l[3] - h.y) < 1) tips.push({ x: l[0], y: l[1] });
          });
        });
        if (tips.length !== 1) return;
        var st = sectionOf({ x: tips[0].x, y: tips[0].y, text: '' }, titles);
        // 引出線の先が横に、符号の断面の見出しより別の断面の見出しにずっと近い(300より)ときも(2026-12-11 ユーザー指摘「OGAR84 1枚」、桜島 4G-13: B断面の
        // 「PL-6x120 (オク側) / OGAR84」の符号が右の C断面〈旗2〉の見出しにわずかに近く、C断面の板にして 2枚にしていた。引出線は B断面の図の✕の板を指す)
        var cxOf = function (q) { return (q.x + q.sx) / 2; };
        var scoreOf = function (q) { return (lb.y - q.y) + 2 * Math.abs(lb.x + 18 * lb.mark.length - cxOf(q)); };   // sectionOf と同じ近さ
        var nearer = st && st !== s && Math.abs(tips[0].x - cxOf(st)) + 300 < Math.abs(tips[0].x - cxOf(s)) && (sectionOf({ x: lb.x, y: lb.y, text: lb.mark }, titles) === st || scoreOf(st) - scoreOf(s) < 100);   // 符号の文字も引出線の先の断面に近いとき(ほぼ同じ近さ〈差100未満。N2G-16 の AGAR39M は差127で変えない〉も。2026-12-11 ユーザー回答「OGAR83 は3枚」、桜島 4G-13: D断面の「(テマエ側) / OGAR83」は E断面の見出しに 60 だけ近い)
        // 引出線の先が符号の断面の見出しから横にとても遠く(2500より。1500 だと確認済みの7図面が変わった)、別の断面の見出しにずっと近いときも、符号の文字の近さによらず引出線の先の断面
        // (2026-12-15 ユーザー指摘「A断面のAB29がB断面で拾われてしまう」、26-14 N3B-12: 「GPL-9 / AB29」の符号は B断面の見出しに近いが、引出線は約1350左の A断面の図の板を指す。
        //  先は B断面の見出しから横に約2800)
        var tipFar = st && st !== s && Math.abs(tips[0].x - cxOf(st)) + 300 < Math.abs(tips[0].x - cxOf(s)) && Math.abs(tips[0].x - cxOf(s)) > 2500;
        // 表記(引出線の元)と引出線の先が同じ別の断面の図の中にあるときも(2026-12-17、桜島 3B-10: H断面の左の「PL-12 ── OBRY185」の符号は左の G断面〈塞ぎPL〉の見出しに、
        //  E断面の「GPL-6 / OBRY186」の符号は右の K1断面〈サヤ管〉の見出しにわずかに近く、そちらの板にしていた。表記と引出線の先はどちらも H・E断面の図の中)
        //  符号の近い断面の図に同じ板厚の表記が無いときだけ(G断面は PL-6 だけ、K1断面は板の表記が無い。N3B-05 の ABGR46 などは変えない)
        var tkL = thickOf(lb.size);
        var both = st && st !== s && sL === st && Math.abs(tips[0].x - cxOf(s)) > 1000 &&
          !T.some(function (u) { var z = u.text.replace(/^(リブ|返し|サイド|カバー|Cov\.|捨て|ファスナー)/, ''); return RE_PLATE.test(z) && thickOf(plateSize(z)) === tkL && sectionOf(u, titles) === s; });
        if (!far && !(st && tips[0].y < s.y) && !nearer && !tipFar && !both) return;
        // 引出線の先が数字の断面(ACW下地の 1〜4 など)の図の範囲の中ちょうどのときも(2026-12-22、桜島 3B-31: 4断面〈ACW下地〉の「PL-9 / OBWRY26」2つの符号が
        //  N・M断面の図の範囲に近く、N・M の板にしていた。引出線はどちらも 4断面の図の板を指す)
        var inDigit = st && /^[0-9]$/.test(st.letter) && /^[A-Za-z]$/.test(s.letter) && sectionArea(st) && st.area && tips[0].x >= st.area.x0 && tips[0].x <= st.area.x1 && tips[0].y >= st.area.y0 && tips[0].y <= st.area.y1;
        if (st && st !== s && ((both && !far && !(tips[0].y < s.y) && !nearer && !tipFar) || (/^[A-Za-z]$/.test(st.letter) && /^[A-Za-z]$/.test(s.letter)) || inDigit)) s = st;
      })();
      // 場所ごとに違う符号の並びは、組にした板の表記の断面(2026-12-16、桜島 3B-04: DK2 の右の OBBY101・102 の並びは DK3 の見出しにわずかに近く、DK3 の板にしていた。
      //  表記の PL-9 は DK2 の図の中)
      if (lb.variants) { var sv = sectionOf({ x: lb.sx, y: lb.sy, text: 'PL-9' }, titles); if (sv && secInfo[sv.letter]) s = sv; }
      var si = secInfo[s.letter];
      // 同じ断面で同じ符号に別の板厚の表記(PL どうし・GPL どうし)が付いていれば、先に読んだ板厚で数え、備考に「図面NG(板厚違い)」
      // (2026-12-16 ユーザー回答「PL-16 が間違い。PL-19 が正しい」「備考に 図面NG(板厚違い) を入れる」、桜島 3B-04 D断面: 左上「PL-19 / OBRY176」・右上「PL-16 / OBRY176」)
      var ngT = si.plates[lb.mark] && kindOf(si.plates[lb.mark].size) === kindOf(lb.size) && kindOf(lb.size) !== 'STEEL' && thickOf(si.plates[lb.mark].size) !== thickOf(lb.size);
      si.plates[lb.mark] = si.plates[lb.mark] || { size: lb.size, n: 0, mekki: false, sx: lb.sx, sy: lb.sy };
      if (ngT) {
        // 「先に読んだ」= 図の上から、同じ高さ(差200未満)なら左から読んで先にある表記(2026-12-19。組を作る順〈近さの順〉に頼らない)
        var pq = si.plates[lb.mark];
        if (pq.sx !== undefined && (Math.abs(lb.sy - pq.sy) < 200 ? lb.sx < pq.sx : lb.sy > pq.sy)) { pq.size = lb.size; pq.sx = lb.sx; pq.sy = lb.sy; }
        pq.ngThick = true;
      }
      si.plates[lb.mark].n += lb.cnt;
      si.cntMin = Math.min(si.cntMin || Infinity, lb.cnt);
      if (lb.variants) si.plates[lb.mark].variants = lb.variants;   // 場所ごとに違う符号の並び(3B-01 の OBBY92〜95)
      si.plateT.add(thickOf(lb.size));
      if (lb.mekki) si.plates[lb.mark].mekki = true;
      if (lb.note) si.plates[lb.mark].note = lb.note;   // マーク漏れ(BT・BH の上の符号の無い 2PL-9)
      if (gplNoHole(lb)) si.plates[lb.mark].noHole = true;
      // 符号のすぐ上下に別の文字で「切断流用」(既存の板を切って使う)があれば、備考は断面の副題と「切断流用」(2026-11-24 ユーザー指示、WA1-3G-06 の PL-6x85 GGAR1 →「ALC下地・切断流用」)
      if (T.some(function (u) { return u.text === '切断流用' && Math.abs(u.x - lb.x) < 150 && Math.abs(u.y - lb.y) < 200; }))
        si.plates[lb.mark].note = (s.sub ? s.sub + '・' : '') + '切断流用';
      // 「MGR156切断流用」: 備考は断面図の「切断」の書き込みのそばの寸法(WB1-3G-06 す断面: 15 → 「15mm切断」。2026-11-21 ユーザー指示)
      if (/切断流用$/.test(lb.mark)) {
        var cut = T.filter(function (u) { return u.text === '切断' && (sectionOf(u, titles) || {}).letter === s.letter; })[0];
        // 文字の箱の中央どうしで高さの4倍未満(2026-12-19 置き換え。前は記録の座標で400未満。回帰で 2〜9倍なら同じ答え)
        var num = cut && T.filter(function (u) { return /^[0-9]+(\.[0-9]+)?$/.test(u.text) && midDist(u, cut) < 4 * tbH(cut); }).sort(function (a, b) { return midDist(a, cut) - midDist(b, cut); })[0];
        si.plates[lb.mark].note = num ? num.text + 'mm切断' : '切断';
      }
    });
    // 符号の無い「支給品」の板(2026-11-21 ユーザー指示、EA1-RG-10 の か断面「避雷針プレート」の「PL-6 / 支給品」): 符号なしで入れる。
    // 枚数は断面の数(旗の数)×表記の枚数、備考は断面の副題と「支給品」
    T.forEach(function (t) {
      if (!RE_PLATE.test(t.text)) return;
      if (labels.some(function (lb) { return Math.abs(lb.sx - t.x) < 1 && Math.abs(lb.sy - t.y) < 1; })) return;
      if (!T.some(function (u) { return u.text === '支給品' && t.y - u.y > 0 && t.y - u.y < 250 && Math.abs(u.x - t.x) < 300; })) return;
      var s3 = sectionOf(t, titles); if (!s3) return;
      // 断面図が図の右上にあり、表記だけ図の範囲に入る図面がある(2026-11-21 ユーザー指摘「避雷針漏れ」、EA2-RG-12)。見出しが図の外なら断面図の表記
      // 見出しが図の高さにあっても、右の断面図(x1s より右)なら断面図の表記(2026-11-24 ユーザー指摘「避雷針も漏れてる」、EB3-RG-14: か断面の見出しが製品名の行より少し上)
      var inLeftS3 = function (o) { return views.some(function (v) { return o.y > v.yMin && o.y < v.yMax && o.x > v.x0 && o.x < v.x1s; }); };
      if (isLeft(t) && isLeft(s3) && inLeftS3(t)) return;
      var si3 = secInfo[s3.letter];
      if (si3.plates['']) return;
      si3.plates[''] = { size: plateSize(t.text), n: plateCount(t.text), mekki: false, note: (s3.sub ? s3.sub + '・' : '') + '支給品' };
      si3.plateT.add(thickOf(plateSize(t.text)));
    });
    // 符号の無い板の表記(2026-11-24 ユーザー指示、EB3-RG-13: さ断面(ALC下地)の「PL-6x100」に切板名が無い → 切板名は空欄で、断面の数だけ入れる)。
    // 幅のある表記(PL-6x100)で、ALC下地・LGS下地の断面図の中のものだけ
    T.forEach(function (t) {
      if (!RE_PLATE.test(t.text) || !/x/.test(t.text) || isLeft(t)) return;
      if (labels.some(function (lb) { return Math.abs(lb.sx - t.x) < 1 && Math.abs(lb.sy - t.y) < 1; })) return;
      var s4 = sectionOf(t, titles); if (!s4) return;
      // ACW下地 の入れ子の断面(ほかの断面の中の旗の断面)の符号の無い板も、切板名空欄・備考「ACW下地・マーク漏れ」(2026-12-16、桜島 3B-06: AC1断面の中の
      // エ断面の「PL-9x280」。3B-02 では同じ板に OBWY1K が書かれていた)
      // 同じサイズの符号付きの板が図のどこかにあれば、その板を描いたもの(3G-01 キ断面の PL-9x100 = OGALR25K)なので入れない
      var acwN = s4.sub === 'ACW下地' && !labels.some(function (lb) { return lb.size === plateSize(t.text); }) && T.some(function (u) {   // 記号がほかの ACW下地の断面の図の中にある(入れ子の旗。nested はこのあとで作る)
        if (u.text !== s4.letter || titles.some(function (x) { return x.letter === u.text && Math.abs(x.y - u.y) < 10 && Math.abs(x.x - u.x) < 10; })) return false;
        return titles.some(function (x) { return x.letter !== s4.letter && x.sub === 'ACW下地' && u.y - x.y > 0 && u.y - x.y < 3500 && Math.abs(u.x - (x.x + x.sx) / 2) < 1900; });
      });
      if (!/^(ALC|LGS)下地$/.test(s4.sub || '') && !acwN) return;
      var si4 = secInfo[s4.letter];
      if (si4.plates['']) return;
      // 山括弧の符号の図面(26-14)は備考に「マーク漏れ」(2026-11-27 ユーザー指示、N2G-11 の c断面の符号の無い PL-9x100。EB3-RG-13 などは今のまま)
      si4.plates[''] = { size: plateSize(t.text), n: plateCount(t.text), mekki: false };
      if (acwN) si4.plates[''].note = 'ACW下地・マーク漏れ';
      else if (T.some(function (u) { return /^<[A-Z][A-Z0-9]*>$/.test(u.text) && !/^<TS[0-9]/.test(u.text); })) si4.plates[''].note = s4.sub + '・マーク漏れ';
      si4.plateT.add(thickOf(plateSize(t.text)));
    });
    // 山括弧の符号の図面の ALC下地 の断面で、符号と組にならなかった「2PL-9」(2026-11-27 ユーザー指示、26-14 N2G-11 の b・c・e・f断面 = マーク漏れ):
    // 切板名は空欄・枚数は表記の数(2)・備考 ALC下地・マーク漏れ。符号の無い PL-9x100 と同じ断面にあるので、キーは「#サイズ」にして出すときに空欄にする
    if (T.some(function (u) { return /^<[A-Z][A-Z0-9]*>$/.test(u.text) && !/^<TS[0-9]/.test(u.text); })) T.forEach(function (t) {
      if (!/^[0-9]+G?PL-[0-9.]+$/.test(t.text) || isLeft(t)) return;
      if (labels.some(function (lb) { return Math.abs(lb.sx - t.x) < 1 && Math.abs(lb.sy - t.y) < 1; })) return;
      var s6 = sectionOf(t, titles); if (!s6 || s6.sub !== 'ALC下地') return;
      var si6 = secInfo[s6.letter], key = '#' + plateSize(t.text);
      if (si6.plates[key]) return;
      si6.plates[key] = { size: plateSize(t.text), n: plateCount(t.text), mekki: false, note: 'ALC下地・マーク漏れ' };
      si6.plateT.add(thickOf(plateSize(t.text)));
    });
    // ALC下地 の断面の BT・BH(山括弧の無い図面。2026-12-01 ユーザー回答、26-14 N2B-34 a断面):
    //  - 「BT-100x100x9x9 / L=150」の下(450以内・横900以内)の符号(ABAR6K・ABAR7)= 各1枚(サイズ PL-板厚)。場所の数は下の読み方
    //  - 符号の無い「BH-100x100x9x9」= ウェブ1・フランジ2、符号と組にならない「PL-9」= 表記1つ1枚。どれも切板名空欄・備考 ALC下地・マーク漏れ
    if (!T.some(function (u) { return /^<[A-Z][A-Z0-9]*>$/.test(u.text) && !/^<TS[0-9]/.test(u.text); })) (function () {
      var usedL = function (u) { return labels.some(function (lb) { return (Math.abs(lb.sx - u.x) < 1 && Math.abs(lb.sy - u.y) < 1) || (Math.abs(lb.x - u.x) < 1 && Math.abs(lb.y - u.y) < 1); }); };
      T.forEach(function (t) {
        var mb = /^(BT|BH)-[0-9.]+x[0-9.]+x([0-9.]+)x([0-9.]+)$/.exec(t.text); if (!mb || isLeft(t)) return;
        var s8 = sectionOf(t, titles); if (!s8 || s8.sub !== 'ALC下地') return;
        var si8 = secInfo[s8.letter];
        var ms8 = T.filter(function (u) { return RE_MARK.test(u.text) && !RE_NOT_MARK.test(u.text) && !RE_PLATE.test(u.text) && t.y - u.y > 0 && t.y - u.y < 450 && Math.abs(u.x - t.x) < 900 && !usedL(u); });
        if (mb[1] === 'BT' && ms8.length) {
          ms8.slice(0, 2).forEach(function (u) { if (!si8.plates[u.text]) si8.plates[u.text] = { size: 'PL-' + mb[2], n: 1, mekki: false }; });
          si8.plateT.add(parseFloat(mb[2]));
          return;
        }
        // BH の表記の上(450以内・横900以内)に符号があれば、末尾 W = ウェブ(PL-厚x(成 − フランジ厚x2) 1枚)、ほか = フランジ(PL-厚x幅 2枚)
        // (2026-12-15、26-14 N3B-34 a断面「ABBH2FK / ABBH2W / BH-100x100x9x9」。N2B-34 では符号が無くマーク漏れだった同じ BH)
        var up8 = T.filter(function (u) { return u.y - t.y > 0 && u.y - t.y < 450 && Math.abs(u.x - t.x) < 900 && !usedL(u) && /^[A-Z]{1,4}BH[0-9]+[A-Z]{0,2}$/.test(u.text); });   // 末尾 FK(英字2文字)は RE_MARK に入らないのでここだけの形
        if (mb[1] === 'BH' && !ms8.length && up8.length) {
          var mh8 = /^BH-([0-9.]+)x([0-9.]+)x/.exec(t.text), tf8 = parseFloat(mb[3]);
          up8.forEach(function (u) {
            var w = /W$/.test(u.text);
            if (!si8.plates[u.text]) si8.plates[u.text] = w ? { size: 'PL-' + mb[2] + 'x' + Math.round((parseFloat(mh8[1]) - 2 * tf8) * 10) / 10, n: 1, mekki: false } : { size: 'PL-' + mb[3] + 'x' + parseFloat(mh8[2]), n: 2, mekki: false };
          });
          si8.plateT.add(parseFloat(mb[2]));
          return;
        }
        if (mb[1] === 'BH' && !ms8.length) {
          // ウェブとフランジは別の行(2026-12-01 ユーザー指示、N2B-34): ウェブ = PL-厚x(成 − フランジ厚x2)、フランジ = PL-厚x幅(BH-100x100x9x9 → PL-9x82 1枚・PL-9x100 2枚)
          var mhb = /^BH-([0-9.]+)x([0-9.]+)x/.exec(t.text), hH = parseFloat(mhb[1]), hB = parseFloat(mhb[2]), tf = parseFloat(mb[3]);
          [['PL-' + mb[2] + 'x' + Math.round((hH - 2 * tf) * 10) / 10, 1], ['PL-' + mb[3] + 'x' + hB, 2]].forEach(function (x) {
            var key = '#' + x[0]; si8.plates[key] = si8.plates[key] || { size: x[0], n: 0, mekki: false, note: 'ALC下地・マーク漏れ', btbh: true }; si8.plates[key].n += x[1];
          });
        }
      });
      T.forEach(function (t) {
        if (!/^G?PL-[0-9.]+$/.test(t.text) || isLeft(t) || usedL(t)) return;
        var s9 = sectionOf(t, titles); if (!s9 || s9.sub !== 'ALC下地') return;
        if (!T.some(function (u) { return /^B[TH]-/.test(u.text) && sectionOf(u, titles) === s9; })) return;   // BT・BH のある断面だけ
        // 符号の無い BH のある断面では、組にならない PL-9 は BH の板を指しているので数えない(2026-12-01 ユーザー指摘「マーク漏れは BH。1か所 = ウェブ1・フランジ2」、N2B-34 10→6枚)
        if (T.some(function (u) { return /^BH-/.test(u.text) && sectionOf(u, titles) === s9; })) return;
        var si9 = secInfo[s9.letter], key = '#' + t.text;
        si9.plates[key] = si9.plates[key] || { size: t.text, n: 0, mekki: false, note: 'ALC下地・マーク漏れ', btbh: true }; si9.plates[key].n += 1;
      });
    })();
    // 符号が1つも書かれていない図面(2026-11-30 ユーザー指示「NM2B-09 はマーク未記載 = マーク漏れ」、26-14 NM2B-09 の a断面 止水PL・b断面 目隠しルーバー):
    // 断面図の板の表記を、切板名空欄・備考「副題・マーク漏れ」で拾う。枚数 = 表記の数 × 場所の数。
    // 表記が1つで幅・長さが無く、断面の寸法(100以上の数字)が2つだけなら、それを幅・長さにする(a断面「PL-6」と 250・250 → PL-6x250x250、ユーザー確認 1枚)
    if (!labels.length && !T.some(function (u) { return /^<[A-Z][A-Z0-9]*>$/.test(u.text) && !/^<TS[0-9]/.test(u.text); })) {
      var nmBy = {};
      T.forEach(function (t) {
        if (!RE_PLATE.test(t.text) || isLeft(t)) return;
        var s7 = sectionOf(t, titles); if (!s7 || !s7.sub) return;
        (nmBy[s7.letter] = nmBy[s7.letter] || []).push(t);
      });
      Object.keys(nmBy).forEach(function (k) {
        var si7 = secInfo[k], s7 = si7.title, ts7 = nmBy[k];
        var dims7 = T.filter(function (u) { return /^[0-9]+$/.test(u.text) && parseInt(u.text, 10) >= 100 && (sectionOf(u, titles) || {}).letter === k; }).map(function (u) { return u.text; });
        ts7.forEach(function (t) {
          var sz7 = plateSize(t.text);
          if (ts7.length === 1 && !/x/.test(sz7) && dims7.length === 2) sz7 += 'x' + dims7[0] + 'x' + dims7[1];
          var key = '#' + sz7;
          si7.plates[key] = si7.plates[key] || { size: sz7, n: 0, mekki: false, note: s7.sub + '・マーク漏れ' };
          si7.plates[key].n += plateCount(t.text);
          si7.plateT.add(thickOf(sz7));
        });
      });
    }
    // 設備ピース の断面で、符号の付いた板が1つも無い「PL-9」(2026-12-23 ユーザー回答「マーク漏れ」、桜島 4B-01 の E断面。3階までは OBRKPY1 が書かれていた):
    // 切板名は空欄・備考 設備ピース・マーク漏れ。旗が省略された場所は、下の「設備ピースの断面は図の中の板の数で数える」で足す(旗1つ・板3か所 = 3)
    T.forEach(function (t) {
      if (!RE_PLATE.test(t.text) || isLeft(t)) return;
      if (labels.some(function (lb) { return Math.abs(lb.sx - t.x) < 1 && Math.abs(lb.sy - t.y) < 1; })) return;
      var sE = sectionOf(t, titles); if (!sE || sE.sub !== '設備ピース') return;
      var siE = secInfo[sE.letter], szE = plateSize(t.text);
      if (Object.keys(siE.plates).length) return;
      siE.plates['#' + szE] = { size: szE, n: plateCount(t.text), mekki: false, note: '設備ピース・マーク漏れ' };
      siE.plateT.add(thickOf(szE));
    });
    // 副題が「捨てPL」の断面の符号の無い板の表記(2026-11-27 ユーザー指示、26-14 N2G-10 の a断面「PL-12」左右2つ): 表記1つ = 1枚、切板名は空欄・備考 捨てPL
    T.forEach(function (t) {
      if (!RE_PLATE.test(t.text) || isLeft(t)) return;
      if (labels.some(function (lb) { return Math.abs(lb.sx - t.x) < 1 && Math.abs(lb.sy - t.y) < 1; })) return;
      var s5 = sectionOf(t, titles); if (!s5 || s5.sub !== '捨てPL') return;
      var si5 = secInfo[s5.letter], sz5 = plateSize(t.text);
      if (si5.plates[''] && si5.plates[''].size !== sz5) return;
      si5.plates[''] = si5.plates[''] || { size: sz5, n: 0, mekki: false, note: '捨てPL' };
      si5.plates[''].n += plateCount(t.text);
      si5.plateT.add(thickOf(sz5));
    });
    // 断面図の中の、板の表記と組にならなかった符号は、同じ符号がほかで組になっていればそのサイズで1枚(2026-11-21 ユーザー確認、WB3-3G-12:
    // G断面は「BH-250x250x12x12 / MGR166」、H断面は「PL-12 / MGR166」→ G にも PL-12 MGR166 1枚)
    // 部材のサイズ(BH-250 など)の下に並ぶ符号(下450以内・横400以内。2026-12-15 まとめ直し。断面図 250・400 と立面図 450・300 を1つに。
    // WB3-3G-12 の実測: MGR166 は 右235・下189、MGR165 は 右4・下228、MGR163K は 右47・下373。外にある別の符号 MG93 は 左488・下427)
    var markUnder = function (u, t) { return u.y - t.y > 0 && u.y - t.y < 450 && Math.abs(t.x - u.x) < 400; };
    var knownSize = {};
    labels.forEach(function (lb) { if (!(lb.mark in knownSize)) knownSize[lb.mark] = lb.size; });
    T.forEach(function (t) {
      if (!RE_MARK.test(t.text) || RE_NOT_MARK.test(t.text) || !(t.text in knownSize) || isLeft(t)) return;
      if (labels.some(function (lb) { return lb.mark === t.text && Math.abs(lb.x - t.x) < 1 && Math.abs(lb.y - t.y) < 1; })) return;
      // 符号のすぐ上に板ではない部材のサイズ(BH-250x250x12x12 など)が書いてあるものだけ(2G-01 の入れ子の断面の符号は除く)
      if (!T.some(function (u) { return /^(BH|SH|H)-[0-9]/.test(u.text) && markUnder(u, t); })) return;
      var s2 = sectionOf(t, titles); if (!s2) return;
      var si2 = secInfo[s2.letter];
      if (si2.plates[t.text]) return;
      si2.plates[t.text] = { size: knownSize[t.text], n: 1, mekki: false };
      si2.plateT.add(thickOf(knownSize[t.text]));
    });
    // 立面図(平面図)で、部材のサイズ(BH-250 など)の引出線の下に符号だけが並ぶもの(2026-11-21 ユーザー確認、WB3-3G-12:
    // 「BH-250 / MGR165 / MGR163K」= G 側の BH-250 の下フランジ MGR165 と上フランジ MGR163K)。サイズは同じ符号がほかで組になっていればそのサイズ、
    // 無ければ一緒に並ぶ符号のサイズ(MGR163K = PL-12 → MGR165 も PL-12)。1枚ずつ
    T.filter(function (u) { return /^(BH|SH|H)-[0-9]+$/.test(u.text) && isLeft(u); }).forEach(function (u) {
      var ms = T.filter(function (t) {
        return RE_MARK.test(t.text) && !RE_NOT_MARK.test(t.text) && markUnder(u, t) &&
          !labels.some(function (lb) { return lb.mark === t.text && Math.abs(lb.x - t.x) < 1 && Math.abs(lb.y - t.y) < 1; });
      });
      var sz0 = ms.map(function (t) { return knownSize[t.text]; }).filter(Boolean)[0];
      if (!sz0) return;
      ms.forEach(function (t) { elevLabels.push({ size: knownSize[t.text] || sz0, mark: t.text, cnt: 1, x: t.x, y: t.y, sx: u.x, sy: u.y }); });
    });
    // 最後に1つずつ残った板の表記と符号の組(2026-11-21 ユーザー説明、WB3-3G-12: 上の平面図の右の「GPL-12」は、右の小さな図(下FLG面)で説明していて、
    // そちらには「MG225」だけが書いてある)。同じ種類(GPL / PL)の符号の頭の英字(MG・MGR)が、組になった符号と同じものだけ
    var usedAt = function (t) { return labels.some(function (lb) { return (Math.abs(lb.x - t.x) < 1 && Math.abs(lb.y - t.y) < 1) || (Math.abs(lb.sx - t.x) < 1 && Math.abs(lb.sy - t.y) < 1); }) ||
      elevLabels.some(function (lb) { return Math.abs(lb.x - t.x) < 1 && Math.abs(lb.y - t.y) < 1; }); };
    var pre = function (m) { return (/^[A-Z]+/.exec(m) || [''])[0]; };
    // 組にならずに残った板の表記と符号が同じ数なら、左から順に組にする(2026-12-15 まとめ直し。下の2つの決まりで使う)
    var pairInXOrder = function (a, b, sizeOf) {
      if (!a.length || a.length !== b.length) return;
      var bx = function (p, q) { return p.x - q.x; };
      a = a.slice().sort(bx); b = b.slice().sort(bx);
      a.forEach(function (s, i) { elevLabels.push({ size: sizeOf(s), mark: b[i].text, cnt: plateCount(s.text), x: b[i].x, y: b[i].y, sx: s.x, sy: s.y }); });
    };
    var preKind = {};
    labels.forEach(function (lb) { var k = kindOf(lb.size); (preKind[pre(lb.mark)] = preKind[pre(lb.mark)] || {})[k] = 1; });
    ['GPL', 'PL'].forEach(function (kind) {
      var sz1 = T.filter(function (t) { return RE_PLATE.test(t.text) && kindOf(plateSize(t.text)) === kind && !usedAt(t) && isLeft(t); });
      var mk1 = T.filter(function (t) {
        if (!RE_MARK.test(t.text) || RE_NOT_MARK.test(t.text) || usedAt(t) || t.text in knownSize) return false;
        // 「2PL-16」の符号のすぐ上か下に並ぶ符号は、その 2PL-16 の2枚目の符号(下の fix4B の k)。遠くの余りの表記と組にしない
        // (2026-12-24、桜島 4B-31: OBEY54 が立面図の「塞ぎPL / PL-9」と組になり、PL-9 の行が余計に出た)
        if (labels.concat(elevLabels).some(function (lb) { return lb.cnt === 2 && lb.mark !== t.text && Math.abs(lb.x - t.x) < 30 && Math.abs(lb.y - t.y) > 1 && Math.abs(lb.y - t.y) < 200 && Math.abs(lb.sx - t.x) < 400 && Math.abs(lb.sy - t.y) < 400; })) return false;
        var pk = preKind[pre(t.text)]; return pk && pk[kind] && Object.keys(pk).length === 1;
      });
      if (sz1.length !== 1 || mk1.length !== 1 || !isLeft(mk1[0])) return;   // 符号のサイズが分からないので1つずつ残ったときだけ(2つ以上にすると 2G-01・3G-15・3G-17・4G-15・5G-15 で別の決まりの符号を取ってしまう)
      pairInXOrder(sz1, mk1, function (s) { return plateSize(s.text); });
    });
    // 図の中で組にならずに残った板の表記と、ほかで同じサイズの組になった符号(2026-11-23 ユーザー指摘「NNGN2が1枚不足」、EA2-3G-14:
    // 4枚目の「PL-9x200」の符号 NNGN2 だけ梁の右端(表記から約1100)に書かれていた)。残った表記と残った符号が同じ数のときだけ、x の順に組にする
    Object.keys(knownSize).forEach(function (mk) {
      var sz = knownSize[mk];
      var a = T.filter(function (t) { return RE_PLATE.test(t.text) && plateSize(t.text) === sz && !usedAt(t) && isLeft(t); }).sort(function (p, q) { return p.x - q.x; });
      var b = T.filter(function (t) { return t.text === mk && !usedAt(t) && isLeft(t); });
      pairInXOrder(a, b, function () { return sz; });
    });
    // 2026-12-09 ユーザー指摘(桜島 3G-17。立面図・平面図の中の板で漏れていたもの):
    // ① デッキ受け: 右端の「デッキ受け / PL-9」の寸法の段の、寸法の数字のすぐ上下(300以内)の符号(OGDK35・OGDK36・OGDK51)。1つ1枚・備考 デッキ受け。
    //    「<OGDK51>切断流用」と「7mm切断」があれば備考に「7mm切断」
    T.filter(function (t) { return t.text === 'デッキ受け' && isLeft(t); }).forEach(function (t) {
      var pl = T.filter(function (u) { return /^PL-[0-9.]+$/.test(u.text) && t.y - u.y > 0 && t.y - u.y < 200 && Math.abs(u.x - t.x) < 400; })[0];
      if (!pl) return;
      // 寸法の数字 = 「デッキ受け」と同じ行(中央の縦の差が高さの0.5倍未満)で左。符号 = 数字と中央の横の差が高さ未満・縦の差が高さの3.5倍未満
      // (2026-12-19 置き換え。前は記録の座標で 縦40・横100・縦300。回帰で 0.2〜1倍・0.3〜5倍・2.5〜5倍なら同じ答え)
      var dims = T.filter(function (u) { return /^[0-9]+(\.[0-9]+)?$/.test(u.text) && rowDy(u, t) < 0.5 * tbH(t) && textMidX(u) < textLeftX(t); });
      T.filter(function (m) { return RE_MARK.test(m.text) && !RE_NOT_MARK.test(m.text) && !usedAt(m) && isLeft(m) && dims.some(function (d) { return Math.abs(textMidX(m) - textMidX(d)) < 1 * tbH(d) && rowDy(m, d) < 3.5 * tbH(d); }); }).forEach(function (m) {
        var nt = 'デッキ受け', cut = T.find(function (u) { return u.text === '<' + m.text + '>切断流用'; });
        var mm = cut && T.find(function (u) { return /^[0-9]+mm切断$/.test(u.text) && dist(u, cut) < 400; });
        if (cut) nt += '・' + (mm ? mm.text : '切断流用');
        elevLabels.push({ size: pl.text, mark: m.text, cnt: 1, x: m.x, y: m.y, sx: pl.x, sy: pl.y, note: nt });
      });
    });
    // ② 部材(BH-450x350x22x28)を切板で作るもの: そばの「OGD-H1FK / OGD-H1WK / OGD-H1FAK」(英字-H番号 + W・F○ + K)。W = ウェブ(板厚 = サイズの3つ目)、
    //    F・FA = フランジ(4つ目)。フランジの符号が1つなら2枚、2つ以上なら1枚ずつ
    (function () {
      var bh = T.filter(function (u) { return /^BH-[0-9.]+x[0-9.]+x[0-9.]+x[0-9.]+$/.test(u.text) && isLeft(u); });
      var ms = T.filter(function (m) { return /^[A-Z]{2,5}-[A-Z]*H[0-9]+(W|F[A-Z]?)K?$/.test(m.text) && !usedAt(m) && isLeft(m); });
      var grp = new Map();
      ms.forEach(function (m) {
        var b = bh.filter(function (u) { return m.y - u.y < 400 && u.y - m.y < 400 && Math.abs(u.x - m.x) < 1500; }).sort(function (p, q) { return dist(p, m) - dist(q, m); })[0];
        if (b) { if (!grp.has(b)) grp.set(b, []); grp.get(b).push(m); }
      });
      grp.forEach(function (g, b) {
        var d = /^BH-[0-9.]+x[0-9.]+x([0-9.]+)x([0-9.]+)$/.exec(b.text);
        var nf = g.filter(function (m) { return /(F[A-Z]?)K?$/.test(m.text) && !/WK?$/.test(m.text); }).length;
        g.forEach(function (m) {
          var web = /WK?$/.test(m.text);
          elevLabels.push({ size: 'PL-' + (web ? d[1] : d[2]), mark: m.text, cnt: web || nf > 1 ? 1 : 2, x: m.x, y: m.y, sx: b.x, sy: b.y, note: b.text, bh: true });
        });
      });
    })();
    // ③ スリーブ補強の板: 「2 PL-22x1036x1036」(枚数 + 空白 + 板)のそば(300以内)の符号(OGS11)。備考 スリーブ補強(そばに孔の径「φ400」があるとき)
    T.filter(function (u) { return /^[0-9]+\s+PL-[0-9.]+(x[0-9.]+){0,2}$/.test(u.text) && isLeft(u); }).forEach(function (u) {
      var m = T.filter(function (t) { return RE_MARK.test(t.text) && !RE_NOT_MARK.test(t.text) && !usedAt(t) && dist(t, u) < 700; }).sort(function (p, q) { return dist(p, u) - dist(q, u); })[0];
      if (!m) return;
      var hole = T.some(function (t) { return /φ|Φ/.test(t.text) && dist(t, u) < 400; });
      elevLabels.push({ size: u.text.replace(/^[0-9]+\s+/, ''), mark: m.text, cnt: parseInt(u.text, 10), x: m.x, y: m.y, sx: u.x, sy: u.y, note: hole ? 'スリーブ補強' : '' });
    });
    var outsideStrict = function (o) { return !views.some(function (v) { return o.y > v.yMin && o.y < v.yMax && o.x > v.x0 && o.x < v.x1s; }); };
    T.forEach(function (t) {
      // DK・カタカナの断面に入る文字は、図の範囲の中でも断面の文字として読む(英字1文字の断面は今までどおり)
      if (isLeft(t) && /^[A-Za-z]$/.test((sectionOf(t, titles) || {}).letter || 'A')) return;
      var s = sectionOf(t, titles);
      // 形鋼の表記が断面の見出しから横に離れていても(2026-12-09、桜島 3G-17A の B断面の L-75x75x6 は約1950)、引出線の先が断面図の中ならその断面
      if (!s && (RE_SHAPE.test(t.text) || RE_CHAN.test(t.text)) && shapeAnchor(t) !== t) s = sectionOf(shapeAnchor(t), titles);
      if (!s) return;
      var si = secInfo[s.letter];
      // 形鋼の表記は引出線の先(断面図の中)で断面を決める(2026-11-21、WB1-3G-05: あ断面の「C-75x45x15x2.3」が右の さ断面の近くに書かれていた)。
      // 溝形鋼は「[-100x50x5x7.5」の書き方も(WB1-3G-05 の さ・す断面。ユーザー指摘「長さ295の21本は [-100x50x5x7.5」)
      if (RE_SHAPE.test(t.text) || RE_CHAN.test(t.text)) {
        var an = shapeAnchor(t);
        // 「[-」は引出線のあるものだけ(2G-01: 旗 ウ・カ のそばの「Sb25C」「[-250x90x11x14.5」は取り付く小梁の名前とサイズで金物ではない)
        if (RE_CHAN.test(t.text) && an === t) return;
        var sa = sectionOf(an, titles);
        var sI = secInfo[(sa || s).letter];
        sI.shapes.push(t.text);
        if (an !== t) (sI.anchors = sI.anchors || {})[t.text] = an;
      }
      if (RE_JOINT.test(t.text) && /^[A-Z]+J[0-9]/.test(t.text)) si.joint = true;
      if (/^[0-9]+$/.test(t.text) && parseInt(t.text, 10) >= 100) { si.dims.push(parseInt(t.text, 10)); (si.dimT = si.dimT || []).push(t); }
      // LGS下地の長さ用(小数も。EA1-3B-05「あ」: 87.5+87.5=175。2026-11-20)
      if (/^[0-9]+(\.[0-9]+)?$/.test(t.text) && parseFloat(t.text) >= 10) (si.dimT2 = si.dimT2 || []).push(t);
      // 断面図の中の断面記号(例: C断面の中の E)
    });
    // 断面図の中の断面記号 → どの断面図の中か(親)。2026-11-19 ユーザー説明(2G-01)で見直し:
    //  - 見出しから上へ3500まで探す(C断面の上の H・J は見出しから約3060上、G断面の上の L は約2660上)
    //  - 左に棒がある旗(ア・ク・ケ・コ。棒の上から右へ横線)は右向き = 断面図は旗の右。親は記号より右に見出しがある断面だけ
    //    (これが無いと、G断面の左のケ・コを左隣の DK3断面のものとしていた)
    // 記号は断面図の右に書かれることもある(検証図面B の C の中の E)ので、右向きの旗でなければ左右の条件は付けない
    function rightFlag(t) {
      return L.some(function (l) {
        var x0 = Math.min(l[0], l[2]) - t.x, x1 = Math.max(l[0], l[2]) - t.x, y0 = Math.min(l[1], l[3]) - t.y, y1 = Math.max(l[1], l[3]) - t.y;
        return x1 - x0 < 1 && x0 > -260 && x0 < -100 && y0 < 10 && y1 > 60 && L.some(function (h) {
          return Math.abs(h[1] - h[3]) < 1 && Math.abs(Math.min(h[0], h[2]) - t.x - x0) < 2 && Math.max(h[0], h[2]) - t.x > 100 && Math.abs(h[1] - t.y - y1) < 2;
        });
      });
    }
    function obliqueFlag(t) {
      var len = function (l) { return Math.hypot(l[2] - l[0], l[3] - l[1]); };
      var same = function (p, q) { return Math.abs(p[0] - q[0]) < 2 && Math.abs(p[1] - q[1]) < 2; };
      var ends = function (l) { return [[l[0], l[1]], [l[2], l[3]]]; };
      var nl = L.filter(function (l) { return Math.hypot((l[0] + l[2]) / 2 - t.x, (l[1] + l[3]) / 2 - t.y) < 450 && len(l) < 600; });
      var a = nl.filter(function (l) { return Math.abs(len(l) - 126) < 3; }), b = nl.filter(function (l) { return Math.abs(len(l) - 145) < 4; });
      return a.some(function (p) { return b.some(function (q) {
        var shared = null; ends(p).forEach(function (e) { ends(q).forEach(function (f) { if (same(e, f)) shared = e; }); });
        if (!shared) return false;
        var pa = ends(p).find(function (e) { return !same(e, shared); }), qa = ends(q).find(function (e) { return !same(e, shared); });
        // 3つ目の辺 = 残りの2つの角を通る線(旗の竿の線が角の先まで伸びていてもよい)
        var onSeg = function (r, e) { var dx = r[2] - r[0], dy = r[3] - r[1], k = Math.max(0, Math.min(1, ((e[0] - r[0]) * dx + (e[1] - r[1]) * dy) / (dx * dx + dy * dy || 1))); return Math.hypot(r[0] + k * dx - e[0], r[1] + k * dy - e[1]) < 2; };
        // 横向きの旗(竿360が横・短い辺が縦。N1P-2 の B)は今までの読み方のまま(ここでは数えない)
        var axis = Math.abs(p[0] - p[2]) < 0.5 || Math.abs(p[1] - p[3]) < 0.5;
        return nl.some(function (r) { return r !== p && r !== q && onSeg(r, pa) && onSeg(r, qa) && !(axis && len(r) >= 300); });
      }); });
    }
    // 竿が横の三角の旗(文字の上か下の横線 = 竿、その端から縦線126)の形(2026-12-15 まとめ直し。横向きの旗〈EB3-3B-10・3G-01〉・文字のずれた旗〈5G-17〉・
    // 右に竿がある旗〈4G-08〉・下フランジの溝形鋼の旗〈4G-17・5G-17〉で、範囲を変えて4か所に書いていたのを1つにした)。
    // 竿 = 文字の下(sg -1)か上(sg 1)60〜130 の、文字の左右150以上に伸びる横線。竿の端(文字の左右150〜210)から、竿の高さで終わる縦線126。
    // [{ sg, side: 'L' | 'R' }](side = 縦線が文字の左か右)
    function flagShapes(t) {
      var res = [];
      [-1, 1].forEach(function (sg) {
        L.forEach(function (h) {
          if (Math.abs(h[1] - h[3]) >= 0.5) return;
          var dy = (h[1] - t.y) * sg; if (dy < 60 || dy > 130 || Math.min(h[0], h[2]) > t.x - 150 || Math.max(h[0], h[2]) < t.x + 150) return;
          [Math.min(h[0], h[2]), Math.max(h[0], h[2])].forEach(function (ex) {
            var ox = Math.abs(ex - t.x); if (ox < 150 || ox > 210) return;
            // 文字の下の横線から下へ縦線が伸びる形も(2026-12-22、桜島 3B-31: 立面図の左下の C・F・J〈吊りの柱 SP39MA と小梁 HSb20W の取合いの断面〉の旗)
            if (!L.some(function (l) { return Math.abs(l[0] - l[2]) < 1 && Math.abs(l[0] - ex) < 2 && Math.abs(Math.abs(l[1] - l[3]) - 126) < 3 && (Math.abs((sg < 0 ? Math.min(l[1], l[3]) : Math.max(l[1], l[3])) - h[1]) < 2 || (sg < 0 && Math.abs(Math.max(l[1], l[3]) - h[1]) < 2)); })) return;
            var side = ex > t.x ? 'R' : 'L';
            if (!res.some(function (r) { return r.sg === sg && r.side === side; })) res.push({ sg: sg, side: side });
          });
        });
      });
      return res;
    }
    // 右に竿がある三角の旗(文字の下の横線360の右端から上へ縦線126と斜めの線。2026-12-11 ユーザー指摘「OGAR77 は2枚では？」、桜島 4G-08:
    // B断面の右のウ・エの旗を、見出しが近い右の C断面〈旗2〉の中の旗と読み、エ断面の OGAR77 を2倍にしていた) = 断面図は旗の左
    function leftTriFlag(t) { return flagShapes(t).some(function (f) { return f.sg > 0 && f.side === 'R'; }); }
    T.forEach(function (t) {
      if (isLeft(t) || !RE_SECKEY.test(t.text) || !secInfo[t.text] || titles.some(function (x) { return x.letter === t.text && Math.abs(x.y - t.y) < 10; })) return;
      // 鋼材の印「N B」「N C」「T C」(SN490B など)の B・C は断面記号ではない(2026-11-21、EA2-RG-07: C断面の「N B GPL-25」の B を入れ子の B断面と読み、NG21・NG22 を5枚にしていた)
      if (T.some(function (u) { return /^[NT]$/.test(u.text) && Math.abs(u.y - t.y) < 15 && t.x - u.x > 0 && t.x - u.x < 160; })) return;   // 120 → 160(2026-11-24、EB3-RG-01 の「N B」は 144 離れていた)
      // 製品の行の材質の印「N B」の B(2026-11-27、26-14 N2G-05: 製品 R の行の B を D断面の中の B の旗と読み、b の板を多く数えていた)は断面記号ではない
      if (pr.rows.some(function (r) { return Math.abs(r.y - t.y) < 200 && t.x > r.x - 500 && t.x < r.xr + 500; })) return;
      // 板の表記のすぐ左の「C」(丸C = 材質 SN490C の印。2026-12-09、桜島 3G-17A ウ・エ・オ断面の「C PL-40」)は断面記号ではない
      // (2026-12-19、記録の座標の「y の差30未満・x の差 0〜200」から文字の箱に: 同じ行〈縦の中央の差 0.5H 未満〉で、すき間が −0.5〜3文字分。右基準で書いた「B PL-25」も見る)
      if (T.some(function (u) { var g = gapLR(t, u); return u !== t && /^[0-9]*G?PL-/.test(u.text) && rowDy(u, t) < 0.5 * tbH(t) && g > -0.5 * pitchOf(t) && g < 3 * pitchOf(t); })) return;
      var best = null, bs = Infinity, cx = textMidX(t), rf = rightFlag(t), lf = !rf && leftTriFlag(t);
      // 数字1文字の旗(ACW下地の 1〜4 など)は、旗の竿があるものだけ(2026-12-22、桜島 3B-31: N・M・2断面の溶接の脚長「4」を 4断面の旗と読み、
      // 4断面〈OBWRY26〉を -1・-2・-4 にも入れていた)。図の範囲の真上(横が範囲の中・範囲の上の端から1500以内)の旗は、その図の断面
      // (本物の「4」の旗は L断面の図の上 640。見出しからの近さでは右の M断面になる)
      if (/^[0-9]$/.test(t.text)) {
        // 旗の竿 = 文字の右 50〜200 の縦線(長さ200〜500。flagLineX と同じ線)。または竿が左の旗(rf)・三角の旗(lf)
        if (!rf && !lf && !L.some(function (l) { var dx = Math.abs(l[0] - l[2]), dy = Math.abs(l[1] - l[3]), x = (l[0] + l[2]) / 2;
          return dy > 200 && dy < 500 && dx <= dy * 0.25 && x - t.x > 50 && x - t.x < 200 && Math.min(l[1], l[3]) <= t.y + 20 && Math.max(l[1], l[3]) >= t.y; })) return;
        var over = titles.filter(function (s) { return s.letter !== t.text && sectionArea(s) && s.area && cx >= s.area.x0 && cx <= s.area.x1 && t.y > s.area.y1 && t.y - s.area.y1 < 1500; })
          .sort(function (a, b) { return a.area.y1 - b.area.y1; }).reverse()[0];
        if (over) { secInfo[over.letter].nested.push(t.text); return; }
      }
      // 上へ3500までに無ければ5000まで(2026-11-27、26-14 N2G-19: C断面の大きな詳細図の中の b・E・c・d の旗は見出しから約4500上)
      // それでも無く、右向きの旗(竿が文字の左)なら上3500・横2300まで(2026-12-09、桜島 3G-17A: 大きな H断面の左端に縦に並ぶ ウ・エ・エ・オ の旗は見出しから横に約2050)
      [[3500, 1900], [5000, 1900], [3500, 2300]].forEach(function (lim) {
        if (best || (lim[1] > 1900 && !rf)) return;
        titles.forEach(function (s) {
          var c = (s.x + s.sx) / 2, dy = t.y - s.y, dx = Math.abs(cx - c);
          if (dy <= 0 || dy > lim[0] || dx > lim[1] || s.letter === t.text || (rf && c < t.x) || (lf && c > cx + 200)) return;
          var sc = dy + 2 * dx;
          if (sc < bs) { bs = sc; best = s; }
        });
      });
      if (best) secInfo[best.letter].nested.push(t.text);
    });

    // 断面の中の組立H(BH-396x199x9x16)。そばに符号が3つ縦に並んでいれば、上から 上フランジ・ウェブ・下フランジ(2026-11-19 ユーザー説明。2G-01 の OGAR3K・OGAR5・OGAR4K)。
    // ウェブは BH のウェブ厚の板で拾う。フランジは、ほかの断面図(ア・イなど)で板として拾えていれば重ねない(拾えていなければフランジ厚の板)
    var labeled = new Set(labels.map(function (lb) { return lb.mark + '@' + Math.round(lb.x) + ',' + Math.round(lb.y); }));
    var plateMarks = new Set();
    Object.keys(secInfo).forEach(function (k) { Object.keys(secInfo[k].plates).forEach(function (m) { plateMarks.add(m); }); });
    T.forEach(function (t) {
      var bh = /^BH-([0-9.]+)x([0-9.]+)x([0-9.]+)x([0-9.]+)$/.exec(t.text);
      if (!bh || isLeft(t)) return;
      var s = sectionOf(t, titles); if (!s) return;
      var si = secInfo[s.letter];
      var ms = T.filter(function (u) {
        // 符号は BH の表記の近く(1500以内)で探す(断面の見出しとの距離では隣の断面に入ることがある)
        return RE_MARK.test(u.text) && !RE_NOT_MARK.test(u.text) && !RE_PLATE.test(u.text) && !labeled.has(u.text + '@' + Math.round(u.x) + ',' + Math.round(u.y)) &&
          !isLeft(u) && dist(u, t) < 1500;
      });
      var best = null, bd = Infinity;
      ms.forEach(function (a) {
        var g = ms.filter(function (b) { return Math.abs(b.x - a.x) < 80 && b.y <= a.y && a.y - b.y < 400; }).sort(function (p, q) { return q.y - p.y; });
        if (g.length !== 3) return;
        var d = dist(g[1], t);
        if (d < bd) { bd = d; best = g; }
      });
      if (!best) return;
      var tw = bh[3], tf = bh[4];
      // 並んだ2つが同じ符号なら、その2つが上下のフランジ・残りの1つがウェブ(2026-12-10、桜島 3G-08 C断面「BH-1200x199x9x12」の横の
      // 「OGAR109K / OGAR109K / OGAR110」= フランジ PL-12 OGAR109K 2枚・ウェブ PL-9 OGAR110 1枚。今までは OGAR109K 1枚・OGAR110 PL-12 にしていた)
      if (best[0].text !== best[2].text && (best[0].text === best[1].text || best[1].text === best[2].text)) {
        var fm2 = best[1].text, wm2 = best[0].text === best[1].text ? best[2].text : best[0].text;
        if (!si.plates[fm2]) { si.plates[fm2] = { size: 'PL-' + tf, n: 2, mekki: false }; bhSrc.add(fm2); }
        if (!si.plates[wm2]) { si.plates[wm2] = { size: 'PL-' + tw, n: 1, mekki: false }; bhSrc.add(wm2); }
        return;
      }
      // 上下のフランジが同じ符号(26-16 EB3-3B-10 B断面の NBER21K・NBER22・NBER21K。2026-12-01 ユーザー回答「B断面は平面に書かず BH で板組」)は
      // フランジ2枚。ほかの図(平面図の 2PL-12 = A断面)で拾っていても重ねて数える
      var same = best[0].text === best[2].text;
      // 3つのうち2つが、ほかの断面(入れ子の断面)でフランジの板厚の板(PL-16)として出ていれば、その2つがフランジ、残りの1つがウェブ
      // (2026-12-10、桜島 3G-01 C断面「OGAR69K / OGAR4K / OGAR70」: ア断面 PL-16 OGAR69K・イ断面 PL-16 OGAR4K → OGAR70 = ウェブ PL-9。H断面の OGAR76 も)
      var asF = best.filter(function (u) { return labels.some(function (lb) { return lb.mark === u.text && lb.size === 'PL-' + tf; }); });
      if (!same && asF.length === 2) {
        var w0 = best.filter(function (u) { return asF.indexOf(u) < 0; })[0];
        if (!si.plates[w0.text]) { si.plates[w0.text] = { size: 'PL-' + tw, n: 1, mekki: false }; bhSrc.add(w0.text); }
        return;
      }
      // 3つのうち末尾が K でないものが1つだけなら、それがウェブ・K の2つが上下のフランジ(2026-12-11 ユーザー指摘「ウエブとフランジのマークが入れ替わってる。
      // OGAR90 がウエブ PL-9」、桜島 4G-01 B断面「BH-496x199x9x16 / OGAR88K / OGAR89K / OGAR90」。2G-01 の OGAR3K・OGAR5・OGAR4K、3G-01 の OGAR69K・OGAR4K・OGAR70 も同じ形)
      var noK = best.filter(function (u) { return !/K$/.test(u.text); });
      if (!same && noK.length === 1) {
        best.forEach(function (u) {
          var w = u === noK[0], m = u.text;
          if (!w && plateMarks.has(m)) return;
          if (!si.plates[m]) { si.plates[m] = { size: 'PL-' + (w ? tw : tf), n: 1, mekki: false }; bhSrc.add(m); }
        });
        return;
      }
      [[best[0], tf], [best[1], tw], [best[2], tf]].forEach(function (x, i) {
        var m = x[0].text;
        if (same && i === 2) return;
        if (i !== 1 && plateMarks.has(m) && !same) return;
        if (!si.plates[m]) { si.plates[m] = { size: 'PL-' + x[1], n: same && i === 0 ? 2 : 1, mekki: false }; bhSrc.add(m); }
      });
    });
    // 親の断面と、その中の入れ子の断面(親の中の旗で示した断面。入れ子の中の入れ子も)に同じ符号があれば同じ板 → 入れ子の断面だけで数える
    // (2026-12-10 ユーザー指摘「OGAR16K・OGAR75K が1枚多い」・承認「親と入れ子の断面に同じ符号があれば1回だけ数える」、桜島 3G-03 G断面
    //  「BH-396x199x9x12 / OGAR75K / OGAR16K / OGAR76」の 75K・16K を、ケ・コ断面と二重に数えていた。符号の位置や距離には関係なく、断面の関係だけで決める)
    (function () {
      var desc = function (L1, seen) { (secInfo[L1] ? secInfo[L1].nested : []).forEach(function (N) { if (!seen[N] && secInfo[N]) { seen[N] = 1; desc(N, seen); } }); return seen; };
      Object.keys(secInfo).forEach(function (L1) {
        var ds = Object.keys(desc(L1, {})).filter(function (N) { return N !== L1; }); if (!ds.length) return;
        Object.keys(secInfo[L1].plates).forEach(function (m) {
          if (m && m.charAt(0) !== '#' && ds.some(function (N) { return secInfo[N].plates[m]; })) delete secInfo[L1].plates[m];
        });
      });
    })();

    // 名前だけの断面図(「A SEC」の見出しが無く、図の下に「外装ALC下地」とだけ書いた図。2G-01)を1つだけ探す。
    // 使うのは、旗がなくどの断面か決められない板があるときだけ(上の views の中で判断)
    var named = null;
    (function () {
      var cands = [];
      T.forEach(function (t) {
        if (!/[ぁ-んァ-ヶ一-龠]/.test(t.text) || /[0-9\s]/.test(t.text) || t.text.length < 3 || /SEC/.test(t.text) || t.text === '変更日' || !outsideStrict(t)) return;   // 「変更日」は図面枠の文字(4B-22)
        if (titles.some(function (s) { return s.y - t.y > 60 && s.y - t.y < 250 && Math.abs(t.x - (s.x + s.sx) / 2) < 400; })) return;   // 断面の副題
        // 断面図の名前は単独で書かれている。すぐ近くに文字がある注記(「デッキ受け」の横の BT-640… など)は除く
        if (T.some(function (u) { return u !== t && Math.abs(u.y - t.y) < 150 && Math.abs(u.x - t.x) < 600; })) return;
        var cx = t.x + 18 * t.text.length;
        var mine = function (o) {
          var dy = o.y - t.y, dx = Math.abs(o.x + 18 * (o.text || '').length - cx);
          if (dy < 100 || dy > 2600 || dx > 1900 || !outsideStrict(o)) return false;
          var s = sectionOf(o, titles); if (!s) return true;
          var sdy = o.y - s.y, sdx = Math.abs(o.x + 18 * (o.text || '').length - (s.x + s.sx) / 2);
          return dy + 2 * dx < sdy + 2 * sdx;
        };
        var lbs = labels.filter(function (lb) { return mine({ x: lb.x, y: lb.y, text: lb.mark }); });
        if (lbs.length < 2) return;
        cands.push({ t: t, mine: mine, lbs: lbs });
      });
      if (cands.length !== 1) return;
      var c = cands[0], seen = {};
      var sizesIn = T.filter(function (u) { return RE_PLATE.test(u.text) && c.mine(u); });
      var ms = [];
      T.forEach(function (u) {
        if (!RE_MARK.test(u.text) || RE_NOT_MARK.test(u.text) || RE_PLATE.test(u.text) || !c.mine(u) || seen[u.text]) return;
        var lb = c.lbs.find(function (l) { return l.mark === u.text; });
        var size, cnt = 1;
        if (lb) { size = lb.size; cnt = lb.cnt; }
        else {   // 表記を2つの符号で共用している(PL-9 に OGALR3・OGALR2)→ 一番近い板の表記
          var near1 = sizesIn.slice().sort(function (a, b) { return dist(a, u) - dist(b, u); })[0];
          if (!near1 || dist(near1, u) > 600) return;
          size = plateSize(near1.text); cnt = plateCount(near1.text);
        }
        seen[u.text] = 1; ms.push({ mark: u.text, size: size, cnt: cnt });
      });
      // 形鋼の表記は1つずつ見る(L-90X90X7 が2つ: L=110 の横材と、長さ313の縦材。2026-11-19 ユーザー説明)
      //  - そばに「L=110」があればその長さ(箱の数で数える)
      //  - 無ければ、断面図の寸法のうち、立面図に同じ長さの山形鋼(脚・厚さの3本組)が描かれているもの(その組の数で数える)
      var shapeLabels = T.filter(function (u) { return RE_SHAPE.test(u.text.replace(/X/g, 'x')) && c.mine(u); });
      var dims = T.filter(function (w) { return /^[0-9]+(\.[0-9]+)?$/.test(w.text) && c.mine(w); }).map(function (w) { return parseFloat(w.text); })
        .filter(function (d, i, a) { return d >= 50 && d <= 3000 && a.indexOf(d) === i; });
      var shapes = [];
      shapeLabels.forEach(function (u) {
        var sz = u.text.replace(/X/g, 'x'), m = /^L-([0-9.]+)x([0-9.]+)x([0-9.]+)$/.exec(sz);
        var lt = lenLabelOf(T, u); if (lt && !c.mine(lt)) lt = null;
        if (lt) { shapes.push({ size: sz, len: lenVal(lt), leg: parseFloat(/-([0-9.]+)/.exec(sz)[1]), kind: 'box' }); return; }
        if (!m) return;
        shapes.push({ size: sz, dims: dims, leg: parseFloat(m[1]), th: parseFloat(m[3]), kind: 'angle' });
      });
      named = { title: c.t.text, marks: ms, shapes: shapes, used: new Set(c.lbs) };
    })();

    // レイヤと同じ名前の詳細図(1G-01 の左下「かんざし受け」。2026-11-20 ユーザー指示「O-KZ109 も拾って」):
    // 図の名前の上(100〜2600)にある板の表記を、そのレイヤで図に描かれた「板厚だけ離れた平行な2本の線」の数だけ拾う
    // (1G-01: 平面図に 75×9 の板が3か所×両側 = 6枚。詳細図・断面図の中のものは数えない)
    var layerDetails = [];
    T.forEach(function (t) {
      if (isLeft(t) || /[0-9]/.test(t.text) || t.text.length < 2) return;
      var no = P.layers.indexOf('_' + t.text); if (no < 0) no = P.layers.indexOf(t.text);
      if (no < 0) return;
      var lbs = labels.filter(function (lb) {
        var dy = lb.y - t.y, dx = Math.abs(lb.x - t.x);
        return dy > 100 && dy < 2600 && dx < 1900 && !isLeft(lb) && !sectionOf({ x: lb.x, y: lb.y, text: lb.mark }, titles) &&
          // 断面の板として読んだ符号は除く(2026-12-16 ユーザー指摘「3Sb692-6 に OBY203 は無い」、桜島 3B-04: B断面の GPL-16 OBY203 は
          // 断面の見出しより少し下に書かれていて、レイヤ「デッキ受け」の詳細図の板として隣の製品でも数えていた)
          !Object.keys(secInfo).some(function (L1) { var pl = secInfo[L1].plates[lb.mark]; return pl && pl.size === lb.size; });
      });
      if (lbs.length) layerDetails.push({ title: t.text, layer: no + 1, labels: lbs });
    });

    // サヤ管(2026-11-20 ユーザー指示): サイズ・長さ・本数がすべて図面から分かるときは金物リストに入れる。1つでも分からなければ除外のまま
    //  - サイズ: 「サヤ管」という名前の詳細図の管の表記(P-60.5φx3.2)
    //  - 長さ: 凡例の <TS190> の数字、または管の表記のそばの L=…
    //  - 本数: 図の中のサヤ管のレイヤで、外径だけ離れた長さの同じ平行な2本の線(1本の管)の数(数えるのは下の views の中で)
    var saya = null;
    (function () {
      // 詳細図の名前(2026-12-15 まとめ直し。図面ごとに足した6つの探し方(3G-08・N3B-04・EA1-3B-03・EA1-3G-05・EA1-RG-05 など)を1つにした。書き方の揺れは canonSaya でそろえてある):
      // 「サヤ管」の上(100〜2600)か、すぐ下(400以内)に管の表記(P-外径φx肉厚。横1900以内)があるもの。
      // いくつかあれば、図の外(詳細図は図の右)のもの → サヤ管のレイヤのもの → 断面の外のもの → 管の表記が近いもの の順
      var RE_PIPE = /^P-([0-9.]+)φ?x([0-9.]+)$/;
      var pipeOf = function (t) {
        var near = function (dn) { return T.filter(function (u) { if (!RE_PIPE.test(u.text) || Math.abs(u.x - t.x) >= 1900) return false; var dy = u.y - t.y; return dn ? dy < 0 && dy > -400 : dy > 100 && dy < 2600; }).sort(function (a, b) { return dist(a, t) - dist(b, t); })[0]; };
        var up = near(false); if (up) return { p: up, below: false };
        var dn = near(true); return dn ? { p: dn, below: true } : null;
      };
      var cands = T.filter(function (t) { return t.text === 'サヤ管'; }).map(function (t) {
        var pp = pipeOf(t); if (!pp) return null;
        return { t: t, pp: pp, k: [isLeft(t) ? 1 : 0, t.lay > 0 && /サヤ管/.test(P.layers[t.lay - 1] || '') ? 0 : 1, sectionOf(t, titles) ? 1 : 0, dist(pp.p, t)] };
      }).filter(Boolean).sort(function (a, b) { for (var i = 0; i < 4; i++) if (a.k[i] !== b.k[i]) return a.k[i] - b.k[i]; return 0; });
      var title = cands.length ? cands[0].t : null, below = cands.length ? cands[0].pp.below : false;
      // 管の表記が無く、立面図の「サヤ管 L=140」の書き込みだけの図面(2026-11-27 ユーザー指摘「N2G-17 さや管の漏れ」、26-14):
      // 長さ L の縦線の組で、外の2本の間(外径)と内側の線までの幅(肉厚)から P-外径φx肉厚 を読む(N2G-17: 60.5・3.2)
      if (!title) {
        var lab = T.filter(function (t) { return /^(サヤ管|さや管|サヤ菅)\s*L=([0-9.]+)$/.test(t.text); })[0];
        if (!lab) return;
        var ln = parseFloat(/L=([0-9.]+)$/.exec(lab.text)[1]);
        var vv = L.filter(function (l) { return Math.abs(l[0] - l[2]) < 0.5 && Math.abs(Math.abs(l[1] - l[3]) - ln) < 0.6; }).map(function (l) { return { x: l[0], y0: Math.min(l[1], l[3]) }; });
        var found = null;
        vv.some(function (a) {
          return vv.some(function (b) {
            var od = b.x - a.x; if (od < 20 || od > 300 || Math.abs(b.y0 - a.y0) > 0.6) return false;
            var inA = vv.filter(function (c) { return c !== a && c !== b && Math.abs(c.y0 - a.y0) < 0.6 && c.x - a.x > 1 && c.x - a.x < 15; })[0];
            if (!inA || !vv.some(function (c) { return Math.abs(c.y0 - a.y0) < 0.6 && Math.abs(b.x - c.x - (inA.x - a.x)) < 0.2; })) return false;
            found = { od: Math.round(od * 10) / 10, t: Math.round((inA.x - a.x) * 10) / 10 }; return true;
          });
        });
        if (!found) return;
        saya = { size: 'P-' + found.od + 'φx' + found.t, od: found.od, len: ln, layers: [] };
        return;
      }
      var pipe = cands[0].pp.p;
      var m = /^P-([0-9.]+)φ?x([0-9.]+)$/.exec(pipe.text);
      var len = null;
      var lt = lenLabelOf(T, pipe);
      if (lt) len = lenVal(lt);
      // 図の中の「サヤ管 K11」(「菅」の字も)の書き込みのすぐ上か下の L=…(EA1-3B-03 は上、EA1-3G-05 は下の「L＝220」)
      else if ((lt = T.filter(function (w) { return /^L=[0-9.]+$/.test(w.text) && T.some(function (k) { return /^(サヤ管|さや管|サヤ菅)/.test(k.text) && k !== title && Math.abs(k.x - w.x) < 300 && Math.abs(w.y - k.y) > 0 && Math.abs(w.y - k.y) < 300; }); })[0])) len = parseFloat(lt.text.slice(2));
      // 書き込みが1つの文字「サヤ菅 K11 L=220」(2026-12-01、26-16 EB3-3B-08)
      else if ((lt = T.filter(function (w) { return /^(サヤ管|さや管|サヤ菅)\s*K?[0-9]*\s*L=[0-9.]+$/.test(w.text); })[0])) len = parseFloat(/L=([0-9.]+)$/.exec(lt.text)[1]);
      // 凡例のかっこは全角の「〈TS140〉」もある(2026-12-11、桜島 4G-01: 読めずに長さを絵で測り、管1本を外径と内径で2回数えて 6→12 本になっていた)
      else { var ts = T.filter(function (w) { return /^[<〈＜]TS[0-9.]+[>〉＞]$/.test(w.text); }).map(function (w) { return parseFloat(w.text.slice(3)); }); if (ts.length && ts.every(function (x) { return x === ts[0]; })) len = ts[0]; }
      // 「L=」も凡例も無いとき(2026-11-30、26-14 NM2B-02〜04): 長さは立面図の管の絵で測る(下の views の中で。ユーザー指示「実際の立面図でさや管の長さを測る」)
      var measure = !len && !below;
      if (measure) len = -1;
      if (!len) return;
      var lays = [];
      P.layers.forEach(function (n, i) { if (/サヤ管/.test(n) && !/非表示/.test(n)) lays.push(i + 1); });
      // 詳細図の管の絵(「サヤ管」の名前と管の表記の間)は数えない(2026-12-15 ユーザー指摘「3SB588-N14のさや管の本数確認して」、26-14 N3B-07:
      // 長さを絵で測る図面で、図の右の詳細図の管を N14 の管と数えて 2→3 本になっていた)
      // 凡例の <TS190> の長さの管がどこにも描かれず、サヤ管の断面(K1)の寸法 140 の管が描かれているとき(2026-12-23、桜島 4B-05): 絵と断面の寸法の長さ
      if (len > 0 && ts && ts.length) {
        var hasPipe = function (ln) {
          var vv = L.filter(function (l) { return lays.indexOf(l[4]) >= 0 && Math.abs(l[0] - l[2]) < 0.5 && Math.abs(Math.abs(l[1] - l[3]) - ln) < 0.6; });
          return vv.filter(function (a) { return vv.some(function (b) { return Math.abs(b[0] - a[0] - parseFloat(m[1])) < 0.6 && Math.abs(Math.min(b[1], b[3]) - Math.min(a[1], a[3])) < 0.6; }); }).length;
        };
        if (!hasPipe(len)) {
          var k1 = T.filter(function (w) { if (!/^[0-9.]+$/.test(w.text)) return false; var x = parseFloat(w.text), sc = sectionOf(w, titles); return x >= 100 && x <= 400 && sc && /^K[0-9]+$/.test(sc.letter) && hasPipe(x) >= 2; })[0];
          if (k1) len = parseFloat(k1.text);
        }
      }
      saya = { size: pipe.text, od: parseFloat(m[1]), t: parseFloat(m[2]), len: len, layers: lays, measure: measure,
        det: { x0: Math.min(title.x, pipe.x) - 300, x1: Math.max(title.x, pipe.x) + 600, y0: Math.min(title.y, pipe.y), y1: Math.max(title.y, pipe.y) } };
    })();
    var sayaCounted = false, fusagi2 = {};

    // 旗(断面記号): 文字の右に縦線(長さ250〜450)がある
    // 旗の縦線(梁が傾いた図面では少し傾いている)
    // 傾き2割まで(WR-2G-9 は勾配12.9%。tdf-master-web もこの図面を斜め梁として読めている。2026-11-20)
    var flagLines = L.filter(function (l) { var dx = Math.abs(l[0] - l[2]), dy = Math.abs(l[1] - l[3]); return dy > 200 && dy < 500 && dx <= dy * 0.25; })   // 0.2 → 0.25(2026-11-27、26-14 N2G-22: 平面で折れた梁の斜めの部分の旗 A・c・B は約23%)
      .map(function (l) { return { x: (l[0] + l[2]) / 2, y0: Math.min(l[1], l[3]), y1: Math.max(l[1], l[3]) }; });
    // ×で消した旗(旗を囲む四角の対角線2本。2026-11-24、WA2-3G-07: 中止の A・D の旗)は数えない
    var crossLines = L.filter(function (l) { var dx = Math.abs(l[0] - l[2]), dy = Math.abs(l[1] - l[3]); return dx > 100 && dy > 100 && dx < 800 && dy < 1000; })
      .map(function (l) { return { x0: Math.min(l[0], l[2]), x1: Math.max(l[0], l[2]), y0: Math.min(l[1], l[3]), y1: Math.max(l[1], l[3]), up: (l[2] - l[0]) * (l[3] - l[1]) > 0 }; });
    function crossedOut(x0, x1, y) {
      return crossLines.some(function (a) {
        return a.up && a.x0 <= x0 && a.x1 >= x1 && a.y0 <= y && a.y1 >= y &&
          crossLines.some(function (b) { return !b.up && Math.abs(b.x0 - a.x0) < 2 && Math.abs(b.x1 - a.x1) < 2 && Math.abs(b.y0 - a.y0) < 2 && Math.abs(b.y1 - a.y1) < 2; });
      });
    }
    // 文字から縦線まで 200 未満(2026-12-15 ユーザー指摘、26-14 N3B-34: 旗 A の文字が三角の左の外に書かれ、縦線まで 191.5。180 未満では旗にならず A断面が漏れていた)
    function flagLineX(t) {
      var c = flagLines.filter(function (v) { return v.x - t.x > 50 && v.x - t.x < 200 && v.y0 <= t.y + 20 && v.y1 >= t.y; });
      if (!c.length || crossedOut(t.x, c[0].x, t.y)) return null;
      return c[0].x;
    }

    // 梁の端(継手の記号のそば)に描かれた親梁の取合い断面(2026-12-17 ユーザー指示「P・Q・Q・R断面は実際の親梁(この図面だと大梁)の取合い断面を写したもの。
    // 親梁断面と子梁端部の整合性確認のため。抽出に含めないで良い」、桜島 3B-13: 3Sb596-1 の左端の P断面の「2PL-9」は大梁の断面のコピー):
    // 見出しが製品の図の中(図の右端の外 1500 まで。右端の Q・R の見出しは図の範囲の外)にあり、そばに継手の記号(BJ596 など)があり、その記号の旗がどこにも無い断面は、板・形鋼・入れ子の断面を持たない(数えない)
    Object.keys(secInfo).forEach(function (L1) {
      var ts = titles.filter(function (x) { return x.letter === L1; });
      if (!ts.length || !ts.every(function (x) { return views.some(function (v) { return x.y > v.yMin && x.y < v.yMax && x.x > v.x0 - 1500 && x.x < v.x1 + 1500; }) && T.some(function (u) { return /^(?:BJ|GJ|J)[0-9]+[A-Z]?$/.test(u.text) && dist(u, x) < 1500; }); })) return;
      if (T.some(function (u) { return u.text === L1 && !ts.some(function (x) { return Math.abs(x.x - u.x) < 1 && Math.abs(x.y - u.y) < 1; }) && flagLineX(u) !== null; })) return;
      var si = secInfo[L1];
      si.plates = {}; si.plateT = new Set(); si.shapes = []; si.nested = []; si.parentCopy = true;
    });

    var excluded = new Set();
    if (pr.onSite.length || T.some(function (t) { return /現場付/.test(t.text); })) excluded.add('現場付けの製品');
    if (T.some(function (t) { return /フィラー/.test(t.text); })) excluded.add('フィラーPL');
    if (T.some(function (t) { return /吊り?ピース/.test(t.text); })) excluded.add('吊りピース');
    // 寸法の線を指す「PL-板厚」の表記で、その寸法の線から下りる縦の線の下の端に台形(左右対称の斜めの辺2本が下へ開く形)= 吊りピース(レイヤでは決めない)
    // (2026-12-22 ユーザー回答、桜島 3B-23: 立面図の右上の「PL-9」は吊りピース。「寸法の先の板を追いかけると吊りピースと判断できる」。3B-17 も同じ書き方)
    else if (T.some(function (t) {
      if (!/^PL-[0-9.]+$/.test(t.text)) return false;
      var H = function (l) { return Math.abs(l[1] - l[3]) < 0.5; }, V = function (l) { return Math.abs(l[0] - l[2]) < 0.5; };
      var ld = L.find(function (l) { return H(l) && t.y - l[1] >= 0 && t.y - l[1] < 40 && Math.abs(Math.max(l[0], l[2]) - t.x) < 20 && Math.abs(l[0] - l[2]) > 100; }); if (!ld) return false;
      var tx = Math.min(ld[0], ld[2]), ty = ld[1];
      var dim = L.filter(function (l) { return l !== ld && H(l) && Math.abs(l[1] - ty) < 0.5 && Math.min(l[0], l[2]) < tx - 1 && Math.max(l[0], l[2]) >= tx - 1; }); if (!dim.length) return false;
      var x0 = Math.min.apply(null, dim.map(function (l) { return Math.min(l[0], l[2]); })), x1 = Math.max.apply(null, dim.map(function (l) { return Math.max(l[0], l[2]); }));
      return L.some(function (e) {
        if (!V(e) || e[0] < x0 - 1 || e[0] > x1 + 1 || Math.abs(Math.max(e[1], e[3]) - ty) >= 20 || Math.abs(e[1] - e[3]) <= 100) return false;
        var yb = Math.min(e[1], e[3]), x = e[0];
        var sl = L.filter(function (l) { return !H(l) && !V(l) && Math.hypot(l[2] - l[0], l[3] - l[1]) < 150; }).map(function (l) {
          return l[1] > l[3] ? { tx: l[0], ty: l[1], bx: l[2], by: l[3] } : { tx: l[2], ty: l[3], bx: l[0], by: l[1] };
        }).filter(function (q) { return yb - q.ty >= 0 && yb - q.ty < 100 && q.by < q.ty - 20 && Math.abs(q.tx - x) < 120; });
        var lf = sl.find(function (q) { return q.tx < x && q.bx < q.tx; });
        return !!lf && sl.some(function (q) { return q.tx > x && q.bx > q.tx && Math.abs(q.by - lf.by) < 1 && Math.abs((q.tx - x) - (x - lf.tx)) < 15; });
      });
    })) excluded.add('吊りピース');
    if (T.some(function (t) { return /ネット受け|^K8\s*[(（]/.test(t.text); })) excluded.add('ネット受けピース');
    if (T.some(function (t) { return /サヤ管/.test(t.text); })) excluded.add('サヤ管');
    if (T.some(function (t) { return /^G?J[0-9]+[A-Z]?$/.test(t.text) || /スプライス/.test(t.text); })) excluded.add('スプライスPL');

    function onPt(l, p) { return Math.hypot(l[0] - p[0], l[1] - p[1]) < 3 ? [l[2], l[3]] : (Math.hypot(l[2] - p[0], l[3] - p[1]) < 3 ? [l[0], l[1]] : null); }
    function segDist(p, l) {
      var dx = l[2] - l[0], dy = l[3] - l[1], len2 = dx * dx + dy * dy;
      var k = len2 ? Math.max(0, Math.min(1, ((p[0] - l[0]) * dx + (p[1] - l[1]) * dy) / len2)) : 0;
      return Math.hypot(p[0] - (l[0] + k * dx), p[1] - (l[1] + k * dy));
    }
    function lineLen(l) { return Math.hypot(l[2] - l[0], l[3] - l[1]); }
    var notes = T.filter(function (t) { return /^(現場取付|デッキ受け)$/.test(t.text); });
    function leaderShapes(v) {
      var labs = T.filter(function (t) { return inView(v, t) && RE_SHAPE.test(t.text); });
      var leads = [];
      labs.forEach(function (t) {
        var p = [t.x, t.y];
        // 引出線 = 表記の左下から左へ伸びる、横に近い線
        var lead = L.filter(function (l) { var o = onPt(l, p); return o && o[0] < t.x - 200 && Math.abs(o[1] - t.y) < (t.x - o[0]) * 0.25; })
          .sort(function (a, b) { return lineLen(b) - lineLen(a); })[0];
        if (!lead) return;
        var far = onPt(lead, p);
        // 指示線の先
        var ptr = null;
        L.forEach(function (l) {
          if (l === lead || ptr) return;
          var o = onPt(l, p) || onPt(l, far);
          if (o && lineLen(l) > 50 && lineLen(l) < 1500) ptr = o;
        });
        if (!ptr) return;
        leads.push({ t: t, lead: lead, ptr: ptr, notes: [] });
      });
      // 「現場取付」「デッキ受け」は一番近い引出線のもの(250以内)
      notes.forEach(function (n) {
        var best = null, bd = 250;
        leads.forEach(function (o) { var d = segDist([n.x, n.y], o.lead); if (d < bd) { bd = d; best = o; } });
        if (best) best.notes.push(n.text);
      });
      var out = [];
      leads.forEach(function (o) {
        // 指示線の先に一番近い線と、それと同じ長さで平行・近くの線が合わせて3本以上
        var cand = L.filter(function (l) { var n = lineLen(l); return n >= 100 && n <= 15000 && segDist(o.ptr, l) < 60; })
          .sort(function (a, b) { return segDist(o.ptr, a) - segDist(o.ptr, b); });
        for (var i = 0; i < cand.length; i++) {
          var a = cand[i], n = lineLen(a), ux = (a[2] - a[0]) / n, uy = (a[3] - a[1]) / n;
          var mates = L.filter(function (c) {
            if (Math.abs(lineLen(c) - n) > 0.5) return false;
            var vx = (c[2] - c[0]) / n, vy = (c[3] - c[1]) / n;
            if (Math.abs(ux * vy - uy * vx) > 0.01) return false;
            var cx = (c[0] + c[2]) / 2 - (a[0] + a[2]) / 2, cy = (c[1] + c[3]) / 2 - (a[1] + a[3]) / 2;
            return Math.abs(cx * ux + cy * uy) < 5 && Math.abs(cx * uy - cy * ux) < 150;
          });
          if (mates.length >= 3) { out.push({ shape: o.t.text, len: n, onSite: o.notes.indexOf('現場取付') >= 0, note: o.notes.indexOf('デッキ受け') >= 0 ? 'デッキ受け' : '' }); break; }
        }
      });
      return out;
    }

    var fbDims = [];
    T.forEach(function (t) { var m = RE_FB.exec(t.text); if (m) { var k = m[1] + 'x' + m[2] + 'x' + m[3]; if (!fbDims.some(function (f) { return f.key === k; })) fbDims.push({ key: k, t: m[1], w: parseFloat(m[2]), l: parseFloat(m[3]) }); } });

    var result = { fileName: fileName || '', koji: info.koji, kojiNo: info.kojiNo, zuban: info.zuban, products: [], excluded: [], included: [], warnings: [] };
    if (sectionOnly) { result.sectionOnly = true; result.parentZuban = parentZubanOf(info.zuban); }

    views.forEach(function (v) {
      var items = {};   // key → {size, name, n, notes:Set}
      function add(size, name, n, note) {
        var k = size + '|' + name;
        items[k] = items[k] || { size: size, name: name, n: 0, notes: [] };
        items[k].n += n;
        if (note !== undefined) items[k].notes.push(note);
      }
      // 本体の鋼材(左に「B」の文字があるもの=柱側のブラケットは除く)
      var mains = T.filter(function (t) { return inView(v, t) && RE_MAIN.test(t.text) && !T.some(function (u) { return u.text === 'B' && Math.abs(u.y - t.y) < 15 && t.x - u.x > 0 && t.x - u.x < 300; }); });
      var main = (v.products[0] && v.products[0].main) || (mains[0] ? mains[0].text : '');
      var dm = /H[A-Z]*-([0-9]+)/.exec(main), depth = dm ? parseFloat(dm[1]) : 0;   // H形鋼以外(BT・□など)は梁成なし
      // 長さ: 寸法の行で「10」(柱との隙間)2つの間にある一番大きい数。梁が傾いていると寸法の行も傾くので、2つの「10」を結ぶ線のそばで探す
      // (製品の長さとして出力するので記録の座標のまま。2026-12-19 に実際の文字の位置で試すと 2G-01 が 6713 → 410 に変わった。tdf-master-web と同じ読み方なので変えない)
      var length = 0;
      var tens = T.filter(function (t) { return inView(v, t) && t.text === '10'; });
      // 右で一番近い「10」(傾き1割以内)だけを相手にする(通り芯の番号「10」と組にしない)。
      // 見つからなければ傾き2割まで広げる(WR-2G-9 は勾配12.9%。初めから2割にすると別の行の「10」と組になる図面がある。2026-11-20)
      [0.1, 0.2].forEach(function (slope) {
        if (length) return;
        tens.forEach(function (a) {
          var b = tens.filter(function (c) { return c.x > a.x + 1000 && Math.abs(c.y - a.y) <= (c.x - a.x) * slope; }).sort(function (p, q) { return p.x - q.x; })[0];
          if (!b) return;
          T.forEach(function (u) {
            if (!inView(v, u) || !/^[0-9]+(\.[0-9]+)?$/.test(u.text) || u.x <= a.x || u.x >= b.x) return;
            var yl = a.y + (b.y - a.y) * (u.x - a.x) / (b.x - a.x);
            // 100 以下の数は梁の長さではない(2026-12-22、桜島 3B-19 の 3Sb596-22: 平面図の小梁の取合いの「10」2つの間の「26」を長さにしていた。
            // 「10」の間隔の半分で切ると、NM2B-07〈離れた「10」どうしの組で 1032.1〉が変わる)
            if (Math.abs(u.y - yl) < 40) { var n = parseFloat(u.text); if (n > length && n < 30000 && n > 100) length = n; }
          });
        });
      });

      // 立面図の梁(フランジの線の間隔=梁成)
      var elev = null;
      if (depth) {
        var longH = hlines.filter(function (h) { return inView(v, { x: (h.x0 + h.x1) / 2, y: h.y }) && h.x1 - h.x0 > 3000; });
        // 組が2つ以上あれば、重なりが500以上長い組にする(2026-12-17 ユーザー指摘「3Sb60NA-1 の A・B断面の数量に漏れがある」、桜島 3B-11:
        // 梁の下の寸法の線〈3320 の区間〉と梁の上の線の間隔がちょうど梁成 600 で、先にその組を梁にして、3320 より右の旗 G・B・A・DK1 を梁の外としていた)
        var best = 0;
        for (var i = 0; i < longH.length; i++) for (var j = 0; j < longH.length; j++) {
          var a = longH[i], b = longH[j], ov = Math.min(a.x1, b.x1) - Math.max(a.x0, b.x0);
          if (Math.abs(a.y - b.y - depth) < 1.5 && ov > 2000 && ov > best + 500) { best = ov; elev = { top: a.y, bot: b.y, x0: Math.max(a.x0, b.x0), x1: Math.min(a.x1, b.x1) }; }
        }
      }
      // フランジの線が途中で切れている梁(2026-12-09、桜島 3G-17: 斜めの小梁の取り合いで下フランジの線が切れ、右の旗 H・J・K・R・DK2 を梁の外としていた):
      // 上下どちらかのフランジの線が、同じ高さで間隔1500以内に続いていれば、そこまでを梁とする。
      // 製品の長さが分かるとき。広げるのは製品の長さの分まで(WB3-3G-12 の EV の拡大図の旗は数えないまま)
      // (2026-12-15 「1000以上短いときだけ」を外した。外すと8図面で働き、174図面の結果は変わらない)
      if (elev && length) {
        [elev.top, elev.bot].forEach(function (fy) {
          var segs = hlines.filter(function (h) { return Math.abs(h.y - fy) < 1 && inView(v, { x: (h.x0 + h.x1) / 2, y: h.y }); }).sort(function (p, q) { return p.x0 - q.x0; });
          var c = segs.find(function (h) { return h.x0 <= elev.x0 + 1 && h.x1 >= elev.x0 + 1; });
          if (!c) return;
          var x0 = c.x0, x1 = c.x1, grown = true;
          while (grown) { grown = false; segs.forEach(function (h) { if (h.x0 <= x1 + 1500 && h.x1 > x1) { x1 = h.x1; grown = true; } if (h.x1 >= x0 - 1500 && h.x0 < x0) { x0 = h.x0; grown = true; } }); }
          x0 = Math.max(x0, elev.x1 - length - 50); x1 = Math.min(x1, elev.x0 + length + 50);
          elev.x0e = Math.min(elev.x0e === undefined ? Infinity : elev.x0e, x0); elev.x1e = Math.max(elev.x1e === undefined ? -Infinity : elev.x1e, x1);
        });
      }
      // 立面図の梁が見つからない(傾いた梁など)ときは、旗の数×断面の表記の数で数える(お知らせは出さない。2026-11-19)

      // 立面図で、梁の中に描かれた板(縦線の組。間隔=板厚)
      var positions = [];
      if (elev) {
        var inner = vlines.filter(function (l) {
          if (l.x < elev.x0 || l.x > elev.x1) return false;
          var ov = Math.min(l.y1, elev.top) - Math.max(l.y0, elev.bot);
          return ov > (elev.top - elev.bot) * 0.5 && l.y1 - l.y0 < (elev.top - elev.bot) * 2;
        }).sort(function (a, b) { return a.x - b.x; });
        var groups = [];
        inner.forEach(function (l) { var g = groups[groups.length - 1]; if (g && l.x - g.x1 <= 20) g.x1 = l.x; else groups.push({ x0: l.x, x1: l.x }); });
        groups.forEach(function (g) { var t = g.x1 - g.x0; if (t >= 4 && t <= 40) positions.push({ x: (g.x0 + g.x1) / 2, t: t, secs: [] }); });
        // 150以内の板は同じ場所(例: 小梁2本の取合い)
        var merged = [];
        positions.forEach(function (p) { var m = merged[merged.length - 1]; if (m && p.x - m.xs[m.xs.length - 1] < 150) { m.xs.push(p.x); m.ts.push(p.t); } else merged.push({ xs: [p.x], ts: [p.t], secs: [] }); });
        positions = merged.map(function (m) { return { x: m.xs[0], x1: m.xs[m.xs.length - 1], ts: m.ts, secs: [] }; });
      }
      function tMatch(p, set) { return p.ts.some(function (t) { return Array.from(set).some(function (u) { return Math.abs(t - u) <= 1.6; }); }); }

      // 旗 → 場所。旗は左向き(左の板を見る)を優先し、板厚が断面の表記と合う板だけ
      // 板の無い断面(副題なし)のすぐ上の板が、副題「…下地」の隣の断面のものと読まれているとき(2026-12-23、桜島 4B-15 の D断面〈OBY93・OBRY38〉が右の E断面〈LGS下地〉に
      // 入っていた): 板の表記が全部 D の見出しのほうに横で近ければ D のものにする
      Object.keys(secInfo).forEach(function (E1) {
        var e = secInfo[E1], ms = Object.keys(e.plates); if (e.title.sub !== 'LGS下地' || !ms.length || !e.shapes.length) return;
        Object.keys(secInfo).some(function (D1) {
          var d = secInfo[D1]; if (D1 === E1 || d.title.sub || Object.keys(d.plates).length || d.shapes.length || !/^[A-Z]$/.test(D1)) return false;
          if (Math.abs(d.title.y - e.title.y) > 700 || !T.some(function (t) { return t.text === D1 && views.some(function (w) { return inView(w, t); }) && flagLineX(t) !== null; })) return false;
          if (!ms.every(function (m) { var q = e.plates[m]; return q.sy > d.title.y && q.sy - d.title.y < 2800 && Math.abs(q.sx - d.title.x) < 1300 && Math.abs(q.sx - d.title.x) < Math.abs(q.sx - e.title.x) - 100; })) return false;
          d.plates = e.plates; d.plateT = e.plateT; e.plates = {}; e.hadPlates = true; return true;
        });
      });
      var flagsBySec = {};
      var looseFlags = [];   // 立面図の板に当たらなかった旗 {L1, fx}
      var flagHits = [];
      var sideFlags = [], normalFlag = {};   // 平面図の横向きの旗(下で、同じ記号の普通の旗が図に無いときだけ数える)
      T.forEach(function (t) {
        if (!inView(v, t) || !RE_SECKEY.test(t.text) || !secInfo[t.text]) return;
        var fx = flagLineX(t);
        // 平面図に横向きに描かれた旗(2026-12-01 ユーザー回答「各1枚として拾ってよい」、26-16 EB3-3B-10 の C・D): 文字の下(95)の横線と、
        // その端(文字の左右180)の縦線(126)・斜めの線(145)の三角。旗1つ(立面図の場所は決めない)として数える
        // (普通の旗の縦線があるもの = ×で消した旗は除く。WA2-3G-06)
        if (fx === null && (Object.keys(secInfo[t.text].plates).length || secInfo[t.text].hadPlates) && !flagLines.some(function (q) { return q.x - t.x > 50 && q.x - t.x < 180 && q.y0 <= t.y + 20 && q.y1 >= t.y; })) {
          // 上下反対の形(横線が文字の上95・縦線が下へ126)も(2026-12-10、桜島 3G-01: 立面図の左の外の B = 梁の下から見た B断面)
          // 柱の図面(図面名「…柱詳細図」。N1P-2 の B は断面記号で、今までどおり)では上下反対の形を使わない
          var colDwg = T.some(function (u) { return /柱\s*詳細図/.test(u.text) && !/参照/.test(u.text); });
          var side = flagShapes(t).some(function (f) { return !colDwg || f.sg < 0; });
          if (side) sideFlags.push(t.text);
        }
        if (fx === null) return;
        normalFlag[t.text] = 1;
        // 梁の長さの外の旗(拡大図の旗)は数えない(2026-11-21、WB3-3G-12: EV の拡大図にも旗 G・H があり、2倍に数えていた)
        if (elev && (fx < Math.min(elev.x0, elev.x0e === undefined ? Infinity : elev.x0e) - 500 || fx > Math.max(elev.x1, elev.x1e === undefined ? -Infinity : elev.x1e) + 500)) return;
        var si = secInfo[t.text];
        // 旗の場所の立面図の梁の中に線が1本も無い、副題の無い断面(板を付ける断面)の旗は数えない(2026-12-17 ユーザー回答「図面間違い。G の旗ではなく J が正しい」、
        // 桜島 3B-11 3Sb60NA-1: 左から3920 の旗 G〈EV の受け。スチフナ PL-12〉の場所は、梁の下に LGS下地の [ があるだけで梁の中に板が無い。
        // 3Sb60NA-2 の G の場所には板〈縦線〉がある)
        if (elev && positions.length && !(si.title.sub || '') && Object.keys(si.plates).some(function (m) { return m; }) &&
            !L.some(function (l) { return Math.abs(l[0] - l[2]) < 0.5 && Math.abs(l[0] - fx) < 400 && Math.min(Math.max(l[1], l[3]), elev.top) - Math.max(Math.min(l[1], l[3]), elev.bot) > (elev.top - elev.bot) * 0.3; }) &&
            // 同じ記号の旗がほかの製品の図にあり、その旗の場所(旗の下 300〜5000)には梁成の3割以上の縦線(板)があるときだけ
            T.some(function (u) {
              if (u.text !== t.text || inView(v, u)) return false;
              var ux = flagLineX(u); if (ux === null) return false;
              return L.some(function (l) { return Math.abs(l[0] - l[2]) < 0.5 && Math.abs(l[0] - ux) < 300 && Math.abs(l[1] - l[3]) > (elev.top - elev.bot) * 0.3 && Math.max(l[1], l[3]) < u.y - 300 && Math.min(l[1], l[3]) > u.y - 5000; });
            })) {
          return;
        }
        flagsBySec[t.text] = flagsBySec[t.text] || { matched: [], unmatched: 0 };
        var hit = null;
        if (si.plateT.size && positions.length) {
          var cand = positions.filter(function (p) { return tMatch(p, si.plateT); });
          var left = cand.filter(function (p) { return p.x1 <= fx && fx - p.x1 <= 800; }).sort(function (a, b) { return b.x1 - a.x1; })[0];
          var right = cand.filter(function (p) { return p.x >= fx && p.x - fx <= 400; }).sort(function (a, b) { return a.x - b.x; })[0];
          hit = left || right || null;
        }
        if (hit) { if (hit.secs.indexOf(t.text) < 0) hit.secs.push(t.text); if (flagsBySec[t.text].matched.indexOf(hit) < 0) flagsBySec[t.text].matched.push(hit); flagHits.push({ L1: t.text, fx: fx, hit: hit, left: hit === left }); }
        else flagsBySec[t.text].unmatched++;
        // 旗の記号の上の「x19」= その旗の場所の数(2026-11-21、WB1-3G-05・06 の ALC下地: さ x19・す x1)。書いてあれば平面図で数え直さない
        var mul = T.filter(function (u) { var mm = /^x([0-9]+)$/.exec(u.text); return mm && u.y - t.y > 0 && u.y - t.y < 400 && Math.abs(u.x - t.x) < 150; })[0];
        // 「x2」はその記号の旗ぜんぶの場所の数(WB1-3G-05: 左端の「す x2」と右端の「す」で2。2026-11-21 ユーザー確認)
        if (mul) { var fm = flagsBySec[t.text]; fm.mul = Math.max(fm.mul || 0, parseInt(mul.text.slice(1), 10)); fm.explicit = true; }
        looseFlags.push({ L1: t.text, fx: fx });
      });
      // 横向きの旗は、同じ記号の普通の旗(梁の長さの外で数えないものも)が図に無いときだけ(WA2-3G-06 の F は普通の旗もあり、平面図の F は数えない)
      var sideOnly = sideFlags.filter(function (L1) { return !normalFlag[L1] && !Object.keys(secInfo).some(function (k) { return secInfo[k].nested.indexOf(L1) >= 0; }); });   // 入れ子の断面(WA2-3G-06 の F)は親の断面の数で数え済み
      sideOnly.forEach(function (L1) { flagsBySec[L1] = flagsBySec[L1] || { matched: [], unmatched: 0, side: true }; flagsBySec[L1].unmatched++; });
      // 並んだ旗(A・B)が左の同じ板を見たときは、左の旗はさらに左の、まだどの旗も見ていない板にする
      // (2026-11-24 ユーザー指摘「NG51 の枚数が違う」、EB3-RG-10: 旗 A の縦線が B の板(全せい)のすぐ右にあり、A の板(小梁の短い板)を飛ばしていた)
      (function () {
        var byHit = new Map();
        flagHits.forEach(function (h) { if (h.left) { if (!byHit.has(h.hit)) byHit.set(h.hit, []); byHit.get(h.hit).push(h); } });
        byHit.forEach(function (hs, P) {
          var secs = hs.map(function (h) { return h.L1; }).filter(function (L, i, a) { return a.indexOf(L) === i; });
          if (secs.length < 2) return;
          hs.sort(function (a, b) { return a.fx - b.fx; });
          var used = new Set(flagHits.map(function (h) { return h.hit; }));
          var cur = P;
          for (var i = hs.length - 2; i >= 0; i--) {
            var h = hs[i]; if (h.L1 === hs[hs.length - 1].L1) continue;
            var si = secInfo[h.L1];
            // 2枚の板をまとめた場所(幅50以上)に旗が1つしか当たっていなければ、その場所も使う(2026-11-27 ユーザー確認、26-14 N2G-11 NAN2: 旗 c の縦線が
            // d の板のほぼ真上にあり、c の板(継手の板と並んだスチフナ。旗 A の場所)を飛ばしていた。AGR60 8→9・AGAR3 6→7)。
            // その場所の断面と同じ符号を持つ断面は除く(N2G-16 の d は B と同じ AGAR27M を持つので B の場所に移さない)
            var nx = positions.filter(function (p) { return (!used.has(p) || ((p.x1 || p.x) - p.x >= 50 && flagHits.filter(function (q) { return q.hit === p; }).length === 1 && !p.secs.some(function (L2) { return Object.keys(secInfo[L2].plates).some(function (m) { return m && m in si.plates; }); }))) && p.x1 < cur.x && tMatch(p, si.plateT) && h.fx - p.x1 <= 800; }).sort(function (a, b) { return b.x1 - a.x1; })[0];
            if (!nx) return;
            var f = flagsBySec[h.L1];
            if (!hs.some(function (o) { return o !== h && o.L1 === h.L1; })) { P.secs = P.secs.filter(function (L) { return L !== h.L1; }); f.matched = f.matched.filter(function (q) { return q !== P; }); }
            if (nx.secs.indexOf(h.L1) < 0) nx.secs.push(h.L1);
            if (f.matched.indexOf(nx) < 0) f.matched.push(nx);
            h.hit = nx; used.add(nx); cur = nx;
          }
        });
      })();
      Object.keys(flagsBySec).forEach(function (L1) {
        var f = flagsBySec[L1];
        if (f.mul && f.mul > f.matched.length + f.unmatched) f.unmatched = f.mul - f.matched.length;
      });
      // 平面図で数える(2026-11-20 ユーザー指示「実際の絵を見て判断してほしい」。EA1-3B-03 のコン止め き・か):
      // 旗のそば(左右300以内)の平面図に、その断面の板厚だけ離れた平行な縦線2本(=板)があり、長さが断面図の寸法とほぼ同じ(1.5%以内)なら、
      // 同じ長さ・同じ高さ・同じ板厚の板が平面図に何か所あるかを数え、旗の数より多ければその数を断面の数にする
      // (き: 6離れた285の線(断面図 285)→ 6か所。か: 9離れた538.2の線(断面図 545)→ 4か所。旗は1つずつ。C の板(143.3・断面図に無い長さ)は数えない)
      if (elev && looseFlags.length) {
        var planV = vlines.filter(function (l) { return l.y0 > elev.top + 300 && inView(v, { x: l.x, y: (l.y0 + l.y1) / 2 }); });
        // 小梁のレイヤ(BEAM_S)の線どうしの組は板ではない(2026-12-22、桜島 3B-40 の A断面: 上下に取り付く HSb20W〈H-200x200x8x12〉のフランジの線 12 離れ・長さ290 の
        // 組2つを PL-12 と読み、場所を 1 → 2 にして OBY299K が2枚になっていた。注文書は1枚)
        var beamLay = P.layers.indexOf('BEAM_S') + 1;
        var pairsOf = function (tt) {
          var out = [], seen = {};
          planV.forEach(function (a) {
            planV.forEach(function (b) {
              if (beamLay && a.lay === beamLay && b.lay === beamLay) return;
              if (b.x - a.x < tt - 0.3 || b.x - a.x > tt + 0.3 || Math.abs(a.y0 - b.y0) > 0.5 || Math.abs(a.y1 - b.y1) > 0.5) return;
              var k = a.x.toFixed(1) + '|' + a.y0.toFixed(0); if (seen[k]) return; seen[k] = 1;
              out.push({ x: (a.x + b.x) / 2, len: a.y1 - a.y0, y0: a.y0, lay: a.lay === b.lay ? a.lay : -1 });
            });
          });
          return out;
        };
        // 同じ板の組(長さ・高さが同じ)に別の断面の旗もあるときは、組の数から、ほかの断面の数(旗の数か「x2」)を引いた残りをその断面の数にする
        // (2026-11-21 ユーザー確認、WB1-3G-05: ALC下地の板 21か所 = す 2(x2)+ さ 19。さ の旗の「x18」より平面図の数を正とする。WB1-3G-06: 20 = す 1 + さ 19)
        // ✕の箱(長方形の対角線2本)の一覧 [x0, y0, x1, y1]
        var xbCache = null;
        var xBoxes = function () {
          if (xbCache) return xbCache;
          xbCache = [];
          var dg = L.filter(function (l) { return Math.abs(l[0] - l[2]) > 5 && Math.abs(l[1] - l[3]) > 5; });
          dg.forEach(function (a, i) {
            var ax0 = Math.min(a[0], a[2]), ax1 = Math.max(a[0], a[2]), ay0 = Math.min(a[1], a[3]), ay1 = Math.max(a[1], a[3]);
            var sa = (a[2] - a[0]) * (a[3] - a[1]) > 0;
            for (var j = i + 1; j < dg.length; j++) {
              var b = dg[j];
              // 角が面取りされた箱(N2G-18 b断面: 対角線の端が角から 20 以内)も箱とみなし、2本を合わせた範囲を箱にする
              if (Math.abs(Math.min(b[0], b[2]) - ax0) > 20 || Math.abs(Math.max(b[0], b[2]) - ax1) > 20 || Math.abs(Math.min(b[1], b[3]) - ay0) > 20 || Math.abs(Math.max(b[1], b[3]) - ay1) > 20) continue;
              if (((b[2] - b[0]) * (b[3] - b[1]) > 0) === sa) continue;
              xbCache.push([Math.min(ax0, b[0], b[2]), Math.min(ay0, b[1], b[3]), Math.max(ax1, b[0], b[2]), Math.max(ay1, b[1], b[3])]); break;
            }
          });
          return xbCache;
        };
        var hits = {}, order = [];
        looseFlags.forEach(function (lf) {
          if (hits[lf.L1]) return;
          var si = secInfo[lf.L1];
          Array.from(si.plateT).some(function (tt) {
            var ps = pairsOf(tt);
            // 旗だけの断面(立面図の板に当たらない)の FB は、断面図の中の✕の箱(FB の幅 x 長さ)の長さも使う
            // (2026-11-30 ユーザー指摘「-18図のAGAR20を確認して」、26-14 N2G-18: b断面の FB-6x100 <AGAR20> は✕の箱 100x218 で寸法の文字が無い。平面図の 6 離れた長さ218の組 4か所 = 4枚)
            var lens = si.dims.slice();
            if (!flagsBySec[lf.L1].matched.length) Object.keys(si.plates).forEach(function (m) {
              var fm = /^FB-([0-9.]+)x([0-9.]+)$/.exec(si.plates[m].size || ''); if (!fm || parseFloat(fm[1]) !== tt) return;
              xBoxes().forEach(function (bx) {
                if ((sectionOf({ x: (bx[0] + bx[2]) / 2, y: (bx[1] + bx[3]) / 2 }, titles) || {}).letter !== lf.L1) return;
                var w = bx[2] - bx[0], h = bx[3] - bx[1], fw = parseFloat(fm[2]);
                if (Math.abs(h - fw) <= 1 && w > fw) lens.push(w); else if (Math.abs(w - fw) <= 1 && h > fw) lens.push(h);
              });
            });
            var dimOk = function (q) { return lens.some(function (d) { return Math.abs(q.len - d) <= d * 0.015; }); };
            var near = ps.filter(function (q) { return Math.abs(q.x - lf.fx) <= 300 && dimOk(q); }).sort(function (a, b) { return Math.abs(a.x - lf.fx) - Math.abs(b.x - lf.fx); })[0];
            // 300以内に無ければ500まで(2026-11-21 ユーザー指摘「NNGNR1、2の枚数がNG」、EA2-3G-08: か の旗と平面図の板(PL-9・長さ611)が358離れていた。
            // 旗の上の「(x4)」はあてにせず、平面図の板の数で数える=ユーザー指示)
            //  板の長さは、梁の中心からの寸法(620)からウェブ厚の半分(SH-1000x300x19x25 → 9.5)を引いたもの(610.5)。この長さにぴったり合う板だけ
            if (!near && !flagsBySec[lf.L1].matched.length && /コン止め/.test(si.title.sub || '')) {   // 立面図の板に当たらない旗の、コン止めの断面だけ(EA1-3B-03 の NB33N などは変えない)
              var mw = /x([0-9.]+)x([0-9.]+)$/.exec((v.products[0] || {}).main || ''), tw = mw ? parseFloat(mw[1]) : 0;
              var webOk = function (q) { return tw && si.dims.some(function (d) { return Math.abs(q.len - (d - tw / 2)) <= 1; }); };
              near = ps.filter(function (q) { return Math.abs(q.x - lf.fx) <= 500 && webOk(q); }).sort(function (a, b) { return Math.abs(a.x - lf.fx) - Math.abs(b.x - lf.fx); })[0];
            }
            // デッキ受けの断面で、断面図の寸法と長さの合う組が無いとき(2026-12-09 ユーザー指示「3G-18 の OGDK38 は6か所」、桜島 3G-18: 平面図のリブは
            // 長さ249、断面図の寸法は 200・275): デッキ受けのレイヤの、板厚だけ離れた組。旗に一番近い組と同じ長さ・高さのものを数える
            if (!near && !flagsBySec[lf.L1].matched.length && /デッキ受け/.test(si.title.sub || '')) {
              near = ps.filter(function (q) { return q.lay > 0 && /デッキ受け/.test(P.layers[q.lay - 1] || '') && Math.abs(q.x - lf.fx) <= 3000; }).sort(function (a, b) { return Math.abs(a.x - lf.fx) - Math.abs(b.x - lf.fx); })[0];
              if (near) ps = ps.filter(function (q) { return q.lay === near.lay; });
            }
            if (!near) return false;
            var grp = ps.filter(function (q) { return Math.abs(q.len - near.len) <= 0.5 && Math.abs(q.y0 - near.y0) <= 1; });
            // 立面図の板に当たった旗の断面(コン止めは除く=EA1-3B-03)は、平面図の同じ板の組のそば(500以内)に、同じ板厚の別の断面の旗があれば数え直さない
            // (2026-11-24、EB3-RG-01: 平面図の小梁取合いの GPL-9 3か所は E 1・F 2。E を 3 にして NG35・NGE3 が多かった)
            if (flagsBySec[lf.L1].matched.length && !/コン止め/.test(si.title.sub || '') && grp.some(function (q) {
              return looseFlags.some(function (o) { return o.L1 !== lf.L1 && secInfo[o.L1] && secInfo[o.L1].plateT.has(tt) && Math.abs(q.x - o.fx) <= 500; });
            })) return false;
            var n = grp.length;
            // 旗だけの断面(立面図の板に当たらない)は、組の中で、立面図の板に当たった別の断面(副題が同じ・同じ板厚)の旗のそば(300以内)の板を引く
            // (2026-11-27、26-14 N2G-07: 階段受けの GPL-12 4か所 = c 2 + d 2。c を 4 にして AGA21 が多かった)
            // 組の中で、立面図の板に当たらない別の断面(同じ板厚)の旗のほうが近い(300以内)板も引く
            // 副題の無い断面どうしだけ(コン止め・デッキ受け・ALC下地 の断面は旗が板の組に当たらないことが多く、引くと減りすぎる)
            // (2026-12-17、桜島 3B-10: 柱〈EP20W〉の取り付く C断面〈5565〉と H断面〈2985〉は同じ PL-12 の組。C を 2か所と数え OBEY76・OBY221 などが1枚多かった)
            if (!flagsBySec[lf.L1].matched.length) n -= grp.filter(function (q) {
              return flagHits.some(function (o) { return o.L1 !== lf.L1 && secInfo[o.L1].plateT.has(tt) && (secInfo[o.L1].title.sub || '') === (si.title.sub || '') && Math.abs(q.x - o.fx) <= 300; }) ||   // 立面図の板に当たった、副題が同じ断面の旗だけ
                (!si.title.sub && looseFlags.some(function (o) { return o.L1 !== lf.L1 && secInfo[o.L1] && !secInfo[o.L1].title.sub && secInfo[o.L1].plateT.has(tt) && Math.abs(q.x - o.fx) <= 300 &&
                  !looseFlags.some(function (m) { return m.L1 === lf.L1 && Math.abs(q.x - m.fx) <= Math.abs(q.x - o.fx); }); }));
            }).length;
            hits[lf.L1] = { n: n, key: tt + '|' + near.len.toFixed(0) + '|' + near.y0.toFixed(0) }; order.push(lf.L1);
            return true;
          });
        });
        var cntOf = function (L1) { var f = flagsBySec[L1]; return f.matched.length + f.unmatched; };
        order.forEach(function (L1) {
          var h = hits[L1], f = flagsBySec[L1];
          // 競うのは旗に「x2」などが書いてある断面どうしだけ(同じ場所に付くスチフナ(A・E など)は別の板なので引かない)
          if (f.explicit) {
            var others = order.filter(function (L2) { return L2 !== L1 && flagsBySec[L2].explicit && hits[L2].key === h.key; });
            if (!others.length) return;
            // 組の中で一番多い断面だけが残りを受け取る(ほかの断面は旗の数・「x2」のまま)
            if (others.some(function (L2) { return cntOf(L2) > cntOf(L1) || (cntOf(L2) === cntOf(L1) && order.indexOf(L2) < order.indexOf(L1)); })) return;
            var rest = h.n - others.reduce(function (a, L2) { return a + cntOf(L2); }, 0);
            if (rest > cntOf(L1)) f.unmatched = rest - f.matched.length;
          } else if (h.n > cntOf(L1)) { f.unmatched = h.n - f.matched.length; f.byGroup = true; }
          // デッキ受けの断面で、立面図の板に当たらない旗だけのものは、旗が多くても平面図の板の数(2026-12-09 ユーザー指示「OGDK34 = 6枚」、桜島 3G-17:
          // DK1 平面図5か所・DK2 平面図1か所(旗は2つ)= 6)
          else if (h.n && h.n < cntOf(L1) && !f.matched.length && /デッキ受け/.test(secInfo[L1].title.sub || '')) f.unmatched = h.n;
        });
      }
      // 場所ごとに違う符号の並び(OBBY92〜95 など)を持つ断面は、旗の数ではなく立面図の板の場所の数で数える
      // (2026-12-16 ユーザー指摘「DK2・3断面の上側リブPLが拾い漏れ(101・104)。枚数も違う(旗の数ではなく平面と立面を参照する)」、桜島 3B-04:
      //  旗は DK2・DK3 とも1つ。立面図の上フランジをはさんで上(BT)と下(梁のウェブ)に付くリブ(板厚だけ離れた縦線の組)は #BT1 側に2か所・#BT3 側に3か所)。
      //  場所 = 上フランジの上面から上へ伸びる、断面の板厚だけ離れた縦線の組。一番近い、その板厚の並びを持つ断面の旗の場所にする
      if (elev) (function () {
        var vsec = Object.keys(secInfo).filter(function (L1) { var f = flagsBySec[L1]; return f && !f.matched.length && !f.explicit && Object.keys(secInfo[L1].plates).some(function (m) { return secInfo[L1].plates[m].variants; }); });
        if (!vsec.length) return;
        var cnt = {};
        var tOf = function (L1) { var ts = []; Object.keys(secInfo[L1].plates).forEach(function (m) { var p = secInfo[L1].plates[m]; if (p.variants) ts.push(thickOf(p.size)); }); return ts; };
        var up = vlines.filter(function (l) { return Math.abs(l.y0 - elev.top) < 1 && l.y1 - l.y0 > 50 && l.y1 - l.y0 < 400 && l.x > elev.x0 && l.x < elev.x1; }).sort(function (a, b) { return a.x - b.x; });
        var used = new Set();
        up.forEach(function (a) {
          if (used.has(a)) return;
          var b = up.find(function (q) { return q !== a && !used.has(q) && q.x > a.x && vsec.some(function (L1) { return tOf(L1).some(function (t) { return Math.abs(q.x - a.x - t) < 0.6; }); }); });
          if (!b) return;
          used.add(a); used.add(b);
          var xm = (a.x + b.x) / 2, th = b.x - a.x;
          if (positions.some(function (p) { return p.secs.length && xm > p.x - 20 && xm < (p.x1 || p.x) + 20; })) return;   // 旗の当たった梁の板(A・B のスチフナ)の上の部分は除く
          var best = null, bd = Infinity;
          looseFlags.forEach(function (lf) {
            if (vsec.indexOf(lf.L1) < 0 || !tOf(lf.L1).some(function (t) { return Math.abs(th - t) < 0.6; })) return;
            var d = Math.abs(lf.fx - xm); if (d < bd) { bd = d; best = lf.L1; }
          });
          if (best) cnt[best] = (cnt[best] || 0) + 1;
        });
        vsec.forEach(function (L1) { var f = flagsBySec[L1]; if (cnt[L1] && cnt[L1] > f.unmatched) f.unmatched = cnt[L1]; });
      })();
      // 斜めに付く板(2026-12-22、桜島 3B-33 の 3Sb582-4: 45°の小梁 Sb15W の GPL-9〈F断面〉は、立面図では 9/sin45° = 12.7 の幅に見え、PL-12 の板として
      // A断面を引き継ぎ OBRY94 が 1 → 2 になっていた)。平面図のその位置(横30以内)に、この図に旗のある断面の板厚だけ離れた斜めの平行線の組があり、
      // その見かけの幅(板厚 ÷ sin)が立面図の板の幅と同じ(0.3以内)なら、斜めの板とみなす(ほかの断面を引き継がない)
      var oblLines = null;
      var obliquePlate = function (p) {
        if (!elev || p.ts.length !== 1) return false;
        if (!oblLines) oblLines = L.filter(function (l) {
          return Math.abs(l[0] - l[2]) > 20 && Math.abs(l[1] - l[3]) > 20 && Math.hypot(l[0] - l[2], l[1] - l[3]) >= 100 &&
            Math.min(l[1], l[3]) > elev.top + 300 && inView(v, { x: (l[0] + l[2]) / 2, y: (l[1] + l[3]) / 2 });
        });
        return oblLines.some(function (a) {
          if (Math.min(a[0], a[2]) - 30 > p.x || Math.max(a[0], a[2]) + 30 < p.x) return false;
          var n = Math.hypot(a[2] - a[0], a[3] - a[1]), ux = (a[2] - a[0]) / n, uy = (a[3] - a[1]) / n;
          return oblLines.some(function (b) {
            if (b === a || b[4] !== a[4]) return false;
            var m = Math.hypot(b[2] - b[0], b[3] - b[1]);
            if (Math.abs(ux * (b[3] - b[1]) - uy * (b[2] - b[0])) / m > 0.01) return false;
            var cx = (b[0] + b[2] - a[0] - a[2]) / 2, cy = (b[1] + b[3] - a[1] - a[3]) / 2;
            if (Math.abs(cx * ux + cy * uy) > 50) return false;
            var d = Math.abs(cx * uy - cy * ux);
            return d >= 4 && p.ts[0] - d > 1.6 && Math.abs(d / Math.abs(uy) - p.ts[0]) <= 0.3 &&
              Object.keys(flagsBySec).some(function (L1) { return Array.from(secInfo[L1].plateT).some(function (u) { return Math.abs(u - d) <= 0.3; }); });
          });
        });
      };
      // 旗の無い板 → 同じ板厚で旗のある場所の断面を引き継ぐ
      positions.forEach(function (p) {
        if (p.secs.length) return;
        // 小梁の取り合いの部品(3段の部品 EP100 など。拾わない)の書き込みが立面図のその場所(横200以内・梁の上下600以内)にあれば、断面を引き継がない
        // (2026-12-01、26-14 N2B-16 N1: 敷居受材 EBS150 の継手 EP100(L-100x100x10)の板が A断面を引き継ぎ、ABR20 が 2 → 4 になっていた)
        if (T.some(function (u) { return /^(E?S?P)[0-9]+[A-Z]?$/.test(u.text) && !/J/.test(u.text) && Math.abs(u.x + 18 * u.text.length - p.x) < 200 && u.y < elev.top + 600 && u.y > elev.bot - 600; })) return;
        if (obliquePlate(p)) return;
        var same = positions.filter(function (q) { return q.secs.length && q.ts.length === p.ts.length && q.ts.every(function (t, i) { return Math.abs(t - p.ts[i]) <= 1.6; }); });
        // 一番近い同じ板厚の旗の場所(1000以内)の断面の表記がすべて「2PL-16」のように2枚以上なら、旗の無い板はその「2」に含まれる(下の EA2-RG-05 と同じ決まり)。
        // 同じ板厚の旗の場所が別々の断面のときも、線の形で決める前にこれを見る(2026-12-16 ユーザー指摘「OBRY194・195 の枚数が違う」、桜島 3B-05: 束 H300W の
        // 両フランジの下の補剛材のうち、旗 B の無い側が、線の形が同じ C断面(右の束)を引き継ぎ、OBRY194 8・OBRY195 4 になっていた。正しくは 6・2)
        var nearQ = same.slice().sort(function (a, b) { return Math.min(Math.abs(a.x - p.x1), Math.abs(p.x - a.x1)) - Math.min(Math.abs(b.x - p.x1), Math.abs(p.x - b.x1)); })[0];
        if (nearQ && Math.min(Math.abs(nearQ.x - p.x1), Math.abs(p.x - nearQ.x1)) <= 1000 && nearQ.secs.every(function (L) { return (secInfo[L].cntMin || 1) >= 2; }) &&
          !same.every(function (q) { return q.secs.join(',') === same[0].secs.join(','); })) return;
        // 同じ板厚の旗の場所が別々の断面なら、どの断面か決められないので当てはめない
        // (2G-01: 厚さ9の断面が C・D・E・F・DK1 とあり、方杖の取り付きの板を C とみなしていた。2026-11-19)
        if (same.length && same.every(function (q) { return q.secs.join(',') === same[0].secs.join(','); })) {
          // 断面の表記がすべて「2PL-16」のように2枚以上で、すぐそば(1000以内)に旗のある同じ断面の板があるときは、旗の無い板はその「2」に含まれる
          // (2026-11-21 ユーザー指摘、EA2-RG-05: 柱の両フランジの下の補強板2か所に旗 B が1つ、B断面は左右に「2PL-16 NGR8K」→ 4枚。8枚にしていた)
          var inPair = same[0].secs.every(function (L) { return (secInfo[L].cntMin || 1) >= 2; }) &&
            same.some(function (q) { return Math.min(Math.abs(q.x - p.x1), Math.abs(p.x - q.x1)) <= 1000; });
          if (!inPair) { p.secs = same[0].secs.slice(); p.inherited = true; }
        }
        else if (same.length) {
          // 決められないときは、描かれている線の形(縦線の位置と上下の範囲)がまったく同じ旗のある板の断面にする
          // (2G-02: 旗のない x≈8202 の板が DK1 の板と同じ形。2026-11-20)
          var sig = function (q) {
            return vlines.filter(function (l) { return Math.abs(l.x - q.x) < 30 && l.y1 - l.y0 >= 60 && l.y1 > elev.bot - 100 && l.y0 < elev.top + 1500; })
              .map(function (l) { return [Math.round((l.x - q.x) * 2) / 2, Math.round(l.y0), Math.round(l.y1)]; })
              .sort(function (a, b) { return a[0] - b[0] || a[1] - b[1] || a[2] - b[2]; });
          };
          var sp = sig(p);
          var eq = function (a, b) { return a.length === b.length && a.every(function (x, i) { return Math.abs(x[0] - b[i][0]) <= 1 && Math.abs(x[1] - b[i][1]) <= 1 && Math.abs(x[2] - b[i][2]) <= 1; }); };
          var twins = same.filter(function (q) { return eq(sp, sig(q)); });
          // 板の間に上の寸法の線(板の真ん中)が重なっている所だけ違うもの(2026-12-23、桜島 4B-22 の x≈584395): その線を除いて比べる
          if (!twins.length) { var noDim = function (a) { return a.filter(function (x) { return !(Math.abs(x[0]) < 1 && x[1] > elev.top + 500); }); }; twins = same.filter(function (q) { return eq(noDim(sp), noDim(sig(q))); }); }
          // 寸法の線の下の端も違うもの(5B-22 の x≈584487): 寸法の線のほかがデッキ受けの断面(2か所以上)と同じで、塞ぎPL の断面もある図だけ
          // (3B-09 の 3Sb60N-4 の x≈232480 も。2026-12-24 ユーザー回答「数えます」OBBY114 4→6・OBRY181 5→7)
          if (!twins.length) {
            var noDim2 = function (a) { return a.filter(function (x) { return !(Math.abs(x[0]) < 1 && x[1] > elev.top + 200); }); };
            var tw2 = same.filter(function (q) { return eq(noDim2(sp), noDim2(sig(q))); }), subT = function (q) { return q.secs.length === 1 && secInfo[q.secs[0]] ? secInfo[q.secs[0]].title.sub || '' : null; };
            if (tw2.filter(function (q) { return subT(q) === 'デッキ受け'; }).length >= 2 && positions.some(function (q) { return subT(q) === '塞ぎPL'; })) twins = tw2;
          }
          if (twins.length && twins.every(function (q) { return q.secs.join(',') === twins[0].secs.join(','); })) { p.secs = twins[0].secs.slice(); p.inherited = true; }
          else {
            // 同じ形がデッキ受けの断面(2か所以上)と塞ぎPL の断面にあるとき(桜島 4B-22: DK1 3か所・J 1か所と同じ形の旗の無い板)は、デッキ受けのほう
            var subOf = function (q) { return q.secs.length === 1 && secInfo[q.secs[0]] ? secInfo[q.secs[0]].title.sub || '' : null; };
            var dk = twins.filter(function (q) { return subOf(q) === 'デッキ受け'; });
            if (dk.length >= 2 && dk.every(function (q) { return q.secs[0] === dk[0].secs[0]; }) && twins.every(function (q) { return subOf(q) === 'デッキ受け' || subOf(q) === '塞ぎPL'; })) { p.secs = dk[0].secs.slice(); p.inherited = true; }
            else p.ambiguous = true;
          }
        }
      });

      // 旗の無い補剛材(板1枚)が ALC下地 の平面図の下地の金物と同じ位置(10以内)にあれば、ほかの断面を引き継がず ALC下地 の断面の板にする
      // (2026-11-29 ユーザー指摘「N2G-15 の AGAR8 を再確認」: ALC下地 の補剛材5か所が C断面を引き継ぎ、AGAR8 が 9 → 14 になっていた)
      if (elev) Object.keys(secInfo).forEach(function (L1) {
        var a = alcPlanOf(L1); if (!a || a.n < 3) return;
        positions.forEach(function (p) {
          if (!p.inherited || p.ts.length !== 1) return;
          if (a.xs.some(function (x) { return Math.abs(x - p.x) <= 10; })) p.secs = [L1];
        });
        // 旗の当たった板が ALC下地 の金物の位置(20以内)で、そば(600以内)に同じ断面を引き継いだ ALC下地 でない板があれば、旗はその板のもの
        // (2026-12-14 ユーザー指摘「A断面の AGAR12 は6枚」、26-14 N3G-22: 中央の旗 A が補剛材の右の ALC下地の金物に当たり、中央の補剛材も A を引き継いで4か所になっていた)
        positions.forEach(function (p) {
          if (p.inherited || p.ts.length !== 1 || p.secs.length !== 1 || p.secs[0] === L1 || !a.xs.some(function (x) { return Math.abs(x - p.x) <= 20; })) return;
          var q = positions.filter(function (q) { return q.inherited && q.secs.join(',') === p.secs[0] && Math.abs(q.x - p.x) < 600 && !a.xs.some(function (x) { return Math.abs(x - q.x) <= 20; }); });
          if (q.length === 1) { q[0].inherited = false; p.secs = [L1]; p.inherited = true; }
        });
      });
      // 板の数
      // 同じ場所を描いた断面(letters)の板を足す。各符号は、それを描いた断面の中で一番少ない枚数
      function addSecPlatesOnce(letters, mult, qmark, only) {
        var marks = {};
        letters.forEach(function (L1) {
          var si = secInfo[L1]; if (!si) return;
          Object.keys(si.plates).forEach(function (m) {
            var p = si.plates[m];
            if (only && !only(p)) return;
            // 場所ごとに違う符号の並び: 場所1つ(左から)に並びの符号を1つずつ順に(3B-01 の DK1: OBBY92・93・94・95 各2)
            // 場所が並びの符号の数より少なければ、1か所に並びの符号が全部付く(2026-12-22、桜島 3B-40 の A断面: 場所は1つで、左右の「PL-12」に OBRY127・128 が
            // 縦に2つずつ。水平のガセット OBY155 で上下に分かれた補剛材。注文書も各2)
            var fv = flagsBySec[L1];
            if (p.variants && fv && fv.matched.length === 1 && !fv.unmatched && p.variants.length === 2) {
              p.variants.forEach(function (vm) { add(p.size, vm, p.n * mult); items[p.size + '|' + vm].notes.push((p.note || si.title.sub || '') + (p.mekki ? '|めっき' : '')); });
              return;
            }
            if (p.variants) {
              for (var k = 0; k < mult; k++) {
                var vm = p.variants[(si.varIdx || 0) % p.variants.length]; si.varIdx = (si.varIdx || 0) + 1;
                add(p.size, vm, p.n); items[p.size + '|' + vm].notes.push((p.note || si.title.sub || '') + (p.mekki ? '|めっき' : ''));
              }
              return;
            }
            if (!(m in marks)) marks[m] = { size: p.size, n: p.n, notes: [] };
            else if (p.n < marks[m].n) marks[m].n = p.n;
            var nt0 = p.note || si.title.sub || '';
            if (p.noHole) nt0 = (nt0 ? nt0 + '・' : '') + '要確認(孔)';
            if (p.ngThick) nt0 = (nt0 ? nt0 + '・' : '') + '図面NG(板厚違い)';
            marks[m].notes.push(nt0 + (p.mekki ? '|めっき' : '') + (qmark ? '#Q' : ''));
          });
        });
        Object.keys(marks).forEach(function (m) {
          var x = marks[m];
          var nm = m.charAt(0) === '#' ? '' : m;   // 「#サイズ」= 符号の無い板(マーク漏れ)
          add(x.size, nm, x.n * mult);
          var it = items[x.size + '|' + nm]; x.notes.forEach(function (nt) { it.notes.push(nt); });
        });
      }
      // 同じ断面の旗が2つ以上(50以上離れて)同じ場所の板に当たれば、その断面は2か所(N2G-16 の e の旗2つ = 2か所、ユーザー確認 AGAM1 5)
      // (2026-11-27、26-14 N2G-07: 126 離れた階段受け2か所に d の旗が2つ。N2G-16: 2枚の板の場所に C の旗2つと d の旗1つ → C 2か所(ユーザー確認 AGAR26M 5・AG10M 2))
      positions.forEach(function (p) {
        if (!p.secs.length) return;
        // 2枚の板をまとめた場所(幅50以上)に別々の断面の旗が当たるときは、それぞれ別の板として足す
        // (2026-11-27 ユーザー指摘「2G4-NAN3 の AGR60 は9枚」、26-14 N2G-11: g の補剛材と C(小梁の取り付き)の補剛材が並ぶ)
        // 旗の無い板が断面を引き継いだ場所は、その板そのもの(GPL でない同じ板厚の PL)だけを足す
        // (2026-11-27 ユーザー確認、26-14 N2G-15: 旗の無い補剛材5か所が C断面(間柱 ESP3・小梁の取り付き)を引き継ぎ、ガセット AG13・AG31 まで6倍になっていた。AGAR8 は数える)
        var onlyP = p.inherited ? function (pl) { return /^PL-/.test(pl.size) && p.ts.some(function (t) { return Math.abs(thickOf(pl.size) - t) <= 1.6; }); } : null;
        // 別々の断面の旗がどれも300以上離れて同じ板に当たるとき(立面図で板が1か所しか読めない、別々の場所の断面)も、それぞれ別に足す
        // (2026-12-14 ユーザー指摘「AGAR74 は3枚(E断面が漏れてる)」、26-14 N3G-23: ブレースの取り付きの C・D・E の旗(約400おき)が同じ板に当たり、
        // C と E の <AGAR74> を1枚にまとめていた)
        var fxOf = function (L) { return flagHits.filter(function (h) { return h.hit === p && h.L1 === L; }).map(function (h) { return h.fx; }); };
        var apart = p.secs.length >= 2 && p.secs.every(function (L, i) { var a = fxOf(L); return a.length && p.secs.every(function (L2, j) { return j === i || fxOf(L2).every(function (x) { return a.every(function (y) { return Math.abs(x - y) >= 300; }); }); }); });
        if (((p.x1 || p.x) - p.x >= 50 || apart) && p.secs.length >= 2) p.secs.forEach(function (L) { addSecPlatesOnce([L], 1, false, onlyP); });
        else addSecPlatesOnce(p.secs, 1, false, onlyP);
        p.secs.forEach(function (L) {
          var xs = flagHits.filter(function (h) { return h.hit === p && h.L1 === L; }).map(function (h) { return h.fx; }).sort(function (a, b) { return a - b; });
          var c = xs.length ? 1 : 0; for (var i = 1; i < xs.length; i++) if (xs[i] - xs[i - 1] >= 50) c++;
          if (c >= 2) addSecPlatesOnce([L], 1);
        });
      });
      // ALC下地 の断面の旗が1つだけでも、平面図に同じ形の下地の金物が補剛材ごとに描かれていれば、その数を場所の数にする
      // (2026-11-27 ユーザー指摘「b断面は合計11か所」、26-14 N2G-15: 旗 b は1つ、平面図の T の形の下地は補剛材11か所。N2G-17 は4か所)
      // 形 = 基準の縦線の位置から左右80以内の、平面図(旗より上)の短い横線(長さ120以下)を、基準からの相対の座標で並べたもの
      function alcPlanOf(L1) {
        if (secInfo[L1].title.sub !== 'ALC下地') return null;
        var f0 = flagsBySec[L1]; if (!f0 || f0.explicit || f0.matched.length + f0.unmatched !== 1) return null;
        // ほかの ALC下地 の断面にも旗があれば(N2G-11: b・c・d… が補剛材ごとに旗で示されている)数え直さない
        if (Object.keys(flagsBySec).some(function (L2) { return L2 !== L1 && secInfo[L2] && secInfo[L2].title.sub === 'ALC下地'; })) return null;
        var lf = looseFlags.filter(function (q) { return q.L1 === L1; })[0]; if (!lf) return null;
        var ft = T.filter(function (t) { return t.text === L1 && inView(v, t); }).sort(function (a, b) { return Math.abs(flagLineX(a) - lf.fx) - Math.abs(flagLineX(b) - lf.fx); })[0]; if (!ft) return null;
        var hit = (flagHits.filter(function (h) { return h.L1 === L1; })[0] || {}).hit;
        var planSig = function (x) {
          var o = {};
          L.forEach(function (l) { if (Math.abs(l[1] - l[3]) < 0.5 && Math.abs(l[0] - l[2]) <= 120 && Math.min(l[0], l[2]) >= x - 80 && Math.max(l[0], l[2]) <= x + 80 && l[1] > ft.y + 200 && l[1] < ft.y + 6000 && inView(v, { x: x, y: l[1] }))
            o[[Math.round((Math.min(l[0], l[2]) - x) * 2) / 2, Math.round((Math.max(l[0], l[2]) - x) * 2) / 2, Math.round(l[1])].join(',')] = 1; });
          return o;
        };
        // 平面図の縦線の位置(旗より上)
        var pxs = []; vlines.forEach(function (l) { if (l.y0 > ft.y + 200 && l.y0 < ft.y + 6000 && inView(v, { x: l.x, y: l.y0 })) { var r = Math.round(l.x * 2) / 2; if (pxs.indexOf(r) < 0) pxs.push(r); } });
        var sigs = {}; pxs.forEach(function (x) { sigs[x] = planSig(x); });
        var countOf = function (b0) { var k0 = Object.keys(sigs[b0]); if (k0.length < 4) return 0; return pxs.filter(function (x) { return k0.every(function (k) { return sigs[x][k]; }); }).length; };
        // 基準: 旗の当たった板。当たっていなければ(N2G-17)旗の縦線から200以内の縦線のうち、同じ形が一番多く並ぶもの
        var cand = hit ? [Math.round(hit.x * 2) / 2] : pxs.filter(function (x) { return Math.abs(x - lf.fx) <= 200; });
        var n = 0, best = null; cand.forEach(function (x) { if (sigs[x]) { var c = countOf(x); if (c > n) { n = c; best = x; } } });
        // 旗の当たった板がほかの断面の板と重なる場所(端部の補剛材)で、平面図に同じ形が並ばないときは、旗の縦線から200以内の縦線でも探す
        // (2026-12-14 ユーザー指摘「A断面の AGAR12 は6枚」、26-14 N3G-22: 旗 b が左端の補剛材〈A断面〉に当たり、ALC下地の金物8か所が A断面を引き継いで AGAR12 18)
        // 数が同じなら、立面図の板の位置(差1以内)と同じ縦線を基準にする(平面図の金物は板の位置から少しずれた線もある)
        // (2026-12-15 「旗の当たった板が2つ以上の断面のとき」の条件を外した。外すと4図面で働き、174図面の結果は変わらない)
        if (hit && n < 3) pxs.filter(function (x) { return Math.abs(x - lf.fx) <= 200; }).forEach(function (x) {
          if (!sigs[x]) return;
          var c = countOf(x), onP = positions.some(function (p) { return Math.abs(p.x - x) < 1; });
          if (c > n || (c === n && c >= 3 && onP && !positions.some(function (p) { return Math.abs(p.x - best) < 1; }))) { n = c; best = x; }
        });
        var xs = best === null ? [] : pxs.filter(function (x) { var k0 = Object.keys(sigs[best]); return k0.every(function (k) { return sigs[x][k]; }); });
        return { n: n, xs: xs, hit: hit };
      }
      Object.keys(secInfo).forEach(function (L1) {
        var a = alcPlanOf(L1); if (!a) return;
        var n = a.n, hit = a.hit;
        var have = hit ? positions.filter(function (q) { return q.secs.indexOf(L1) >= 0; }).length : 1;   // 旗の無い板が引き継いだ分も含めた、今の場所の数
        if (n >= 3 && n > have) addSecPlatesOnce([L1], n - have);
      });
      // 階段の GPL の取付位置の寸法(2026-11-30、26-14 NM2B-05): 図の中に「屋内階段GPL」(断面の副題 + GPL)と書いた寸法の列があれば、
      // 列の寸法の数 − 1 を場所の数にする(旗は1つだけ。N1: 292・960・126・412 → 3か所、N3: 122・880・126・1222・285 → 4か所)
      // 目隠しルーバー(2026-11-30、26-14 NM2B-09): 寸法の列の右端に副題と同じ「目隠しルーバー」(417・590・840・840・840・850・200 → 6か所、ユーザー確認)
      Object.keys(flagsBySec).forEach(function (L1) {
        var si = secInfo[L1], sub = si && si.title.sub; if (!sub || !/階段|ルーバー/.test(sub)) return;
        // 副題そのものが「屋内階段GPL」の図面も(2026-12-14 ユーザー指摘「抽出漏れがある」、26-14 NM3B-01: 副題「屋内階段GPL」。NM2B-05 は副題「屋内階段」)
        var lab = T.filter(function (t) { return (t.text === sub + 'GPL' || ((/ルーバー/.test(sub) || /GPL$/.test(sub)) && t.text === sub)) && inView(v, t); })[0]; if (!lab) return;
        var row = hlines.filter(function (h) { return h.y < lab.y && lab.y - h.y < 150 && h.x1 > lab.x - 1000 && h.x0 < lab.x + 1000; }).sort(function (a, b) { return b.y - a.y; })[0];
        if (!row) return;
        // 寸法の線は寸法ごとに分かれて描かれているので、同じ高さでつながる線の両端まで
        var rx0 = row.x0, rx1 = row.x1, grown = true;
        while (grown) { grown = false; hlines.forEach(function (h) { if (Math.abs(h.y - row.y) >= 0.5) return; if (h.x0 <= rx1 + 1 && h.x1 > rx1) { rx1 = h.x1; grown = true; } if (h.x1 >= rx0 - 1 && h.x0 < rx0) { rx0 = h.x0; grown = true; } }); }
        // 列の寸法の数字 = 文字の箱の中央が寸法線から高さの1.1倍未満で、線の範囲の中(2026-12-19 置き換え。前は記録の座標で60未満。回帰で 0.6〜1.6倍なら同じ答え)
        var ds = T.filter(function (t) { var m = tbMid(t); return /^[0-9]+(\.[0-9]+)?$/.test(t.text) && Math.abs(m.y - row.y) < 1.1 * tbH(t) && m.x > rx0 && m.x < rx1 && inView(v, t); });
        var n = ds.length - 1, f = flagsBySec[L1], have = f.matched.length + f.unmatched;
        // 同じ副題の断面が図の中に2つ以上あり(1つの列を分け合う)ときは、場所ごとに立面図の板の形(場所の縦の位置の、梁の上の短い横線〈板の印〉の並び)で分け、
        // 旗に一番近い場所と同じ形の場所の数をその断面の数にする
        // (2026-12-14 ユーザー指摘「a断面は2か所、残り5か所は b断面。立面図の切板形状を見れば左の2か所は小さなサイズの a断面とわかる」、26-14 NM3B-08 N1:
        //  目隠しルーバー 7か所に a・b の旗が1つずつ。167・417 は印2本、1007〜 は印4本 → a 2・b 5。今までは a・b とも7か所)
        var grp = Object.keys(flagsBySec).filter(function (L2) { return secInfo[L2] && secInfo[L2].title.sub === sub; });
        if (grp.length >= 2) {
          var bx = []; hlines.forEach(function (h) { if (Math.abs(h.y - row.y) >= 0.5 || h.x1 < rx0 - 1 || h.x0 > rx1 + 1) return; [h.x0, h.x1].forEach(function (x) { if (x > rx0 + 1 && x < rx1 - 1 && !bx.some(function (q) { return Math.abs(q - x) < 1; })) bx.push(x); }); });
          // 場所 = 列の寸法の区切りのうち、そこから縦の線(寸法の補助線)が出ているもの(列の右端の「200」の先〈梁の端〉は除く)
          bx = bx.filter(function (x) { return L.some(function (l) { return Math.abs(l[0] - l[2]) < 0.5 && Math.abs(l[0] - x) < 0.5 && (Math.abs(l[1] - row.y) < 0.5 || Math.abs(l[3] - row.y) < 0.5) && Math.abs(l[1] - l[3]) > 100; }); });
          bx.sort(function (a, b) { return a - b; });
          if (bx.length !== n) return;
          var sigOf = function (x) {
            var ys = []; L.forEach(function (l) { if (Math.abs(l[1] - l[3]) < 0.5 && Math.abs(l[0] - l[2]) <= 60 && Math.abs((l[0] + l[2]) / 2 - x) < 5 && l[1] < row.y && row.y - l[1] < 1500) ys.push(Math.round(l[1])); });
            return ys.sort(function (a, b) { return a - b; }).join(',');
          };
          var sigs = bx.map(sigOf);
          if (sigs.some(function (g) { return !g; })) return;
          var sigBy = {};
          grp.forEach(function (L2) {
            var ft = T.filter(function (t) { return t.text === L2 && inView(v, t) && flagLineX(t) !== null; })[0]; if (!ft) return;
            var fx = flagLineX(ft), bi = 0; bx.forEach(function (x, i) { if (Math.abs(x - fx) < Math.abs(bx[bi] - fx)) bi = i; });
            sigBy[L2] = sigs[bi];
          });
          var used = grp.map(function (L2) { return sigBy[L2]; });
          // 断面ごとに形が別で、すべての場所がどれかの断面の形のときだけ
          if (used.some(function (g) { return !g; }) || used.some(function (g, i) { return used.indexOf(g) !== i; }) || sigs.some(function (g) { return used.indexOf(g) < 0; })) return;
          n = sigs.filter(function (g) { return g === sigBy[L1]; }).length;
        }
        if (n > have) addSecPlatesOnce([L1], n - have);
      });
      var secCount = {};   // 断面ごとの場所の数(入れ子の断面の数に使う)
      // 断面ごとの場所の数で、入れ子の断面には親の場所の数を足したもの(入れ子の中の入れ子も。H断面は B断面の中)。
      // (2026-12-15 まとめ直し。同じ計算を5か所に書いていたのを1つにした)
      function sectionTotals() {
        var tot = {};
        var prop = function (L1, cnt, d) { if (d > 5 || !secInfo[L1]) return; secInfo[L1].nested.forEach(function (N) { tot[N] = (tot[N] || 0) + cnt; prop(N, cnt, d + 1); }); };
        Object.keys(secCount).forEach(function (L1) { if (secCount[L1]) { tot[L1] = (tot[L1] || 0) + secCount[L1]; prop(L1, secCount[L1], 0); } });
        return tot;
      }
      // 旗の無い同じ金物(2026-12-16 ユーザー指示「AC2 は5か所。旗は省略する場合があるので平面と立面で判断して」、桜島 3B-02:
      // 平面図に ACW下地の✕の箱 280x434 が 1390 おきに6つ。旗は C〈566.2〉と AC2〈7516.2〉だけ):
      // 旗の線が平面図の✕の箱(対角線2本の長方形)の横の範囲に入る断面は、同じ大きさで、どの旗も掛からない✕の箱の数だけ場所を足す
      (function () {
        var findBoxes = function (inV) {
        var diag = L.filter(function (l) { return Math.abs(l[0] - l[2]) > 20 && Math.abs(l[1] - l[3]) > 20 && (!inV || inView(v, { x: (l[0] + l[2]) / 2, y: (l[1] + l[3]) / 2 })); });
        var boxes = [];
        diag.forEach(function (a) {
          var x0 = Math.min(a[0], a[2]), x1 = Math.max(a[0], a[2]), y0 = Math.min(a[1], a[3]), y1 = Math.max(a[1], a[3]);
          if (x1 - x0 < 100 || y1 - y0 < 100) return;
          var other = diag.some(function (b) { return b !== a && Math.abs(Math.min(b[0], b[2]) - x0) < TOLF && Math.abs(Math.max(b[0], b[2]) - x1) < TOLF && Math.abs(Math.min(b[1], b[3]) - y0) < TOLF && Math.abs(Math.max(b[1], b[3]) - y1) < TOLF && (b[0] - b[2]) * (b[1] - b[3]) * (a[0] - a[2]) * (a[1] - a[3]) < 0; });
          if (!other || boxes.some(function (q) { return Math.abs(q.x0 - x0) < TOLF && Math.abs(q.y0 - y0) < TOLF; })) return;
          boxes.push({ x0: x0, x1: x1, y0: y0, y1: y1, w: x1 - x0, h: y1 - y0 });
        });
        return boxes;
        };
        var boxes = findBoxes(true);
        // 継手で分けた隣の製品の図にしか旗が無い箱(2026-12-16、桜島 3B-06: 1本の梁を 3Sb692A-2A〈左〉・-2〈右〉に分けた図。✕の箱 280x491 が左に2つ・右に5つ、
        // 旗 AC1〈ACW下地〉は右の1つだけ): この図に、どの「下地」の旗も掛からない箱があり、この図に旗の無い「下地」の断面の旗が、隣の図の同じ大きさ・同じ高さの箱に
        // 掛かっていれば、その断面をこの図の箱の数だけ数える
        (function () {
          if (views.length < 2 || boxes.length < 1) return;
          var all = findBoxes(false);
          var flagXsAll = [];
          T.forEach(function (t) { if (RE_SECKEY.test(t.text) && secInfo[t.text] && /下地/.test((secInfo[t.text].title || {}).sub || '')) { var fx = flagLineX(t); if (fx !== null) flagXsAll.push({ L1: t.text, x: fx, t: t }); } });
          var covered = function (b) { return flagXsAll.some(function (f) { return f.x >= b.x0 - 50 && f.x <= b.x1 + 50 && Math.abs(f.t.y - (b.y0 + b.y1) / 2) < 5000; }); };
          var mineFree = boxes.filter(function (b) { return !covered(b); });
          if (!mineFree.length) return;
          var cands = {};
          flagXsAll.forEach(function (f) {
            if (inView(v, f.t) || flagsBySec[f.L1]) return;
            var fb = all.filter(function (b) { return f.x >= b.x0 - 50 && f.x <= b.x1 + 50; })[0]; if (!fb) return;
            var same = mineFree.filter(function (b) { return Math.abs(b.w - fb.w) < TOLF && Math.abs(b.h - fb.h) < TOLF && Math.abs(b.y0 - fb.y0) < TOLF; });
            if (same.length === mineFree.length) cands[f.L1] = same.length;
          });
          var ks = Object.keys(cands); if (ks.length !== 1) return;
          flagsBySec[ks[0]] = { matched: [], unmatched: cands[ks[0]], fromNext: true };
        })();
        if (boxes.length < 2) return;
        var flagXs = [];
        T.forEach(function (t) { if (inView(v, t) && RE_SECKEY.test(t.text) && secInfo[t.text]) { var fx = flagLineX(t); if (fx !== null) flagXs.push({ L1: t.text, x: fx }); } });
        var boxOf = function (x) { return boxes.filter(function (b) { return x >= b.x0 - 50 && x <= b.x1 + 50; })[0]; };
        var free = boxes.filter(function (b) { return !flagXs.some(function (f) { return f.x >= b.x0 - 50 && f.x <= b.x1 + 50; }); });
        var used = {};
        Object.keys(flagsBySec).forEach(function (L1) {
          if (!/下地/.test((secInfo[L1].title || {}).sub || '')) return;   // 今は ACW下地など「下地」の断面だけ(ほかの図面の値を変えないため)
          var own = flagXs.filter(function (f) { return f.L1 === L1; }).map(function (f) { return boxOf(f.x); }).filter(Boolean)[0];
          // 旗が1つだけの断面で、同じ高さに同じ大きさの箱が同じ間隔(±1)で並ぶときだけ(4G-01・4G-05 などの旗の多い図面は今までどおり)
          if (!own || flagsBySec[L1].matched.length + flagsBySec[L1].unmatched !== 1) return;
          var same = free.filter(function (b) { return !used[b.x0] && Math.abs(b.w - own.w) < TOLF && Math.abs(b.h - own.h) < TOLF && Math.abs(b.y0 - own.y0) < TOLF; });
          if (!same.length) return;
          var row = boxes.filter(function (b) { return Math.abs(b.w - own.w) < TOLF && Math.abs(b.h - own.h) < TOLF && Math.abs(b.y0 - own.y0) < TOLF; }).map(function (b) { return b.x0; }).sort(function (a, b) { return a - b; });
          if (row.length < 3 || row.slice(1).some(function (x, i) { return Math.abs(x - row[i] - (row[1] - row[0])) > TOLF; })) return;
          same.forEach(function (b) { used[b.x0] = 1; });
          flagsBySec[L1].unmatched += same.length;
        });
      })();
      Object.keys(flagsBySec).forEach(function (L1) {
        var f = flagsBySec[L1];
        // 立面図の同じ板の組の数で旗を増やした断面は、旗の無い板がその断面を引き継いだ分をもう数えているので引く
        // (2026-12-14、26-14 N3G-18 d断面〈ALC下地〉: 同じ板4か所 = 旗1 + 引き継ぎ3。旗を 1 → 4 にしたうえで引き継ぎ3を足し、7 になっていた)
        if (f.byGroup) f.unmatched = Math.max(0, f.unmatched - positions.filter(function (p) { return p.inherited && p.secs.indexOf(L1) >= 0; }).length);
        secCount[L1] = f.matched.length + f.unmatched;
        if (f.unmatched) addSecPlatesOnce([L1], f.unmatched);
      });
      // 設備ピースの断面は、図の中の設備ピースのレイヤの板(板厚の幅の縦長の長方形)の数で数える(2026-12-22 ユーザー回答「OBRKPY1 は場所の数で数える。
      // H の断面の印が無い 3Sb596-16 も梁の下の2か所を2枚」、桜島 3B-17 の 3Sb596-15: 旗 H は1つで、梁の下の設備ピースは4か所〈315・815・1315・2615〉。
      // 立面図の梁が見つからず〈フランジの線が小梁の取合いで切れる〉場所を数えていなかった)。平面図と立面図に同じ板が描かれるので、同じ高さの並びの多いほう
      (function () {
        var sLay = P.layers.indexOf('設備ピース') + 1; if (!sLay) return;
        Object.keys(secInfo).forEach(function (L1) {
          var si = secInfo[L1]; if (si.title.sub !== '設備ピース' || si.parentCopy) return;
          var ts = []; Object.keys(si.plates).forEach(function (m) { var t0 = thickOf(si.plates[m].size); if (t0 && ts.indexOf(t0) < 0) ts.push(t0); });
          if (!ts.length) return;
          var vs = vlines.filter(function (l) { return l.lay === sLay && l.y1 - l.y0 >= 60 && inView(v, { x: l.x, y: (l.y0 + l.y1) / 2 }) && !sectionOf({ x: l.x, y: (l.y0 + l.y1) / 2, text: '' }, titles); });
          var rows = {};
          vs.forEach(function (a) {
            if (!vs.some(function (b) { return b.x > a.x && ts.some(function (t0) { return Math.abs(b.x - a.x - t0) < 0.6; }) && Math.abs(b.y0 - a.y0) < 0.6 && Math.abs(b.y1 - a.y1) < 0.6; })) return;
            var k = Math.round(a.y0) + '_' + Math.round(a.y1); rows[k] = rows[k] || {}; rows[k][Math.round(a.x)] = 1;
          });
          var n = 0; Object.keys(rows).forEach(function (k) { n = Math.max(n, Object.keys(rows[k]).length); });
          var have = secCount[L1] || 0;
          if (n > have) { addSecPlatesOnce([L1], n - have); secCount[L1] = n; }
        });
      })();
      // 断面図の中の断面記号(例: C断面の中の E断面)
      // 入れ子の中の入れ子も数える(C断面の中のア、アの中のエ)。数 = 親の断面の数 × 中の記号の数(2026-11-19 ユーザー決定)
      function addNested(L1, cnt, depth) {
        if (depth > 5) return;
        // 自分の符号付きの板が1つも無い断面(継手の断面)の中の入れ子の旗で、入れ子の断面に符号付きの板があるもの(2026-11-27 ユーザー指摘、26-14 N2G-05:
        // B断面(小梁の継手。間仕切用捨てPL の C-100 だけ)の中の b の旗が塞ぎPL の b断面を指していて食い違う。本当は d の旗と思われる)は、備考に「図面の断面？？」
        // 入れ子の旗が3つ以上ある大きな詳細図の断面(2026-12-09、桜島 3G-17A の H断面: 柱と梁の取り合いの中に ウ・エ・エ・オ)は除く
        var parentNoPl = !Object.keys(secInfo[L1].plates).some(function (m) { return m; }) && secInfo[L1].nested.length < 3;
        // 親の断面に副題があれば継手の断面ではないので正しい旗(2026-12-11 ユーザー回答「コは正しい旗」、桜島 4G-01: ア断面(ACW下地)の中のコ断面(ACW下地)。
        // N2G-05 は親の副題が空。2026-12-15 「親と入れ子の副題が同じ」から「親に副題がある」にまとめた)
        var subP = secInfo[L1].title.sub || '';
        secInfo[L1].nested.forEach(function (N) { addSecPlatesOnce([N], cnt, parentNoPl && !subP && Object.keys(secInfo[N].plates).some(function (m) { return m; })); addNested(N, cnt, depth + 1); });
      }
      // (2026-12-10 の「深い入れ子の断面の板が浅い入れ子の断面と同じなら数えない」は取りやめ。同日ユーザー指摘「CSb396 に溶接付けされる Sb396 にも
      //  OGAR14 が2枚入る。合計12枚」、桜島 3G-06: G断面の中の N断面(CSb396 の PL-9 OGAR14 2枚)と、R断面の中の S断面(Sb396 の PL-9 OGAR14 2枚)は別の梁の板)
      Object.keys(secInfo).forEach(function (L1) { if (secCount[L1]) addNested(L1, secCount[L1], 0); });
      // ササラ受け(2026-12-02 ユーザー確認、26-16 EB3-3B-13): 旗は1つだけで、平面図にササラの取り付きの GPL(断面の GPL の板厚だけ離れた平行な縦線2本)が
      // 4か所描かれている。その断面の板 = 平面図の場所の数 × 断面図の枚数(B・C断面 GPL 1・リブ 2、D断面 GPL 1・リブ 1 → GPL 4・リブ 8 / 4)。
      // 今までは旗のない板が断面を引き継いだ分と平面図で数え直した分が重なり(リブ 10)、または平面図で数えられず1か所分(GPL 1)だった
      // 立面図の梁が短く(3000以下。26-16 EB32-3BB29-63 は 2804)elev が無いときは、梁成だけ離れた長さ2000以上の横線の組を梁の上端にする
      var sasaraTop = elev ? elev.top : (function () {
        if (!depth) return null;
        var hs = hlines.filter(function (h) { return inView(v, { x: (h.x0 + h.x1) / 2, y: h.y }) && h.x1 - h.x0 > 2000; });
        for (var i = 0; i < hs.length; i++) for (var j = 0; j < hs.length; j++) if (Math.abs(hs[i].y - hs[j].y - depth) < 1.5 && Math.min(hs[i].x1, hs[j].x1) - Math.max(hs[i].x0, hs[j].x0) > 2000) return hs[i].y;
        return null;
      })();
      if (sasaraTop !== null) Object.keys(flagsBySec).forEach(function (L1) {
        var si = secInfo[L1]; if (!si || !/ササラ受/.test(si.title.sub || '')) return;
        if (Object.keys(flagsBySec).some(function (L2) { return L2 !== L1 && secInfo[L2] && /ササラ受/.test(secInfo[L2].title.sub || ''); })) return;   // この図のササラ受けの断面が1種類のときだけ
        var gs = Object.keys(si.plates).filter(function (m) { return m && /^GPL-/.test(si.plates[m].size); }); if (gs.length !== 1) return;
        var tt = thickOf(si.plates[gs[0]].size);
        var pv = vlines.filter(function (l) { return l.y0 > sasaraTop + 300 && inView(v, { x: l.x, y: (l.y0 + l.y1) / 2 }); });
        var xs = [];
        pv.forEach(function (a) { pv.forEach(function (b) {
          if (Math.abs(b.x - a.x - tt) > 0.3 || Math.abs(a.y0 - b.y0) > 0.5 || Math.abs(a.y1 - b.y1) > 0.5) return;
          if (!xs.some(function (x) { return Math.abs(x - a.x) < 2; })) xs.push(a.x);
        }); });
        var lf = looseFlags.filter(function (q) { return q.L1 === L1; })[0];
        if (xs.length < 2 || !lf || !xs.some(function (x) { return Math.abs(x - lf.fx) <= 300; })) return;
        Object.keys(si.plates).forEach(function (m) { var p = si.plates[m], it = items[p.size + '|' + m]; if (it) it.n = xs.length * p.n; });
      });
      // 旗がどこにも無い断面(2026-11-24 ユーザー指示、EB3-RG-10: D断面の NG53・NGR28 は立面図に D の旗が無い=図面間違い)。
      // 製品が1つの図面だけ、断面図の板を1回ずつ入れて備考「図面NG」。中止の断面(板なし)・ほかの断面の中の断面は除く
      if (views.length === 1) {
        Object.keys(secInfo).forEach(function (L1) {
          var si = secInfo[L1];
          if (flagsBySec[L1] || !Object.keys(si.plates).length) return;
          if (Object.keys(secInfo).some(function (L2) { return secInfo[L2].nested.indexOf(L1) >= 0; })) return;
          // 斜めに描かれた旗(2026-12-09、桜島 3G-17: 平面図の斜めの外装ALC下地の M・N、斜めの小梁の L): 文字のそば(450以内)の、
          // 長さ126と145の辺が角を共有する三角。旗1つずつ数える(立面図の場所は決めない)。今まではお知らせも無く板が漏れていた
          var nObl = T.filter(function (u) { return u.text === L1 && isLeft(u) && flagLineX(u) === null && obliqueFlag(u); }).length;
          if (nObl) { addSecPlatesOnce([L1], nObl); return; }
          if (T.some(function (u) { return u.text === L1 && isLeft(u) && RE_SECKEY.test(u.text); })) return;   // 図の中に記号はある(旗の形でないだけ)
          // 立面図の外の別の小さな図の上に旗があれば、旗の数だけ(図面NG にしない)(2026-11-27 ユーザー指示、26-14 N2G-13: 小梁の取り付きの図の上の旗 L・M・a)
          var nOut = T.filter(function (u) { return u.text === L1 && !titles.some(function (x) { return x.letter === L1 && Math.abs(x.y - u.y) < 10 && Math.abs(x.x - u.x) < 10; }) && flagLineX(u) !== null; }).length;
          if (nOut) { addSecPlatesOnce([L1], nOut); return; }
          Object.keys(si.plates).forEach(function (m) { var pl = si.plates[m]; add(pl.size, m, pl.n, '図面NG(旗なし)'); });
        });
      }
      // 跳ね出しの山形鋼(2G-01 の DK2・DK3・DK4 の L-65x65x6。2026-11-19 ユーザー説明):
      // 旗は一部の山形鋼にしか無いので、平面図・立面図に描かれた山形鋼(長さ d の平行な3本 = 0・厚さ・脚 か 0・脚-厚さ・脚)をすべて数え、
      // 旗のある山形鋼から各断面の「長さ」と「背の向き」を覚えて、旗のない山形鋼を長さと向きが同じ断面に入れる
      var angleSecs = {}, doneShapeAngles = {};
      // 断面 L1 の山形鋼の表記から引出線(表記の下の横線)→ 指示線 → 指す線、とたどり、その線の長さ(小数第1位)を返す。main と同じ長さは除く
      function angleOthers(L1, main) {
        var segD = function (pt, l) {
          var dx = l[2] - l[0], dy = l[3] - l[1], nn = dx * dx + dy * dy, k = nn ? ((pt[0] - l[0]) * dx + (pt[1] - l[1]) * dy) / nn : 0;
          k = Math.max(0, Math.min(1, k)); return Math.hypot(pt[0] - l[0] - k * dx, pt[1] - l[1] - k * dy);
        };
        var lenOf = function (l) { return Math.hypot(l[2] - l[0], l[3] - l[1]); };
        var out = [];
        T.forEach(function (t) {
          if (!/^L-/.test(t.text) || !RE_SHAPE.test(t.text.replace(/X/g, 'x')) || (sectionOf(t, titles) || {}).letter !== L1) return;
          var lead = L.filter(function (l) { return Math.abs(l[1] - l[3]) < 0.5 && Math.abs(l[1] - t.y) < 3 && Math.min(l[0], l[2]) < t.x + 5 && Math.min(l[0], l[2]) > t.x - 60; })
            .sort(function (a, b) { return lenOf(b) - lenOf(a); })[0];
          if (!lead) return;
          [[lead[0], lead[1]], [lead[2], lead[3]]].forEach(function (e) {
            L.forEach(function (m) {
              if (m === lead) return;
              var o = Math.hypot(m[0] - e[0], m[1] - e[1]) < 3 ? [m[2], m[3]] : (Math.hypot(m[2] - e[0], m[3] - e[1]) < 3 ? [m[0], m[1]] : null);
              if (!o) return;
              var tg = L.filter(function (z) { return z !== m && lenOf(z) > 100 && lenOf(z) < 3000; }).sort(function (a, b) { return segD(o, a) - segD(o, b); })[0];
              if (!tg || segD(o, tg) > 5) return;
              var len2 = Math.round(lenOf(tg) * 10) / 10;
              if (Math.abs(len2 - main) > 1 && out.indexOf(len2) < 0) out.push(len2);
            });
          });
        });
        return out;
      }
      Object.keys(secInfo).forEach(function (L1) {
        var si = secInfo[L1];
        if (si.joint || !flagsBySec[L1]) return;
        var sh = si.shapes.map(function (x) { return /^L-([0-9.]+)x([0-9.]+)x([0-9.]+)$/.exec(x); }).filter(Boolean)[0];
        if (!sh || doneShapeAngles[L1]) return;
        angleSecs[L1] = { size: sh[0], leg: parseFloat(sh[1]), th: parseFloat(sh[3]), dims: si.dims };
      });
      if (Object.keys(angleSecs).length) {
        var pieces = [];   // {x, len, dir}
        var addPieces = function (ls, pos, s0, s1, mid) {
          ls.forEach(function (a) {
            Object.keys(angleSecs).forEach(function (L1) {
              var A = angleSecs[L1], d = s1(a) - s0(a);
              if (A.dims.indexOf(Math.round(d)) < 0 || Math.abs(d - Math.round(d)) > 0.6) return;
              var same = function (off) { return ls.some(function (b) { return Math.abs(pos(b) - pos(a) - off) < 1 && Math.abs(s0(b) - s0(a)) < 1 && Math.abs(s1(b) - s1(a)) < 1; }); };
              var dir = same(A.leg) ? (same(A.th) ? 'A' : (same(A.leg - A.th) ? 'B' : null)) : null;
              if (!dir) return;
              var c = mid(a);
              if (!pieces.some(function (q) { return Math.abs(q.c - c) < 50 && q.len === Math.round(d) && q.size === A.size; })) pieces.push({ c: c, len: Math.round(d), dir: dir, size: A.size });
            });
          });
        };
        addPieces(vlines.filter(function (l) { return inView(v, { x: l.x, y: (l.y0 + l.y1) / 2 }); }), function (l) { return l.x; }, function (l) { return l.y0; }, function (l) { return l.y1; }, function (l) { return l.x + 32; });
        // 旗のある山形鋼 → 断面の長さと向き
        var learned = {};
        T.forEach(function (t) {
          if (!inView(v, t) || !angleSecs[t.text]) return;
          var fx = flagLineX(t); if (fx === null) return;
          var near1 = pieces.slice().sort(function (a, b) { return Math.abs(a.c - fx) - Math.abs(b.c - fx); })[0];
          if (!near1 || Math.abs(near1.c - fx) > 400) return;
          // 旗のそばに同じくらい近い材が複数あるときは、図にたくさん並ぶ長さの材にする(2026-11-21 ユーザー指示「L-50x5x6 は長さ640で6本」、
          // WB3-3G-10: 旗「い」のそばに PL-6x100 の板(同じ線の並びで 100 の材に見える)が 640 の山形鋼より 6 近くにあった)
          var freq = function (q) { return pieces.filter(function (r) { return r.len === q.len && r.size === q.size && r.dir === q.dir; }).length; };
          var d0 = Math.abs(near1.c - fx);
          near1 = pieces.filter(function (q) { return Math.abs(q.c - fx) <= d0 + 50; }).sort(function (a, b) { return freq(b) - freq(a) || Math.abs(a.c - fx) - Math.abs(b.c - fx); })[0];
          near1.sec = t.text;
          learned[t.text] = learned[t.text] || { len: near1.len, dir: near1.dir };
        });
        pieces.forEach(function (q) {
          if (q.sec) return;
          var cand = Object.keys(learned).filter(function (L1) { return learned[L1].len === q.len && learned[L1].dir === q.dir; });
          if (cand.length === 1) q.sec = cand[0];
        });
        Object.keys(learned).forEach(function (L1) {
          var n = pieces.filter(function (q) { return q.sec === L1; }).length;
          if (!n) return;
          add(angleSecs[L1].size, learned[L1].len, n, secInfo[L1].title.sub || ''); doneShapeAngles[L1] = n;
          // 断面図の山形鋼の表記が指す材が跳ね出し材と別の長さなら、それも同じ本数ずつ(DK の 290.5。平面図では梁に隠れて数えにくい。2026-11-19 ユーザー説明)
          angleOthers(L1, learned[L1].len).forEach(function (len2) { add(angleSecs[L1].size, len2, n, secInfo[L1].title.sub || ''); });
        });
      }

      // 長さが「伏図による」の跳ね出しの山形鋼(断面図に長さの寸法が無い): 平面図・立面図に描かれた山形鋼(脚だけ離れた同じ長さの2本と、厚さだけ離れて端が同じ長い1本)を
      // 数え、長さは一番長い線(梁のウェブ面までの実長)。脚の幅で断面の山形鋼を決める
      // (2026-12-15 ユーザー回答「長さは実長で」、桜島 3B-01 DK2・DK3〈跳ね出しデッキ受け〉: 平面図の L-90x90x7 972・952、L-65x65x6 942・932・912×6。
      //  見える線 829.9 などは上フランジの縁まで。寸法の 980 などは梁の芯まで)
      Object.keys(secInfo).forEach(function (L1) {
        var si = secInfo[L1];
        if (si.joint || doneShapeAngles[L1]) return;
        // 断面図に長さの寸法(450 = 梁の芯まで)があっても、副題がデッキ受けなら平面図の実長で読む(2026-12-16、桜島 3B-02 DK1〈跳ね出しデッキ受け〉:
        // 平面図の L-50x50x6 443.5 が 1A に1本・-1 に16本。今までは立面図の横線 250・191・280 を拾っていた)
        var fuzu = T.some(function (t) { return /^伏図による$/.test(t.text) && (sectionOf(t, titles) || {}).letter === L1; });
        if (fuzu ? si.dims.some(function (d) { return d >= 100; }) : !/デッキ受/.test(si.title.sub || '')) return;
        // 断面に山形鋼が2種類あれば(2026-12-16、桜島 3B-06 DK1: デッキ受け L-100x75x7 と跳ね出しデッキ受け L-65x65x6)、平面図に跳ね出しの形が見つかるほう
        var shs = si.shapes.map(function (x) { return /^L-([0-9.]+)x([0-9.]+)x([0-9.]+)$/.exec(x); }).filter(Boolean);
        shs.forEach(function (sh) {
        if (doneShapeAngles[L1]) return;
        var leg = parseFloat(sh[1]), th = parseFloat(sh[3]), byLen = {};
        var vs = vlines.filter(function (l) { return inView(v, { x: l.x, y: (l.y0 + l.y1) / 2 }) && l.y1 - l.y0 > 200; });
        vs.forEach(function (a) {
          var b = vs.find(function (q) { return Math.abs(q.x - a.x - leg) < 0.6 && Math.abs(q.y0 - a.y0) < 1 && Math.abs(q.y1 - a.y1) < 1; });
          if (!b) return;
          var c = vs.find(function (q) { return (Math.abs(q.x - a.x - th) < 0.6 || Math.abs(q.x - a.x - leg + th) < 0.6) && q.y1 - q.y0 > a.y1 - a.y0 + 1 && (Math.abs(q.y0 - a.y0) < 1 || Math.abs(q.y1 - a.y1) < 1); });
          if (!c) return;
          var len = Math.round((c.y1 - c.y0) * 10) / 10;
          if (!fuzu && si.dims.length && !si.dims.some(function (d) { return Math.abs(d - len) <= 20; })) return;   // 断面図の寸法(梁の芯まで)と20以上違う線は別の材
          byLen[len] = (byLen[len] || 0) + 1;
        });
        // 備考: 断面に山形鋼が2種類あり、平面図に「跳ね出しデッキ受け L-65x65x6」のように名前つきで書かれていれば、その名前(2026-12-16、桜島 3B-06 DK1。
        //  副題は2行「デッキ受け」「跳ね出しデッキ受け」)
        var nt = si.title.sub || '';
        if (shs.length > 1) {
          var pl = T.filter(function (u) { return u.text === sh[0] && !sectionOf(u, titles); }).sort(function (a, b) { return (inView(v, b) ? 1 : 0) - (inView(v, a) ? 1 : 0); })[0];   // 継手で分けた図は、隣の図の書き込みも
          var nm = pl && T.filter(function (u) { return /受け$/.test(u.text) && Math.abs(u.y - pl.y) < 30 && pl.x - u.x > 0 && pl.x - u.x < 1500; }).sort(function (a, b) { return b.x - a.x; })[0];
          if (nm) nt = nm.text;
        }
        Object.keys(byLen).forEach(function (len) { add(sh[0], parseFloat(len), byLen[len], nt); });
        if (Object.keys(byLen).length) doneShapeAngles[L1] = 1;
        });
      });
      // ACW下地・デッキ受けの断面の溝形鋼(2026-12-16 ユーザー指示「3Sb692-1A の AC1断面にある [-180 も拾う」、桜島 3B-02): 平面図に上から見た形
      // (フランジ幅 B だけ離れた同じ範囲の2本と、ウェブ厚 tw だけ離れて端が同じ1本)を数え、長さは一番長い線(梁のウェブ面までの実長)
      // (2026-12-16 ユーザー指摘「デッキ受け [-200 が抽出されていない(3本に分かれているパターンも過去にある)。130 の長さは存在しない」、桜島 3B-05 DK1〈デッキ受け〉:
      //  副題がデッキ受けでも読む。梁に沿う材(平面図の横線)も読む。3本の線が同じ長さのものも。継手をまたぐ材(現場付け)は製品に入れない。
      //  そばに「L=2883x3p」(長さ × 本数 = 線の長さ)があれば、その長さで本数分(8648.6 → 2883×3))
      var doneChanACW = {};
      Object.keys(secInfo).forEach(function (L1) {
        var si = secInfo[L1];
        if (si.joint || !/ACW下地|デッキ受/.test(si.title.sub || '') || !flagsBySec[L1]) return;
        // 溝形鋼の表記は小梁の名前(Sb18C)と並ぶので secInfo の形鋼に入らない。断面の中の表記を直接見る
        var chans = T.filter(function (t) { return RE_CHAN.test(t.text) && (sectionOf(t, titles) || {}).letter === L1; }).map(function (t) { return t.text; });
        chans.forEach(function (shp) {
          var mc = /^\[-([0-9.]+)x([0-9.]+)x([0-9.]+)x([0-9.]+)$/.exec(shp); if (!mc || doneChanACW[shp]) return;
          var byLen = {}, seenM = {}, byRange = {};
          // 横の線・同じ長さの3本・L=…xNp はデッキ受けの断面だけ(ACW下地は今までどおり縦の線だけ。3G-01・03・06・08・14 の ACW下地は別の読み方)
          var deckSec = /デッキ受/.test(si.title.sub || '');
          var lps = T.filter(function (t) { return /^L=[0-9.]+x[0-9]+p$/.test(t.text) && inView(v, t); });
          // 縦の線(o=1)と横の線(o=0)。{ c: 線の位置, a0, a1: 範囲 }
          (deckSec ? [1, 0] : [1]).forEach(function (o) {
            // 小梁のレイヤ(BEAM_S)の線は除く(2026-12-22、桜島 3B-37: 平面図の小梁 H-248x124x5x8 のフランジとウェブの線〈64.5・59.5 離れ、長さ290〉を [-125x65x6x8 の 290 と読んでいた)
            var vs = L.filter(function (l) { return (o ? Math.abs(l[0] - l[2]) < 0.5 : Math.abs(l[1] - l[3]) < 0.5) && P.layers[l[4] - 1] !== 'BEAM_S' && inView(v, { x: (l[0] + l[2]) / 2, y: (l[1] + l[3]) / 2 }); })
              .map(function (l) { return o ? { c: l[0], a0: Math.min(l[1], l[3]), a1: Math.max(l[1], l[3]) } : { c: l[1], a0: Math.min(l[0], l[2]), a1: Math.max(l[0], l[2]) }; })
              .filter(function (g) { return g.a1 - g.a0 > 200; });
            // 上から見た向きは2通り: フランジ幅 B と ウェブ厚 tw(AC1 の [-180x75x7x10.5 775.5)、せい H と フランジ厚 tf(C・AC2 の [-250x90x9x13 677.5。
            // 2026-12-16 ユーザー指示「[-250x90x9x13 677.5 も拾って」)
            [[parseFloat(mc[2]), parseFloat(mc[3])], [parseFloat(mc[1]), parseFloat(mc[4])]].forEach(function (wt, wi) {
              var B = wt[0], tw = wt[1];
              vs.forEach(function (a) {
                if (!vs.some(function (q) { return Math.abs(q.c - a.c - B) < 0.6 && Math.abs(q.a0 - a.a0) < 1 && Math.abs(q.a1 - a.a1) < 1; })) return;
                // ウェブの線は、端が同じで長いもの(3B-02)か、範囲が同じもの(3B-05 の梁に沿う [-200)
                var c = vs.find(function (q) { return (Math.abs(q.c - a.c - tw) < 0.6 || Math.abs(q.c - a.c - B + tw) < 0.6) && ((q.a1 - q.a0 > a.a1 - a.a0 + 1 && (Math.abs(q.a0 - a.a0) < 1 || Math.abs(q.a1 - a.a1) < 1)) || (deckSec && Math.abs(q.a0 - a.a0) < 1 && Math.abs(q.a1 - a.a1) < 1)); });
                if (!c) return;
                var mk = Math.round(a.c) + ':' + Math.round(c.a0); if (seenM[mk]) return; seenM[mk] = 1;
                // 継手(製品の図の境目)をまたぐ材は現場付け(3B-05 の 630)
                var bnd = o === 0 ? [v.x0, v.x1] : [];
                if (bnd.some(function (x) { return isFinite(x) && x > c.a0 + 1 && x < c.a1 - 1; })) return;
                var len = Math.round((c.a1 - c.a0) * 10) / 10;
                var lp = lps.map(function (t) { var m = /^L=([0-9.]+)x([0-9]+)p$/.exec(t.text); return { t: t, l: parseFloat(m[1]), n: parseInt(m[2], 10) }; })
                  .filter(function (q) { var p0 = o ? q.t.y : q.t.x; return q.n >= 2 && Math.abs(q.l * q.n - len) <= 2 && p0 > c.a0 && p0 < c.a1; })[0];
                // 同じ材を平面図(B と tw)と立面図(H と tf)で2回描いたものは1本(3B-05 の [-200: 平面図 80・7.5、立面図 200・11 が同じ範囲)。
                // 範囲(向きと両端)ごとに、向きの2通りのうち多いほうの数
                var rk = o + ':' + Math.round(c.a0) + '_' + Math.round(c.a1), r = byRange[rk] = byRange[rk] || { n: [0, 0], lp: lp, len: len };
                r.n[wi]++;
              });
            });
          });
          Object.keys(byRange).forEach(function (rk) {
            var r = byRange[rk], n = Math.max(r.n[0], r.n[1]);
            if (r.lp) byLen[r.lp.l] = (byLen[r.lp.l] || 0) + r.lp.n * n; else byLen[r.len] = (byLen[r.len] || 0) + n;
          });
          Object.keys(byLen).forEach(function (len) { add(shp, parseFloat(len), byLen[len], si.title.sub); });
          if (Object.keys(byLen).length) doneChanACW[shp] = deckSec ? 'deck' : 1;
        });
      });

      layerDetails.forEach(function (dt) {
        var ls = L.filter(function (l) { return l[4] === dt.layer && inView(v, { x: (l[0] + l[2]) / 2, y: (l[1] + l[3]) / 2 }); });
        var hs = ls.filter(function (l) { return Math.abs(l[1] - l[3]) < 0.5; }).map(function (l) { return { p: l[1], a: Math.min(l[0], l[2]), b: Math.max(l[0], l[2]) }; });
        var vs = ls.filter(function (l) { return Math.abs(l[0] - l[2]) < 0.5; }).map(function (l) { return { p: l[0], a: Math.min(l[1], l[3]), b: Math.max(l[1], l[3]) }; });
        dt.labels.forEach(function (lb) {
          var th = thickOf(lb.size), n = 0;
          [hs, vs].forEach(function (g) {
            g.forEach(function (a) { if (g.some(function (b2) { return Math.abs(b2.p - a.p - th) < 0.6 && Math.abs(b2.a - a.a) < 0.6 && Math.abs(b2.b - a.b) < 0.6; })) n++; });
          });
          if (n) add(lb.size, lb.mark, n * lb.cnt, dt.title);
        });
      });
      if (saya) {
        // サヤ管のレイヤが無い図面(EA1-3B-03)は、図の中のすべての線で数える(外径だけ離れた・長さ L の平行な2本 = 1本の管。上フランジの上に立つ 60.5×220 の長方形)
        // 管の表記(P-60.5φx3.2)のそば(800以内)の管の絵は「サヤ管」の詳細図なので数えない(2026-12-22 ユーザー指摘「サヤ管は1本」、桜島 3B-31 の 3CSb582-4:
        // 一番右の製品の図の範囲が右へ開いていて、図の外の詳細図の管を2本目と数えていた)
        var pipeLabs = T.filter(function (t) { return /^P-[0-9.]+φx[0-9.]+$/.test(t.text); });
        var sl = L.filter(function (l) { var mx = (l[0] + l[2]) / 2, my = (l[1] + l[3]) / 2; return (!saya.layers.length || saya.layers.indexOf(l[4]) >= 0) && inView(v, { x: mx, y: my }) && Math.abs(Math.hypot(l[2] - l[0], l[3] - l[1]) - saya.len) < 0.6 &&
          !pipeLabs.some(function (t) { return Math.hypot(t.x - mx, t.y - my) < 800; }); });
        if (!saya.layers.length) {   // 同じ線が重ねて描かれていても1本に
          var seenL = {}; sl = sl.filter(function (l) { var k = [l[0], l[1], l[2], l[3]].map(function (x) { return x.toFixed(1); }).join(','); if (seenL[k]) return false; seenL[k] = 1; return true; });
        }
        var gs = [sl.filter(function (l) { return Math.abs(l[0] - l[2]) < 0.5; }).map(function (l) { return { p: l[0], a: Math.min(l[1], l[3]), b: Math.max(l[1], l[3]) }; }),
          sl.filter(function (l) { return Math.abs(l[1] - l[3]) < 0.5; }).map(function (l) { return { p: l[1], a: Math.min(l[0], l[2]), b: Math.max(l[0], l[2]) }; })];
        var nSaya = 0;
        gs.forEach(function (g) { g.forEach(function (a) { if (g.some(function (b2) { return Math.abs(b2.p - a.p - saya.od) < 0.6 && Math.abs(b2.a - a.a) < 0.6 && Math.abs(b2.b - a.b) < 0.6; })) nSaya++; }); });
        // 長さの違うサヤ管(2026-11-24 ユーザー指示、WA2-3G-06: L=220 の5本と同じ高さに 60.5×190 が1本): L の管と同じ所(下端か上端が同じ高さ)に立つ、
        // 外径だけ離れた長さの同じ平行な縦2本(長さ100〜400)も数える。長さが2種類以上あれば、それぞれの備考を「サヤ管長さ再確認」にする
        var others = {};
        if (nSaya) {
          var ends = gs[0].filter(function (a) { return gs[0].some(function (b2) { return Math.abs(b2.p - a.p - saya.od) < 0.6 && Math.abs(b2.a - a.a) < 0.6 && Math.abs(b2.b - a.b) < 0.6; }); });
          var vl = L.filter(function (l) { return (!saya.layers.length || saya.layers.indexOf(l[4]) >= 0) && Math.abs(l[0] - l[2]) < 0.5 && inView(v, { x: l[0], y: (l[1] + l[3]) / 2 }); })
            .map(function (l) { return { p: l[0], a: Math.min(l[1], l[3]), b: Math.max(l[1], l[3]) }; })
            .filter(function (a) { var n0 = a.b - a.a; return n0 >= 100 && n0 <= 400 && Math.abs(n0 - saya.len) >= 0.6; });
          var seenO = {};
          vl.forEach(function (a) {
            if (!ends.some(function (e) { return Math.abs(e.a - a.a) < 1 || Math.abs(e.b - a.b) < 1; })) return;
            if (!vl.some(function (b2) { return Math.abs(b2.p - a.p - saya.od) < 0.6 && Math.abs(b2.a - a.a) < 0.6 && Math.abs(b2.b - a.b) < 0.6; })) return;
            var k = a.p.toFixed(1) + ',' + a.a.toFixed(1); if (seenO[k]) return; seenO[k] = 1;
            var ln = Math.round((a.b - a.a) * 10) / 10;
            others[ln] = (others[ln] || 0) + 1;
          });
        }
        // 長さの書き込みが無い図面: 立面図の管の絵で長さを測る(2026-11-30、26-14 NM2B-02〜04。ユーザー指示)。
        // 管 = 長さの同じ平行な2本の線(長さ100〜400・傾き5%まで。図が少し傾いて描かれる)で、2本の間が外径か内径(外径 − 肉厚×2。NM2B は 54.1 = 60.5 − 3.2×2)。
        // 長さが2種類以上あれば、それぞれの備考を「サヤ管長さ再確認」にする
        if (saya.measure) {
          var sl2 = L.filter(function (l) { var n0 = Math.hypot(l[2] - l[0], l[3] - l[1]); return n0 >= 100 && n0 <= 400 && Math.abs(l[0] - l[2]) <= n0 * 0.05 && (!saya.layers.length || saya.layers.indexOf(l[4]) >= 0) && inView(v, { x: (l[0] + l[2]) / 2, y: (l[1] + l[3]) / 2 }); })
            .map(function (l) { var up = l[1] < l[3]; return { lo: up ? [l[0], l[1]] : [l[2], l[3]], hi: up ? [l[2], l[3]] : [l[0], l[1]], n: Math.hypot(l[2] - l[0], l[3] - l[1]) }; });
          var seen2 = {};
          sl2 = sl2.filter(function (a) { var k = a.lo.concat(a.hi).map(function (x) { return x.toFixed(1); }).join(','); if (seen2[k]) return false; seen2[k] = 1; return true; });
          var gaps2 = [saya.od]; if (saya.t) gaps2.push(Math.round((saya.od - 2 * saya.t) * 10) / 10);
          var byLen = {}, prs = [], detLen = null;
          // 詳細図の管の絵(縦2本。外径か内径の間)のそば(横300以内)に、絵と同じ長さの寸法の数字があれば、それをさや管の長さにする
          // (2026-12-15 ユーザー指摘「さや管長さが違う」、26-14 N3B-11: 立面図の管は 140 の長さで描かれ、詳細図に寸法 195 と「※サヤ管長さ注意」)
          if (saya.det) {
            var dv = L.filter(function (l) { var n0 = Math.abs(l[3] - l[1]), my0 = (l[1] + l[3]) / 2; return Math.abs(l[0] - l[2]) < 0.5 && n0 >= 100 && n0 <= 400 && l[0] >= saya.det.x0 && l[0] <= saya.det.x1 && my0 >= saya.det.y0 && my0 <= saya.det.y1; });
            dv.some(function (a) {
              var n0 = Math.abs(a[3] - a[1]), lo = Math.min(a[1], a[3]);
              if (!dv.some(function (b2) { return gaps2.some(function (g) { return Math.abs(b2[0] - a[0] - g) < 0.6; }) && Math.abs(Math.min(b2[1], b2[3]) - lo) < 3 && Math.abs(Math.abs(b2[3] - b2[1]) - n0) < 0.6; })) return false;
              var dl = Math.round(n0 * 10) / 10;
              if (!T.some(function (u) { return /^[0-9.]+$/.test(u.text) && Math.abs(parseFloat(u.text) - dl) < 0.6 && Math.abs(u.x - a[0]) < 300 && u.y >= lo - 100 && u.y <= lo + n0 + 100; })) return false;
              detLen = dl; return true;
            });
          }
          sl2.forEach(function (a) {
            var pb = sl2.filter(function (b2) { var dx = b2.lo[0] - a.lo[0]; return Math.abs(b2.n - a.n) < 0.6 && Math.abs(b2.lo[1] - a.lo[1]) < 3 && Math.abs((b2.hi[0] - a.hi[0]) - dx) < 0.6 && gaps2.some(function (g) { return Math.abs(dx - g) < 0.6; }); })[0];
            if (!pb) return;
            var dt = saya.det, my = (a.lo[1] + a.hi[1]) / 2;
            if (dt && a.lo[0] >= dt.x0 && a.lo[0] <= dt.x1 && my >= dt.y0 && my <= dt.y1) return;   // 詳細図の管の絵は数えない
            var ln = Math.round(a.n * 10) / 10;
            if (T.some(function (u) { return u.text === 'L=' + ln && T.some(function (w) { return (RE_SHAPE.test(w.text) || RE_CHAN.test(w.text)) && dist(w, u) < 600; }); })) return;   // 形鋼の「L=354」(上と同じ。26-14 N2B-16 N2)
            prs.push({ x0: a.lo[0], x1: pb.lo[0], y: a.lo[1], n: a.n, ln: ln });
          });
          // 外径の2本の内側に内径の2本も描かれた管(4本の線)は1本(2026-12-15、凡例の「TS140」がかっこ無しだと長さを絵で測り、6本を12本と数えていた)
          prs.forEach(function (q) {
            if (prs.some(function (o) { return o !== q && o.x1 - o.x0 > q.x1 - q.x0 + 1 && o.x0 < q.x0 && o.x1 > q.x1 && Math.abs(o.y - q.y) < 3 && Math.abs(o.n - q.n) < 0.6; })) return;
            byLen[q.ln] = (byLen[q.ln] || 0) + 1;
          });
          if (detLen) { var nAll = 0; Object.keys(byLen).forEach(function (k) { nAll += byLen[k]; }); byLen = {}; if (nAll) byLen[detLen] = nAll; }
          var lens2 = Object.keys(byLen), note2 = lens2.length > 1 ? 'サヤ管・要確認(長さ)' : 'サヤ管';
          lens2.forEach(function (ln) { add(saya.size, parseFloat(ln), byLen[ln], note2); sayaCounted = true; });
          nSaya = 0; others = {};
        }
        // 立面図に描かれていない管(2026-12-10 ユーザー指摘「-17図のさや管は5つ(H断面分が漏れているのでは？)」、桜島 3G-17 + 3G-17A):
        // 断面図の中に「サヤ管」の書き込みがあり、その断面の旗がこの図にあれば、断面図の中にサヤ管のレイヤ以外の線で描かれた管
        // (外径だけ離れた長さ L の縦2本)を、旗の数だけ足す。サヤ管のレイヤの管(A断面の2本)は立面図の管と同じものなので足さない
        if (nSaya && saya.layers.length) {
          // 断面図が大きく、見出しから2800より上に描かれることがある(H断面は約3450上)。近くに断面が無いときだけ上へ5000・横1900まで
          var secAt = function (o) {
            var s0 = sectionOf(o, titles); if (s0) return s0;
            var best = null, bs = Infinity, cx = textMidX(o);
            titles.forEach(function (s) { var dy = o.y - s.y, dx = Math.abs(cx - (s.x + s.sx) / 2); if (dy <= 0 || dy > 5000 || dx > 1900) return; var sc = dy + 2 * dx; if (sc < bs) { bs = sc; best = s; } });
            return best;
          };
          titles.forEach(function (s) {
            if (!T.some(function (t) { return t.text === 'サヤ管' && secAt(t) === s; })) return;
            var nFlag = T.filter(function (f) { return f.text === s.letter && Math.hypot(f.x - s.x, f.y - s.y) > 50 && inView(v, f) && !sectionOf(f, titles); }).length;
            if (!nFlag) return;
            var vv = L.filter(function (l) { return saya.layers.indexOf(l[4]) < 0 && Math.abs(l[0] - l[2]) < 0.5 && Math.abs(Math.abs(l[3] - l[1]) - saya.len) < 0.6 && secAt({ x: l[0], y: (l[1] + l[3]) / 2 }) === s; })
              .map(function (l) { return { p: l[0], a: Math.min(l[1], l[3]) }; });
            var seenS = {}, nIn = 0;
            vv.forEach(function (a) {
              if (!vv.some(function (b2) { return Math.abs(b2.p - a.p - saya.od) < 0.6 && Math.abs(b2.a - a.a) < 0.6; })) return;
              var k = a.p.toFixed(1) + ',' + a.a.toFixed(1); if (seenS[k]) return; seenS[k] = 1; nIn++;
            });
            nSaya += nIn * nFlag;
            // サヤ管のレイヤで断面図に描かれた管でも、旗の位置(左右200以内)に立面図の管が無ければ、立面図の管とは別の管として足す
            // (2026-12-11 ユーザー回答「さや管は合計5本」、桜島 4G-17: CSb582 の仕口の F断面〈旗は立面図の管から375離れる〉のデッキ受けの管)
            var fls = T.filter(function (f) { return f.text === s.letter && Math.hypot(f.x - s.x, f.y - s.y) > 50 && inView(v, f) && !sectionOf(f, titles); });
            var elevX = L.filter(function (l) { return saya.layers.indexOf(l[4]) >= 0 && Math.abs(l[0] - l[2]) < 0.5 && Math.abs(Math.abs(l[3] - l[1]) - saya.len) < 0.6 && inView(v, { x: l[0], y: (l[1] + l[3]) / 2 }) && !sectionOf({ x: l[0], y: (l[1] + l[3]) / 2, text: '' }, titles); }).map(function (l) { return l[0]; });
            var nFree = fls.filter(function (f) { var fx = flagLineX(f); if (fx === null) fx = f.x; return !elevX.some(function (x) { return Math.abs(x - fx) <= 200; }); }).length;
            if (!nFree || !elevX.length) return;
            // 断面図の中の「サヤ管 / 〈TS140〉」の書き込みのある断面だけ(SK1・SK2 などの断面の名前の「サヤ管」は除く)
            if (!T.some(function (t) { return t.text === 'サヤ管' && secAt(t) === s && T.some(function (u) { return /^[<〈＜]TS[0-9.]+[>〉＞]$/.test(u.text) && Math.abs(u.x - t.x) < 300 && t.y - u.y > 0 && t.y - u.y < 300; }); })) return;
            var vs = L.filter(function (l) { return saya.layers.indexOf(l[4]) >= 0 && Math.abs(l[0] - l[2]) < 0.5 && Math.abs(Math.abs(l[3] - l[1]) - saya.len) < 0.6 && secAt({ x: l[0], y: (l[1] + l[3]) / 2 }) === s; })
              .map(function (l) { return { p: l[0], a: Math.min(l[1], l[3]) }; });
            var seenF = {}, nS = 0;
            vs.forEach(function (a) {
              if (!vs.some(function (b2) { return Math.abs(b2.p - a.p - saya.od) < 0.6 && Math.abs(b2.a - a.a) < 0.6; })) return;
              var k = a.p.toFixed(1) + ',' + a.a.toFixed(1); if (seenF[k]) return; seenF[k] = 1; nS++;
            });
            nSaya += nS * nFree;
          });
        }
        // 「サヤ管 L=140」の書き込みが断面図の中にあり、管も立面図に無く断面図の中にだけ描かれているとき(2026-12-14 ユーザー指摘「さや管が漏れてる」、
        // 26-14 N3G-21: B断面の「(梁芯取付) サヤ管 L=140 ── 325・275・415・585」と管2本): 断面図の中の管(外径だけ離れた長さ L の縦2本)の数 × その断面の旗の数
        if (!nSaya && !saya.layers.length) {
          // 断面図が大きく見出しから2800より上に描かれることがある(N3G-21 の B断面は約3000上)。近くに断面が無いときだけ上へ5000・横1900まで(上の secAt と同じ)
          var secAt2 = function (o) {
            var s0 = sectionOf(o, titles); if (s0) return s0;
            var best = null, bs = Infinity, cx = textMidX(o);
            titles.forEach(function (s) { var dy = o.y - s.y, dx = Math.abs(cx - (s.x + s.sx) / 2); if (dy <= 0 || dy > 5000 || dx > 1900) return; var sc = dy + 2 * dx; if (sc < bs) { bs = sc; best = s; } });
            return best;
          };
          var labS = T.filter(function (t) { return /^(サヤ管|さや管|サヤ菅)\s*L=([0-9.]+)$/.test(t.text) && parseFloat(/L=([0-9.]+)$/.exec(t.text)[1]) === saya.len; })
            .map(function (t) { return secAt2(t); }).filter(Boolean)[0];
          if (labS) {
            var nF = T.filter(function (f) { return f.text === labS.letter && Math.hypot(f.x - labS.x, f.y - labS.y) > 50 && inView(v, f) && !sectionOf(f, titles) && flagLineX(f) !== null; }).length;
            var pv = L.filter(function (l) { return Math.abs(l[0] - l[2]) < 0.5 && Math.abs(Math.abs(l[3] - l[1]) - saya.len) < 0.6 && secAt2({ x: l[0], y: (l[1] + l[3]) / 2 }) === labS; })
              .map(function (l) { return { p: l[0], a: Math.min(l[1], l[3]) }; });
            var seenP = {}, nP = 0;
            pv.forEach(function (a) {
              if (!pv.some(function (b2) { return Math.abs(b2.p - a.p - saya.od) < 0.6 && Math.abs(b2.a - a.a) < 0.6; })) return;
              var k = a.p.toFixed(1) + ',' + a.a.toFixed(1); if (seenP[k]) return; seenP[k] = 1; nP++;
            });
            nSaya = nP * nF;
          }
        }
        var multi = Object.keys(others).length > 0, sNote = multi ? 'サヤ管・要確認(長さ)' : 'サヤ管';
        if (nSaya) { add(saya.size, saya.len, nSaya, sNote); sayaCounted = true; }
        Object.keys(others).forEach(function (ln) { add(saya.size, parseFloat(ln), others[ln], sNote); });
        // 凡例の長さが2種類以上(「サヤ管 <TS140>」と「サヤ管 <TS30>」)の図面は、ほかの凡例の長さの管(サヤ管のレイヤの、外径だけ離れた長さの同じ縦2本)も数える
        // (2026-12-17、桜島 3B-10: 上フランジの上の 140 が4本と、下フランジの下の 30 が4本。30 を拾っていなかった)
        //  (長さを絵で測る図面〈凡例が2種類なので長さが1つに決まらない〉は、測れる 100〜400 の管だけ数えている)
        if ((nSaya || sayaCounted) && saya.layers.length) {
          var tsLens = [];
          T.forEach(function (w) { if (!/^[<〈＜]TS[0-9.]+[>〉＞]$/.test(w.text)) return; var x = parseFloat(w.text.slice(3)); if (x !== saya.len && !others[x] && !items[saya.size + '|' + x] && tsLens.indexOf(x) < 0) tsLens.push(x); });
          tsLens.forEach(function (ln) {
            var vt = L.filter(function (l) { return saya.layers.indexOf(l[4]) >= 0 && Math.abs(l[0] - l[2]) < 0.5 && Math.abs(Math.abs(l[3] - l[1]) - ln) < 0.6 && inView(v, { x: l[0], y: (l[1] + l[3]) / 2 }); })
              .map(function (l) { return { p: l[0], a: Math.min(l[1], l[3]) }; });
            var seenT = {}, nT = 0;
            vt.forEach(function (a) {
              if (!vt.some(function (b2) { return Math.abs(b2.p - a.p - saya.od) < 0.6 && Math.abs(b2.a - a.a) < 0.6; })) return;
              var k = a.p.toFixed(1) + ',' + a.a.toFixed(1); if (seenT[k]) return; seenT[k] = 1; nT++;
            });
            if (nT) add(saya.size, ln, nT, sNote);
          });
        }
      }
      // 平面図の細長い✕の箱(板)のすぐ下・上の GEN の符号(2026-12-18 ユーザーの Excel「PL-9 OBBY119A 1・OBBY119B 1」、桜島 3B-14 の 3Sb596-6:
      // 梁に沿うデッキ受けの板が平面図で 5870x145 の✕の箱に描かれ、その下に符号が2つ。旗・引出線・板の表記の組が無く、どこにも出ていなかった):
      //  - 箱 = 同じレイヤの、向きが逆の対角線2本(横に長い。横の範囲が8割以上重なり、上下の端が同じ)。符号の横位置が箱の中で、箱の下か上に300以内
      //    (対角線は縦横比3倍以上・幅450超。2026-12-22 に 3.5倍・500 から。桜島 3B-23 の箱 481x145)
      //  - サイズ = 箱と同じレイヤの「PL-板厚」の表記で、図の中で箱に一番近いもの。1つの符号 = 1枚。今の読み方でどこにも出ていない符号だけ
      //  - 備考 = 箱がデッキ受けのレイヤならデッキ受け(ユーザー回答「OBBY で合っている。デッキ受けと判断できれば備考にも書いて」)
      (function () {
        var gen = P.layers.indexOf('GEN') + 1; if (!gen) return;
        var used = {}; Object.keys(items).forEach(function (k) { used[items[k].name] = 1; });
        var dg = L.filter(function (l) { var dx = Math.abs(l[0] - l[2]), dy = Math.abs(l[1] - l[3]); return l[4] !== gen && dy > 1 && dx > 3 * dy && dx > 450 && inView(v, { x: (l[0] + l[2]) / 2, y: (l[1] + l[3]) / 2 }); });
        var boxes = [];
        dg.forEach(function (a, i) {
          var sa = (a[2] - a[0]) * (a[3] - a[1]) > 0, ax0 = Math.min(a[0], a[2]), ax1 = Math.max(a[0], a[2]), ay0 = Math.min(a[1], a[3]), ay1 = Math.max(a[1], a[3]);
          dg.slice(i + 1).forEach(function (b) {
            if (b[4] !== a[4] || ((b[2] - b[0]) * (b[3] - b[1]) > 0) === sa) return;
            var bx0 = Math.min(b[0], b[2]), bx1 = Math.max(b[0], b[2]);
            if (Math.abs(Math.min(b[1], b[3]) - ay0) > 1 || Math.abs(Math.max(b[1], b[3]) - ay1) > 1) return;
            var ov = Math.min(ax1, bx1) - Math.max(ax0, bx0);
            if (ov < 0.75 * Math.max(ax1 - ax0, bx1 - bx0)) return;
            boxes.push({ x0: Math.min(ax0, bx0), x1: Math.max(ax1, bx1), y0: ay0, y1: ay1, lay: a[4] });
          });
        });
        if (!boxes.length) return;
        var nearBox = function (b, m) { return m.x > b.x0 && m.x < b.x1 && ((m.y < b.y0 && b.y0 - m.y < 300) || (m.y > b.y1 && m.y - b.y1 < 300)); };
        var gapY = function (b, m) { return m.y < b.y0 ? b.y0 - m.y : m.y - b.y1; };
        T.forEach(function (m) {
          if (m.lay !== gen || !(RE_MARK.test(m.text) || /^[A-Z]{2,6}[0-9]+[AB]K$/.test(m.text)) || used[m.text] || !inView(v, m)) return;
          var twin = T.filter(function (u) { return u !== m && u.text === m.text; });
          // 横に並ぶ別々のデッキ受けの箱に同じ符号が1つずつ(5B-19 の 5Sb496A-4: 左の箱と右の箱に OBBY187。右は OBBY188A の書き間違いの疑い)も、1つずつ
          if (twin.length && !twin.every(function (u) { return boxes.some(function (b) { return nearBox(b, u) && (nearBox(b, m) || boxes.some(function (c) { return c !== b && nearBox(c, m) && c.lay === b.lay && Math.abs(c.y0 - b.y0) < 1 && Math.abs(c.y1 - b.y1) < 1; })); }); })) return;   // 同じ箱のそばに同じ符号が2つ(4B-23 の OBBY193A = 3枚に分けた板の両端)は2枚
          if (elevLabels.some(function (lb) { return lb.mark === m.text; })) return;
          // 箱が上下に重なる図は、一番近い箱(4B-19: 上の段がデッキ受けの板、下の段が LGS下地の板)
          var bx = boxes.filter(function (b) { return nearBox(b, m); }).sort(function (p, q) { return gapY(p, m) - gapY(q, m); })[0];
          // 箱の横(符号の縦の中央が箱の高さの範囲・箱の端から600以内)の符号も(2026-12-22、桜島 3B-23 の 3Sb596A-15: 梁の右端のデッキ受けの箱 481x145 の右に OBBY145)
          if (!bx) { var my = m.tb ? tbMid(m).y : m.y; bx = boxes.find(function (b) { return my > b.y0 && my < b.y1 && ((m.x > b.x1 && m.x - b.x1 < 600) || (m.x < b.x0 && b.x0 - textRightX(m) < 600)); }); }
          if (!bx) return;
          var dBox = function (u) { var dx = u.x < bx.x0 ? bx.x0 - u.x : u.x > bx.x1 ? u.x - bx.x1 : 0, dy = u.y < bx.y0 ? bx.y0 - u.y : u.y > bx.y1 ? u.y - bx.y1 : 0; return Math.hypot(dx, dy); };
          var pl = T.filter(function (u) { return u.lay === bx.lay && /^PL-[0-9.]+$/.test(u.text) && inView(v, u); }).sort(function (p, q) { return dBox(p) - dBox(q); })[0];
          // 箱の幅まで書いた表記「LGS下地 / PL-9x250」が図にあれば、その板厚・備考(4B-19 の OBBY185K・186AK・186BK = 幅250の箱)
          var pw = T.filter(function (u) { var q = /^PL-[0-9.]+x([0-9.]+)$/.exec(u.text); return q && Math.abs(parseFloat(q[1]) - (bx.y1 - bx.y0)) < 1 && inView(v, u) && !sectionOf(u, titles); })[0];
          if (pw) {
            var nw = T.filter(function (u) { return /^[A-Z]+下地$/.test(u.text) && u.y - pw.y > 0 && u.y - pw.y < 300 && Math.abs(u.x - pw.x) < 500; })[0];
            used[m.text] = twin.length ? 0 : 1; add(pw.text.split('x')[0], m.text, 1, nw ? nw.text : ''); return;
          }
          if (!pl) return;
          used[m.text] = twin.length ? 0 : 1;
          // 同じ符号なのに箱の長さが違えば、どちらかの符号の書き間違いの疑い(2026-12-24 ユーザー回答、5B-19: OBBY187 の箱が 880.5 と 2620)
          var miss = twin.some(function (u) { return !nearBox(bx, u) && !boxes.some(function (b) { return nearBox(b, u) && b.lay === bx.lay && Math.abs((b.x1 - b.x0) - (bx.x1 - bx.x0)) < 1; }); });
          add(pl.text, m.text, 1, (/デッキ受/.test(P.layers[bx.lay - 1] || '') ? 'デッキ受け' : '') + (miss ? '・要確認(マーク間違い)' : ''));   // デッキ受けのレイヤの箱は備考 デッキ受け(2026-12-18 ユーザー回答)
        });
      })();
      // 板の表記と組にならない GEN の符号で、引出線の先が断面図の中の板(平行な2本の線)のもの(2026-12-11 ユーザー指摘、桜島 4G-08 の H断面「OGAR111」:
      // 平面図の B 旗の CSb496 の仕口に Sb49b が付き、その中の補強板 PL-9 が平面図でウェブの両側に描かれている。断面は作図漏れで、H断面の板に引出線を引いて
      // OGAR111 を書いている → PL-9 2枚)。今の読み方でどこにも出ていない符号だけ。
      //  - サイズ = 引出線の先の2本の線の間(板厚)
      //  - 本数 = その断面の小梁の名前(Sb49b)と同じ文字が図の中にあれば、そのそば(500以内)で、ウェブ(一番長い 板厚 の2本)に直交する 板厚 の2本の組の数。無ければ旗の数
      (function () {
        var gen = P.layers.indexOf('GEN') + 1; if (!gen) return;
        var secTot = sectionTotals();   // 断面ごとの場所の数(入れ子の断面は親の数。H断面は B断面の中)
        var used = {}; Object.keys(items).forEach(function (k) { used[items[k].name] = 1; });
        var hl = function (l) { return Math.abs(l[1] - l[3]) < 0.5; }, vl = function (l) { return Math.abs(l[0] - l[2]) < 0.5; };
        T.forEach(function (m) {
          if (m.lay !== gen || !RE_MARK.test(m.text) || used[m.text]) return;
          var s = sectionOf(m, titles); if (!s || inView(v, m)) return;
          var nFlag = secTot[s.letter] || 0; if (!nFlag) return;
          if (T.some(function (u) { return u !== m && u.text === m.text && inView(v, u); })) return;
          var tx0 = textLeftX(m) - 0.3 * tbH(m), tx1 = textRightX(m) + 0.3 * tbH(m);   // 符号の文字の箱の左右 0.3H まで(2026-12-19 実際の文字の箱に)
          var ld = null;
          L.forEach(function (l) {
            if (ld) return;
            [[0, 2], [2, 0]].forEach(function (ix) {
              if (ld) return;
              var ax = l[ix[0]], ay = l[ix[0] + 1], bx = l[ix[1]], by = l[ix[1] + 1];
              if (ax < tx0 || ax > tx1 || Math.abs(ay - m.y) > 60 || Math.hypot(bx - ax, by - ay) < 150 || vl(l) || hl(l)) return;
              ld = { x: bx, y: by };
            });
          });
          if (!ld) return;
          var t = 0;
          L.forEach(function (a) {
            if (t || !vl(a) && !hl(a)) return;
            var v0 = vl(a), p0 = v0 ? a[0] : a[1], lo = Math.min(v0 ? a[1] : a[0], v0 ? a[3] : a[2]), hi = Math.max(v0 ? a[1] : a[0], v0 ? a[3] : a[2]);
            var q = v0 ? ld.y : ld.x, pq = v0 ? ld.x : ld.y;
            if (Math.abs(p0 - pq) > 1 || q < lo - 1 || q > hi + 1 || hi - lo < 50) return;
            L.forEach(function (b) {
              if (t || (v0 ? !vl(b) : !hl(b))) return;
              var p1 = v0 ? b[0] : b[1], lo1 = Math.min(v0 ? b[1] : b[0], v0 ? b[3] : b[2]), hi1 = Math.max(v0 ? b[1] : b[0], v0 ? b[3] : b[2]);
              var g = Math.abs(p1 - p0);
              if (g < 3 || g > 40 || Math.abs(lo1 - lo) > 1 || Math.abs(hi1 - hi) > 1) return;
              t = Math.round(g * 10) / 10;
            });
          });
          if (!t) return;
          var n = 0;
          var beam = T.filter(function (u) { return /^C?Sb[0-9A-Za-z]+$/.test(u.text) && sectionOf(u, titles) === s; }).map(function (u) { return u.text; });
          T.filter(function (u) { return beam.indexOf(u.text) >= 0 && inView(v, u) && !sectionOf(u, titles); }).forEach(function (u) {
            if (n) return;
            var near = L.filter(function (l) { return (vl(l) || hl(l)) && Math.hypot((l[0] + l[2]) / 2 - u.x, (l[1] + l[3]) / 2 - u.y) < 500; });
            var pairs = function (isV) {
              var out = [];
              near.forEach(function (a) {
                if (isV ? !vl(a) : !hl(a)) return;
                var p0 = isV ? a[0] : a[1], lo = Math.min(isV ? a[1] : a[0], isV ? a[3] : a[2]), hi = Math.max(isV ? a[1] : a[0], isV ? a[3] : a[2]);
                if (near.some(function (b) { if (isV ? !vl(b) : !hl(b)) return false; var p1 = isV ? b[0] : b[1]; return Math.abs(p1 - p0 - t) < 0.3 && Math.abs(Math.min(isV ? b[1] : b[0], isV ? b[3] : b[2]) - lo) < 0.6 && Math.abs(Math.max(isV ? b[1] : b[0], isV ? b[3] : b[2]) - hi) < 0.6; }))
                  if (!out.some(function (o) { return Math.abs(o.p - p0) < 0.6 && Math.abs(o.lo - lo) < 0.6; })) out.push({ p: p0, lo: lo, hi: hi });
              });
              return out;
            };
            var pv = pairs(true), ph = pairs(false);
            var longest = function (ps) { return ps.reduce(function (x, o) { return Math.max(x, o.hi - o.lo); }, 0); };
            // ウェブ = 一番長い組。板はそれに直交する組で、ウェブより短いもの
            var webV = longest(pv) > longest(ph), ps = webV ? ph : pv, w = Math.max(longest(pv), longest(ph));
            n = ps.filter(function (o) { return o.hi - o.lo < w; }).length;
          });
          add('PL-' + t, m.text, n || nFlag, s.sub || undefined);
          used[m.text] = 1;
        });
      })();
      // NKソケット(2026-12-10 ユーザー指示「立面図にある NKソケット の本数も拾って」、桜島 3G-01・2G-01):
      // 「NKソケット」の書き込みがあれば、ソケットのレイヤの小さな長方形(28.4x50 など)を立面図で数える
      (function () {
        var lab = T.filter(function (t) { return inView(v, t) && /^NKソケット$/.test(t.text); }); if (!lab.length) return;
        var li = {}; P.layers.forEach(function (n, i) { if (/ソケット/.test(n)) li[i + 1] = 1; });
        var ls = L.filter(function (l) { return li[l[4]]; });
        var H = ls.filter(function (l) { return Math.abs(l[1] - l[3]) < 0.5; }), V = ls.filter(function (l) { return Math.abs(l[0] - l[2]) < 0.5; });
        var bx = {};
        H.forEach(function (h) {
          var x0 = Math.min(h[0], h[2]), x1 = Math.max(h[0], h[2]); if (x1 - x0 < 8 || x1 - x0 > 80) return;
          H.forEach(function (g) {
            var ht = g[1] - h[1]; if (ht < 8 || ht > 150 || Math.abs(Math.min(g[0], g[2]) - x0) > 0.6 || Math.abs(Math.max(g[0], g[2]) - x1) > 0.6) return;
            var side = function (x) { return V.some(function (q) { return Math.abs(q[0] - x) < 0.6 && Math.abs(Math.min(q[1], q[3]) - h[1]) < 0.6 && Math.abs(Math.max(q[1], q[3]) - g[1]) < 0.6; }); };
            var c = { x: (x0 + x1) / 2, y: h[1] + ht / 2 };
            // 立面図の梁の中(上下のフランジの間)の箱は、下の断面図の見出しに近くても数える(2026-12-11 ユーザー指摘「NKソケット 4本」、桜島 4G-13: 下の2つを断面図の絵として外していた)
            var inBeam = elev && c.x >= elev.x0 && c.x <= elev.x1 && c.y <= elev.top && c.y >= elev.bot;
            if (side(x0) && side(x1) && inView(v, c) && (inBeam || !sectionOf(c, titles))) bx[x0.toFixed(1) + ',' + h[1].toFixed(1)] = 1;
          });
        });
        var n = Object.keys(bx).length; if (!n) return;
        add('NKソケット', '', n, 'NKソケット');   // 備考もサイズと同じ「NKソケット」、長さは空欄、オク側・テマエ側は分けず1行(2026-12-10 ユーザー回答)
      })();
      // 管(スリーブ管 P-318.5x6 と L=1310。1G-01。2026-11-20 ユーザー指示): 図の中の表記1つにつき1本
      T.forEach(function (t) {
        if (!inView(v, t) || !/^P-[0-9.]+x[0-9.]+$/.test(t.text)) return;
        var lt = lenLabelOf(T, t);
        if (lt) add(t.text, lenVal(lt), 1, '');
      });
      // 立面図に直接書かれた板の表記(例: PL-12 / KGR64)
      // 旗がなく、どの断面か決められない板がある場所 → 名前だけの断面図(例「外装ALC下地」)があれば、その断面とみなす(2026-11-19 ユーザー説明、2G-01)
      // 切板は符号ごとに 場所の数 だけ。形鋼(L-90X90X7 と L=110)は、図に並ぶ「長さ×脚」の箱の数
      var amb = positions.filter(function (p) { return p.ambiguous; }).length;
      if (amb && named) {
        named.marks.forEach(function (m) { add(m.size, m.mark, m.cnt * amb, named.title); });
        named.shapes.forEach(function (sh) {
          if (sh.kind === 'angle') {
            // 立面図の山形鋼: 長さ d の平行な線が 0・厚さ・脚 の位置に3本(縦でも横でも)
            var best = null;
            sh.dims.forEach(function (d) {
              var vs = vlines.filter(function (l) { return Math.abs(l.y1 - l.y0 - d) < 0.6 && inView(v, { x: l.x, y: (l.y0 + l.y1) / 2 }); });
              var hs2 = hlines.filter(function (h) { return Math.abs(h.x1 - h.x0 - d) < 0.6 && inView(v, { x: (h.x0 + h.x1) / 2, y: h.y }); });
              function groups(ls, pos, s0, s1) {
                var cnt = 0;
                ls.forEach(function (a) {
                  var same = function (off) { return ls.some(function (b) { return Math.abs(pos(b) - pos(a) - off) < 1 && Math.abs(s0(b) - s0(a)) < 1 && Math.abs(s1(b) - s1(a)) < 1; }); };
                  if (same(sh.th) && same(sh.leg)) cnt++;
                });
                return cnt;
              }
              var n = groups(vs, function (l) { return l.x; }, function (l) { return l.y0; }, function (l) { return l.y1; }) +
                groups(hs2, function (h) { return h.y; }, function (h) { return h.x0; }, function (h) { return h.x1; });
              if (n && (!best || n > best.n)) best = { d: d, n: n };
            });
            if (best) add(sh.size, best.d, best.n, named.title);
            return;
          }
          var hs = hlines.filter(function (h) { return inView(v, { x: (h.x0 + h.x1) / 2, y: h.y }) && Math.abs(h.x1 - h.x0 - sh.len) < 0.6; });
          var byY = {};
          hs.forEach(function (a) {
            if (!hs.some(function (b) { return Math.abs(b.y - a.y - sh.leg) < 1 && Math.abs(b.x0 - a.x0) < 1 && Math.abs(b.x1 - a.x1) < 1; })) return;
            var k = a.y.toFixed(0); byY[k] = (byY[k] || 0) + 1;
          });
          var n = Math.max.apply(null, [0].concat(Object.keys(byY).map(function (k) { return byY[k]; })));
          add(sh.size, sh.len, n || amb, named.title);
        });
      }
      // 拡大図の板(引出線の先が✕の入った箱)は、立面図・平面図にある同じ形で小さい箱(縮尺違い。対角線と同じ高さの縦の辺つき)の数を枚数にする
      // (2026-11-27 ユーザー指摘「AGAR5K は1製品6枚。2つを引っ張っている。拡大は1か所だが合計3か所ある」、26-14 N2G-11)
      // 拡大図の補強リブ(26-14 N2B-34 の BG600 側の取付詳細 <ABAR2K>)は、平面図で BH(BH-100x100x9x9)が大梁のウエブと同面にならなければ梁の両側に付くので ×2
      // (2026-12-01 ユーザー説明「BH-100 が 2CB600 のウエブと同面にならない = BH100 範囲に補強リブが必要。ほとんどは BH の片側がウエブと同じ位置で2枚」)。
      // BH = 平面図の幅の横線4本(フランジの外面・内面 × 2)、ウエブ = 500以上の横線2本(大梁のウエブの厚さの間)。BH のどの面もウエブの面(差1以内)に来なければ両側
      function bhBoth() {
        var bt = T.map(function (t) { return /^BH-([0-9.]+)x([0-9.]+)x([0-9.]+)x([0-9.]+)$/.exec(t.text); }).filter(Boolean)[0]; if (!bt) return 1;
        var H = +bt[1], B = +bt[2], tf = +bt[4];
        var hs = hlines.filter(function (h) { return inView(v, { x: (h.x0 + h.x1) / 2, y: h.y }); });
        var longs = hs.filter(function (h) { return h.x1 - h.x0 >= 500; });
        var groups = [];
        hs.forEach(function (a) {
          if (Math.abs(a.x1 - a.x0 - B) > 0.6) return;
          var at = function (dy) { return hs.some(function (b) { return Math.abs(b.x0 - a.x0) < 0.6 && Math.abs(b.x1 - a.x1) < 0.6 && Math.abs(b.y - a.y - dy) < 0.6; }); };
          if (at(tf) && at(H - tf) && at(H) && !groups.some(function (g) { return Math.abs(g.x0 - a.x0) < 1 && Math.abs(g.y - a.y) < 1; })) groups.push({ x0: a.x0, x1: a.x1, y: a.y });
        });
        if (!groups.length) return 1;
        var both = groups.every(function (g) {
          // 大梁のウエブ = BH を横切る長い横線のうち、BH の高さの中にあり、間が20以下の2本
          var ws = longs.filter(function (h) { return h.x0 < g.x1 && h.x1 > g.x0 && h.y > g.y && h.y < g.y + H; });
          var pair = ws.some(function (a) { return ws.some(function (b) { return b !== a && Math.abs(b.y - a.y) > 3 && Math.abs(b.y - a.y) <= 20; }); });
          if (!pair) return false;
          return ![g.y, g.y + tf, g.y + H - tf, g.y + H].some(function (fy) { return ws.some(function (h) { return Math.abs(h.y - fy) < 1; }); });
        });
        return both ? 2 : 1;
      }
      function detailCount(lb) {
        var w = lb.xbox.w, hh = lb.xbox.h, n = 0;
        L.forEach(function (l) {
          var x0 = Math.min(l[0], l[2]), x1 = Math.max(l[0], l[2]), y0 = Math.min(l[1], l[3]), y1 = Math.max(l[1], l[3]);
          var bw = x1 - x0, bh = y1 - y0; if (bw < 5 || bh < 5) return;
          var k = w / bw; if (k < 1.5 || k > 6 || Math.abs(hh / bh - k) > k * 0.03) return;
          if (!inView(v, { x: (x0 + x1) / 2, y: (y0 + y1) / 2 })) return;
          if (!L.some(function (q) { return Math.abs(q[0] - q[2]) < 0.5 && (Math.abs(q[0] - x0) < 1 || Math.abs(q[0] - x1) < 1) && Math.abs(Math.abs(q[1] - q[3]) - bh) < 1 && Math.min(q[1], q[3]) > y0 - 1 && Math.max(q[1], q[3]) < y1 + 1; })) return;
          n++;
        });
        return n;
      }
      // ×印の箱(同じ中心で向きが逆の対角線2本)= 上から見た板。{x, y, w, h}(2026-12-01、26-14 N2B-03・35)
      if (!views.xBoxes) {
        var dg = L.filter(function (l) { return Math.abs(l[2] - l[0]) > 20 && Math.abs(l[3] - l[1]) > 20; }), usedD = new Set();
        views.xBoxes = [];
        dg.forEach(function (a, i) {
          if (usedD.has(i)) return;
          var ax = (a[0] + a[2]) / 2, ay = (a[1] + a[3]) / 2, aw = Math.abs(a[2] - a[0]), ah = Math.abs(a[3] - a[1]);
          for (var j = i + 1; j < dg.length; j++) {
            var c = dg[j]; if (usedD.has(j)) continue;
            if (Math.abs((c[0] + c[2]) / 2 - ax) < 1 && Math.abs((c[1] + c[3]) / 2 - ay) < 1 && Math.abs(Math.abs(c[2] - c[0]) - aw) < 1 && Math.abs(Math.abs(c[3] - c[1]) - ah) < 1 &&
                (a[2] - a[0]) * (a[3] - a[1]) * (c[2] - c[0]) * (c[3] - c[1]) < 0) { usedD.add(i); usedD.add(j); views.xBoxes.push({ x: ax, y: ay, w: aw, h: ah }); break; }
          }
        });
      }
      // 「捨てPL-12 拡大図」の図(見出しの上2600・左1100・右1600)の中の板は、図から出る斜めの引出線(長さ1000以上)の先の図の製品のもの
      // (2026-12-01、26-14 N2B-05: 拡大図が N8 と N9 の間に描かれ、ABR7・ABR8 を N8・N9 に1枚ずつ、ABR11・ABR12 を N10 にしていた)
      if (!views.figTgt) {
        views.figTgt = [];
        T.forEach(function (t) {
          if (!/^捨てPL.*拡大図$/.test(t.text)) return;
          var bx = { x0: t.x - 1100, x1: t.x + 1600, y0: t.y - 100, y1: t.y + 2600 };
          var inb = function (x, y) { return x > bx.x0 && x < bx.x1 && y > bx.y0 && y < bx.y1; };
          var tg = [];
          L.forEach(function (l) {
            if (inb(l[0], l[1]) === inb(l[2], l[3]) || Math.abs(l[2] - l[0]) < 100 || Math.abs(l[3] - l[1]) < 100 || Math.hypot(l[2] - l[0], l[3] - l[1]) < 1000) return;
            var o = inb(l[0], l[1]) ? { x: l[2], y: l[3] } : { x: l[0], y: l[1] };
            var vv = views.filter(function (w) { return inView(w, o); });
            if (vv.length === 1) tg.push(vv[0]);
          });
          // 一番多くの引出線が指す図(ほかの図より多いときだけ)
          var cnt = new Map(); tg.forEach(function (w) { cnt.set(w, (cnt.get(w) || 0) + 1); });
          var ks = Array.from(cnt.keys()).sort(function (a, b) { return cnt.get(b) - cnt.get(a); });
          if (ks.length && (ks.length === 1 || cnt.get(ks[0]) > cnt.get(ks[1]))) views.figTgt.push({ bx: bx, v: ks[0], t: t });
          // 長い引出線が無いときは、見出しのある図(26-14 N2B-35 の N2・N3: 拡大図が製品の図の中に描かれている)
          else if (!ks.length) { var own = views.filter(function (w) { return inView(w, t); }); if (own.length === 1) views.figTgt.push({ bx: bx, v: own[0], t: t }); }
        });
      }
      // 2つの図の範囲に入る符号は、同じ符号が多く入っている図のもの(N2B-05 の ABR9 は ABR7・ABR8 の図の範囲にも入る)
      var inFig = function (f, o) { return o.x > f.bx.x0 && o.x < f.bx.x1 && o.y > f.bx.y0 && o.y < f.bx.y1; };
      var figOf = function (lb) {
        var nSame = function (f) { return T.filter(function (u) { return u.text === lb.mark && inFig(f, u); }).length; };
        return views.figTgt.filter(function (f) { return inFig(f, lb); }).sort(function (a, b) { return nSame(b) - nSame(a) || dist(a.t, lb) - dist(b.t, lb); })[0];
      };
      // 平面図のフランジの線に沿った引出線の「PL-12x300x293」: 線につながる区間(線を横切る縦線で区切る)のうち、長さが板の幅(300)のものの数
      // (2026-12-14 ユーザー指摘「<AGASD3> は2枚」、26-14 N3G-24 3CG4-NAN1: 「PL-12x300x293 袖壁取合 ── 300・330.5・300・259.5」= 袖壁の柱2本の下)
      var flangeSegs = function (sx, sy, w) {
        var hs = hlines.filter(function (h) { return Math.abs(h.y - sy) < 3; });
        var ch = hs.filter(function (h) { return h.x0 <= sx + 50 && h.x1 >= sx - 50; });
        if (!ch.length) return null;
        var x0 = Math.min.apply(null, ch.map(function (h) { return h.x0; })), x1 = Math.max.apply(null, ch.map(function (h) { return h.x1; })), grown = true;
        while (grown) { grown = false; hs.forEach(function (h) { if (h.x0 < x0 && h.x1 >= x0 - 1) { x0 = h.x0; grown = true; } if (h.x1 > x1 && h.x0 <= x1 + 1) { x1 = h.x1; grown = true; } }); }
        var bs = [];
        vlines.forEach(function (l) { if (l.x < x0 - 1 || l.x > x1 + 1 || l.y0 > sy + 2 || l.y1 < sy - 2) return; if (!bs.some(function (b) { return Math.abs(b - l.x) < 1; })) bs.push(l.x); });
        bs.sort(function (a, b) { return a - b; });
        var ws = [];
        for (var i = 1; i < bs.length; i++) if (Math.abs(bs[i] - bs[i - 1] - w) < 1) ws.push({ a: bs[i - 1], b: bs[i] });
        return bs.length >= 2 ? { n: ws.length, segs: ws, x0: bs[0], x1: bs[bs.length - 1] } : null;
      };
      var RE_PL3 = /^PL-([0-9.]+)x([0-9.]+)x([0-9.]+)$/;
      elevLabels.forEach(function (lb) {
        // BT の下線の右の符号(lb.btH)は、符号ではなく BT の表記の位置で図を決める(2026-12-22 ユーザー指摘「OBBY148,149 は 58M-1 製品の金物」、桜島 3B-29:
        // 表記 BT-250x300x9x16 は -1 の図の中、線の右の端の上の符号は -1・-2 の図の境目より 81 右に書かれ、-2 に入っていた)
        var btAt = lb.btH || lb.btV ? { x: lb.sx, y: lb.sy } : lb;
        // 表記のすぐ上(300以内・横600以内)に「…現場付け…」と書かれた板は拾わない(2026-12-22、桜島 3B-30 の 3Sb58M-3: 「デッキ受け(現場付け) / PL-16x300」の OBRY203G。
        // 「現場付け」のデッキ受けは拾わない〈ユーザー指示〉の梁の図の書き方)
        if (T.some(function (k) { return /現場付/.test(k.text) && k.y - lb.sy > 0 && k.y - lb.sy < 300 && Math.abs(k.x - lb.sx) < 600; })) return;
        var fg = figOf(lb);
        if (fg) { if (fg.v !== v) return; } else
        if ((!inView(v, btAt) && !((lb.xbox || lb.kanaFig) && views.length === 1)) || (named && amb && named.used.has(lb))) return;
        var c = lb.cnt;
        if (lb.xbox) { var dn = detailCount(lb); if (dn >= 2) c = dn * bhBoth(); }
        var m3 = RE_PL3.exec(lb.size);
        // BT の下線の右の符号(lb.btH): 図の中の✕の箱(高さ = BT のせい、またはせい − フランジ厚。±2)の数(2026-12-16、桜島 3B-07: BT-250 の箱 149x244 が A・B 断面の2か所)
        if (lb.btH && views.xBoxes) {
          // 同じ高さの箱に当てはまる BT の種類が図の中に2つ以上あれば、箱に一番近い BT の表記の種類が同じものだけ数える(2026-12-22、桜島 3B-29 の 3Sb58M-1:
          // 高さ 234 の箱が DK1〈幅 464.5。そばに BT-250x300x9x16〉と DK2〈幅 1176.5。そばに BT-250x300x12x16〉の2つで、9x16 の OBBY148・149 を2と数えていた)
          var btOf = function (u) { var q = /^BT-([0-9.]+)x[0-9.]+x[0-9.]+x([0-9.]+)$/.exec(u.text); return q ? [parseFloat(q[1]), parseFloat(q[1]) - parseFloat(q[2])] : null; };
          var btSrc = T.find(function (u) { return Math.abs(u.x - lb.sx) < 1 && Math.abs(u.y - lb.sy) < 1; });
          var btTs = T.filter(function (u) { return btOf(u) && inView(v, u); });
          var nbt = views.xBoxes.filter(function (b) {
            if (!inView(v, b) || !lb.btH.some(function (hh) { return Math.abs(b.h - hh) < 2; })) return false;
            var cs = btTs.filter(function (u) { return btOf(u).some(function (hh) { return Math.abs(b.h - hh) < 2; }); });
            if (!btSrc || cs.every(function (u) { return u.text === btSrc.text; })) return true;
            var nr = cs.slice().sort(function (p, q) { return Math.hypot(p.x - b.x, p.y - b.y) - Math.hypot(q.x - b.x, q.y - b.y); })[0];
            return nr.text === btSrc.text;
          }).length;
          if (nbt >= 1) c = nbt;
        }
        if (m3 && c === 1 && !lb.xbox) { var sg3 = flangeSegs(lb.sx, lb.sy, parseFloat(m3[2])); if (sg3 && sg3.n >= 2) c = sg3.n; }
        // 引出線(先が1本)の先が✕の箱なら、同じ高さ(1以内)・同じ大きさ(1以内)の✕の箱で横1500以内のものの数(2026-12-15 ユーザー指摘「ABAR1K は2枚」、
        // 26-14 N3B-34: 小梁 3SB248 の下の「PL-9×110×100」の✕の箱が2つ並び、引出線は右の箱だけ)
        if (m3 && c === 1 && !lb.xbox && views.xBoxes) {
          // 引出線 = 文字の書き始め(下線が文字と同じ高さ)から出る斜めの線、無ければ表記の下の線の端から出る線(leaderTips)
          var ds3 = L.filter(function (l) { return Math.abs(l[0] - l[2]) > 20 && Math.abs(l[1] - l[3]) > 20 && (Math.hypot(l[0] - lb.sx, l[1] - lb.sy) < 1 || Math.hypot(l[2] - lb.sx, l[3] - lb.sy) < 1); })
            .map(function (l) { return Math.hypot(l[0] - lb.sx, l[1] - lb.sy) < 1 ? { x: l[2], y: l[3] } : { x: l[0], y: l[1] }; });
          var lt3 = ds3.length ? { tips: ds3 } : leaderTips({ x: lb.sx, y: lb.sy, text: lb.size });
          var tp3 = lt3 && lt3.tips.length === 1 ? lt3.tips[0] : null;
          var bx3 = tp3 && views.xBoxes.filter(function (b) { return Math.abs(tp3.x - b.x) <= b.w / 2 + 3 && Math.abs(tp3.y - b.y) <= b.h / 2 + 3; })[0];
          if (bx3) {
            var nb3 = views.xBoxes.filter(function (b) { return Math.abs(b.w - bx3.w) < 1 && Math.abs(b.h - bx3.h) < 1 && Math.abs(b.y - bx3.y) < 1 && Math.abs(b.x - bx3.x) < 1500 && inView(v, b); }).length;
            if (nb3 >= 2) c = nb3;
          }
        }
        // 平面図の「2PL-12 / (上下FLG付)」の板は、同じ位置(左右400以内)の旗の断面の副題を備考に(2026-12-01 ユーザー回答「EV の取合いの板」、26-16 EB3-3B-11 の NBER23K・NBER25K = EV)
        var nt = lb.note || '';
        if (!nt && T.some(function (u) { return u.text === '(上下FLG付)' && Math.abs(u.x - lb.sx) < 300 && lb.sy - u.y > 0 && lb.sy - u.y < 300; })) {
          var fl = T.filter(function (u) { return /^[A-Z]$/.test(u.text) && secInfo[u.text] && secInfo[u.text].title.sub && inView(v, u) && !sectionOf(u, titles) && Math.abs(u.x - lb.sx) < 400; })
            .sort(function (a, b) { return Math.abs(a.x - lb.sx) - Math.abs(b.x - lb.sx); })[0];
          if (fl) nt = secInfo[fl.text].title.sub;
        }
        // 板の表記と同じ引出線の文字のまとまり(sameTextGroup)に「下がり止め」があれば備考に(2026-12-11 ユーザー回答「O-K15 の備考は下がり止め」、桜島 4G-17: 「下がり止め / PL-16」の表記)
        if (!nt && T.some(function (u) { return u.text === '下がり止め' && sameTextGroup(L, textAt(T, lb.sx, lb.sy), u); })) nt = '下がり止め';
        // 「PL-12x300x293 袖壁取合」の表記と同じ引出線の文字のまとまり(sameTextGroup)の「袖壁取合」は備考に(2026-12-14 ユーザー回答「N2G-22 にそろえる」、26-14 N3G-24 の <AGASD3>)
        if (!nt && m3 && T.some(function (u) { return u.text === '袖壁取合' && sameTextGroup(L, textAt(T, lb.sx, lb.sy), u); })) nt = '袖壁取合';
        // デッキ受けのレイヤの「PL-9」の表記のすぐ上(文字の箱のすき間 1.5H 以内・横に重なる)に、同じレイヤの「デッキ受け」があれば備考に
        // (2026-12-22 ユーザー指示「確かな差は表のとおり」、桜島 3B-17 の OBBY129・3B-18 の OBBY136: 「PL-9 / デッキ受け / PL-9」と2つの表記の間に書かれ、下の表記の下に符号)
        if (!nt) {
          var pt0 = textAt(T, lb.sx, lb.sy);
          if (pt0 && pt0.tb && /デッキ受/.test(P.layers[pt0.lay - 1] || '')) {
            var pb0 = tbBox(pt0);
            if (T.some(function (u) {
              if (u.text !== 'デッキ受け' || u.lay !== pt0.lay || !u.tb) return false;
              var ub = tbBox(u), g = ub.y0 - pb0.y1;
              return g > -0.3 * tbH(pt0) && g < 1.5 * tbH(pt0) && Math.min(ub.x1, pb0.x1) - Math.max(ub.x0, pb0.x0) > 0;
            })) nt = 'デッキ受け';
          }
        }
        // 平面図の小梁の取合いのガセット(GPL)で、継手の上下(梁の両側)に同じ小梁の名前が1つずつあれば2枚(2026-12-22 ユーザー指摘「OBY263 は2枚
        // 〈平面の上と下に存在する〉」、桜島 3B-31 の 3CSb582-2: 「Sb596」が上下に1つずつ。表記は上の1つだけ)
        if (c === 1 && /^GPL-/.test(lb.size)) {
          var sbs = T.filter(function (u) { return /^Sb[0-9]+[A-Z]?$/.test(u.text) && inView(v, u) && !sectionOf(u, titles) && Math.hypot(u.x - lb.sx, u.y - lb.sy) < 2000; });
          if (sbs.some(function (a) { return sbs.some(function (b) { return b !== a && b.text === a.text && Math.abs(b.x - a.x) < 100 && b.y - a.y > 500 && b.y - a.y < 1500; }); })) c = 2;
        }
        // 同じ GPL が梁の上下にあり、片方の表記だけに符号がある(2026-12-22、桜島 3B-40 の OBY155: 上の「GPL-9」は符号なし、下の「GPL-9 / OBY155」。注文書も 2):
        // 符号の無い同じサイズの表記の引出線の先が、左右・大きさの同じ箱で上下に並ぶなら2枚
        if (c === 1 && /^GPL-/.test(lb.size)) {
          var gBox = function (t) {
            var lt = t && leaderTips(t); if (!lt || lt.tips.length !== 1) return null;
            var tp = lt.tips[0], best = null;
            var near = vlines.filter(function (l) { return tp.y >= l.y0 - 1 && tp.y <= l.y1 + 1 && Math.abs(l.x - tp.x) < 400; });
            near.forEach(function (a) { near.forEach(function (b) {
              if (b.lay !== a.lay || b.x - a.x < 50 || a.x > tp.x + 1 || b.x < tp.x - 1 || Math.abs(a.y0 - b.y0) > 1 || Math.abs(a.y1 - b.y1) > 1) return;
              if (![a.y0, a.y1].some(function (y) { return hlines.some(function (h) { return Math.abs(h.y - y) < 0.6 && Math.abs(h.x0 - a.x) < 0.6 && Math.abs(h.x1 - b.x) < 0.6; }); })) return;
              if (!best || b.x - a.x < best.w) best = { x: a.x, w: b.x - a.x, y: a.y0, h: a.y1 - a.y0, lay: a.lay };
            }); });
            return best;
          };
          var g1 = gBox(textAt(T, lb.sx, lb.sy));
          if (g1 && T.some(function (u) {
            if (u.text !== lb.size || !inView(v, u) || sectionOf(u, titles) || Math.hypot(u.x - lb.sx, u.y - lb.sy) < 1) return false;
            if (T.some(function (w) { var wt = w.text.replace(/^<|>$/g, ''); return RE_MARK.test(wt) && !RE_NOT_MARK.test(wt) && !RE_PLATE.test(wt) && Math.abs(w.y - u.y) < 300 && Math.abs(w.x - u.x) < 900 &&
              !T.some(function (q) { return q !== u && RE_PLATE.test(q.text) && dist(q, w) < dist(u, w); }); })) return false;   // ほかの板の表記のほうが近い符号は、その板のもの
            var g2 = gBox(u);
            return g2 && g2.lay === g1.lay && Math.abs(g2.x - g1.x) < 1 && Math.abs(g2.w - g1.w) < 1 && Math.abs(g2.h - g1.h) < 1 && Math.abs(g2.y - g1.y) > g1.h - 1 && Math.abs(g2.y - g1.y) < 1500;
          })) c = 2;
        }
        // 下がり止めの板で、同じ引出線の文字のまとまりに「<K14>」(ピースの記号)があれば、それを切板名に(2026-12-22 ユーザー回答「K14 で拾ってください」、
        // 桜島 3B-31 の 3CSb582-1: 「下がり止め / PL-12 / <K14>」の下の継手の名前 CBWJ582 を符号と読んでいた)
        var mk3 = lb.mark;
        if (nt === '下がり止め') {
          var kp = T.filter(function (u) { return /^<K[0-9]+[A-Z]?>$/.test(u.text) && sameTextGroup(L, textAt(T, lb.sx, lb.sy), u); })[0];
          // 図面に「O-K14」などの符号が書いてあれば今までどおり(3G-16・3G-17・5G-17)
          if (kp && !T.some(function (u) { return u.text.indexOf('-' + kp.text.slice(1, -1)) > 0; })) mk3 = kp.text.slice(1, -1);
        }
        add(lb.size, mk3, c, nt);
      });   // lb.note = 継手・マーク漏れ(2026-11-27)

      // 平面図の仕口の上の外装ALC下地(2026-12-09 ユーザー指示、桜島 3G-17: CSb596 仕口上(M断面)= 171、CSb582 仕口上(N断面)= 242 の計2本。スタッドは [150 1本につき1本):
      // 「外装ALC下地 [150」の書き込みと同じ行(上下60以内)で左1500以内の一番近い寸法 = 長さ。サイズ = そばの断面の旗(1500以内)の断面の「[-150…」の表記。
      // そば(800以内)の「1-16φ h=110」= スタッド(本数 = 先頭の数)
      var stDone = new Set();
      // 平面図に [150・L75 が描かれ、「外装ALC下地 [150」「外装ALC下地 L75」が寸法の行の端に書かれた図(2026-12-17 ユーザー指摘「[150・L75 が漏れている(平面図、F断面)、
      // スタッドも拾って欲しい(G断面)。旗は省略されている」、桜島 3B-13: 旗 F・G は書き込みから4000以上離れ、上の読み方では断面の形が決まらなかった):
      //  - 形のサイズ = 副題が「…ALC下地」の断面の「[-150x…」「L-75x…」の表記
      //  - [150 = 書き込みと同じレイヤの、幅がフランジ幅(75)の長い長方形(長さ300以上)1つずつ。長さ = 長方形の長さ
      //  - L75 = 同じレイヤの、幅が脚の長さ(75)の小さな長方形(長さ = 縦の辺)1つずつ。断面図の山形鋼の読み方で数えた同じサイズの外装ALC下地の行は置き換える
      //  - スタッド = 「1-16φ h=110」「※[150に取付け」の書き込みのレイヤの、長さ h の縦線(スタッドの絵の中心の線)で [150 の長方形の上にあるもの
      function planAlc(t, w) {
        var alcSecs = Object.keys(secInfo).filter(function (L1) { return /ALC下地/.test(secInfo[L1].title.sub || '') && !secInfo[L1].parentCopy; });
        // 断面の形に入っていなければ、図の外の表記で、一番近い断面の見出しの副題が「…ALC下地」のもの(3B-13 の F・G断面の「[-150x75x6.5x10」は見出しから約1750上)
        var shapeOf = function (pre) {
          var r = null; alcSecs.some(function (L1) { r = secInfo[L1].shapes.filter(function (x) { return x.indexOf(pre) === 0; })[0] || null; return !!r; });
          if (r) return r;
          T.some(function (u) {
            var tx = u.text.replace(/X/g, 'x'); if (tx.indexOf(pre) !== 0 || !/^[\[L]-[0-9.]+x[0-9.x]+$/.test(tx) || views.some(function (w) { return inView(w, u); })) return false;
            var nt = titles.slice().sort(function (a, b) { return dist(a, u) - dist(b, u); })[0];
            if (nt && dist(nt, u) < 3000 && secInfo[nt.letter] && /ALC下地/.test(secInfo[nt.letter].title.sub || '')) { r = tx; return true; }
            return false;
          });
          if (r) return r;
          // 一番近い見出しが ALC下地 でなくても、副題が「…ALC下地」の断面の見出しの窓(上へ2800・横1900)の中で、見出しから3000以内の表記
          // (2026-12-22、桜島 3B-19 の G断面の「[-150x75x6.5x10」は図の左上〈見出しから2124〉で、一番近い見出しは隣の S断面〈1628〉だった)
          T.some(function (u) {
            var tx = u.text.replace(/X/g, 'x'); if (tx.indexOf(pre) !== 0 || !/^[\[L]-[0-9.]+x[0-9.x]+$/.test(tx) || views.some(function (w) { return inView(w, u); })) return false;
            return alcSecs.some(function (L1) { var hd = secInfo[L1].title; if (u.y > hd.y && u.y - hd.y <= 2800 && Math.abs(u.x - hd.x) <= 1900 && dist(hd, u) < 3000) { r = tx; return true; } return false; });
          });
          return r;
        };
        var shp = shapeOf('[-' + w + 'x'), fm = shp && /^\[-[0-9.]+x([0-9.]+)x/.exec(shp); if (!fm) return;
        var fw = parseFloat(fm[1]), lay = t.lay;
        // 範囲 = この図の左端から書き込みまで(梁の右端の [150・L75 は図の範囲の外にかかる)
        var inR = function (x, y) { return y > v.yMin && y < v.yMax && x > v.x0 && x < t.x; };
        // 親梁の取合い断面(parentCopy)の見出しの範囲は断面図とみなさない(3B-13 の R断面の見出しの上の「1-16φ h=110」)
        var inSec = function (o) { var sc = sectionOf(o, titles); return !!sc && !(secInfo[sc.letter] && secInfo[sc.letter].parentCopy); };
        var inV = function (x, y) { return inR(x, y) && !inSec({ x: x, y: y, text: '' }); };
        var hs = L.filter(function (l) { return l[4] === lay && Math.abs(l[1] - l[3]) < 0.5 && inV((l[0] + l[2]) / 2, l[1]); }).map(function (l) { return { x0: Math.min(l[0], l[2]), x1: Math.max(l[0], l[2]), y: l[1] }; });
        var vs = L.filter(function (l) { return l[4] === lay && Math.abs(l[0] - l[2]) < 0.5 && inV(l[0], (l[1] + l[3]) / 2); }).map(function (l) { return { x: l[0], y0: Math.min(l[1], l[3]), y1: Math.max(l[1], l[3]) }; });
        // 長方形(上下の横線が同じ両端で間隔 h、左右の端に長さ h の縦線)
        var rects = function (wid, minLen, maxLen) {
          var out = [];
          hs.forEach(function (a) {
            var len = a.x1 - a.x0; if (len < minLen || len > maxLen) return;
            hs.forEach(function (b) {
              var h = b.y - a.y; if (h < 1 || Math.abs(b.x0 - a.x0) > 0.5 || Math.abs(b.x1 - a.x1) > 0.5) return;
              if (wid !== null && Math.abs(h - wid) > 0.5) return;
              var side = function (x) { return vs.some(function (q) { return Math.abs(q.x - x) < 0.5 && Math.abs(q.y0 - a.y) < 0.5 && Math.abs(q.y1 - b.y) < 0.5; }); };
              if (!side(a.x0) || !side(a.x1)) return;
              if (out.some(function (r) { return Math.abs(r.x0 - a.x0) < 0.5 && Math.abs(r.y0 - a.y) < 0.5; })) return;
              out.push({ x0: a.x0, x1: a.x1, y0: a.y, y1: b.y });
            });
          });
          return out;
        };
        var chans = rects(fw, 300, 30000);
        if (!chans.length) return;
        chans.forEach(function (r) { add(shp, Math.round((r.x1 - r.x0) * 10) / 10, 1, '外装ALC下地'); });
        // L75: 同じ行の「L<脚>」の書き込みがあれば
        var lt = T.filter(function (u) { return /^L[0-9]+$/.test(u.text) && u.lay === t.lay && Math.abs(u.x - t.x) < 5 && Math.abs(u.y - t.y) < 1000 && T.some(function (k) { return /ALC下地$/.test(k.text) && Math.abs(k.y - u.y) < 60 && u.x - k.x > 0 && u.x - k.x < 300; }); })[0];
        var lsh = lt && shapeOf('L-' + lt.text.slice(1) + 'x');
        if (lsh) {
          var leg = parseFloat(/^L-([0-9.]+)x/.exec(lsh)[1]);
          // 横の辺が脚の長さの長方形(縦の辺 = 長さ)
          var boxes = [];
          hs.forEach(function (a) {
            if (Math.abs(a.x1 - a.x0 - leg) > 0.5) return;
            hs.forEach(function (b) {
              var h = b.y - a.y; if (h < 20 || h > 1000 || Math.abs(b.x0 - a.x0) > 0.5 || Math.abs(b.x1 - a.x1) > 0.5) return;
              var side = function (x) { return vs.some(function (q) { return Math.abs(q.x - x) < 0.5 && Math.abs(q.y0 - a.y) < 0.5 && Math.abs(q.y1 - b.y) < 0.5; }); };
              if (side(a.x0) && side(a.x1) && !boxes.some(function (r) { return Math.abs(r.x0 - a.x0) < 0.5 && Math.abs(r.y0 - a.y) < 0.5; })) boxes.push({ x0: a.x0, y0: a.y, h: Math.round(h * 10) / 10 });
            });
          });
          if (boxes.length) {
            Object.keys(items).forEach(function (k) { if (items[k].size === lsh && items[k].notes.indexOf('外装ALC下地') >= 0) delete items[k]; });
            var byLen = {}; boxes.forEach(function (r) { byLen[r.h] = (byLen[r.h] || 0) + 1; });
            Object.keys(byLen).forEach(function (h) { add(lsh, parseFloat(h), byLen[h], '外装ALC下地'); });
          }
        }
        // スタッド
        T.forEach(function (u) {
          var sm = /^([0-9]+)-([0-9.]+)φ\s*[hH]=([0-9.]+)$/.exec(u.text); if (!sm || stDone.has(u) || !(u.y > v.yMin && u.y < v.yMax && u.x > v.x0) || u.x > t.x + 300 || inSec(u)) return;   // 書き込みの右 300 まで(2026-12-22、桜島 3B-19 の 3Sb596-21: 「1-16φ h=110」が「[150」より100右)
          if (!T.some(function (k) { return /^※\[[0-9]+に取付/.test(k.text) && Math.abs(u.y - k.y) < 200 && Math.abs(k.x - u.x) < 300; })) return;
          var hh = parseFloat(sm[3]), sl = u.lay;
          var n = L.filter(function (l) {
            if (l[4] !== sl || Math.abs(l[0] - l[2]) > 0.5 || Math.abs(Math.abs(l[1] - l[3]) - hh) > 1) return false;
            var y0 = Math.min(l[1], l[3]), y1 = Math.max(l[1], l[3]);
            return chans.some(function (r) { return l[0] > r.x0 && l[0] < r.x1 && y1 > r.y0 - 1 && y0 < r.y1 + 1; });
          }).length;
          if (!n) return;
          add('スタッド ' + sm[2] + 'φ', hh, n * parseInt(sm[1], 10), 'スタッド'); stDone.add(u);
        });
      }
      // 書き込みが図の範囲の外にあるときは、書き込みの行の図のもの(3B-13 の「外装ALC下地 [150」は梁の右端の外)
      // 書き込みの行の線(同じ高さで、書き込みの左 1000 以内で終わる横線から左へつながる線)の中点がある図にする
      var nearestView = function (o) {
        var row = hlines.filter(function (h) { return Math.abs(h.y - o.y) < 80 && h.x1 > o.x - 1000 && h.x1 < o.x + 50; }).sort(function (a, b) { return b.x1 - a.x1; })[0];
        if (!row) return null;
        var x0 = row.x0, grown = true;
        while (grown) { grown = false; hlines.forEach(function (h) { if (Math.abs(h.y - row.y) < 0.5 && h.x1 >= x0 - 1 && h.x0 < x0) { x0 = h.x0; grown = true; } }); }
        var mid = { x: (x0 + row.x1) / 2, y: o.y };
        return views.filter(function (w) { return inView(w, mid); })[0] || null;
      };
      T.filter(function (t) { return /^\[[0-9]+$/.test(t.text) && !inView(v, t) && nearestView(t) === v && T.some(function (u) { return /ALC下地$/.test(u.text) && Math.abs(u.y - t.y) < 60 && t.x - u.x > 0 && t.x - u.x < 300; }); }).forEach(function (t) { planAlc(t, t.text.slice(1)); });
      T.filter(function (t) { return /^\[[0-9]+$/.test(t.text) && inView(v, t) && T.some(function (u) { return /ALC下地$/.test(u.text) && Math.abs(u.y - t.y) < 60 && t.x - u.x > 0 && t.x - u.x < 300; }); }).forEach(function (t) {
        // (記録の座標のまま。2026-12-19 に実際の位置で試すと、傾いた図〈5G-17 など〉で同じ寸法線の上下に書いた 19.9・170.7 がどちらも行に触れ、近さで決まらなかった)
        var d = T.filter(function (u) { return /^[0-9]+(\.[0-9]+)?$/.test(u.text) && Math.abs(u.y - t.y) < 60 && t.x - u.x > 0 && t.x - u.x < 1500; }).sort(function (a, b) { return Math.abs(a.y - t.y) - Math.abs(b.y - t.y); })[0];
        if (!d) { planAlc(t, t.text.slice(1)); return; }
        var w = t.text.slice(1), shp = null;
        T.filter(function (f) { return RE_SECKEY.test(f.text) && secInfo[f.text] && inView(v, f) && dist(f, t) < 1500; }).sort(function (a, b) { return dist(a, t) - dist(b, t); }).some(function (f) {
          shp = secInfo[f.text].shapes.filter(function (x) { return x.indexOf('[-' + w + 'x') === 0; })[0] || null; return !!shp;
        });
        if (!shp) { planAlc(t, w); return; }
        add(shp, parseFloat(d.text), 1, '外装ALC下地');
        var st = T.filter(function (u) { return /^[0-9]+-[0-9.]+φ\s*[hH]=[0-9.]+$/.test(u.text) && dist(u, t) < 800 && T.some(function (k) { return /^スタッド$/.test(k.text) && dist(k, u) < 400; }); }).sort(function (a, b) { return dist(a, t) - dist(b, t); })[0];
        if (st) { var sm = /^([0-9]+)-([0-9.]+)φ\s*[hH]=([0-9.]+)$/.exec(st.text); add('スタッド ' + sm[2] + 'φ', parseFloat(sm[3]), parseInt(sm[1], 10), 'スタッド'); stDone.add(st); }
      });
      // 長さの読めない [150 のそばのスタッドも数える(2026-12-11 ユーザー回答「スタッド 16φ は合計3本」、桜島 4G-17: 3つ目の [150 は「外装ALC下地」と同じ行に無い)。
      // この図(断面図の外)の「※[150に取付け」の上下200以内の「1-16φ h=110」で、上の読み方で数えていないもの
      if (stDone.size) T.forEach(function (u) {
        if (stDone.has(u) || !inView(v, u) || sectionOf(u, titles)) return;
        var sm = /^([0-9]+)-([0-9.]+)φ\s*[hH]=([0-9.]+)$/.exec(u.text); if (!sm) return;
        if (!T.some(function (k) { return /^※\[[0-9]+に取付/.test(k.text) && Math.abs(u.y - k.y) < 200 && Math.abs(k.x - u.x) < 300; })) return;
        add('スタッド ' + sm[2] + 'φ', parseFloat(sm[3]), parseInt(sm[1], 10), 'スタッド');
      });
      // デッキ受けの FB(2026-12-09 ユーザー指示「デッキ受けFB 6本」、桜島 3G-17): デッキ受けのレイヤの「FB-6x50」(長さの無い表記)の下線の端から出る引出線の先が、
      // 同じレイヤの縦線(FB の箱)の端に当たるもの1本ずつ。長さ = その縦線の長さ(240・300)。先が矢印(ア の図)のものは数えない
      T.filter(function (t) { return /^FB-[0-9.]+x[0-9.]+$/.test(t.text) && /デッキ受け/.test(P.layers[t.lay - 1] || ''); }).forEach(function (t) {
        // 図の外の断面図(3G-17A のウ断面)の表記は、その断面の場所の数を掛ける(2026-12-10 ユーザー指摘「ウ断面に FB-6x50 長さ50 が2本ある。漏れ」、桜島 3G-17・17A:
        // ウ断面は立面図に旗が無く、H断面(旗1つ)の中の入れ子 → 1か所 × 引出線2本 = 2)
        var mul = 1;
        if (!inView(v, t)) {
          var sx = isLeft(t) ? null : sectionOf(t, titles);
          var placesOf = function (L1, d) {
            if (d > 5) return 0;
            var f = flagsBySec[L1], n = f ? f.matched.length + f.unmatched : 0;
            Object.keys(secInfo).forEach(function (L2) { if (L2 !== L1 && secInfo[L2].nested.indexOf(L1) >= 0) n += placesOf(L2, d + 1); });
            return n;
          };
          mul = sx ? placesOf(sx.letter, 0) : 0;
          if (!mul) return;
        }
        var ul = L.find(function (l) { return Math.abs(l[1] - l[3]) < 0.5 && Math.abs(l[1] - t.y) < 20 && Math.abs(l[0] - l[2]) > 300 && (Math.abs(Math.max(l[0], l[2]) - t.x) < 20 || Math.abs(Math.min(l[0], l[2]) - t.x) < 20); });
        // 下線の無い表記(2026-12-11 ユーザー指摘「仕口に取り付く FB-6x100 が漏れてる」、桜島 4G-17): 文字の左下(30以内)から出る引出線(縦線のあと斜めの線も)
        var fbW = parseFloat(/^FB-[0-9.]+x([0-9.]+)$/.exec(t.text)[1]);
        // 傾いた梁に沿って回して書いた表記(2026-12-22 ユーザー回答「-22 の継手のそばの FB-6x50 240 は4枚」、桜島 3B-19 の 3Sb596-22: 斜めの小梁の取合いの継手で、
        // 表記・下線・引出線・FB の箱〈240x50〉がすべて約80°傾く): 表記と平行な下線の端から出る引出線の先が、長さ = 幅(50)の同じレイヤの辺の上にあり、
        // その辺の両端から直角に同じ長さの線が出ていれば、長さ = その線の長さ
        var rLen = null;
        if (!ul && t.tb && Math.abs(Math.sin(t.tb.rot)) > 0.05) {
          rLen = (function () {
            var ca = Math.cos(t.tb.rot), sa = Math.sin(t.tb.rot), lay = t.lay;
            var segLen = function (l) { return Math.hypot(l[2] - l[0], l[3] - l[1]); };
            var par = function (l) { var d = segLen(l); return d > 0 && Math.abs(((l[2] - l[0]) * sa - (l[3] - l[1]) * ca) / d) < 0.05; };
            var bx = tbBox(t), cx = (bx.x0 + bx.x1) / 2, cy = (bx.y0 + bx.y1) / 2, hh = tbH(t);
            var under = L.filter(function (l) {
              if (l[4] !== lay || !par(l) || segLen(l) < 0.8 * t.tb.w) return false;
              var d = segLen(l), dist0 = Math.abs(((cx - l[0]) * (l[3] - l[1]) - (cy - l[1]) * (l[2] - l[0])) / d);
              return dist0 < 1.5 * hh && Math.min(Math.hypot(l[0] - cx, l[1] - cy), Math.hypot(l[2] - cx, l[3] - cy)) < d;
            })[0];
            if (!under) return null;
            var tips = [];
            [[under[0], under[1]], [under[2], under[3]]].forEach(function (e) {
              L.forEach(function (l) {
                if (l === under || l[4] !== lay || par(l)) return;
                if (Math.hypot(l[0] - e[0], l[1] - e[1]) < 3) tips.push([l[2], l[3]]); else if (Math.hypot(l[2] - e[0], l[3] - e[1]) < 3) tips.push([l[0], l[1]]);
              });
            });
            var res = null;
            tips.forEach(function (tp) {
              if (res !== null) return;
              L.forEach(function (a) {
                if (res !== null || a[4] !== lay || Math.abs(segLen(a) - fbW) > 1) return;
                var d = segLen(a), ux = (a[2] - a[0]) / d, uy = (a[3] - a[1]) / d, pr = (tp[0] - a[0]) * ux + (tp[1] - a[1]) * uy;
                if (pr < -2 || pr > d + 2 || Math.abs((tp[0] - a[0]) * uy - (tp[1] - a[1]) * ux) > 3) return;
                var sideFrom = function (px, py) { return L.filter(function (b) { if (b === a || b[4] !== lay) return false; var bl = segLen(b); if (bl < fbW || Math.abs(((b[2] - b[0]) * ux + (b[3] - b[1]) * uy) / bl) > 0.05) return false; return Math.hypot(b[0] - px, b[1] - py) < 1 || Math.hypot(b[2] - px, b[3] - py) < 1; }).map(segLen); };
                var s1 = sideFrom(a[0], a[1]), s2 = sideFrom(a[2], a[3]);
                var m = s1.filter(function (x) { return s2.some(function (y) { return Math.abs(x - y) < 1; }); }).sort(function (x, y) { return y - x; })[0];
                if (m) res = m;
              });
            });
            return res;
          })();
        }
        // 上の読み方は、今までの読み方で長さが1つも読めないときだけ使う(5G-17 の傾いた表記は今までの読み方で1つの表記から2本)
        var rotFallback = function () { if (rLen) add(t.text, Math.round(rLen * 10) / 10, mul, 'デッキ受け'); };
        var ends = ul ? [[ul[0], ul[1]], [ul[2], ul[3]]] : [], lens = {};
        if (!ul) {
          var st = [t.x, t.y], seen = [];
          for (var hop = 0; hop < 2; hop++) {
            var cand = L.filter(function (l) { if (l[4] !== t.lay || seen.indexOf(l) >= 0) return false; return Math.hypot(l[0] - st[0], l[1] - st[1]) < (hop ? 3 : 30) || Math.hypot(l[2] - st[0], l[3] - st[1]) < (hop ? 3 : 30); });
            // 斜めの線が出ていれば、そこが引出線の折れ点(縦線の端の文字で、縦線と斜めの線が両方出る形。4G-17 右の FB-6x100)
            var nx = cand.find(function (l) { return Math.abs(l[0] - l[2]) >= 0.5 && Math.abs(l[1] - l[3]) >= 5; }) || cand.find(function (l) { return Math.abs(l[0] - l[2]) < 0.5; });
            if (!nx) break;
            if (Math.abs(nx[0] - nx[2]) >= 0.5) { var ne = Math.hypot(nx[0] - st[0], nx[1] - st[1]) < Math.hypot(nx[2] - st[0], nx[3] - st[1]) ? [nx[0], nx[1]] : [nx[2], nx[3]]; ends.push(ne); break; }
            seen.push(nx);
            st = Math.hypot(nx[0] - st[0], nx[1] - st[1]) < Math.hypot(nx[2] - st[0], nx[3] - st[1]) ? [nx[2], nx[3]] : [nx[0], nx[1]];
          }
          if (!ends.length) { rotFallback(); return; }
        }
        // 箱 = 同じレイヤの縦線2本(FB の幅だけ離れる)。引出線の先が箱の角でなく、上の辺の中(4G-17 の Sb29A・Sb248 の仕口)や箱の中(FB-6x100)でもよい。
        // 長さ = 箱の縦線の、上下につながる線を合わせた長さ(FB-6x100: 50 + 60 = 110)
        var vl = L.filter(function (b) { return b[4] === t.lay && Math.abs(b[0] - b[2]) < 0.5 && Math.abs(b[1] - b[3]) > 9.5; });
        var spanAt = function (b) {
          var y0 = Math.min(b[1], b[3]), y1 = Math.max(b[1], b[3]), grown = true;
          while (grown) { grown = false; vl.forEach(function (c) { if (Math.abs(c[0] - b[0]) > 0.5) return; var c0 = Math.min(c[1], c[3]), c1 = Math.max(c[1], c[3]); if (c0 < y0 - 0.5 && c1 >= y0 - 0.5) { y0 = c0; grown = true; } if (c1 > y1 + 0.5 && c0 <= y1 + 0.5) { y1 = c1; grown = true; } }); }
          return [y0, y1];
        };
        var boxAt = function (e) {
          var cs = [];
          vl.forEach(function (a) {
            var sa = spanAt(a);
            if (e[1] < sa[0] - 5 || e[1] > sa[1] + 5) return;
            vl.forEach(function (b) {
              if (b[0] - a[0] < fbW - 1 || b[0] - a[0] > fbW + 1 || e[0] < a[0] - 1 || e[0] > b[0] + 1) return;
              var sb = spanAt(b);
              if (Math.abs(sa[0] - sb[0]) > 1 || Math.abs(sa[1] - sb[1]) > 1) return;
              cs.push(sa[1] - sa[0]);
            });
          });
          return cs.sort(function (p, q) { return p - q; })[0];
        };
        // 斜めの梁の仕口の、✕の入った傾いた箱(2026-12-11 ユーザー指示、桜島 4G-17 イの旗のそばの CSb496: 約 50x60 の箱 → FB-6x50 長さ60):
        // 引出線の先の角から出る、別のレイヤの直角の2辺(1辺 = FB の幅)、箱を閉じる辺と✕の線。長さ = 幅でない辺
        var rotBoxAt = function (e) {
          var at = L.filter(function (l) { return l[4] !== t.lay && (Math.hypot(l[0] - e[0], l[1] - e[1]) < 1 || Math.hypot(l[2] - e[0], l[3] - e[1]) < 1); })
            .map(function (l) { var f = Math.hypot(l[0] - e[0], l[1] - e[1]) < 1; return { dx: (f ? l[2] : l[0]) - e[0], dy: (f ? l[3] : l[1]) - e[1], len: Math.hypot(l[2] - l[0], l[3] - l[1]) }; });
          var r = null;
          at.forEach(function (a) { at.forEach(function (b) {
            if (r !== null || a === b || Math.abs(a.len - fbW) > 1 || b.len < fbW - 1 || Math.abs(a.dx * b.dx + a.dy * b.dy) > 0.02 * a.len * b.len) return;
            // 箱を閉じる辺(幅の辺の先から、長さの辺と平行な線)と、箱の中の✕(角から出る、2辺の間の向きの線)
            var p = [e[0] + a.dx, e[1] + a.dy];
            var close = L.some(function (l) { var f = Math.hypot(l[0] - p[0], l[1] - p[1]) < 1, g = Math.hypot(l[2] - p[0], l[3] - p[1]) < 1; if (!f && !g) return false; var ux = (f ? l[2] - l[0] : l[0] - l[2]), uy = (f ? l[3] - l[1] : l[1] - l[3]); return Math.abs(Math.hypot(ux, uy) - b.len) < 1 && Math.abs(ux * b.dy - uy * b.dx) < 0.02 * b.len * b.len; });
            var cross = at.some(function (c) { return c !== a && c !== b && c.len > b.len && (c.dx * a.dx + c.dy * a.dy) > 0 && (c.dx * b.dx + c.dy * b.dy) > 0; });
            if (!(close && cross)) return;
            // 長さの辺の先に同じ向きでつながる線も足す(2026-12-11 ユーザー回答「長さは 60+50 の 110」: ✕の箱が 60 と 50 の2つに分かれて描かれている)
            var tot = b.len, q = [e[0] + b.dx, e[1] + b.dy], ux = b.dx / b.len, uy = b.dy / b.len, more = true;
            while (more) {
              more = false;
              L.forEach(function (l) {
                if (l[4] === t.lay) return;
                var f = Math.hypot(l[0] - q[0], l[1] - q[1]) < 1, g = Math.hypot(l[2] - q[0], l[3] - q[1]) < 1; if (!f && !g) return;
                var vx = f ? l[2] - l[0] : l[0] - l[2], vy = f ? l[3] - l[1] : l[1] - l[3], vl = Math.hypot(vx, vy);
                if (vl < 1 || (vx * ux + vy * uy) < 0.999 * vl) return;
                tot += vl; q = [q[0] + vx, q[1] + vy]; more = true;
              });
            }
            r = tot;
          }); });
          return r;
        };
        // 横向きの箱(2026-12-18 ユーザーの Excel「FB-6x50 240 2」、桜島 3B-14 の 3Sb596-3〜5: 継手のそばの上下フランジの FB が 240x50 の横長の箱で描かれ、
        // 引出線の先が箱の左の辺〈長さ = 幅50〉の途中に当たる): 先が同じレイヤの縦の辺(長さ = FB の幅)の上にあり、その辺の上下の端から同じレイヤの
        // 同じ長さの横線2本が出て、その先が幅の縦の辺で閉じるとき、長さ = 横線の長さ
        var hBoxAt = function (e) {
          var r = null;
          vl.forEach(function (a) {
            if (r !== null || Math.abs(a[0] - e[0]) > 1 || Math.abs(Math.abs(a[1] - a[3]) - fbW) > 1) return;
            var y0 = Math.min(a[1], a[3]), y1 = Math.max(a[1], a[3]);
            if (e[1] < y0 - 1 || e[1] > y1 + 1) return;
            // 箱の右の辺に当たる形も(2026-12-22、桜島 3B-19 の 3Sb596-23・-24: 梁が継手の左にあり、引出線の先が箱の右の辺)
            var far = function (l) { return Math.abs(l[0] - a[0]) < 1 ? l[2] : l[0]; };
            var hl = function (y) { return L.filter(function (l) { return l[4] === t.lay && Math.abs(l[1] - l[3]) < 0.5 && Math.abs(l[1] - y) < 0.5 && (Math.abs(l[0] - a[0]) < 1 || Math.abs(l[2] - a[0]) < 1) && Math.abs(l[0] - l[2]) > fbW; }); };
            hl(y0).forEach(function (h0) {
              if (r !== null) return;
              var x1 = far(h0);
              if (!hl(y1).some(function (h1) { return Math.abs(far(h1) - x1) < 1; })) return;
              if (!vl.some(function (b) { return Math.abs(b[0] - x1) < 1 && Math.abs(Math.min(b[1], b[3]) - y0) < 1 && Math.abs(Math.max(b[1], b[3]) - y1) < 1; })) return;
              r = Math.abs(x1 - a[0]);
            });
          });
          return r;
        };
        // 引出線の先が横長の箱の中にあるもの(2026-12-22 ユーザー回答「-3 の右端の継手の FB-6x100 も拾って」、桜島 3B-30 の 3Sb58M-3: 継手の平面図の
        // 110x100 の箱〈上下の辺が 50 と 60 の2本に分かれる〉が上下フランジに1つずつ): 同じレイヤの、長さ = 幅(100)の縦の辺2本の間に先があり、
        // 2本の上下の端を同じレイヤの横線(つながる線を合わせる)が結ぶとき、長さ = 2本の間(一番小さい箱)
        var inHBoxAt = function (e) {
          var r = null;
          var hcov = function (y, x0, x1) {
            var row = L.filter(function (h) { return h[4] === t.lay && Math.abs(h[1] - h[3]) < 0.5 && Math.abs(h[1] - y) < 0.5; }).map(function (h) { return [Math.min(h[0], h[2]), Math.max(h[0], h[2])]; });
            var at = x0, grown = true;
            while (grown && at < x1 - 0.5) { grown = false; row.forEach(function (h) { if (h[0] <= at + 0.5 && h[1] > at + 0.5) { at = h[1]; grown = true; } }); }
            return at >= x1 - 0.5;
          };
          vl.forEach(function (a) {
            if (Math.abs(Math.abs(a[1] - a[3]) - fbW) > 1 || a[0] > e[0]) return;
            var y0 = Math.min(a[1], a[3]), y1 = Math.max(a[1], a[3]);
            if (e[1] < y0 || e[1] > y1) return;
            vl.forEach(function (b) {
              if (b[0] < e[0] || b[0] - a[0] < fbW / 2 || Math.abs(Math.min(b[1], b[3]) - y0) > 0.5 || Math.abs(Math.max(b[1], b[3]) - y1) > 0.5) return;
              if (!hcov(y0, a[0], b[0]) || !hcov(y1, a[0], b[0])) return;
              if (r === null || b[0] - a[0] < r) r = b[0] - a[0];
            });
          });
          return r;
        };
        L.forEach(function (l) {
          if (l === ul || Math.abs(l[1] - l[3]) < 5 || (!ul && Math.abs(l[0] - l[2]) < 0.5)) return;   // 下線の無い表記は、縦の引出線そのものを除く
          var pe = [[l[0], l[1]], [l[2], l[3]]], k = pe.findIndex(function (f) { return ends.some(function (e) { return Math.hypot(e[0] - f[0], e[1] - f[1]) < 3; }); });
          if (k < 0) return;
          var e = pe[1 - k];
          var box = L.filter(function (b) { return b[4] === t.lay && Math.abs(b[0] - b[2]) < 0.5 && Math.abs(b[0] - e[0]) < 1 && Math.abs(b[1] - b[3]) > 49.5 && (Math.abs(b[1] - e[1]) < 5 || Math.abs(b[3] - e[1]) < 5) &&
            // 引出線の矢印の線(先から出る、同じ長さの斜めの線と組。4B-21 の 50.4)は箱の辺ではない
            !L.some(function (c) { return c !== b && c !== l && c[4] === t.lay && Math.abs(c[0] - c[2]) > 1 && Math.abs(Math.hypot(c[0] - c[2], c[1] - c[3]) - Math.abs(b[1] - b[3])) < 0.3 && Math.min(Math.hypot(c[0] - e[0], c[1] - e[1]), Math.hypot(c[2] - e[0], c[3] - e[1])) < 0.5; }); })   // 50 も(ウ断面の 50x50 の箱)
            .sort(function (p, q) { return Math.abs(p[1] - p[3]) - Math.abs(q[1] - q[3]); })[0];
          var ln = box ? Math.round(Math.abs(box[1] - box[3]) * 10) / 10 : null;
          if (!box) { var bl = boxAt(e) || rotBoxAt(e) || hBoxAt(e) || inHBoxAt(e); if (!bl) return; ln = Math.round(bl * 10) / 10; }
          lens[ln] = (lens[ln] || 0) + 1;
        });
        // 下線の無い表記(4G-17 の仕口の FB-6x100)は備考を空欄(2026-12-11 ユーザー回答「FB-6x100 110 はデッキ受けではない。空欄で OK」)
        // 下線の無い FB-6x50(2026-12-14、桜島 5G-17: 4G-17 と同じデッキ受けの FB-6x50 が下線なしで書かれ、備考が空欄になっていた)はデッキ受けのまま。空欄は幅100(仕口の FB-6x100)だけ
        if (!Object.keys(lens).length) rotFallback();
        Object.keys(lens).forEach(function (ln) { add(t.text, parseFloat(ln), lens[ln] * mul, ul || fbW <= 50 ? 'デッキ受け' : ''); });
      });

      // 略号で書いた山形鋼(2026-12-22 ユーザー回答「L75B は H断面〈1断面〉・L断面〈3断面〉・N断面・E断面にもある。断面の線の長さ〈板までの〉を測って」、
      // 桜島 3B-31): 「L75B / L-75x75x12」と略号の下にサイズを書いた所があれば、その略号だけを書いた文字が断面の中にあるとき、そばの山形鋼の絵
      // (横の辺 = 脚の長さ 75 の長方形。縦の辺はつながる線を合わせる)1つ = 1本。長さ = 縦の辺の長さ(355 = 梁の下フランジの下面まで)。
      // 本数 = その断面の場所の数。備考 = 断面の副題、無ければ略号のそばの「…下地」の書き込み(外装ALC下地)
      (function () {
        var defs = {};
        T.forEach(function (u) {
          if (!/^L[0-9]+[A-Z]$/.test(u.text)) return;
          var sz = T.filter(function (w) { return /^L-[0-9.]+x[0-9.]+x[0-9.]+$/.test(w.text.replace(/X/g, 'x')) && u.y - w.y > 100 && u.y - w.y < 300 && Math.abs(w.x - u.x) < 500; })[0];   // 300 → 500(2026-12-22、桜島 3B-39: サイズの書き始めが略号の左 416)
          if (!sz) return;
          var d = defs[u.text] = defs[u.text] || { size: sz.text.replace(/X/g, 'x'), notes: [] };
          T.forEach(function (k) { if (/下地$/.test(k.text) && k.text !== 'ACW下地' && dist(k, u) < 400 && !titles.some(function (h) { return dist(h, k) < 300; })) d.notes.push(k.text); });
        });
        if (!Object.keys(defs).length) return;
        var places = function (L1, dd) {
          if (dd > 5) return 0;
          var f = flagsBySec[L1], n = f ? f.matched.length + f.unmatched : 0;
          Object.keys(secInfo).forEach(function (L2) { if (L2 !== L1 && secInfo[L2].nested.indexOf(L1) >= 0) n += places(L2, dd + 1); });
          return n;
        };
        var used = [];
        T.forEach(function (t) {
          var d = defs[t.text]; if (!d) return;
          if (T.some(function (w) { return /^L-[0-9]/.test(w.text) && t.y - w.y > 100 && t.y - w.y < 300 && Math.abs(w.x - t.x) < 500; })) return;
          var sc = sectionOf(t, titles); if (!sc || !/^[A-Z]$/.test(sc.letter)) return;
          var mul = places(sc.letter, 0); if (!mul) return;
          var leg = parseFloat(/^L-([0-9.]+)x/.exec(d.size)[1]);
          var hs = L.filter(function (h) { return Math.abs(h[1] - h[3]) < 0.5 && Math.abs(Math.abs(h[0] - h[2]) - leg) < 0.6 && dist({ x: h[0], y: h[1] }, t) < 700; });
          var vcov = function (x, y0, y1, lay) {
            var col = L.filter(function (q) { return q[4] === lay && Math.abs(q[0] - q[2]) < 0.5 && Math.abs(q[0] - x) < 0.5; }).map(function (q) { return [Math.min(q[1], q[3]), Math.max(q[1], q[3])]; });
            var at = y0, grown = true;
            while (grown && at < y1 - 0.5) { grown = false; col.forEach(function (q) { if (q[0] <= at + 0.5 && q[1] > at + 0.5) { at = q[1]; grown = true; } }); }
            return at >= y1 - 0.5;
          };
          var best = null;
          hs.forEach(function (a) {
            var x0 = Math.min(a[0], a[2]), x1 = Math.max(a[0], a[2]);
            hs.forEach(function (b) {
              if (b === a || b[4] !== a[4] || b[1] - a[1] < 50 || Math.abs(Math.min(b[0], b[2]) - x0) > 0.6) return;
              if (!vcov(x0, a[1], b[1], a[4]) || !vcov(x1, a[1], b[1], a[4])) return;
              if (used.some(function (k) { return Math.abs(k.x - x0) < 1 && Math.abs(k.y - a[1]) < 1; })) return;
              var dd = Math.hypot((x0 + x1) / 2 - t.x, Math.max(0, a[1] - t.y, t.y - b[1]));
              if (!best || dd < best.d) best = { d: dd, x: x0, y: a[1], h: b[1] - a[1] };
            });
          });
          if (!best) return;
          used.push(best);
          var sub = secInfo[sc.letter] && secInfo[sc.letter].title.sub;
          add(d.size, Math.round(best.h * 10) / 10, mul, sub || d.notes[0] || '');
        });
        // 略号とサイズを書いた断面だけにある山形鋼(2026-12-22、桜島 3B-39 の B断面〈外装ALC下地〉「L75B / L-75x75x12」: 旗1つ・立面図に17本):
        // 断面の山形鋼の絵(脚の幅の長方形)の長さと、この図の同じレイヤの 脚 x 長さ の長方形の数。上で同じサイズを拾っていれば数えない
        Object.keys(defs).forEach(function (nm) {
          var d = defs[nm]; if (Object.keys(items).some(function (k) { return items[k].size === d.size; })) return;
          T.some(function (t) {
            if (t.text !== nm) return false;
            var sc = sectionOf(t, titles), sub = sc && secInfo[sc.letter] && secInfo[sc.letter].title.sub;
            if (!sub || !/ALC下地$/.test(sub) || !places(sc.letter, 0)) return false;
            var leg = parseFloat(/^L-([0-9.]+)x/.exec(d.size)[1]);
            var boxesOf = function (ok) {
              var out = [], hs = L.filter(function (h) { return P.layers[h[4] - 1] === 'ALC下地' && Math.abs(h[1] - h[3]) < 0.5 && Math.abs(Math.abs(h[0] - h[2]) - leg) < 0.6 && ok({ x: (h[0] + h[2]) / 2, y: h[1] }); });
              var side = function (x, y0, y1) {
                var at = y0, grown = true;
                while (grown && at < y1 - 0.5) {
                  grown = false;
                  L.forEach(function (q) { if (P.layers[q[4] - 1] !== 'ALC下地' || Math.abs(q[0] - q[2]) > 0.5 || Math.abs(q[0] - x) > 0.5) return; var a = Math.min(q[1], q[3]), b = Math.max(q[1], q[3]); if (a <= at + 0.5 && b > at + 0.5) { at = b; grown = true; } });
                }
                return at;
              };
              hs.forEach(function (a) {
                var x0 = Math.min(a[0], a[2]), y1 = Math.min(side(x0, a[1], 1e9), side(x0 + leg, a[1], 1e9)), h = y1 - a[1];
                if (h > 50 && !out.some(function (o) { return Math.abs(o.x - x0) < 1; })) out.push({ x: x0, h: h });
              });
              return out;
            };
            var bx = boxesOf(function (p) { return inView(v, p); }), byH = {};
            bx.forEach(function (b) { var k = Math.round(b.h * 10) / 10; byH[k] = (byH[k] || 0) + 1; });
            // 断面の絵にも同じ長さの縦線があるものだけ
            var hsK = Object.keys(byH).filter(function (k) { return L.some(function (q) { return Math.abs(q[0] - q[2]) < 0.5 && dist({ x: q[0], y: q[1] }, t) < 1500 && Math.abs(Math.abs(q[1] - q[3]) - parseFloat(k)) < 0.6 && !inView(v, { x: q[0], y: q[1] }); }); });
            hsK.forEach(function (k) { add(d.size, parseFloat(k), byH[k], sub); });
            return hsK.length > 0;
          });
        });
      })();

      // 符号の無い「PL-6x50x110」の引出線の先が、同じ大きさの(回した)長方形の中にあるもの(2026-12-22 ユーザー質問「PL-6x50x110 は拾えていますか」、
      // 桜島 3B-31 の 3CSb582-3: 角度付の [150 の下の板)= 先1つ1枚。備考 = 長方形のレイヤが「…下地」ならその名前
      T.forEach(function (t) {
        var pm = /^PL-[0-9.]+x([0-9.]+)x([0-9.]+)$/.exec(t.text); if (!pm || !inView(v, t) || sectionOf(t, titles)) return;
        if (Object.keys(items).some(function (k) { return items[k].size === t.text; })) return;
        if (T.some(function (u) { return RE_MARK.test(u.text) && !RE_NOT_MARK.test(u.text) && dist(u, t) < 400; })) return;
        var W = parseFloat(pm[1]), Ln = parseFloat(pm[2]);
        var lt = leaderTips(t); if (!lt) return;
        var segLen = function (l) { return Math.hypot(l[2] - l[0], l[3] - l[1]); };
        lt.tips.forEach(function (tp) {
          var lay = null;
          L.some(function (a) {
            // 回した長方形だけ(N2B-13・N3B-12 などの横向きの捨てPL は別の読み方)。レイヤは「…下地」
            if (Math.abs(segLen(a) - Ln) > 1 || Math.hypot((a[0] + a[2]) / 2 - tp.x, (a[1] + a[3]) / 2 - tp.y) > Ln || !/下地$/.test(P.layers[a[4] - 1] || '')) return false;
            if (Math.abs(a[0] - a[2]) < 1 || Math.abs(a[1] - a[3]) < 1) return false;
            return L.some(function (b) {
              if (b === a || b[4] !== a[4] || Math.abs(segLen(b) - Ln) > 1) return false;
              var d = Math.abs(((b[0] - a[0]) * (a[3] - a[1]) - (b[1] - a[1]) * (a[2] - a[0])) / Ln);
              if (Math.abs(d - W) > 1) return false;
              var xs = [a[0], a[2], b[0], b[2]], ys = [a[1], a[3], b[1], b[3]];
              if (tp.x < Math.min.apply(null, xs) || tp.x > Math.max.apply(null, xs) || tp.y < Math.min.apply(null, ys) || tp.y > Math.max.apply(null, ys)) return false;
              lay = a[4]; return true;
            });
          });
          if (lay === null) return;
          var ln = P.layers[lay - 1] || '';
          add(t.text, '', 1, /下地$/.test(ln) ? ln : '');
        });
      });
      // 立面図の「スタッド」の書き込みのそば(400以内)の「1-16φ(H=110)」(2026-12-22、桜島 3B-31: 柱頭の [150 に付くスタッド。断面図の同じ書き込みは数えない)
      if (!Object.keys(items).some(function (k) { return /^スタッド/.test(items[k].size); })) T.forEach(function (u) {
        var sm = /^([0-9]+)-([0-9.]+)φ\s*\([hH]=([0-9.]+)\)$/.exec(u.text); if (!sm || !inView(v, u) || sectionOf(u, titles)) return;
        if (!T.some(function (k) { return k.text === 'スタッド' && dist(k, u) < 400; })) return;
        add('スタッド ' + sm[2] + 'φ', parseFloat(sm[3]), parseInt(sm[1], 10), 'スタッド');
      });

      // 下地のレイヤの長さの無い「FB-9x150」で、同じ行の左の寸法の数字(長さ)と、同じレイヤの 長さ x 幅 の長方形があるもの(2026-12-22 ユーザー回答
      // 「LGS下地 FB-9x150 は長さ 3240・1本」、桜島 3B-16 の 3Sb596-12: 表記の下線が寸法 3240 の線の端まで伸び、その下に 3240x150 の箱)。本数 = その長方形の数
      T.forEach(function (t) {
        var fm = /^FB-([0-9.]+)x([0-9.]+)$/.exec(t.text); if (!fm || !inView(v, t) || !t.lay) return;
        var layN = P.layers[t.lay - 1] || ''; if (!/下地/.test(layN) || /デッキ受け/.test(layN)) return;
        var fw = parseFloat(fm[2]);
        var ds = T.filter(function (u) { return /^[0-9]+(\.[0-9]+)?$/.test(u.text) && rowDy(u, t) < 0.6 * tbH(t) && textRightX(u) < textLeftX(t) && inView(v, u); }).sort(function (a, b) { return b.x - a.x; });
        var d = ds[0]; if (!d) return;
        var len = parseFloat(d.text);
        var hs = L.filter(function (l) { return l[4] === t.lay && Math.abs(l[1] - l[3]) < 0.5 && Math.abs(Math.abs(l[0] - l[2]) - len) < 1 && inView(v, { x: (l[0] + l[2]) / 2, y: l[1] }); });
        var n = 0, seen = {};
        hs.forEach(function (a) {
          var x0 = Math.min(a[0], a[2]);
          if (!hs.some(function (b) { return Math.abs(b[1] - a[1] - fw) < 0.6 && Math.abs(Math.min(b[0], b[2]) - x0) < 1; })) return;
          var k = Math.round(x0) + '_' + Math.round(a[1]); if (seen[k]) return; seen[k] = 1; n++;
        });
        if (n && !Object.keys(items).some(function (k) { return items[k].size === t.text; })) add(t.text, len, n, layN.replace(/^_/, ''));
      });
      // FB: 表記の寸法の□(長さ×幅)を数える。梁が傾いていると□も傾くので、向きを問わず「長さLの平行な2本の線が幅Wだけ離れている」組を数える
      fbDims.forEach(function (fb) {
        var ls = L.filter(function (l) { return Math.abs(Math.hypot(l[2] - l[0], l[3] - l[1]) - fb.l) < 0.6 && inView(v, { x: (l[0] + l[2]) / 2, y: (l[1] + l[3]) / 2 }); });
        // 正方形(長さ = 幅。FB-9x100x100)は横の組と縦の組で同じ□を2回数えるので、組の中心が同じ(1以内)ものは1回(2026-12-22、桜島 3B-30: 平面図の□20個を40と数えていた)。
        // 数えた組の線がすべて同じ「…下地」のレイヤなら、備考をそのレイヤの名前にする(3B-30 の LGS下地。3G-16 の FB-9x100 100 と同じ扱い)
        var cnt = 0, used = new Set(), ctrs = [], lays = {};
        ls.forEach(function (a) {
          if (used.has(a)) return;
          var ux = (a[2] - a[0]) / fb.l, uy = (a[3] - a[1]) / fb.l, mx = (a[0] + a[2]) / 2, my = (a[1] + a[3]) / 2;
          var b = ls.find(function (c) {
            if (c === a || used.has(c)) return false;
            var vx = (c[2] - c[0]) / fb.l, vy = (c[3] - c[1]) / fb.l;
            if (Math.abs(ux * vy - uy * vx) > 0.01) return false;              // 平行
            var cx = (c[0] + c[2]) / 2 - mx, cy = (c[1] + c[3]) / 2 - my;
            var along = cx * ux + cy * uy, across = Math.abs(cx * uy - cy * ux);
            return Math.abs(along) < 1 && Math.abs(across - fb.w) < 0.8;
          });
          if (!b) return;
          used.add(a); used.add(b);
          var cx0 = (mx + (b[0] + b[2]) / 2) / 2, cy0 = (my + (b[1] + b[3]) / 2) / 2;
          if (ctrs.some(function (c) { return Math.abs(c[0] - cx0) < 1 && Math.abs(c[1] - cy0) < 1; })) return;
          ctrs.push([cx0, cy0]); lays[a[4]] = 1; lays[b[4]] = 1; cnt++;
        });
        var layNote = Object.keys(lays).length === 1 && /下地$/.test(P.layers[Object.keys(lays)[0] - 1] || '') ? P.layers[Object.keys(lays)[0] - 1].replace(/^[_＊]/, '') : '';
        // □の辺が別の材の線で切られているもの(2026-12-16 ユーザー回答「FB-6x50x110 はどちらも1枚」、桜島 3B-05: □の中を [-200 の線が通り、長さ110の辺が 50+60 に分かれていた):
        // □の対角線2本(✕。長さ √(L²+W²)、向きが逆、外形 L×W)でも数え、多いほうにする
        var dg = Math.hypot(fb.l, fb.w), xs = L.filter(function (l) { return Math.abs(Math.hypot(l[2] - l[0], l[3] - l[1]) - dg) < 0.6 && Math.abs(l[0] - l[2]) > 1 && Math.abs(l[1] - l[3]) > 1 && inView(v, { x: (l[0] + l[2]) / 2, y: (l[1] + l[3]) / 2 }); });
        var xc = 0, xused = new Set();
        xs.forEach(function (a) {
          if (xused.has(a)) return;
          var w0 = Math.abs(a[2] - a[0]), h0 = Math.abs(a[3] - a[1]);
          if (!((Math.abs(w0 - fb.l) < 0.6 && Math.abs(h0 - fb.w) < 0.6) || (Math.abs(w0 - fb.w) < 0.6 && Math.abs(h0 - fb.l) < 0.6))) return;
          var sa = (a[2] - a[0]) * (a[3] - a[1]) > 0;
          var b = xs.find(function (c) { return c !== a && !xused.has(c) && ((c[2] - c[0]) * (c[3] - c[1]) > 0) !== sa && Math.abs(Math.min(c[0], c[2]) - Math.min(a[0], a[2])) < 0.6 && Math.abs(Math.min(c[1], c[3]) - Math.min(a[1], a[3])) < 0.6; });
          if (b) { xused.add(a); xused.add(b); xc++; }
        });
        if (xc > cnt) { cnt = xc; layNote = ''; }
        if (cnt) add('FB-' + fb.t + 'x' + fb.w, fb.l, cnt, layNote || 'デッキ受け');
      });

      // 長さの無い「FB-6x50」(2026-11-21 ユーザー指摘「FB-6x50も拾えるのでは？」、EA2-RG-05 の平面図「FB-6x50 (上FLG付き)」):
      // 引出線の先の □(幅 = 表記の幅だけ離れた、同じ範囲の平行な横線2本)の長さを切板名に、表記1つにつき1本。備考は表記のそばの(〜)
      T.forEach(function (t) {
        var m = /^FB-([0-9.]+)x([0-9.]+)$/.exec(t.text);
        if (!m || !inView(v, t)) return;
        var w = parseFloat(m[2]), a0 = shapeAnchor(t);
        if (a0 === t) return;
        if (t.lay > 0 && /デッキ受/.test(P.layers[t.lay - 1] || '')) return;   // デッキ受けのレイヤの FB は下の「デッキ受けの FB」の読み方で数える
        var len = rectLenAt(a0, w);
        if (!len) return;
        var nt = T.filter(function (u) { return /^[(（].+[)）]$/.test(u.text) && t.y - u.y > 0 && t.y - u.y < 200 && t.x - u.x > 0 && t.x - u.x < 800; })[0];
        add('FB-' + m[1] + 'x' + m[2], len, 1, nt ? stripParen(nt.text) : '');
      });

      // 形鋼の受材(継手の表記がある断面=別の部材は除く)
      var doneShape = {};
      // 開口の枠(三方枠)のある平面図(2026-11-27 ユーザー指示、26-14 N2G-18「75x6 = 411.8・448.1・489.1・530.1 の4本、敷居受け L100 = 2090 が1本」):
      //  - デッキ受けの山形鋼 = 同じ高さ(梁のフランジ)から下がる縦の材が3本以上あり、すぐ横(60以内)に同じ長さの数字(小数第1位)があるもの。1本ずつ
      //  - 敷居受けの山形鋼 = 「敷居受け」の文字(平面図)のそば(端が700以内)の、同じ長さの数字が書かれた材で一番長いもの1本
      if (Object.keys(secInfo).some(function (k) { return secInfo[k].title.sub === '三方枠'; })) {
        // 敷居受けの形鋼 = 断面図で「敷居受け」の文字の横に書かれた山形鋼。デッキ受けの形鋼 = 副題「デッキ受け」の断面のそれ以外の山形鋼
        var sillT = T.filter(function (t) { return /^L-[0-9]/.test(t.text) && sectionOf(t, titles) && T.some(function (u) { return u.text === '敷居受け' && Math.abs(u.y - t.y) < 30 && Math.abs(u.x - t.x) < 800; }); });   // 同じ高さの左右800以内(N2G-18 は567)
        var sillL = sillT.length ? sillT[0].text : null;
        // 副題「デッキ受け」の断面が2つ以上あるときは、平面図に表記が直接書かれていない山形鋼の断面(2026-12-14 ユーザー指摘「L-75 は 411.8・448.1・489.1・530.1」、
        // 26-14 N3G-20: b断面 L-100x75x7 は平面図に「デッキ受け L-100x75x7」と書かれた別の材。開口の枠の材は c断面 L-75x75x6)
        var dks = Object.keys(secInfo).filter(function (k) { return secInfo[k].title.sub === 'デッキ受け' && secInfo[k].shapes.length; });
        var inPlanText = function (k) { return secInfo[k].shapes.some(function (x) { return /^L-/.test(x) && T.some(function (t) { return t.text === x && inView(v, t) && !sectionOf(t, titles); }); }); };
        var dk = dks.length > 1 ? (dks.filter(function (k) { return !inPlanText(k); })[0] || dks[0]) : dks[0];
        var deckL = dk ? secInfo[dk].shapes.filter(function (x) { return /^L-/.test(x) && x !== sillL; }) : [];
        var nums = T.filter(function (t) { return inView(v, t) && !sectionOf(t, titles) && /^[0-9]+(\.[0-9])?$/.test(t.text) && parseFloat(t.text) >= 100; });
        var mem = [];
        nums.forEach(function (t) {
          var val = parseFloat(t.text);
          var l = L.find(function (l) { return Math.abs(l[0] - l[2]) < 0.5 && Math.abs(Math.abs(l[1] - l[3]) - val) < 0.2 && Math.abs(l[0] - t.x) < 60 && t.y < Math.max(l[1], l[3]) && t.y > Math.min(l[1], l[3]); });
          if (l && /\./.test(t.text)) mem.push({ val: val, top: Math.round(Math.max(l[1], l[3])), x: l[0] });   // 長さは小数第1位まで書かれたもの(立面図の寸法 400 などは除く)
        });
        var byTop = {}; mem.forEach(function (m) { (byTop[m.top] = byTop[m.top] || []).push(m); });
        // 5本以上並ぶときは、両端の2本は開口の枠の縦の材(N2G-18 の 404.8・547.4)なので除く
        var deckMem = Object.keys(byTop).filter(function (k) { return byTop[k].length >= 3; }).reduce(function (a, k) {
          var g = byTop[k].slice().sort(function (p, q) { return p.x - q.x; }); if (g.length >= 5) g = g.slice(1, -1); return a.concat(g); }, []);
        if (deckL.length && deckMem.length) {
          deckMem.forEach(function (m) { add(deckL[0], m.val, 1, 'デッキ受け'); });
          deckL.forEach(function (x) { doneShape[x] = 1; });
          var sill = T.find(function (t) { return t.text === '敷居受け' && inView(v, t) && !sectionOf(t, titles); });
          if (sill && sillL) {
            var sillLen = null;
            nums.forEach(function (t) {
              var val = parseFloat(t.text);
              L.forEach(function (l) {
                if (Math.abs(Math.hypot(l[2] - l[0], l[3] - l[1]) - val) > 0.2 || Math.hypot((l[0] + l[2]) / 2 - t.x, (l[1] + l[3]) / 2 - t.y) > 150) return;
                if (Math.min(Math.hypot(l[0] - sill.x, l[1] - sill.y), Math.hypot(l[2] - sill.x, l[3] - sill.y)) > 700) return;
                if (!sillLen || val > sillLen) sillLen = val;
              });
            });
            if (sillLen) { add(sillL, sillLen, 1, '敷居受け'); doneShape[sillL] = 1; }
          }
        }
      }
      // 袖壁取合のひらがなの断面(2026-11-27 ユーザー指示、26-14 N2G-22 の あ・い・う断面。旗は立面図の横向きの あ・い・う):
      //  - 「L-150x150x12 袖壁取合」の行の寸法で2回以上出る数字(300 が2か所)= 山形鋼の長さ、その数だけ(い断面: L-150x150x12 300 を2本。E断面の L-150 は同じ山形鋼なので足さない)
      //  - 「2L-150x150x12 300」= 山形鋼 300 を2本(ほかの断面に同じ山形鋼が1本だけなら1本・図面NG。下)
      //  - 断面の中の符号の無い G.PL-9・PL-9 = 1枚ずつ(う断面)
      //  数は、立面図(図の中)にあるその断面の記号の数
      Object.keys(secInfo).forEach(function (k) {
        if (!/^[ぁ-ゖ]$/.test(k)) return;
        var keys = T.filter(function (u) { return u.text === k && inView(v, u) && !sectionOf(u, titles) && !titles.some(function (x) { return x.letter === k && Math.abs(x.y - u.y) < 10; }); }).length;   // 見出しの文字は数えない
        if (!keys) return;
        // 見出しが図の右上にある断面(い断面: 表記は見出しの下・左4500以内)も
        var st = secInfo[k].title;
        var inS = function (u) { var s0 = sectionOf(u, titles); if (s0) return s0.letter === k; var dy = st.y - u.y, dx = st.x - u.x; return dy > 0 && dy < 1500 && dx > -200 && dx < 4500; };
        if (!T.some(function (w) { return w.text === '袖壁取合' && (inS(w) || (sectionOf(w, titles) || {}).letter === k); }) && secInfo[k].title.sub !== '袖壁取合') return;   // 袖壁取合の断面だけ
        T.forEach(function (t) {
          if (!inS(t)) return;
          var m2 = /^2(L-[0-9.]+x[0-9.]+x[0-9.]+)$/.exec(t.text);
          if (m2) {
            var ln = T.find(function (u) { return /^[0-9.]+$/.test(u.text) && Math.abs(u.y - t.y) < 30 && u.x > t.x && u.x - t.x < 600; });
            // ほかの断面(副題が袖壁取合の英字の断面。E断面)で小梁側を指す同じ山形鋼が1本だけなら、その場所(小梁の取り付き)に付くのは1本。図面NG
            // (2026-11-30 ユーザー指摘「う断面は 2L-150 だが、E断面を見れば SP200W に取り付くものは1か所。い断面2か所 + う断面1か所 = 3。備考に図面NG」、26-14 N2G-22 の 2CG4)
            //  E断面の同じ山形鋼の表記のうち、一番上を指すもの(大梁に付く = い断面の山形鋼)を除いた数が、小梁(SP200W)に付く本数
            var eL = T.filter(function (u) { return u.text === m2[1] && /^[A-Za-z]$/.test((sectionOf(u, titles) || {}).letter || '') && (secInfo[(sectionOf(u, titles) || {}).letter] || { title: {} }).title.sub === '袖壁取合'; })
              .map(function (u) { return shapeAnchor(u); }).sort(function (a, b) { return b.y - a.y; });
            var one = eL.length >= 2 ? eL.slice(1) : [];
            if (ln && one.length === 1) { add(m2[1], parseFloat(ln.text), keys, '袖壁取合'); items[m2[1] + '|' + parseFloat(ln.text)].ng = true; }
            else if (ln) add(m2[1], parseFloat(ln.text), 2 * keys, '袖壁取合');
            return;
          }
          if (/^L-[0-9.]+x[0-9.]+x[0-9.]+$/.test(t.text) && T.some(function (w) { return w.text === '袖壁取合' && Math.abs(w.y - t.y) < 30 && w.x > t.x && w.x - t.x < 600; })) {
            var cnt = {};
            // (記録の座標のまま。2026-12-19 に実際の位置で試すと、N2G-22・N3G-24 の「L-150x150x12」は上の端基準で寸法線の下に、数字は寸法線の上に書かれ、文字の箱の中央では同じ行にならなかった。どちらも記録の座標は寸法線の上)
            T.forEach(function (u) { if (/^[0-9]+(\.[0-9]+)?$/.test(u.text) && Math.abs(u.y - t.y) < 30 && u.x > t.x && u.x - t.x < 3000) cnt[u.text] = (cnt[u.text] || 0) + 1; });
            Object.keys(cnt).forEach(function (val) { if (cnt[val] >= 2) add(t.text, parseFloat(val), cnt[val] * keys, '袖壁取合'); });
            return;
          }
          if (/^(G\.PL|G?PL)-[0-9.]+$/.test(t.text) && !labels.some(function (lb) { return Math.abs(lb.sx - t.x) < 1 && Math.abs(lb.sy - t.y) < 1; }) &&
              !T.some(function (m) { return /^<[A-Z]/.test(m.text) && dist(m, t) < 400; })) {
            add(t.text.replace(/^G\.PL/, 'GPL'), '', keys, secInfo[k].title.sub || '');
          }
        });
      });
      // 袖壁取合の断面の符号のサイズに幅・長さが無いとき(E断面の「PL-12 <AGASD3>」)、同じ板厚の「PL-12x300x293 袖壁取合」(あ断面)が1つだけ残っていればそのサイズ(2026-11-27 ユーザー指示)
      (function () {
        var sdAll = T.filter(function (u) { return /^G?PL-[0-9.]+x[0-9.]+x[0-9.]+$/.test(u.text) && T.some(function (w) { return w.text === '袖壁取合' && Math.abs(w.y - u.y) < 30 && w.x > u.x && w.x - u.x < 1200; }); });
        Object.keys(items).forEach(function (key) {
          var it = items[key];
          if (!/^PL-[0-9.]+$/.test(it.size) || typeof it.name !== 'string' || !it.name || it.notes.join('').indexOf('袖壁取合') < 0) return;
          if (/R/.test((/^[A-Z]+/.exec(it.name) || [''])[0])) return;   // スチフナ(符号の英字に R。AGR85)は除く
          var used = Object.keys(items).map(function (k2) { return items[k2].size; });
          var c = sdAll.filter(function (u) { return inView(v, u) && u.text.indexOf(it.size + 'x') === 0 && used.indexOf(u.text) < 0; });
          if (c.length === 1) { delete items[key]; var nk = c[0].text + '|' + it.name; items[nk] = Object.assign({}, it, { size: c[0].text }); }
        });
      })();
      // 符号の無い「PL-12x200x190 袖壁取合」(平面図のフランジの線に沿った引出線。2026-12-14 ユーザー指摘「上フランジ側 PL-12x200x190・下フランジ側 PL-12x200x110 を
      // それぞれ3枚ずつ。マーク漏れ(D断面2か所と b断面1か所)」、26-14 N3G-24 3CG3W-N5ND): 枚数 = 線の区間のうち長さが板の幅(200)のもの(袖壁の柱の下。D断面)の数
      //  + 線の範囲の中でその区間の外にある旗の断面で、断面図に「板の長さ + フランジ厚」(190 + 25 = 215)の寸法があるもの(b断面)の場所の数。
      //  切板名は空欄・備考「表記の右の副題・マーク漏れ」。上の「PL-12 <AGASD3>」に幅・長さを付ける処理のあとで見る
      var tf0 = /x([0-9.]+)$/.exec(main || ''); tf0 = tf0 ? parseFloat(tf0[1]) : 0;
      T.forEach(function (t) {
        var m3 = RE_PL3.exec(t.text); if (!m3 || !inView(v, t)) return;   // 見出しに近い表記も(下フランジ側は B断面の見出しのそば)
        if (labels.some(function (o) { return Math.abs(o.sx - t.x) < 1 && Math.abs(o.sy - t.y) < 1; })) return;
        // 同じサイズの符号付きの行があれば足さない(N2G-22 は <AGASD1>・<AGASD2>・<AGASD3> がある)
        if (Object.keys(items).some(function (k) { return items[k].size === t.text; })) return;
        var sub = T.filter(function (u) { return u !== t && Math.abs(u.y - t.y) < 20 && u.x - t.x > 0 && u.x - t.x < 1000 && /^[^0-9<>()A-Za-z]+$/.test(u.text); })[0];
        if (!sub) return;
        var w = parseFloat(m3[2]), len = parseFloat(m3[3]), sg = flangeSegs(t.x, t.y, w);
        if (!sg || !sg.n) return;
        var n = sg.n, done = {};
        T.forEach(function (f) {
          if (!RE_SECKEY.test(f.text) || !secInfo[f.text] || done[f.text] || !inView(v, f) || !tf0) return;
          var fx = flagLineX(f); if (fx === null || fx <= sg.x0 || fx >= sg.x1) return;
          if (sg.segs.some(function (q) { return fx >= q.a - 1 && fx <= q.b + 1; })) return;
          if (!T.some(function (u) { return parseFloat(u.text) === len + tf0 && /^[0-9.]+$/.test(u.text) && (sectionOf(u, titles) || {}).letter === f.text; })) return;
          done[f.text] = 1; n += secCount[f.text] || 0;
        });
        add(t.text, '', n, sub.text + '・マーク漏れ');
      });
      // 袖壁取合の符号の板(PL-板厚x幅x長さ)は、図の中(平面図)に 幅 x 板厚 の長方形(板を上から見た形)が符号の数より多くあればその数
      // (2026-11-30 ユーザー指摘「AGASD1,2 は D断面と d断面を確認して平面図で見直すとそれぞれ3枚」、26-14 N2G-22 の 2CG3W: 平面図に 200x12 が3つ(2か所目は両側))
      Object.keys(items).forEach(function (key) {
        var it = items[key];
        var m = /^PL-([0-9.]+)x([0-9.]+)x([0-9.]+)$/.exec(it.size);
        if (!m || typeof it.name !== 'string' || !/^[A-Z]/.test(it.name) || it.notes.join('').indexOf('袖壁取合') < 0) return;
        var t = parseFloat(m[1]), w = parseFloat(m[2]);
        var hs = L.filter(function (l) { return Math.abs(l[1] - l[3]) < 0.5 && Math.abs(Math.abs(l[0] - l[2]) - w) < 0.6 && inView(v, { x: (l[0] + l[2]) / 2, y: l[1] }); });
        var n = 0, used = new Set();
        hs.forEach(function (a) {
          if (used.has(a)) return;
          var b = hs.find(function (c) { return c !== a && !used.has(c) && Math.abs(Math.abs(c[1] - a[1]) - t) < 0.6 && Math.abs(Math.min(c[0], c[2]) - Math.min(a[0], a[2])) < 0.6; });
          if (!b) return;
          var x0 = Math.min(a[0], a[2]), x1 = Math.max(a[0], a[2]), y0 = Math.min(a[1], b[1]), y1 = Math.max(a[1], b[1]);
          var side = function (x) { return L.some(function (q) { return Math.abs(q[0] - x) < 0.6 && Math.abs(q[2] - x) < 0.6 && Math.abs(Math.min(q[1], q[3]) - y0) < 0.6 && Math.abs(Math.max(q[1], q[3]) - y1) < 0.6; }); };
          if (!side(x0) || !side(x1)) return;
          used.add(a); used.add(b); n++;
        });
        if (n > it.n) it.n = n;
      });
      // 「下がり止め(工場取付)」の詳細図の中の符号の付いた板(PL-9x60x250 <AGA19>)= 1組 = 表記の枚数・備考空欄(2026-12-14 ユーザー指摘、26-14 N3G-18。N2G-16 と同じ)
      sagLabels.forEach(function (lb) { if (inView(v, lb) || views.length === 1) add(lb.size, lb.mark, lb.cnt, ''); });
      // 「下がり止め(工場取付)」のすぐ下の符号の無い板の表記(2026-11-27 ユーザー指摘、26-14 N2G-16 の拡大図「PL-6x50x100」)= 表記1つ = 1枚・切板名空欄・備考 下がり止め。
      // 現場付けのものは拾わない
      T.forEach(function (k) {
        if (!/^下がり止め.*工場/.test(k.text)) return;
        var u = T.find(function (w) { return RE_PLATE.test(w.text) && Math.abs(w.x - k.x) < 60 && k.y - w.y > 100 && k.y - w.y < 350; });
        if (!u || !(inView(v, u) || views.length === 1)) return;
        if (labels.some(function (lb) { return Math.abs(lb.sx - u.x) < 1 && Math.abs(lb.sy - u.y) < 1; })) return;
        add(plateSize(u.text), '', plateCount(u.text), '下がり止め');
      });
      // 平面図の「FB-6x65 ── 下がり止め」の表記で、上(100〜400)に「(工場取付)」があるもの(2026-12-14 ユーザー指摘「工場取付けの FB-6x65 が2本漏れている」、
      // 26-14 N3G-20: 開口の左右に1つずつ)= 表記1つ = 1本・切板名空欄(長さの書き込みなし)・備考 下がり止め。「(現場取付)」のものは拾わない
      T.forEach(function (u) {
        if (!/^FB-[0-9.]+x[0-9.]+$/.test(u.text) || !inView(v, u) || sectionOf(u, titles)) return;
        if (!T.some(function (w) { return w.text === '下がり止め' && Math.abs(w.y - u.y) < 60 && w.x - u.x > 0 && w.x - u.x < 600; })) return;
        if (!T.some(function (w) { return /^\(?工場取付\)?$/.test(w.text) && w.y - u.y > 100 && w.y - u.y < 400 && Math.abs(w.x - u.x) < 300; })) return;
        // 長さ = 引出線の先の平面図の四角(×印。1000以内で一番近いもの)を測った大きさ(2026-12-14 ユーザー指示「長さは計測して 65」)。
        // 四角の縦・横のうち FB の幅と違うほう(どちらも同じならその値)。四角が無ければ空欄
        var fw = parseFloat(u.text.split('x')[1]), box = null;
        L.forEach(function (a) {
          var w = Math.abs(a[2] - a[0]), h = Math.abs(a[3] - a[1]);
          if (w < 20 || h < 20 || w > 150 || h > 150) return;
          var cx = (a[0] + a[2]) / 2, cy = (a[1] + a[3]) / 2, d = Math.hypot(cx - u.x, cy - u.y);
          if (d > 1000 || (box && box.d <= d)) return;
          if (!L.some(function (b) { return b !== a && Math.abs(Math.abs(b[2] - b[0]) - w) < 15 && Math.abs(Math.abs(b[3] - b[1]) - h) < 15 && (b[2] - b[0]) * (b[3] - b[1]) * (a[2] - a[0]) * (a[3] - a[1]) < 0 && Math.hypot((b[0] + b[2]) / 2 - cx, (b[1] + b[3]) / 2 - cy) < 15; })) return;
          box = { d: d, x0: Math.min(a[0], a[2]) - 15, x1: Math.max(a[0], a[2]) + 15, y0: Math.min(a[1], a[3]) - 15, y1: Math.max(a[1], a[3]) + 15 };
        });
        var flen = '';
        if (box) {
          var x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
          L.forEach(function (a) {
            if (Math.abs(a[0] - a[2]) > 0.5 && Math.abs(a[1] - a[3]) > 0.5) return;
            // ×印の線の範囲(15の余裕)に両端が入る縦横の線 = 四角の枠
            if ([a[0], a[2]].some(function (x) { return x < box.x0 || x > box.x1; }) || [a[1], a[3]].some(function (y) { return y < box.y0 || y > box.y1; })) return;
            x0 = Math.min(x0, a[0], a[2]); x1 = Math.max(x1, a[0], a[2]); y0 = Math.min(y0, a[1], a[3]); y1 = Math.max(y1, a[1], a[3]);
          });
          if (x1 > x0 && y1 > y0) { var bw = Math.round((x1 - x0) * 10) / 10, bh = Math.round((y1 - y0) * 10) / 10; flen = Math.abs(bw - fw) < 1 ? bh : bw; }
        }
        add(u.text, flen, 1, '下がり止め');
      });
      // 間仕切用捨てPL の断面の符号の無い板の表記(PL-12x100x100)が平面図にもあれば、平面図の表記1つ = 1枚(2026-11-27 ユーザー指示、26-14 N2G-18 a断面 = 6枚)
      Object.keys(secInfo).forEach(function (k) {
        if (secInfo[k].title.sub !== '間仕切用捨てPL') return;
        var st = T.find(function (u) { return /^PL-[0-9.]+x[0-9.]+x[0-9.]+$/.test(u.text) && (sectionOf(u, titles) || {}).letter === k; });
        if (!st) return;
        // 図面の原点に残った同じ文字(図面枠の外。26-14 N2B-21 の -38,-66)は数えない(2026-12-01)
        var n = T.filter(function (u) { return u.text === st.text && inView(v, u) && !sectionOf(u, titles) && Math.abs(u.x - v.x) < 20000; }).length;
        if (n && !items[st.text + '|']) add(st.text, '', n, '間仕切用捨てPL');
      });
      // 平面図の寸法線「<副題> ── 寸法…」に縦線が端を付けている所の数(場所の数。寸法線は区切りごとの線に分かれているので、同じ高さの横線をつないだ範囲で見る)
      function placesOf(sub) {
        var lt = T.filter(function (u) { return u.text === sub && inView(v, u) && !sectionOf(u, titles); })[0]; if (!lt) return 0;
        var h0 = hlines.filter(function (l) { return lt.y - l.y >= 0 && lt.y - l.y < 150 && l.x0 < lt.x + 1000 && l.x1 > lt.x; }).sort(function (a, b) { return (lt.y - a.y) - (lt.y - b.y); })[0]; if (!h0) return 0;
        var hs = hlines.filter(function (l) { return Math.abs(l.y - h0.y) < 1 && inView(v, { x: (l.x0 + l.x1) / 2, y: l.y }); });
        var h = { y: h0.y, x0: Math.min.apply(null, hs.map(function (l) { return l.x0; })), x1: Math.max.apply(null, hs.map(function (l) { return l.x1; })) };
        if (h.x1 - h.x0 < 1000) return 0;
        // 書き込みの下の線(引出線)だけが寸法の線と別のレイヤで、寸法の線の端につながっているときは、引出線の部分を外す
        // (2026-12-15 ユーザー指摘「a断面は2か所」、26-14 N3B-26: Joint のレイヤの寸法の線 315.5・600・140 の右端〈梁の端〉から、レイヤ無しの引出線が「ALC下地」まで伸び、
        //  梁の端の縦線も場所と数えて 3 にしていた)
        var segs = L.filter(function (l) { return Math.abs(l[1] - l[3]) < 0.5 && Math.abs(l[1] - h.y) < 1 && Math.max(l[0], l[2]) > h.x0 - 1 && Math.min(l[0], l[2]) < h.x1 + 1; });
        var ls = segs.filter(function (l) { return Math.min(l[0], l[2]) <= lt.x + 1 && Math.max(l[0], l[2]) >= lt.x - 1; });
        if (ls.length === 1) {
          var rest = segs.filter(function (l) { return l !== ls[0]; });
          if (rest.length && rest.every(function (l) { return l[4] === rest[0][4]; }) && rest[0][4] !== ls[0][4]) {
            var lx0 = Math.min(ls[0][0], ls[0][2]), lx1 = Math.max(ls[0][0], ls[0][2]);
            if (Math.abs(lx0 - Math.max.apply(null, rest.map(function (l) { return Math.max(l[0], l[2]); }))) < 1) h.x1 = lx0;
            else if (Math.abs(lx1 - Math.min.apply(null, rest.map(function (l) { return Math.min(l[0], l[2]); }))) < 1) h.x0 = lx1;
          }
        }
        var xs = {};
        L.forEach(function (l) {
          if (Math.abs(l[0] - l[2]) > 0.5 || Math.abs(l[1] - l[3]) < 100) return;
          [[l[0], l[1]], [l[2], l[3]]].forEach(function (e) { if (Math.abs(e[1] - h.y) < 2 && e[0] > h.x0 + 10 && e[0] < h.x1 - 10) xs[Math.round(e[0])] = 1; });
        });
        return Object.keys(xs).length;
      }
      // 間仕切用捨てPL の場所の数(2026-12-01、26-14 N2B-16・21: 平面図の寸法線「間仕切用捨てPL ── 1625 700 740 700 1065」に縦線が端を付けている所 = 4か所。
      // N2B-21 は 390.5・500×4 で5か所)。その断面の旗がこの図にあれば、符号付きの板(ABR21)は 場所の数 × 枚数(旗の数で拾った分と置き換える)
      Object.keys(secInfo).forEach(function (k) {
        var si = secInfo[k], fl = flagsBySec[k];
        if (si.title.sub !== '間仕切用捨てPL' || !fl || !(fl.matched.length + fl.unmatched)) return;
        var np = placesOf('間仕切用捨てPL'); if (np < 2) return;
        // 断面の板の表記に符号が組になっていないときは、表記の下(100〜350・左600〜右200)の符号(26-14 N2B-16 N1・N2B-21 N6 の a断面「PL-12×50×100 (下フランジ上端取付) / ABR21」)
        if (!Object.keys(si.plates).some(function (m) { return /^[A-Z]/.test(m); })) {
          var st = T.find(function (u) { return /^PL-[0-9.]+x[0-9.]+x[0-9.]+$/.test(u.text) && (sectionOf(u, titles) || {}).letter === k; });
          var mk = st && T.filter(function (u) { return RE_MARK.test(u.text) && !RE_NOT_MARK.test(u.text) && !RE_PLATE.test(u.text) && st.y - u.y > 100 && st.y - u.y < 350 && u.x - st.x > -600 && u.x - st.x < 200; })[0];
          if (mk) {
            Object.keys(items).forEach(function (q) { if (items[q].size === st.text && items[q].name === '') delete items[q]; });
            add(st.text, mk.text, np, si.title.sub);
            return;
          }
        }
        Object.keys(si.plates).forEach(function (m) {
          if (!/^[A-Z]/.test(m)) return;
          var pl = si.plates[m], it = items[pl.size + '|' + m];
          if (!it) add(pl.size, m, np * pl.n, si.title.sub); else it.n = np * pl.n;
        });
        var un = items[Object.keys(items).filter(function (q) { return items[q].name === '' && items[q].notes.indexOf('間仕切用捨てPL') >= 0; })[0]];
        if (un && !Object.keys(si.plates).some(function (m) { return /^[A-Z]/.test(m); })) un.n = np;
      });
      // 旗が1つの断面で、平面図の寸法線「<副題>」の場所が2か所以上あれば、その断面の符号付きの板を場所の数にする(2026-12-01 ユーザー回答「平面図の場所の数で数えてよい」、
      // 26-14 N2B-26 ALC下地・N2B-27 タラップ取合・冷媒管用GPL・N2B-29 冷媒管用GPL・N2B-34 ALC下地)。旗の数で拾った分(旗1 × 枚数)のままの板だけ足す
      Object.keys(secInfo).forEach(function (k) {
        var si = secInfo[k], fl = flagsBySec[k], sub = si.title.sub;
        if (['タラップ取合', '冷媒管用GPL', 'ALC下地'].indexOf(sub) < 0 || !fl || fl.matched.length + fl.unmatched !== 1) return;
        // ALC下地 は形鋼([-・C-・L-)の無い断面だけ(形鋼のある ALC下地 は上の読み方で場所の数にしている。EB3-RG-16・WA1-3G-06 など)
        if (sub === 'ALC下地' && si.shapes.some(function (x) { return /^(\[|C|L)-/.test(x); })) return;
        var np = placesOf(sub); if (np < 2) return;
        Object.keys(si.plates).forEach(function (m) {
          var nm = m.charAt(0) === '#' ? '' : m;   // 「#サイズ」= 符号の無い板(マーク漏れ)
          if (nm && !/^[A-Z]/.test(nm)) return;
          var pl = si.plates[m], it = items[pl.size + '|' + nm];
          if (!nm && !pl.btbh) return;   // 符号の無い板は BT・BH の断面のものだけ(N2G-11 の PL-9x100 は変えない)
          if (it && it.n === pl.n) it.n = np * pl.n;
        });
      });
      // デッキ受けの山形鋼を平面図で上から見た形(同じ長さの縦線3本。間隔 = 板厚 と 辺の長さ)で、そば(横100以内)に同じ長さの数字があるもの(下の「デッキ受け」の読み方で使う)
      function deckPlan(shp) {
        var ma = /^L-([0-9.]+)x([0-9.]+)x([0-9.]+)$/.exec(shp); if (!ma) return [];
        var leg = parseFloat(ma[1]), tk = parseFloat(ma[3]);
        var vs = L.filter(function (l) { return Math.abs(l[0] - l[2]) < 0.5 && Math.abs(l[1] - l[3]) > 100 && inView(v, { x: l[0], y: (l[1] + l[3]) / 2 }) && !sectionOf({ x: l[0], y: (l[1] + l[3]) / 2, text: '' }, titles); });
        var same = function (a, dx) { return vs.some(function (b) { return Math.abs(b[0] - a[0] - dx) < 0.5 && Math.abs(Math.min(b[1], b[3]) - Math.min(a[1], a[3])) < 0.5 && Math.abs(Math.max(b[1], b[3]) - Math.max(a[1], a[3])) < 0.5; }); };
        var found = [];
        vs.forEach(function (a) {
          if (!same(a, leg) || !(same(a, tk) || same(a, leg - tk))) return;
          var len = Math.round(Math.abs(a[1] - a[3]) * 10) / 10;
          var ym = (a[1] + a[3]) / 2;
          // 線の長さの寸法の数字 = 文字の箱の中央が線から横100未満(2026-12-19 中央で測るよう置き換え。ここの寸法は文字の高さが5で線から約70離して書く図面ばかりなので、距離は図の長さのまま)
          if (!T.some(function (t) { var m = tbMid(t); return /^[0-9]+(\.[0-9]+)?$/.test(t.text) && Math.abs(parseFloat(t.text) - len) < 0.15 && Math.abs(m.x - a[0]) < 100 && Math.abs(m.y - ym) < Math.abs(a[1] - a[3]) / 2; })) return;
          if (found.some(function (f) { return Math.abs(f.x - a[0]) < leg + 1 && Math.abs(f.y - ym) < 1; })) return;
          found.push({ x: a[0], y: ym, len: len });
        });
        return found;
      }
      // 外装ALC下地の断面の溝形鋼を、この図(立面図・平面図)の同じレイヤの形で数える(2026-12-22 ユーザー指摘「[-100x50x5x7.5 は 385 が2本、
      // [-150x75x6.5x10 は 588 が1本」、桜島 3B-31 の 3CSb582-1 U断面: 今までは寸法 135 と同じ長さの線の組を数えて 135×2 にしていた)
      //  ① 梁に沿う溝形鋼: 同じレイヤ・同じ両端の横線4本が、間隔 0・フランジ厚・成−フランジ厚・成 で並ぶ → 長さ = 線の長さ、1組1本
      //  ② 縦に立つ溝形鋼: 断面図で表記の引出線の先の縦線の長さが断面の寸法の数字と同じ(385)→ 長さ = それ。本数 = この図の同じレイヤの、
      //     フランジ幅だけ離れた縦線2本とウエブ厚の位置の縦線の組(上から見た形)の数
      function alcChan(L1, si, shape) {
        if (!/外装ALC下地/.test(si.title.sub || '')) return false;
        var m = /^\[-([0-9.]+)x([0-9.]+)x([0-9.]+)x([0-9.]+)$/.exec(shape); if (!m) return false;
        var H = parseFloat(m[1]), B = parseFloat(m[2]), tw = parseFloat(m[3]), tf = parseFloat(m[4]);
        var lab = T.filter(function (t) { var sc = t.text === shape && sectionOf(t, titles); return sc && sc.letter === L1; })[0]; if (!lab) return false;
        var lay = lab.lay, inV = function (x, y) { return inView(v, { x: x, y: y }) && !sectionOf({ x: x, y: y, text: '' }, titles); };
        var hz = L.filter(function (l) { return l[4] === lay && Math.abs(l[1] - l[3]) < 0.5 && Math.abs(l[0] - l[2]) > 100 && inV((l[0] + l[2]) / 2, l[1]); });
        var grp = {};
        hz.forEach(function (a) {
          var x0 = Math.min(a[0], a[2]), x1 = Math.max(a[0], a[2]);
          var ok = [tf, H - tf, H].every(function (d) { return hz.some(function (b) { return Math.abs(b[1] - a[1] - d) < 0.6 && Math.abs(Math.min(b[0], b[2]) - x0) < 0.6 && Math.abs(Math.max(b[0], b[2]) - x1) < 0.6; }); });
          if (ok) grp[Math.round(x0) + '_' + Math.round(a[1])] = Math.round((x1 - x0) * 10) / 10;
        });
        var gk = Object.keys(grp);
        if (gk.length) { var by = {}; gk.forEach(function (k) { by[grp[k]] = (by[grp[k]] || 0) + 1; }); Object.keys(by).forEach(function (len) { add(shape, parseFloat(len), by[len], si.title.sub); }); doneShape[shape] = 1; return true; }
        var lt = leaderTips(lab); if (!lt || lt.tips.length !== 1) return false;
        var tp = lt.tips[0];
        var vt = L.filter(function (l) { return l[4] === lay && Math.abs(l[0] - l[2]) < 0.5 && Math.abs(l[0] - tp.x) < 10 && tp.y >= Math.min(l[1], l[3]) - 1 && tp.y <= Math.max(l[1], l[3]) + 1; }).sort(function (p, q) { return Math.abs(p[0] - tp.x) - Math.abs(q[0] - tp.x); })[0];   // 矢印の先は線から2ほど離れる
        if (!vt) return false;
        var len = Math.round(Math.abs(vt[1] - vt[3]) * 10) / 10;
        if (!T.some(function (d) { var sc = sectionOf(d, titles); return sc && sc.letter === L1 && /^[0-9]+(\.[0-9]+)?$/.test(d.text) && Math.abs(parseFloat(d.text) - len) < 0.15; })) return false;
        var vv = L.filter(function (l) { return l[4] === lay && Math.abs(l[0] - l[2]) < 0.5 && Math.abs(l[1] - l[3]) > 20 && inV(l[0], (l[1] + l[3]) / 2); });
        var n = 0, seen = {}, chX = [];
        vv.forEach(function (a) {
          var y0 = Math.min(a[1], a[3]), y1 = Math.max(a[1], a[3]);
          var at = function (dx) { return vv.some(function (b) { return Math.abs(b[0] - a[0] - dx) < 0.6 && Math.abs(Math.min(b[1], b[3]) - y0) < 0.6 && Math.abs(Math.max(b[1], b[3]) - y1) < 0.6; }); };
          if (!at(B) || !(at(tw) || at(B - tw))) return;
          var k = Math.round(a[0]); if (seen[k]) return; seen[k] = 1; n++; chX.push(a[0]);   // 上下に分けて描いた1本(135 + 250 = 385)は1本
        });
        if (!n) return false;
        add(shape, len, n, si.title.sub); doneShape[shape] = 1;
        // 断面の板は、溝形鋼の下(フランジ幅の範囲。前後10まで)の梁の中にその板厚の縦線の組がある場所だけを数え、旗より多い分を足す
        // (2026-12-22 ユーザー指摘「582-1 の OBRY28 の枚数をもう一度調べて」、桜島 3B-31: [-100 は2本だが、下に PL-9 があるのは右の1本だけ。6 → 5)
        var nFl = flagsBySec[L1] ? flagsBySec[L1].matched.length + flagsBySec[L1].unmatched : 0;
        if (elev && nFl && n > nFl && !doneShape['#plates' + L1]) {
          doneShape['#plates' + L1] = 1;
          var inB = vlines.filter(function (l) { return Math.min(l.y1, elev.top) - Math.max(l.y0, elev.bot) > (elev.top - elev.bot) * 0.5 && inView(v, { x: l.x, y: (l.y0 + l.y1) / 2 }); });
          Object.keys(si.plates).forEach(function (m) {
            var pl = si.plates[m], th = thickOf(pl.size);
            var np = chX.filter(function (x) {
              return inB.some(function (p) { return p.x >= x - 10 && p.x <= x + B + 10 && inB.some(function (q) { return Math.abs(q.x - p.x - th) < 0.6 && q.x <= x + B + 10; }); });
            }).length;
            if (np > nFl) add(pl.size, m, (np - nFl) * pl.n, pl.note || si.title.sub || '');
          });
        }
        return true;
      }
      Object.keys(secInfo).forEach(function (L1) {
        var si = secInfo[L1];
        // 継手の断面でも、副題が ALC下地・LGS下地 の断面の溝形鋼は読む(2026-12-11 ユーザー指摘「A断面 [-100 が2本」、桜島 4G-15: 小梁 BJ496B の継手の A断面〈ALC下地〉の
        // 下フランジの下の [-100x50x5x7.5 2本。「BJ496B」で継手の断面として飛ばしていた)
        if (!si.shapes.length || si.joint && !(/^(ALC|LGS)下地$/.test(si.title.sub || '') && si.shapes.some(function (x) { return x.charAt(0) === '['; }))) return;
        Array.from(new Set(si.shapes)).forEach(function (shape) {
          if (si.joint && shape.charAt(0) !== '[') return;
          if (alcChan(L1, si, shape)) return;
          // 断面の副題(ALC下地・LGS下地)と別の下地のレイヤに書かれた溝形鋼の表記(2026-12-17、桜島 3B-10 F断面〈LGS下地〉: LGS下地の [-75x40x5x7 と、ALC下地のレイヤの
          // 「ALC下地 [-100x50x5x7.5」2つ〈上下〉。今までは LGS下地 の長さ80の線で [-100 を 80×9 にしていた): その下地として読む。
          // 長さ = 断面図の中の同じレイヤの、表記の引出線の先の横線の長さ(119.5)、本数 = 平面図(図の中)の同じレイヤ・同じ長さの縦線の場所の数(横60以内は1か所)× 断面図の表記の数
          if (shape.charAt(0) === '[' && (function () {
            var lbs = T.filter(function (t) { return t.text === shape && t.lay > 0 && ((sectionOf(t, titles) || {}).letter === L1 || (sectionOf(shapeAnchor(t), titles) || {}).letter === L1); });
            if (!lbs.length) return false;
            var ln = P.layers[lbs[0].lay - 1] || '';
            if (!/^(ALC|LGS)下地$/.test(ln) || !/^(ALC|LGS)下地$/.test(si.title.sub || '') || ln === si.title.sub || lbs.some(function (t) { return t.lay !== lbs[0].lay; })) return false;
            var lay = lbs[0].lay, lens = {};
            lbs.forEach(function (t) {
              var lt = leaderTips(t); if (!lt || lt.tips.length !== 1) return;
              var tp = lt.tips[0];
              L.forEach(function (l) {
                if (l[4] !== lay || Math.abs(l[1] - l[3]) > 0.5 || Math.abs(l[0] - l[2]) < 50) return;
                if (Math.abs(l[1] - tp.y) > 120 || tp.x < Math.min(l[0], l[2]) - 60 || tp.x > Math.max(l[0], l[2]) + 60) return;
                var k = (Math.round(Math.abs(l[0] - l[2]) * 10) / 10); lens[k] = (lens[k] || 0) + 1;
              });
            });
            var len = Object.keys(lens).map(parseFloat).sort(function (a, b) { return lens[b] - lens[a] || b - a; })[0];
            if (!len) return false;
            // 同じ高さに3か所以上並ぶ列の線だけ(寸法の列の「塞ぎPL」の印などは除く)
            var xs = [], cand = vlines.filter(function (l) { return l.lay === lay && Math.abs(l.y1 - l.y0 - len) <= 0.6 && inView(v, { x: l.x, y: (l.y0 + l.y1) / 2 }); });
            cand.forEach(function (l) {
              var row = []; cand.forEach(function (o) { if (Math.abs(o.y0 - l.y0) < 1 && !row.some(function (x) { return Math.abs(x - o.x) < 60; })) row.push(o.x); });
              if (row.length >= 3 && !xs.some(function (x) { return Math.abs(x - l.x) < 60; })) xs.push(l.x);
            });
            if (xs.length < 2) return false;
            doneShape[shape] = 1;
            add(shape, len, xs.length * lbs.length, ln);
            return true;
          })()) return;
          if (doneShape[shape] || doneChanACW[shape] === 'deck') return;   // 平面図で読んだ ACW下地・デッキ受けの溝形鋼(3B-05 の DK1 の寸法 130 を長さにしていた)
          // 平面図の寸法線に「デッキ受け L-100x75x7 ── 400 ── 1355.5」と書いてあれば、線の上の数字1つにつき1本(2026-12-14 ユーザー指摘「L-100 のデッキ受けが間違い。
          // 400×1本・1355.5×1本」、26-14 N3G-10: 立面図の横線 589・450・300・523 を拾っていた)。同じ形鋼の断面が2つ(a・b)あっても足さない
          if (shape.charAt(0) === 'L' && (/デッキ受/.test(si.title.sub || '') || si.title.sub === 'ファインフロア受け')) {
            var dl = (function () {
              var out = [];
              T.forEach(function (t) {
                if (out.length || t.text !== si.title.sub || !inView(v, t) || sectionOf(t, titles)) return;
                var u = T.filter(function (w) { return w.text === shape && Math.abs(w.y - t.y) < 30 && w.x > t.x && w.x - t.x < 1000; })[0]; if (!u) return;
                var hl = hlines.filter(function (h) { return Math.abs(h.y - u.y) < 2 && h.x0 <= u.x + 5 && h.x1 >= u.x - 400; })[0]; if (!hl) return;
                // 同じ線に別の書き込み(「ファインフロア受け L-150x90x9」など)があれば、数字はそれぞれ近いほうの書き込みのもの
                // (2026-12-14 ユーザー指摘「L-100x75x7 335 → L-150x90x9」、26-14 N3G-18: 「デッキ受け L-100x75x7 ── 163 1430.5 119.5 … 150 335 485 ── ファインフロア受け L-150x90x9」)
                var lbs = T.filter(function (w) { return Math.abs(w.y - u.y) < 5 && !/^[0-9]+(\.[0-9]+)?$/.test(w.text) && Math.abs(w.x - u.x) < 9000; });
                var nums = T.filter(function (w) {
                  if (!/^[0-9]+(\.[0-9]+)?$/.test(w.text) || Math.abs(w.y - u.y) >= 5 || Math.abs(w.x - u.x) > 7000) return false;
                  var me = Math.min(Math.abs(w.x - t.x), Math.abs(w.x - u.x));
                  return !lbs.some(function (o) { return o !== t && o !== u && Math.abs(w.x - o.x) < me; });
                });
                if (nums.every(function (w) { return w.x > u.x; }) && nums.length && !lbs.some(function (o) { return o !== t && o !== u && o.x > u.x && o.x < Math.max.apply(null, nums.map(function (w) { return w.x; })); })) {
                  nums = nums.filter(function (w) { return w.x - u.x < 5000; });
                }
                // 線から下へ伸びる縦線(上の端が線の上)で両端を区切られた区間の数字だけが山形鋼の長さ(163・119.5・150・485 は間の寸法)。そういう区間が無ければ全部
                var ticks = [];
                L.forEach(function (l) {
                  if (Math.abs(l[0] - l[2]) > 0.5 || Math.abs(l[1] - l[3]) < 100) return;
                  var top = Math.max(l[1], l[3]), bot = Math.min(l[1], l[3]);
                  if (bot < u.y - 2 && top >= u.y - 2) ticks.push({ x: l[0], own: Math.abs(top - u.y) < 2 });
                });
                var segOf = function (w) {
                  var cx = w.x + 9 * w.text.length;
                  var lf = ticks.filter(function (k) { return k.x < cx; }).sort(function (a, b) { return b.x - a.x; })[0];
                  var rt = ticks.filter(function (k) { return k.x > cx; }).sort(function (a, b) { return a.x - b.x; })[0];
                  return lf && rt && lf.own && rt.own;
                };
                var mem = nums.filter(segOf);
                (mem.length ? mem : nums).forEach(function (w) { out.push(parseFloat(w.text)); });
              });
              return out;
            })();
            if (dl.length) { doneShape[shape] = 1; dl.forEach(function (len) { add(shape, len, 1, si.title.sub); }); return; }
          }
          // 副題「デッキ受け」の断面の山形鋼は、下の「平面図に上から見た形」で読む(2026-12-01、26-14 N2B-03 N3: ここで立面図の横線 545・267・300 を拾い、平面図の6か所を読んでいなかった)
          if (shape.charAt(0) === 'L' && /デッキ受/.test(si.title.sub || '') && !Object.keys(secInfo).some(function (q) { return secInfo[q].title.sub === '三方枠'; }) && deckPlan(shape).length) return;
          // 断面図の山形鋼の表記のそばに「(L=100)」があれば、立面図の線では読まない(下の「L=」の読み方で読む。2026-12-11、桜島 4G-17: B断面の L-75x75x6 を
          // 立面図の上フランジの線の切れ目(199・300 など)とスリーブの線(410)で拾っていた。ユーザー質問「どこを指していますか」)
          if (shape.charAt(0) === 'L' && T.some(function (t) { return t.text === shape && ((sectionOf(t, titles) || {}).letter === L1 || (sectionOf(shapeAnchor(t), titles) || {}).letter === L1) && T.some(function (u) { return /^\(?L=[0-9.]+\)?$/.test(u.text) && Math.abs(u.x - t.x) <= 900 && t.y - u.y >= 0 && t.y - u.y <= 150; }); })) return;
          if (shape.charAt(0) === 'L' && elev && flagsBySec[L1] && !doneShapeAngles[L1]) {
            doneShape[shape] = 1;
            // 山形鋼: 立面図の梁の中で、同じ高さに3本以上並ぶ水平の線
            var segs = hlines.filter(function (h) { return h.x0 >= elev.x0 - 1 && h.x1 <= elev.x1 + 1 && h.y < elev.top + 450 && h.y > elev.bot && h.x1 - h.x0 >= 100 && h.x1 - h.x0 <= 1000; });
            var rows = {};
            segs.forEach(function (h) { var k = h.y.toFixed(1); (rows[k] = rows[k] || []).push(h); });
            Object.keys(rows).forEach(function (k) {
              var r = rows[k]; if (r.length < 3) return;
              var seen = {};
              r.forEach(function (h) { var kk = h.x0.toFixed(0) + '-' + h.x1.toFixed(0); if (seen[kk]) return; seen[kk] = 1; add(shape, Math.round(h.x1 - h.x0), 1, si.title.sub || ''); });
            });
          } else if (shape.charAt(0) === '[' && si.title.sub === 'ALC下地' && doneShapeAngles[L1] > 0 && (function () {
            // ALC下地の柱(山形鋼)と、梁のウエブから柱まで横に渡す溝形鋼の断面(2026-12-11 ユーザー回答「[-150x75x6.5x10 647×16、L-75x75x12 678×16。
            // 4Gc33 のウエブ面から647」、桜島 4G-18 H断面・4G-17 U断面): 長さ = 断面図の一番上の寸法(梁の芯から柱の外まで 655) − ウエブ厚の半分、
            // 本数 = 柱の山形鋼の本数(立面図)。平面図の線の組(722・678)では数えない
            var top = (si.dimT2 || []).filter(function (d) { return parseFloat(d.text) >= 300; }).sort(function (a, b) { return b.y - a.y; })[0];
            var tw = (/^[A-Z]*H-[0-9.]+x[0-9.]+x([0-9.]+)x/.exec(main) || [])[1];
            if (!top || !tw) return false;
            doneShape[shape] = 1;
            add(shape, parseFloat(top.text) - parseFloat(tw) / 2, doneShapeAngles[L1], si.title.sub);
            return true;
          })()) {
          } else if (shape.charAt(0) === 'C' || shape.charAt(0) === '[') {
            // 溝形鋼: 平面図で、断面の寸法と同じ長さの縦線の組
            // 断面の寸法のうち、溝形鋼そのものの大きさ(「[-100x50x5x7.5」の 100・50)は長さではない(2026-11-21、WB1-3G-05: 100×40 を拾っていた)
            var secSz = (/^[C\[]-([0-9.x]+)$/.exec(shape) || [, ''])[1].split('x').slice(0, 2).map(parseFloat);
            var crossC = function () {
              var fl0 = flagsBySec[L1]; if (si.title.sub !== 'LGS下地' || !fl0 || !(fl0.matched.length + fl0.unmatched)) return false;
              var rows = {}, mx = 0;
              (si.dimT2 || []).forEach(function (d) { var k = Math.round(d.y / 20); rows[k] = (rows[k] || 0) + parseFloat(d.text); });
              Object.keys(rows).forEach(function (k) { mx = Math.max(mx, rows[k]); });
              return mx >= 100;
            };
            // LGS下地の C で、この製品の図にその断面の旗が無ければ、平面図では数えない(2026-12-01、26-16 EB3-3B-08: B792 に旗の無い あ断面の 150 を C 150 と数え、
            // い断面(300)を読んでいなかった)
            var flv = flagsBySec[L1], noFlagHere = shape.charAt(0) === 'C' && si.title.sub === 'LGS下地' && !(flv && flv.matched.length + flv.unmatched);
            // LGS下地の断面の溝形鋼で、平面図に LGS下地 のレイヤの線があれば、そのレイヤの線だけで数え、長さの候補に100未満の寸法も入れる
            // (2026-12-09 ユーザー指示「R断面の LGS下地 [-75x40x5x7 = 2本(平面図を見ればわかる)」、桜島 3G-17: 平面図の 40x80 の箱2つ。
            //  今までは別のレイヤの長さ150の線を数えて 150 1本にしていた)
            var lgsLay = si.title.sub === 'LGS下地' ? P.layers.indexOf('LGS下地') + 1 : 0;
            if (lgsLay && !vlines.some(function (l) { return l.lay === lgsLay && inView(v, { x: l.x, y: (l.y0 + l.y1) / 2 }); })) lgsLay = 0;
            var lens0 = si.dims.slice();
            if (lgsLay) (si.dimT2 || []).forEach(function (d) { var x = parseFloat(d.text); if (x < 100 && lens0.indexOf(x) < 0) lens0.push(x); });
            // C の長さが100未満(梁幅 99)のときも長さの候補に入れる。C そのものの大きさの数字(100・50・20)は除く
            // (2026-12-15 ユーザー指摘「抽出漏れ」、26-14 N3B-33: a断面〈間仕切り下地〉の C-100x50x20x3.2 の長さ 99。平面図の長さ99の線の組5つ)
            else if (shape.charAt(0) === 'C') (si.dimT2 || []).forEach(function (d) { var x = parseFloat(d.text); if (x < 100 && Number.isInteger(x) && secSz.indexOf(x) < 0 && lens0.indexOf(x) < 0) lens0.push(x); });
            if (!noFlagHere) lens0.forEach(function (len) {
              if (shape.charAt(0) === '[' && secSz.indexOf(len) >= 0) return;
              // 同じ形鋼・同じ長さをほかの断面ですでに平面図で数えていれば、この断面も数え済み(WB1-3G-06 の さ・す の [-100x50x5x7.5 295)
              if (doneShape[shape + '@' + len]) { if (doneShape[shape + '@' + len + '#cnt']) doneShape[shape + '#plan' + L1] = 1; return; }
              doneShape[shape + '@' + len] = 1;
              var vs = vlines.filter(function (l) { return inView(v, { x: l.x, y: (l.y0 + l.y1) / 2 }) && Math.abs(l.y1 - l.y0 - len) < 0.6 && (!lgsLay || l.lay === lgsLay); }).sort(function (a, b) { return a.x - b.x; });
              var used = new Set(), cnt = 0;
              var prs = [];
              // 組の幅は形鋼のウェブの厚さ(C-100x50x20x3.2 → 3.2、[-100x50x5x7.5 → 5)。その幅の組が1つも無い図面は今までどおり40以内
              // (2026-11-27 ユーザー指摘「N2G-14 の C-100 長さ250 は4本」: C の脚の線(+50)とそばの別の線(23離れ)を1組と数えていた)
              var webT = (function () { var d = /^[C\[]-([0-9.x]+)$/.exec(shape); if (!d) return 0; var a = d[1].split('x').map(parseFloat); return shape.charAt(0) === 'C' ? a[a.length - 1] : a[2]; })();
              var pairOf = function (a, tight) { return vs.find(function (l) { return l !== a && !used.has(l) && l.x - a.x > 0 && (tight ? Math.abs(l.x - a.x - webT) < 0.6 : l.x - a.x <= 40) && Math.abs(l.y0 - a.y0) < 0.6; }); };
              var tight = webT > 0 && vs.some(function (a) { used.clear(); return !!pairOf(a, true); });
              used.clear();
              vs.forEach(function (a) { if (used.has(a)) return; var b = pairOf(a, tight); if (b) { used.add(a); used.add(b); prs.push(a); } });
              // 同じ高さに3組以上並ぶ列があれば、その列の組だけ(2026-11-27、26-14 N2G-05: 長さ250のリブPL-9 の線を C-100 250 と数えていた)
              var byY = {}; prs.forEach(function (a) { var k = Math.round(a.y0); byY[k] = (byY[k] || 0) + 1; });
              // LGS下地のレイヤだけで数えるときは、列から外れた組(小梁の取付けの左右に付く箱)も数える(2026-12-22 ユーザー確認「LGS下地は9本」、桜島 3B-29 の 3Sb58M-2: 平面図の LGS下地の箱 9つ〈列の6つ + F断面の上下2つ + 横向き1つ〉を、列の6つ + 横向き1つ = 7 と数えていた)
              var rowK = lgsLay && shape.charAt(0) === '[' ? [] : Object.keys(byY).filter(function (k) { return byY[k] >= 3; });
              cnt = rowK.length ? prs.filter(function (a) { return rowK.indexOf(String(Math.round(a.y0))) >= 0; }).length : prs.length;
              // LGS下地のレイヤで数えるときは、同じ列(縦の組の高さの範囲)に向きを90度変えて横向きに描かれた同じ長さの材(同じ x に横線2本以上)も1本ずつ足す
              // (2026-12-17、桜島 3B-10: 平面図の [-75x40x5x7 は 40x80 の箱が9つと、A断面〈2530〉の梁に沿う向きの 80x40 の箱が1つ = 10)
              if (lgsLay && prs.length) {
                var yA = Math.min.apply(null, prs.map(function (a) { return a.y0; })), yB = Math.max.apply(null, prs.map(function (a) { return a.y1; }));
                var hz = L.filter(function (l) { return l[4] === lgsLay && Math.abs(l[1] - l[3]) < 0.5 && Math.abs(Math.abs(l[0] - l[2]) - len) < 0.6 && l[1] >= yA - 1 && l[1] <= yB + 1 && inView(v, { x: (l[0] + l[2]) / 2, y: l[1] }); });
                var hx = {};
                hz.forEach(function (l) { var k = Math.round(Math.min(l[0], l[2])); hx[k] = (hx[k] || 0) + 1; });
                cnt += Object.keys(hx).filter(function (k) { return hx[k] >= 2 && !prs.some(function (a) { return Math.abs(a.x - k) < len + 50; }); }).length;
              }
              // C- の列(2026-11-27 ユーザー指摘「N2G-05 の L側の C-100 250 が1本不足。仕口下が拾えていない？」): 仕口の下の C は向きを90度変えて横向きに描かれる
              // (長さの同じ横線の組)。列の組で一番多いレイヤの組だけを数え(小梁の線の組は除く)、同じレイヤの横向きの組で列の上下600以内のものを足す
              if (rowK.length && shape.charAt(0) === 'C') {
                var lc = {}; prs.forEach(function (a) { if (rowK.indexOf(String(Math.round(a.y0))) >= 0) lc[a.lay] = (lc[a.lay] || 0) + 1; });
                var topL = Object.keys(lc).sort(function (a, b) { return lc[b] - lc[a]; })[0];
                var rowY = rowK.map(Number);
                var hs = L.filter(function (l) { return Math.abs(l[1] - l[3]) < 0.5 && String(l[4]) === topL && Math.abs(Math.abs(l[0] - l[2]) - len) < 0.6 && inView(v, { x: (l[0] + l[2]) / 2, y: l[1] }) &&
                  rowY.some(function (y) { return Math.abs(l[1] - y) < 600 + len; }); }).map(function (l) { return { x: Math.min(l[0], l[2]), y: l[1] }; }).sort(function (a, b) { return a.y - b.y; });
                var hu = new Set(), hc = 0;
                hs.forEach(function (a) { if (hu.has(a)) return; var b = hs.find(function (c) { return c !== a && !hu.has(c) && Math.abs(c.x - a.x) < 0.6 && c.y - a.y > 0 && c.y - a.y <= 60; }); if (b) { hs.forEach(function (c) { if (Math.abs(c.x - a.x) < 0.6 && c.y - a.y >= 0 && c.y - a.y <= 60) hu.add(c); }); hc++; } });
                cnt = lc[topL] + hc;
              }
              // 「C-」の LGS下地で、立面図に旗があり断面図の寸法の合計が100以上(梁を横切る部材)のときは、下面図の線では数えず下の①で数える
              // (2026-11-21 ユーザー指示「650 1本」、WB3-3G-07: 下面図は1本の C を4本の線で描き2組に見える。本数は立面図の旗・端面の数)
              if (cnt && shape.charAt(0) === 'C' && crossC()) { doneShape[shape + '@' + len] = 0; return; }
              if (cnt) add(shape, len, cnt, si.title.sub || '');
              // 平面図で旗より多く数えたときは、同じ断面の板も同じ数にする(2026-11-24、EB3-RG-16: さ断面(ALC下地)の [- 345 は平面図で4本、
              // その先の PL-6x100 NGDK3 は旗の数の1枚だった → 4枚)
              var nFl = flagsBySec[L1] ? flagsBySec[L1].matched.length + flagsBySec[L1].unmatched : 0;
              // ほかの断面に同じ形鋼・同じ長さがあるとき(さ・す で [- 295 を共有。WB1-3G-06 など)は、平面図の数が両方の合計なので当てはめない
              var shared = Object.keys(secInfo).some(function (L2) { return L2 !== L1 && secInfo[L2].shapes.indexOf(shape) >= 0 && secInfo[L2].dims.indexOf(len) >= 0; });
              if (cnt && nFl && cnt > nFl && !shared && /下地$/.test(si.title.sub || '') && !doneShape['#plates' + L1]) {
                doneShape['#plates' + L1] = 1;
                Object.keys(si.plates).forEach(function (m) { var pl = si.plates[m]; add(pl.size, m, (cnt - nFl) * pl.n, pl.note || si.title.sub || ''); });
              }
              if (cnt) { doneShape[shape + '#plan' + L1] = 1; doneShape[shape + '@' + len + '#cnt'] = 1; }   // 断面ごと(2026-11-21、WB3-3G-06: あ を平面図で数えたため、同じ C の い(梁に沿う 1433)を読んでいなかった)
            });
            // 平面図で数えられないとき(梁の下に付く LGS下地。EA1-3G-01・EA1-3B-01、2026-11-20 ユーザー指示「サイズと長さと本数が図面より見れる」):
            // 長さ = 断面図の寸法の、同じ高さに並ぶ数の合計の一番大きいもの(EA1-3G-01「あ」: 225+225=450 と 450 → 450、EA1-3B-01: 150+150=300)
            // 本数 = 立面図の旗の数 × 断面図の表記の数
            var fl = flagsBySec[L1], nFlag = fl ? fl.matched.length + fl.unmatched : 0;
            if (!doneShape[shape + '#plan' + L1] && nFlag) {
              // 断面図の寸法の、同じ高さに並ぶ数の合計の一番大きいもの(小数も)
              var nLab = si.shapes.filter(function (x) { return x === shape; }).length, byRow = {}, len = 0;
              (si.dimT2 || []).forEach(function (d) { var k = Math.round(d.y / 20); byRow[k] = (byRow[k] || 0) + parseFloat(d.text); });
              Object.keys(byRow).forEach(function (k) { len = Math.max(len, byRow[k]); });
              if (len >= 100) {
                // ① 梁を横切る溝形鋼(梁の下に付く LGS下地。EA1-3G-01・EA1-3B-01、2026-11-20 ユーザー指示「サイズと長さと本数が図面より見れる」):
                //    長さ = その合計(EA1-3G-01: 225+225=450、EA1-3B-01: 150+150=300、EA1-3B-05: 87.5+87.5=175)、本数 = 立面図の旗の数 × 断面図の表記の数
                //    旗が無い所にも同じ部材があるとき(WB1-3G-03: 旗「あ」は1つ、取付位置は 1803・4913 の2か所。2026-11-21 ユーザー指摘「旗が無いところの分が拾えていない」):
                //    立面図の梁の下の端から見た溝形鋼(C-75x45x15x2.3 なら 幅75の両端に板厚2.3離れた縦線の組)を数え、旗の数より多ければその数にする
                //    断面図で溝形鋼が梁幅の一部だけのとき(2G-01 の M断面: 寸法 160・80・160 で溝形鋼は真ん中の80。2026-11-21 ユーザー説明「長さは80」):
                //    引出線の先の溝形鋼の横線の長さと同じ寸法があれば、それを長さにする
                var anc = si.anchors && si.anchors[shape];
                if (anc) {
                  var segL = hlines.filter(function (h) { return anc.x >= h.x0 - 5 && anc.x <= h.x1 + 5 && Math.abs(h.y - anc.y) < 60; }).map(function (h) { return h.x1 - h.x0; });
                  var hit = (si.dimT2 || []).map(function (d) { return parseFloat(d.text); }).filter(function (d) { return segL.some(function (w) { return Math.abs(w - d) < 1; }); });
                  if (hit.length) len = Math.max.apply(null, hit);
                }
                var nPos = nFlag, cH = parseFloat((/^[C\[]-([0-9.]+)x/.exec(shape) || [])[1]), cT = parseFloat((/x([0-9.]+)$/.exec(shape) || [])[1]) || 0;
                var cB = parseFloat((/^[C\[]-[0-9.]+x([0-9.]+)/.exec(shape) || [])[1]);
                if (shape.charAt(0) === '[') cT = parseFloat((/^\[-[0-9.]+x[0-9.]+x([0-9.]+)/.exec(shape) || [])[1]) || 0;
                // 引出線の先の溝形鋼の絵で長さを決める(2026-12-10 ユーザー指摘、桜島 3G-15 の 3Gc38-CY8CX1):
                //  - 横から見た絵(先が 高さ=溝形鋼の高さ の縦線と、その端から出る横線の長方形の角): 長さ = 横線の長さ(L断面 [-150x75x6.5x10: 寸法 265 は梁の芯まで、絵の長さ 254)
                //  - 端から見た絵(先が 高さ=溝形鋼の高さ の縦線の上下の端から 幅=脚 の横線): 長さ = 立面図の 高さ=溝形鋼の高さ の箱の幅(F断面 [-75x40x5x7: 寸法 300 は2本の間、立面図の箱 80)
                var chView = '';
                if (shape.charAt(0) === '[' && anc && cH && cB) {
                  var at = function (x, y) { return Math.hypot(x - anc.x, y - anc.y) < 1; };
                  var vAt = vlines.filter(function (l) { return Math.abs(l.x - anc.x) < 1 && Math.abs(l.y1 - l.y0 - cH) < 0.6 && anc.y >= l.y0 - 1 && anc.y <= l.y1 + 1; })[0];
                  // 引出線の先がフランジの先端(脚の長さの横線の端)のときは、その横線の反対の端の縦線(2026-12-11、桜島 4G-15 の A断面 [-100x50x5x7.5)
                  if (!vAt) hlines.forEach(function (h) {
                    if (vAt || Math.abs(h.y - anc.y) > 0.6 || Math.abs(h.x1 - h.x0 - cB) > 0.6) return;
                    var ox = Math.abs(h.x0 - anc.x) < 1 ? h.x1 : Math.abs(h.x1 - anc.x) < 1 ? h.x0 : null; if (ox === null) return;
                    var w0 = vlines.filter(function (l) { return Math.abs(l.x - ox) < 1 && Math.abs(l.y1 - l.y0 - cH) < 0.6 && (Math.abs(l.y0 - h.y) < 1 || Math.abs(l.y1 - h.y) < 1); })[0];
                    if (w0) { vAt = w0; anc = { x: ox, y: anc.y }; }
                  });
                  if (vAt) {
                    var hs2 = hlines.filter(function (h) { return (Math.abs(h.y - vAt.y0) < 0.6 || Math.abs(h.y - vAt.y1) < 0.6) && (Math.abs(h.x0 - vAt.x) < 0.6 || Math.abs(h.x1 - vAt.x) < 0.6); });
                    var side = hs2.filter(function (h) { return at(h.x0, h.y) || at(h.x1, h.y); }).map(function (h) { return h.x1 - h.x0; }).filter(function (w) { return Math.abs(w - cB) > 1 && w > cH / 2; });
                    if (side.length && hs2.length >= 2) { len = Math.round(Math.max.apply(null, side) * 10) / 10; chView = 'side'; }
                    else if (hs2.filter(function (h) { return Math.abs(h.x1 - h.x0 - cB) < 0.6; }).length >= 2) {
                      var lay0 = (L.filter(function (l) { return Math.abs(l[0] - l[2]) < 0.5 && Math.abs(l[0] - vAt.x) < 0.5 && Math.abs(Math.abs(l[1] - l[3]) - cH) < 0.6; })[0] || [])[4];
                      var wc = {};
                      vlines.forEach(function (a) {
                        if (!elev || !inView(v, { x: a.x, y: a.y0 }) || Math.abs(a.y1 - a.y0 - cH) > 0.6 || a.lay !== lay0) return;
                        vlines.forEach(function (b) {
                          var w = b.x - a.x; if (w <= 0 || w > 1000 || b.lay !== lay0 || Math.abs(b.y0 - a.y0) > 0.6 || Math.abs(b.y1 - a.y1) > 0.6) return;
                          if (!hlines.some(function (h) { return Math.abs(h.y - a.y0) < 0.6 && Math.abs(h.x0 - a.x) < 0.6 && Math.abs(h.x1 - b.x) < 0.6; })) return;
                          if (!hlines.some(function (h) { return Math.abs(h.y - a.y1) < 0.6 && Math.abs(h.x0 - a.x) < 0.6 && Math.abs(h.x1 - b.x) < 0.6; })) return;
                          var k = Math.round(w * 10) / 10; wc[k] = (wc[k] || 0) + 1;
                        });
                      });
                      var ws = Object.keys(wc);
                      if (ws.length === 1) {
                        len = parseFloat(ws[0]); chView = 'end';
                        // 旗は1か所だけでも、立面図に同じ下地の箱が並んでいれば箱の数(2026-12-22、桜島 3B-40 の F断面〈LGS下地〉: 旗1つ・梁の下の 80x75 の箱6つ)
                        if (/^(ALC|LGS)下地$/.test(si.title.sub || '') && P.layers[lay0 - 1] === si.title.sub) nPos = Math.max(nPos, wc[ws[0]]);
                      }
                    }
                  }
                }
                // 梁の上に付く ALC下地の溝形鋼(2026-12-22、桜島 3B-40 の G断面: 断面図は横から見た形、旗は1つ): 本数 = 立面図の上フランジの上に立つ、
                // 断面図の絵と同じレイヤの端面(高さ H の縦線の上下の端から脚 B の横線)の数
                if (elev && shape.charAt(0) === '[' && anc && cH && cB && si.title.sub === 'ALC下地') {
                  var vUp = vlines.filter(function (l) { return Math.abs(l.x - anc.x) < 1 && Math.abs(l.y1 - l.y0 - cH) < 0.6 && anc.y >= l.y0 - 1 && anc.y <= l.y1 + 1; })[0];
                  var xsU = {};
                  if (vUp) vlines.forEach(function (a) {
                    if (a.lay !== vUp.lay || Math.abs(a.y1 - a.y0 - cH) > 0.6 || Math.abs(a.y0 - elev.top) > 1 || a.x < elev.x0 - 1 || a.x > elev.x1 + 1) return;
                    if ([a.y0, a.y1].every(function (y) { return hlines.some(function (h) { return Math.abs(h.y - y) < 0.3 && Math.abs(h.x1 - h.x0 - cB) < 0.6 && (Math.abs(h.x0 - a.x) < 0.3 || Math.abs(h.x1 - a.x) < 0.3); }); })) xsU[Math.round(a.x)] = 1;
                  });
                  nPos = Math.max(nPos, Object.keys(xsU).length);
                }
                if (elev && cH && cT) {
                  var cv = vlines.filter(function (l) { return l.x >= elev.x0 - 1 && l.x <= elev.x1 + 1 && l.y1 <= elev.bot + 1 && l.y0 >= elev.bot - 300; });
                  // 横から見た絵の溝形鋼は、上フランジの下に端面が並ぶこともある(3G-15 の L断面 [-150x75x6.5x10: 上フランジの下に5つ)
                  if (chView === 'side') cv = cv.concat(vlines.filter(function (l) { return l.x >= elev.x0 - 1 && l.x <= elev.x1 + 1 && l.y1 <= elev.top + 1 && l.y0 >= elev.top - 300; }));
                  var hasV = function (x, a) { return cv.some(function (l) { return Math.abs(l.x - x) < 0.3 && Math.abs(l.y0 - a.y0) < 0.6 && Math.abs(l.y1 - a.y1) < 0.6; }); };
                  var seenC = {}, nC = 0;
                  cv.forEach(function (a) {
                    if (!hasV(a.x + cT, a) || !hasV(a.x + cH - cT, a) || !hasV(a.x + cH, a)) return;
                    var k = Math.round(a.x); if (seenC[k]) return; seenC[k] = 1; nC++;
                  });
                  // 向きの違う書き方(2G-01: 「[-75x40x5x7」の端面 = 長さ75の縦線の上下の端から長さ40の横線)
                  if (cB) cv.forEach(function (a) {
                    if (Math.abs(a.y1 - a.y0 - cH) > 0.6) return;
                    var fl2 = function (y) { return hlines.some(function (h) { return Math.abs(h.y - y) < 0.3 && Math.abs(h.x1 - h.x0 - cB) < 0.6 && (Math.abs(h.x0 - a.x) < 0.3 || Math.abs(h.x1 - a.x) < 0.3); }); };
                    if (!fl2(a.y0) || !fl2(a.y1)) return;
                    var k = Math.round(a.x); if (seenC[k] || seenC[k - 1] || seenC[k + 1]) return; seenC[k] = 1; nC++;
                  });
                  // 同じ C の梁を横切る LGS下地の断面がほかにもあれば、その旗の数を引いた残り(2026-11-21 ユーザー確認、WB3-3G-12: あ・い 各1、端面2つ → 112.5×2)
                  var othersF = 0;
                  Object.keys(secInfo).forEach(function (L2) {
                    if (L2 === L1 || secInfo[L2].shapes.indexOf(shape) < 0 || !flagsBySec[L2]) return;
                    var rw = {}, mx2 = 0;
                    (secInfo[L2].dimT2 || []).forEach(function (d) { var k = Math.round(d.y / 20); rw[k] = (rw[k] || 0) + parseFloat(d.text); });
                    Object.keys(rw).forEach(function (k) { mx2 = Math.max(mx2, rw[k]); });
                    if (mx2 >= 100) othersF += flagsBySec[L2].matched.length + flagsBySec[L2].unmatched;
                  });
                  if (nC - othersF > nPos) nPos = nC - othersF;
                  // 梁の中(上下のフランジの間)に描かれた溝形鋼の端面を、断面の見出しと同じレイヤ(シャッター下地 など)で数える。断面図の表記の数ずつ並ぶ
                  // (2026-12-15 ユーザー確認、桜島 3B-01 C断面〈シャッター下地〉: [-100x50x5x7.5 580 が上下に2本 × 立面図の端面の場所8か所 = 16。
                  //  旗1つと梁の下の 設備ピース の端面で 2か所 × 2 = 4 にしていた)
                  if (shape.charAt(0) === '[' && cB) {
                    var secT = T.find(function (u) { return u.text === 'SEC' && Math.abs(u.x - si.title.sx) < 1 && Math.abs(u.y - si.title.y) < 1; });
                    var layT = secT && secT.lay, layN = layT ? P.layers[layT - 1] || '' : '';
                    if (layT && layN && !/SECTION|MEASURE|COMMON|BEAM/.test(layN)) {
                      var xsF = {}, nF = 0;
                      vlines.forEach(function (a) {
                        if (a.lay !== layT || Math.abs(a.y1 - a.y0 - cH) > 0.6 || a.x < elev.x0 - 1 || a.x > elev.x1 + 1 || a.y0 < elev.bot - 1 || a.y1 > elev.top + 1) return;
                        var fl3 = function (y) { return hlines.some(function (h) { return Math.abs(h.y - y) < 0.3 && Math.abs(h.x1 - h.x0 - cB) < 0.6 && (Math.abs(h.x0 - a.x) < 0.3 || Math.abs(h.x1 - a.x) < 0.3); }); };
                        if (!fl3(a.y0) || !fl3(a.y1)) return;
                        nF++; xsF[Math.round(a.x)] = 1;
                      });
                      if (nF && nF % nLab === 0 && Object.keys(xsF).length === nF / nLab && nF / nLab > nPos) nPos = nF / nLab;
                    }
                  }
                }
                // 表記の右下に「(L=100)」があれば長さはそれ、本数は立面図の 長さ x 溝形鋼の高さ の箱(LGS下地のレイヤ)の数
                // (2026-12-11 ユーザー指摘「[-75 の長さ 100 で 2本が正しい」、桜島 4G-05 P断面「[-75x40x5x7 / (L=100)」: 断面図の寸法 290 と旗1つで 290×1 にしていた。
                //  立面図の梁の下の PL-9x100 の下に 100x75 の箱が2つ)
                var labS = T.filter(function (u) { return u.text === shape && (sectionOf(u, titles) || {}).letter === L1; })[0];
                var lqS = labS && lenLabelOf(T, labS);
                if (lqS && cH && si.title.sub === 'LGS下地') {   // LGS下地の断面だけ(ALC下地の NM2B-03 の [-150「(L=255)」は別の読み方で端面5つ)
                  var lenS = lenVal(lqS), layS = P.layers.indexOf(si.title.sub) + 1, seenB = {}, nB = 0;
                  var vS = L.filter(function (l) { return l[4] === layS && Math.abs(l[0] - l[2]) < 0.5 && Math.abs(Math.abs(l[1] - l[3]) - cH) < 0.6 && inView(v, { x: l[0], y: (l[1] + l[3]) / 2 }); })
                    .map(function (l) { return { x: l[0], y0: Math.min(l[1], l[3]), y1: Math.max(l[1], l[3]) }; });
                  var hS = function (y, xa) { return L.some(function (l) { return l[4] === layS && Math.abs(l[1] - y) < 0.6 && Math.abs(l[3] - y) < 0.6 && Math.abs(Math.min(l[0], l[2]) - xa) < 0.6 && Math.abs(Math.abs(l[2] - l[0]) - lenS) < 0.6; }); };
                  vS.forEach(function (a) {
                    if (!vS.some(function (b) { return Math.abs(b.x - a.x - lenS) < 0.6 && Math.abs(b.y0 - a.y0) < 0.6 && Math.abs(b.y1 - a.y1) < 0.6; })) return;
                    if (!hS(a.y0, a.x) || !hS(a.y1, a.x)) return;
                    var k = Math.round(a.x) + ',' + Math.round(a.y0); if (seenB[k]) return; seenB[k] = 1; nB++;
                  });
                  len = lenS; if (nB > nPos) nPos = nB;   // 箱の数が今の本数より多いときだけ(26-14 NM2B-03 の [-150 は端面5つ・箱1つで 5 のまま)
                }
                add(shape, Math.round(len * 10) / 10, nPos * nLab, si.title.sub || '');
              } else {
                // ② 合計が100未満 = 梁に沿って長く付く溝形鋼を端から見た断面(EA1-3B-04「あ」: 37.5+37.5=75。2026-11-20 ユーザー指示「長さ2968は拾えない？」):
                //    立面図で、溝形鋼の幅(C-75x45… の 45)だけ離れた同じ長さの平行な横線の組を部材とし、その範囲に旗があるものを拾う(長さ = 線の長さ)。
                //    短いものもある(EA1-3B-06「あ」: 43×45 の四角・寸法43。2026-11-20 ユーザー指摘「あ断面のLGSが拾えていない」)
                var bw = parseFloat((/^[C\[]-[0-9.]+x([0-9.]+)/.exec(shape) || [])[1]), ct = parseFloat((/x([0-9.]+)$/.exec(shape) || [])[1]) || 0;
                var fxs = looseFlags.filter(function (f) { return f.L1 === L1; }).map(function (f) { return f.fx; });
                if (bw && fxs.length) {
                  var hh = L.filter(function (l) { return Math.abs(l[1] - l[3]) < 0.5 && Math.abs(l[0] - l[2]) >= 20; }).map(function (l) { return { y: l[1], x0: Math.min(l[0], l[2]), x1: Math.max(l[0], l[2]) }; })
                    .filter(function (h) { return inView(v, { x: (h.x0 + h.x1) / 2, y: h.y }); });
                  var seenM = {};
                  hh.forEach(function (a) {
                    // 間隔 = 幅(45)。片方の辺が梁のフランジの線と重なる図面は、板厚だけ内側の線(45-2.3=42.7。EA1-3B-06)
                    var b2 = hh.find(function (h) { var dy = h.y - a.y; return h !== a && (Math.abs(dy - bw) < 0.3 || (ct && Math.abs(dy - (bw - ct)) < 0.3)) && Math.abs(h.x0 - a.x0) < 0.6 && Math.abs(h.x1 - a.x1) < 0.6; });
                    if (!b2) return;
                    // 同じ部材の線(幅・板厚の線)が何組もあっても1本(左右の端が同じで上下が幅の範囲内)
                    var k = a.x0.toFixed(0) + '-' + a.x1.toFixed(0);
                    if ((seenM[k] || []).some(function (y) { return Math.abs(y - a.y) <= bw + 1; })) return; (seenM[k] = seenM[k] || []).push(a.y);
                    if (!fxs.some(function (fx) { return fx >= a.x0 - 100 && fx <= a.x1 + 100; })) return;
                    // 立面図の梁の下の線だけ(下面図の同じ長さの線は数えない。2026-11-21、WB3-3G-12 の う 3021: 2 → 1)
                    if (elev && (a.y < elev.bot - 300 || a.y > elev.top + 300)) return;
                    add(shape, Math.round((a.x1 - a.x0) * 10) / 10, 1, si.title.sub || '');
                  });
                }
              }
            }
          }
        });
      });

      // 下フランジから吊り下げる ALC下地の溝形鋼(2026-12-14 ユーザー指摘「T、U断面の[-150が漏れている」、桜島 5G-17・4G-17 の T断面、4G-18 の G断面
      // 「[-150x75x6.5x10 / (下FLG取付)」): 表記の下線(左へ断面図の下まで伸びる横線)の上(2000以内)・下線の範囲の中に、フランジ幅(75)だけ離れた
      // 長さの同じ縦線の組(長さ300以上)で描かれた溝形鋼1つ = 1本、長さ = 線の長さ。断面 = 下線のすぐ下(600以内)の見出し。その旗が図にあるときだけ(旗の数は掛けない)。
      // 同じ溝形鋼を U断面で読んでいる(doneShape)と、ここまで読んでいなかった
      var sideFlagAt = function (t) { return flagShapes(t).length > 0; };
      var doneHang = {};
      T.forEach(function (t) {
        var m = /^\[-([0-9.]+)x([0-9.]+)x[0-9.]+x[0-9.]+$/.exec(t.text);
        if (!m || isLeft(t) || !T.some(function (u) { return /下FLG取付/.test(u.text) && u.y > t.y && u.y - t.y < 300 && Math.abs(u.x - t.x) < 600; })) return;
        var ul0 = hlines.filter(function (h) { return t.y - h.y >= 0 && t.y - h.y < 40 && h.x0 < t.x + 30 && h.x1 > t.x + 100; }).sort(function (a, b) { return (t.y - a.y) - (t.y - b.y); })[0];
        if (!ul0) return;
        // 下線に同じ高さでつながる横線(寸法線)を左へたどる
        var ul = { y: ul0.y, x0: ul0.x0, x1: ul0.x1 }, grown = true;
        while (grown) { grown = false; hlines.forEach(function (h) { if (Math.abs(h.y - ul.y) < 0.5 && h.x1 >= ul.x0 - 1 && h.x0 < ul.x0 - 0.5) { ul.x0 = h.x0; grown = true; } }); }
        var sec = titles.filter(function (s) { return ul.y - s.y > 0 && ul.y - s.y < 600 && s.x > ul.x0 && s.x < ul.x1; }).sort(function (a, b) { return (ul.y - a.y) - (ul.y - b.y); })[0];
        if (!sec || secInfo[sec.letter].title.sub !== 'ALC下地' || doneShapeAngles[sec.letter] || doneHang[sec.letter]) return;
        if (!T.some(function (f) { return f.text === sec.letter && inView(v, f) && (flagLineX(f) !== null || sideFlagAt(f)); })) return;
        doneHang[sec.letter] = 1;
        var bw = parseFloat(m[2]);
        var vs = L.filter(function (l) { var y0 = Math.min(l[1], l[3]); return Math.abs(l[0] - l[2]) < 0.5 && Math.abs(l[1] - l[3]) >= 300 && l[0] > ul.x0 && l[0] < ul.x1 && y0 > ul.y && y0 - ul.y < 2000; })
          .map(function (l) { return { x: l[0], a: Math.min(l[1], l[3]), b: Math.max(l[1], l[3]) }; });
        var byLen = {}, seenX = [];
        vs.forEach(function (a) {
          if (!vs.some(function (c) { return Math.abs(c.x - a.x - bw) < 0.6 && Math.abs(c.a - a.a) < 0.6 && Math.abs(c.b - a.b) < 0.6; })) return;
          if (seenX.some(function (x) { return Math.abs(x - a.x) < 1; })) return; seenX.push(a.x);
          var ln = Math.round((a.b - a.a) * 10) / 10; byLen[ln] = (byLen[ln] || 0) + 1;
        });
        // U断面(梁のウエブから柱へ渡す溝形鋼)と同じ部分を示す(2026-12-14 ユーザー回答「T断面は1か所 = 4本。UとTも同じ部分を示す」、4G-18 の G・H断面も同じ):
        // 同じ溝形鋼・同じ長さをもう読んでいれば足さず、多いほうの本数にする。T の旗が左右に2つあっても、範囲の両端なので掛けない
        Object.keys(byLen).forEach(function (ln) {
          var it = items[t.text + '|' + parseFloat(ln)];
          if (it) { it.n = Math.max(it.n, byLen[ln]); return; }
          add(t.text, parseFloat(ln), byLen[ln], 'ALC下地');
        });
      });

      // 図に引出線で直接書かれた形鋼(別の書き方の図面。例 WR-2G-2 の「デッキ受け L-65x65x6」。2026-11-19)
      // 表記の左下が引出線の端。引出線のどちらかの端から出る線(指示線)の先にある形鋼を1本と数える。
      // 形鋼 = 同じ長さの平行な線が3本以上(梁が傾いていてもよい)。長さ = その線の長さ(小数第2位を四捨五入)
      // 引出線のそばに「現場取付」とあるものは拾わない(お知らせに出す)
      leaderShapes(v).forEach(function (o) {
        if (o.onSite) { excluded.add('現場取付の形鋼'); return; }
        if (doneShape[o.shape]) return;   // 断面図の表記から拾った形鋼とは重ねない
        add(o.shape, Math.round(o.len * 10) / 10, 1, o.note);
      });
      // 図(平面図・立面図。断面図の外)の山形鋼の表記で、同じ引出線の上に長さ「L=4111」が並ぶもの(2026-12-15 ユーザー指摘「L-100x75x7の長さ4111，510.5が漏れている」、
      // 26-14 N3B-11 の平面図「L=4111 L-100x75x7」「L-100x75x7 L=510.5」。引出線が表記の左下から出ていないので上の読み方で拾えなかった):
      // 表記1つ = 1本、長さ = L=。同じ山形鋼・同じ長さをもう拾っていれば足さない。そばの「デッキ受け」(同じ山形鋼の表記から700以内)があれば備考 デッキ受け
      T.forEach(function (t) {
        if (!/^L-[0-9.]+x[0-9.]+x[0-9.]+$/.test(t.text) || !inView(v, t) || sectionOf(t, titles)) return;
        var lq = lenLabelOf(T, t); if (!lq || tbBox(t).y0 - tbBox(lq).y1 > tbH(t)) return;   // L= は表記のすぐ下(箱のすき間 1H 以内。回帰の5件は最大 0.44H。前は記録の座標で上下60以内)
        // すぐ上(400以内)に「(現場取付)」があるものは拾わない(N2G-16・N3G-18 の L-150x90x9 L=960、N3G-20 の L-100x75x7 L=135)
        if (T.some(function (u) { return /現場取付/.test(u.text) && u.y - t.y > 0 && u.y - t.y < 400 && Math.abs(u.x - t.x) < 600; })) return;
        var ln = lenVal(lq);
        if (Object.keys(items).some(function (k) { return items[k].size === t.text && items[k].name === ln; })) return;
        var dk = T.some(function (o) { return o.text === t.text && T.some(function (u) { return /^デッキ受け/.test(u.text) && dist(u, o) <= 700; }); });
        add(t.text, ln, 1, dk ? 'デッキ受け' : undefined);
      });

      // 平鋼の表記のすぐ右(同じ高さ・300以内)に長さ「L=480」があるもの(2026-11-27、26-14 N2G-01 の平面図の「FB-6x65 L=480」4か所):
      // 表記1つ = 1本、切板名 = 長さ。図面に「デッキ受け」の文字(「梁剛接継ぎ手部 デッキ受け取付要領」)があれば備考 デッキ受け
      T.forEach(function (t) {
        if (!inView(v, t) || !/^FB-[0-9.]+x[0-9.]+$/.test(t.text)) return;
        // 長さ = 表記に付く L=(lenLabelOf)。L= が表記の下(引出線の下)なら備考 デッキ受け(NM2B-01・07「FB-6x65 / L=180」、N2B-01「FB-6x65 / L=110」)、
        // L= の上(100〜400)に「下がり止め」があれば備考 下がり止め(N2B-07「下がり止め / L=100 ── FB-9x25」)
        var lq = lenLabelOf(T, t);
        var left = !!lq && t.y - lq.y > 30;
        var sag = !!lq && T.some(function (w) { return w.text === '下がり止め' && w.y - lq.y > 100 && w.y - lq.y < 400 && Math.abs(w.x - lq.x) < 400; });
        if (!lq) return;
        // 引出線の端から斜めの線が2本以上出て FB 2枚を指すものは、その本数(2026-11-27 ユーザー指摘「どちらも1枚不足。2つのFBから引っ張ってるパターンが1か所」、26-14 N2G-05)
        var nb = 1;
        L.forEach(function (h) {
          if (Math.abs(h[1] - h[3]) > 0.5 || t.y - h[1] < -2 || t.y - h[1] > 40 || Math.min(h[0], h[2]) > t.x + 25 || Math.max(h[0], h[2]) < t.x - 5) return;
          [[h[0], h[1]], [h[2], h[3]]].forEach(function (e) {
            var c = L.filter(function (m) { return Math.abs(m[1] - m[3]) >= 10 && (Math.hypot(m[0] - e[0], m[1] - e[1]) < 5 || Math.hypot(m[2] - e[0], m[3] - e[1]) < 5); }).length;
            if (c > nb) nb = c;
          });
        });
        add(t.text, lenVal(lq), nb, sag ? '下がり止め' : (left || T.some(function (u) { return /デッキ受け/.test(u.text); }) ? 'デッキ受け' : undefined));
      });
      // LGS下地の断面の「FB-9x100 / (L=100)」(長さが表記の右下。かっこは読み込みで外れる。断面図は図の範囲の外。2026-12-09 ユーザー指摘「D断面のLGS下地FB-9が漏れている」、桜島 3G-16):
      // 切板名 = 長さ、備考 LGS下地。本数 = LGS下地のレイヤの 幅x板厚 の箱(立面図。断面図の中の絵は除く)の数、無ければ1
      var lgsLayer = P.layers.indexOf('LGS下地') + 1;
      T.forEach(function (t) {
        var m = /^FB-([0-9.]+)x([0-9.]+)$/.exec(t.text);
        if (!m) return;
        var sec = sectionOf(t, titles); if (!sec || sec.sub !== 'LGS下地') return;
        // 断面図は図の範囲の外にあるので、その断面の旗がこの図にあるものだけ
        if (!inView(v, t) && !T.some(function (f) { return f.text === sec.letter && f !== sec && Math.hypot(f.x - sec.x, f.y - sec.y) > 50 && inView(v, f); })) return;
        var lq = lenLabelOf(T, t);
        if (!lq) return;
        var th = parseFloat(m[1]), w = parseFloat(m[2]), xs = [];
        if (lgsLayer) L.forEach(function (h) {
          if (h[4] !== lgsLayer || Math.abs(h[1] - h[3]) > 0.5 || Math.abs(Math.abs(h[2] - h[0]) - w) > 0.5) return;
          var x0 = Math.min(h[0], h[2]);
          if (Math.abs(h[1] - sec.y) < 3000 && Math.abs(x0 - (sec.x + sec.sx) / 2) < 2000) return;   // 断面図の中の絵
          if (!inView(v, { x: x0 + w / 2, y: h[1] })) return;
          var mate = L.some(function (g) { return g !== h && g[4] === lgsLayer && Math.abs(g[1] - g[3]) <= 0.5 && Math.abs(g[1] - h[1] - th) < 0.5 && Math.abs(Math.min(g[0], g[2]) - x0) < 0.5 && Math.abs(Math.abs(g[2] - g[0]) - w) < 0.5; });
          if (mate && !xs.some(function (x) { return Math.abs(x - x0) < 1; })) xs.push(x0);
        });
        add(t.text, lenVal(lq), xs.length || 1, 'LGS下地' + (xs.length ? '' : '・要確認(枚数)'));   // 数えられなければ1とし、備考で知らせる(2026-12-24 ユーザー承認)
      });
      // スリーブの補強リング(2026-11-27 ユーザー指示「500φ の孔だけは拾わない。EGリングやハイリングは拾う」、26-14 N2G-01 の「EGリングZタイプ-500ZN」):
      // リングの表記1つ = 1個、サイズ = 表記のまま、備考 スリーブ。孔の径だけの「500φ」・リングの孔の径「580φ」は数えない
      T.forEach(function (t) {
        // 製品の行のすぐ下(200以内)の表記も図の中(2026-12-14、桜島 5G-17: 右端の「ハイリング-500B」が製品の行より 2 下で、図の外として漏れていた)
        var nearV = !isLeft(t) && t.y > v.yMin - 200 && t.y <= v.yMin && inView(v, { x: t.x, y: v.yMin + 1 });
        if ((inView(v, t) || nearV) && /^(EGリング|ハイリング)/.test(t.text)) add(t.text, '', 1, 'スリーブ');
      });
      // スリーブの金物(2026-11-20 ユーザー指示)。そばに孔の書き込み(φ)があるものだけ。「(150φ)」「(下孔205φ)」は孔の大きさで金物ではない。サイズ欄は表記のまま、備考は「スリーブ」
      //  - 「150S」(EA1-3B-01): ウェブの片側の孔の上下に1つずつ付く → 1か所につき2個
      //  - 「150B」(EA1-3G-01): 1か所につき1個
      T.forEach(function (t) {
        //  - 「150R」「200R」(WB3-3G-05。そばに「(下孔195φ)」)も1か所につき1個(2026-11-21 ユーザー指示)
        var m = /^[0-9]+([SBR])$/.exec(t.text);
        if (!m || !inView(v, t)) return;
        if (!T.some(function (u) { return /φ/.test(u.text) && Math.abs(u.x - t.x) < 300 && Math.abs(u.y - t.y) < 300; })) return;
        add(t.text, '', m[1] === 'S' ? 2 : 1, 'スリーブ');
      });
      // 立面図に材が1本ずつ描かれ、そばに数字が書かれた形鋼(2026-11-24 ユーザー指摘「[-100x50x5x7.5 の長さと本数が違う」、EB3-RG-07: 勾配のある梁の ALC下地。
      // 立面図の材のそばに、同じレイヤでその材の線の長さと同じ数字(206.3・215.4…)が1本ずつ書いてある)。3本以上あり、図の中に旗のある形鋼の断面が1つだけなら、
      // その形鋼の本数は旗の数ではなく材の数
      // 材の線は同じ高さ(梁の上面)から立つので、線の下端が同じ高さのものが3本以上あるときだけ(寸法線と分ける)。文字は線の左(400以内)
      var labC = [];
      T.forEach(function (t) {
        if (!inView(v, t) || t.lay < 0 || !/^[0-9]+(\.[0-9]+)?$/.test(t.text)) return;
        var val = parseFloat(t.text); if (val < 100) return;
        L.forEach(function (l) {
          if (l[4] !== t.lay || Math.abs(l[0] - l[2]) >= 3 || Math.abs(Math.hypot(l[2] - l[0], l[3] - l[1]) - val) > 0.15) return;
          var dx = l[0] - t.x; if (dx <= 0 || dx > 400 || Math.min(l[1], l[3]) - 300 > t.y || Math.max(l[1], l[3]) + 300 < t.y) return;
          labC.push({ t: t, val: val, y0: Math.min(l[1], l[3]) });
        });
      });
      var labG = {};
      labC.forEach(function (c) { var k = Math.round(c.y0); (labG[k] = labG[k] || []).push(c); });
      var lab = [];
      Object.keys(labG).forEach(function (k) {
        var g = labG[k].filter(function (c, i, a) { return a.findIndex(function (d) { return d.t === c.t; }) === i; });
        if (g.length > lab.length) lab = g.map(function (c) { return c.val; });
      });
      if (lab.length >= 3) {
        var shSecs = Object.keys(flagsBySec).filter(function (L1) { return secInfo[L1] && secInfo[L1].shapes.length === 1 && (flagsBySec[L1].matched.length + flagsBySec[L1].unmatched); });
        if (shSecs.length === 1) {
          var shSi = secInfo[shSecs[0]], shName = shSi.shapes[0], shNote = shSi.title.sub || '';
          var had = Object.keys(items).filter(function (k) { return items[k].size === shName && typeof items[k].name === 'number'; });
          if (had.length) {
            // 長さは断面図の寸法(梁の中心から)からウェブ厚の半分を引いたもの(2026-11-24 ユーザー指示、EB3-RG-07: 545 − 25/2 = 532.5。平面図の材も 270+262.5=532.5)。
            // 立面図のそばの数字(206.3〜297.6)は材の数を数えるのに使う(1本ずつの長さではない)
            var base = Math.max.apply(null, had.map(function (k) { return items[k].name; }));
            var mw2 = /x([0-9.]+)x([0-9.]+)$/.exec(main || ''), tw2 = mw2 ? parseFloat(mw2[1]) : 0;
            had.forEach(function (k) { delete items[k]; });
            add(shName, Math.round((base - tw2 / 2) * 10) / 10, lab.length, shNote);
          }
        }
      }
      // 断面図に長さの無い形鋼(2026-11-24 ユーザー指摘「C-75x45x15x2.3 の長さ 5543.8 が漏れている」、EB3-RG-14: い断面(LGS下地)は 37.5+37.5 だけ。
      // 立面図の下フランジ沿いの C 材の長さ 5543.8 が寸法で書いてある)。図の中の同じ形鋼の表記のそば(3000以内)に、ある数字と同じレイヤ・同じ長さの線が2本以上あれば、その長さで旗の数
      Object.keys(flagsBySec).forEach(function (L1) {
        var si = secInfo[L1]; if (!si || si.shapes.length !== 1 || si.dims.length || si.title.sub === undefined) return;
        var shp = si.shapes[0]; if (!RE_SHAPE.test(shp) && !RE_CHAN.test(shp)) return;
        var nF = flagsBySec[L1].matched.length + flagsBySec[L1].unmatched; if (!nF) return;
        var lbl = T.filter(function (u) { return u.text === shp && inView(v, u); });
        if (!lbl.length) return;
        // 数字と線は、その断面の旗の記号と同じレイヤのものだけ(EB3-RG-14: い の旗・5543.8・C 材の線がレイヤ30。EA1-3B-06 の梁の長さ 11736 は別レイヤ)
        var fLay = T.filter(function (u) { return u.text === L1 && inView(v, u) && u.lay >= 0; }).map(function (u) { return u.lay; });
        if (!fLay.length) return;
        var best = null;
        T.forEach(function (u) {
          if (!inView(v, u) || !/^[0-9]+\.?[0-9]*$/.test(u.text)) return;
          var val = parseFloat(u.text); if (val < 300) return;
          if (fLay.indexOf(u.lay) < 0) return;
          var ls = L.filter(function (l) { return l[4] === u.lay && Math.abs(Math.hypot(l[2] - l[0], l[3] - l[1]) - val) < 0.1 && lbl.some(function (q) { return Math.min(Math.abs(l[0] - q.x), Math.abs(l[2] - q.x), Math.abs((l[0] + l[2]) / 2 - q.x)) < 3000 && Math.abs((l[1] + l[3]) / 2 - q.y) < 3000; }); });
          if (ls.length >= 2 && (!best || ls.length > best.n)) best = { val: val, n: ls.length };
        });
        if (best && !items[shp + '|' + best.val]) add(shp, best.val, nF, si.title.sub || '');
      });
      // ALC下地の形鋼の本数は平面図で数える(2026-11-24 ユーザー指示「し断面の数は平面図側で数えて」、EB3-RG-13: し の旗は2つ、平面図の [- は16か所)。
      // 平面図に「長さ − ウェブ厚の半分」(545 − 25/2 = 532.5)の線があれば、その長さで、線の数(位置の数)を本数にする(旗の数より多いときだけ)
      {
        var mw3 = /x([0-9.]+)x([0-9.]+)$/.exec(main || ''), tw3 = mw3 ? parseFloat(mw3[1]) : 0;
        if (tw3) Object.keys(items).forEach(function (k) {
          var it = items[k];
          if (typeof it.name !== 'number' || !(RE_SHAPE.test(it.size) || RE_CHAN.test(it.size)) || it.notes.indexOf('ALC下地') < 0) return;
          var tgt = Math.round((it.name - tw3 / 2) * 10) / 10;
          var xs = {};
          L.forEach(function (l) {
            if (Math.abs(l[0] - l[2]) > 20 || Math.abs(Math.hypot(l[2] - l[0], l[3] - l[1]) - tgt) > 0.3) return;
            if (!inView(v, { x: l[0], y: (l[1] + l[3]) / 2 })) return;   // 勾配のある梁は立面図の外形(elev)が取れないことがあるので、図の中の線で見る
            xs[Math.round(l[0] / 10)] = 1;
          });
          var n3 = Object.keys(xs).length;
          // 1か所に同じ形鋼が上下2本(断面図に「[-150… L=161 @600(上端合せ)」と「(下端合せ)」の表記が2つ)なら 場所の数 × 表記の数(2026-12-01、26-14 N2B-11・14)
          var nLb = 1;
          Object.keys(secInfo).forEach(function (L1) { var si = secInfo[L1]; if (si.title.sub === 'ALC下地' && flagsBySec[L1]) nLb = Math.max(nLb, si.shapes.filter(function (x) { return x === it.size; }).length); });
          var nPl = n3;
          n3 *= nLb;
          // 溝形鋼は同じ数でも置き換える(2026-12-17、桜島 3B-09 N断面〈ALC下地〉: 寸法 120 は梁芯から。平面図の [-100 の線は 114.5 = 120 − 11/2 が5か所 × 上下2 = 10 で、
          // 寸法 120 の線の組の数 10 と同じだったため 120 のままだった。山形鋼〈5G-17 の L-75 608〉は今までどおり多いときだけ)
          if (n3 > it.n || (n3 === it.n && n3 > 0 && /^\[/.test(it.size))) {
            delete items[k]; add(it.size, tgt, n3, 'ALC下地');
            // 同じ断面(ALC下地)の板も場所の数にそろえる。今の枚数が足りないときだけ足す(2026-11-30、26-14 NM2B-06 N5: [-150 は平面図で4か所、ABR31 は旗の数の1枚 → 4。符号の付いた板だけ。EB3-RG-13 の符号の無い PL-6x100 は変えない)
            Object.keys(secInfo).forEach(function (L1) {
              var si = secInfo[L1]; if (si.title.sub !== 'ALC下地' || si.shapes.indexOf(it.size) < 0 || !flagsBySec[L1]) return;
              Object.keys(si.plates).forEach(function (m) {
                // 目標 = ALC下地 の場所の数 × 枚数 + ほかの断面(補剛材 A・B・C)の同じ符号の 旗の数 × 枚数(2026-12-01、26-14 N2B-11: ABR15 = A・B・C 各1 + ALC下地 6か所 = 9)
                var pl = si.plates[m], cur = items[pl.size + '|' + m], want = nPl * pl.n;
                Object.keys(secInfo).forEach(function (L2) { var s2 = secInfo[L2]; if (L2 === L1 || !s2.plates[m] || !flagsBySec[L2]) return; want += (flagsBySec[L2].matched.length + flagsBySec[L2].unmatched) * s2.plates[m].n; });
                if (/^[A-Z]/.test(m) && cur && cur.n < want) add(pl.size, m, want - cur.n, 'ALC下地');
              });
            });
          }
        });
      }
      // 断面図の形鋼の表記の右下か左下(横900以内・下150以内)に「L=255」があり、まだ拾っていない形鋼(2026-11-30、26-14 NM2B-03・04 の a断面(ALC下地)
      // 「[-150x75x6.5x10 ── L=255」): 長さ = L、本数 = その断面の場所の数(旗の数。ALC下地 で平面図に同じ下地が並ぶときはその数。N10 5本・N13 3本)
      var lqDone = {};   // この読み方で入れた形鋼(ほかの断面の同じ形鋼も足す。2026-12-09、桜島 3G-17A の A・B断面の L-75x75x6 各1)
      Object.keys(flagsBySec).forEach(function (L1) {
        var si = secInfo[L1]; if (!si) return;
        Array.from(new Set(si.shapes)).forEach(function (shp) {
          if (!lqDone[shp] && Object.keys(items).some(function (k) { return items[k].size === shp; })) return;
          var lb = T.filter(function (t) { return t.text === shp && ((sectionOf(t, titles) || sectionOf(shapeAnchor(t), titles)) || {}).letter === L1; })[0];
          // 表記が隣の断面の見出しに近くても、表記の引出線の先がこの断面なら(2026-12-11、桜島 4G-17 B断面の L-75x75x6 (L=100))
          if (!lb) lb = T.filter(function (t) { return t.text === shp && (sectionOf(shapeAnchor(t), titles) || {}).letter === L1 && lenLabelOf(T, t); })[0];
          if (!lb) return;
          // 「(L=100)」(読むときにかっこは外れて「L=100」)の書き方も(2026-12-11 ユーザー回答「L-75 は長さ100が2つ」、桜島 4G-17 A・B断面の L-75x75x6 (L=100))
          var lq = lenLabelOf(T, lb);   // 表記の右下か左下(NM2B-06 は左下の L=154)
          if (!lq) return;
          lq = { text: 'L=' + lenVal(lq) };
          var f = flagsBySec[L1], n = f.matched.length + f.unmatched, ap = si.title.sub === 'ALC下地' ? alcPlanOf(L1) : null;
          if (ap && ap.n > n) n = ap.n;
          // 備考: 断面の副題。無ければ表記のそば(900以内)の「外装ALC下地」(2026-12-09、桜島 3G-17A の A・B断面)
          var alcW = !si.title.sub && T.filter(function (u) { return /ALC下地$/.test(u.text) && dist(u, lb) < 900; })[0];
          if (n) { add(shp, parseFloat(lq.text.slice(2)), n, si.title.sub || (alcW ? alcW.text : '')); lqDone[shp] = 1; }
        });
      });
      // 小梁の溝形鋼と、断面図の山形鋼(2026-12-10 ユーザー回答「小梁は H は不要(切板名があれば必要)、C・[・L・FB は必要」「2L-65x65x6 は必要。断面図より長さを拾って」、桜島 3G-01)
      (function () {
        var secTot = sectionTotals();   // 断面ごとの場所の数(入れ子の断面は親の数)
        var secAt = function (o) {
          var s0 = sectionOf(o, titles); if (s0) return s0;
          var best = null, bs = Infinity, cx = textMidX(o);
          titles.forEach(function (s) { var dy = o.y - s.y, dx = Math.abs(cx - (s.x + s.sx) / 2); if (dy <= 0 || dy > 5000 || dx > 1900) return; var sc = dy + 2 * dx; if (sc < bs) { bs = sc; best = s; } });
          return best;
        };
        var has = function (shp) { return Object.keys(items).some(function (k) { return items[k].size === shp; }); };
        // 長さの同じ平行な線が、決まった間隔(offs)で並ぶ組 → [{len, n}]。横の線・縦の線とも見る
        var groups = function (lines, offs, geo) {
          var out = [], seen = {};
          [0, 1].forEach(function (ax) {
            var ls = lines.filter(function (l) { return ax ? Math.abs(l[0] - l[2]) < 0.5 : Math.abs(l[1] - l[3]) < 0.5; })
              .map(function (l) { return ax ? { p: l[0], a: Math.min(l[1], l[3]), b: Math.max(l[1], l[3]) } : { p: l[1], a: Math.min(l[0], l[2]), b: Math.max(l[0], l[2]) }; })
              .filter(function (g) { return g.b - g.a >= 100; });
            ls.forEach(function (g) {
              if (!offs.every(function (o) { return ls.some(function (h) { return Math.abs(h.p - g.p - o) < 0.6 && Math.abs(h.a - g.a) < 0.6 && Math.abs(h.b - g.b) < 0.6; }); })) return;
              var key = ax + ',' + g.p.toFixed(1) + ',' + g.a.toFixed(1); if (seen[key]) return; seen[key] = 1;
              out.push(geo ? { len: Math.round((g.b - g.a) * 10) / 10, ax: ax, p: g.p, a: g.a, b: g.b } : Math.round((g.b - g.a) * 10) / 10);
            });
          });
          return out;
        };
        // ① 小梁の溝形鋼「[-250x90x11x14.5」(そばに小梁の名前 Sb25C)。断面図に横から見た形(0・ウェブ厚かフランジ幅−ウェブ厚・フランジ幅 の3本)があれば
        //    その長さ × 断面の場所の数(C断面 514×1、D断面 764×2)。断面図が材を切った形だけ(W・X断面の [-150)なら、立面図の横から見た形の数(630×1)
        var chT = T.filter(function (t) { return /^\[-[0-9.]+x[0-9.]+x[0-9.]+x[0-9.]+$/.test(t.text) && T.some(function (u) { return /^C?Sb[0-9]+[A-Z]*$/.test(u.text) && dist(u, t) < 600; }); });
        var doneCh = {};
        chT.forEach(function (t) {
          if (doneCh[t.text] || has(t.text)) return;
          var m = /^\[-([0-9.]+)x([0-9.]+)x([0-9.]+)x([0-9.]+)$/.exec(t.text), B = parseFloat(m[2]), t1 = parseFloat(m[3]);
          var mine = chT.filter(function (u) { return u.text === t.text; });
          var bySec = {}, profOnly = [];
          mine.forEach(function (u) { var s = secAt(u); if (s && secTot[s.letter]) bySec[s.letter] = s; });
          var got = false;
          Object.keys(bySec).forEach(function (L1) {
            var s = bySec[L1];
            var ls = L.filter(function (l) { var sx = secAt({ x: (l[0] + l[2]) / 2, y: (l[1] + l[3]) / 2 }); return sx === s; });
            var g = groups(ls, [B - t1, B]).concat(groups(ls, [t1, B]));
            if (!g.length) { profOnly.push(s); return; }
            g.forEach(function (len) { add(t.text, len, secTot[L1], s.sub || ''); got = true; });
          });
          // 溝形鋼の表記が無く小梁の名前(Sb25C)だけの断面: 名前のそば(300以内)の、上から見た形(0・フランジ厚・成−フランジ厚・成 の4本)の長さ
          // 同じ長さは同じ材を別の断面で描いたものとして1回だけ。本数は描かれた断面の場所の数の多いほう(2026-12-10 ユーザー指摘「515 が漏れ。B断面左・ウ断面」→「514 が1、515 が1」、3G-01)
          if (got) {
            var Hh = parseFloat(m[1]), t2 = parseFloat(m[4]);
            var sbN = {}; T.forEach(function (u) { if (/^C?Sb[0-9]+[A-Z]*$/.test(u.text) && mine.some(function (w) { return dist(u, w) < 600; })) sbN[u.text] = 1; });
            var haveLen = {}; Object.keys(items).forEach(function (k) { if (items[k].size === t.text) haveLen[items[k].name] = 1; });
            var found = {};
            T.forEach(function (u) {
              if (!sbN[u.text]) return;
              var s = secAt(u); if (!s) return;
              var ls = L.filter(function (l) {   // 名前から線(線分)までの距離が400以内(2G-01 カ断面の 955 は名前から一番遠い線まで344)
                var dx = l[2] - l[0], dy = l[3] - l[1], q = dx * dx + dy * dy, k = q ? Math.max(0, Math.min(1, ((u.x - l[0]) * dx + (u.y - l[1]) * dy) / q)) : 0;
                return Math.hypot(l[0] + k * dx - u.x, l[1] + k * dy - u.y) < 400;
              });
              // 交わる線で切れた一部(2G-01 の 725 の材が 325 と 400 に分かれている)は除く: 同じ並びの線が端から続いていないこと
              var cont = function (g) { return L.some(function (l) {
                var c = g.ax ? [l[0], l[2], l[1], l[3]] : [l[1], l[3], l[0], l[2]];
                if (Math.abs(c[0] - g.p) > 0.5 || Math.abs(c[1] - g.p) > 0.5) return false;
                var q0 = Math.min(c[2], c[3]), q1 = Math.max(c[2], c[3]);
                return (Math.abs(q1 - g.a) < 0.6 && q0 < g.a - 1) || (Math.abs(q0 - g.b) < 0.6 && q1 > g.b + 1);
              }); };
              groups(ls, [t2, Hh - t2, Hh], true).filter(function (g) { return !cont(g); }).map(function (g) { return g.len; }).forEach(function (len) {
                if (haveLen[len]) return;
                var n0 = secTot[s.letter] || 1; if (!found[len] || found[len].n < n0) found[len] = { n: n0, sub: s.sub || '' };
              });
            });
            Object.keys(found).forEach(function (len) { add(t.text, parseFloat(len), found[len].n, found[len].sub); });
          }
          if (!got && profOnly.length) {
            // デッキ受けのレイヤの線(山形鋼 L-100x75x7 の 0・68・75 の3本)は溝形鋼にしない(2026-12-16、桜島 3B-06: C断面の Sb15C [-150x75x6.5x10 を
            // デッキ受けの L-100x75x7 3113.8 の線で拾っていた)
            var el = L.filter(function (l) { var c = { x: (l[0] + l[2]) / 2, y: (l[1] + l[3]) / 2 }; return inView(v, c) && !secAt(c) && !(l[4] > 0 && /デッキ受け/.test(P.layers[l[4] - 1] || '')); });
            // 両端にボルトの印(材を横切る短い線)がある材は、両側継手の単体の製品なので拾わない(2026-12-10 ユーザー回答、3G-01 の横の Sb15C 630)
            var bolted = function (g) {
              var span = g.b - g.a, lo = Math.min(g.p, g.p + B), hi = Math.max(g.p, g.p + B);
              var hit = function (from, to) { return L.some(function (l) {
                var c = g.ax ? [l[1], l[3], l[0], l[2]] : [l[0], l[2], l[1], l[3]];   // 材の向きの座標2つ・横切る向きの座標2つ
                if (Math.abs(c[0] - c[1]) > 0.5) return false;
                var q0 = Math.min(c[2], c[3]), q1 = Math.max(c[2], c[3]); if (q1 - q0 < 20 || q1 - q0 > 120) return false;
                return c[0] > from && c[0] < to && q0 < hi + 30 && q1 > lo - 30;
              }); };
              return hit(g.a, g.a + span * 0.3) && hit(g.b - span * 0.3, g.b);
            };
            var g2 = groups(el, [t1, B], true).concat(groups(el, [B - t1, B], true)).filter(function (g) { return !bolted(g); }).map(function (g) { return g.len; });
            // 備考: 立面図の表記のそばの「◯◯下地」(3G-01 の Sb15C は ALC下地)。無ければ断面の副題
            var nt = profOnly[0].sub || '';
            mine.forEach(function (u) { if (secAt(u)) return; var w = T.filter(function (x) { return /下地$/.test(x.text) && dist(x, u) < 400; }).sort(function (a, b2) { return dist(a, u) - dist(b2, u); })[0]; if (w) nt = w.text; });
            g2.forEach(function (len) { add(t.text, len, 1, nt); got = true; });
          }
          if (got) doneCh[t.text] = 1;
        });
        var doneL = {}, hitsL = [];
        // 長方形のそば(700以内)の、同じ断面の寸法の数字(小さい順に並べた文字)
        var numsNear = function (p, letter) {
          return T.filter(function (u) { return /^[0-9]+(\.[0-9]+)?$/.test(u.text) && dist(u, p) < 700 && (secAt(u) || {}).letter === letter; })
            .map(function (u) { return parseFloat(u.text); }).sort(function (a, b) { return a - b; }).join(',');
        };
        // ② 断面図の「2L-65x65x6」(引出線の先が 脚の幅 x 長さ の長方形): 長さ = 長方形の長い辺、本数 = 表記の枚数(2L = 2)× 断面の場所の数。サイズは L-65x65x6
        T.forEach(function (t) {
          var m = /^([0-9]+)L-([0-9.]+)x([0-9.]+)x([0-9.]+)$/.exec(t.text); if (!m) return;   // 「2L-」の書き方だけ(N2G-16 の L-150x90x9 は脚の線を長さと読むので除く)
          var s = secAt(t); if (!s || !secTot[s.letter] || lenLabelOf(T, t)) return;
          var shp = 'L-' + m[2] + 'x' + m[3] + 'x' + m[4]; if (has(shp) && !doneL[shp]) return;
          // 引出線: 表記の下の横線の端から出る斜めの線の、もう一方の端
          var lt0 = leaderTips(t), tp0 = lt0 && lt0.tips.filter(function (q) { return Math.abs(q.l[1] - q.l[3]) >= 10; }).pop(); if (!tp0) return;
          var tip = [tp0.x, tp0.y];
          var leg = parseFloat(m[2]), len = rectLenAt({ x: tip[0], y: tip[1] }, leg), rc = { x: tip[0], y: tip[1] };
          if (!len) return;
          add(shp, Math.round(len * 10) / 10, parseInt(m[1], 10) * secTot[s.letter], s.sub || ''); doneL[shp] = 1;
          hitsL.push({ shp: shp, k: parseInt(m[1], 10), leg: leg, len: len, letter: s.letter, rc: rc, nums: numsNear(rc, s.letter) });
        });
        // 表記の無い断面に、表記のある断面と同じ山形鋼の絵(脚の幅 x 長さ の長方形)と同じ寸法の数字があれば、同じ山形鋼とみなす
        // (2026-12-10 ユーザー指摘「L-65 は 8本」、桜島 3G-11: Q・K・N断面に「2L-65x65x6」、同じ絵の S断面(H断面の中)だけ表記が無い。2本 × 4か所 = 8)
        var doneSec = {};
        hitsL.forEach(function (h) {
          var done = doneSec[h.shp] = doneSec[h.shp] || {}; hitsL.forEach(function (g) { if (g.shp === h.shp) done[g.letter] = 1; });
          L.forEach(function (a) {
            var la = Math.hypot(a[2] - a[0], a[3] - a[1]); if (Math.abs(la - h.leg) > 1.5) return;
            L.forEach(function (b) {
              var lb = Math.hypot(b[2] - b[0], b[3] - b[1]); if (Math.abs(lb - h.len) > 0.5) return;
              var sh = [[a[0], a[1]], [a[2], a[3]]].some(function (e) { return [[b[0], b[1]], [b[2], b[3]]].some(function (f) { return Math.hypot(e[0] - f[0], e[1] - f[1]) < 1; }); });
              if (!sh || Math.abs((a[2] - a[0]) * (b[2] - b[0]) + (a[3] - a[1]) * (b[3] - b[1])) >= 0.05 * la * lb) return;
              var p = { x: a[0], y: a[1] }, s2 = secAt(p); if (!s2 || done[s2.letter] || !secTot[s2.letter]) return;
              if (hitsL.some(function (g) { return dist(g.rc, p) < g.len + g.leg; })) return;   // 表記の引出線の先の長方形そのもの(3G-03 は表記を隣の X断面と読むが、絵は S断面)
              if (T.some(function (u) { return /^[0-9]*L-/.test(u.text) && (secAt(u) || {}).letter === s2.letter; })) return;   // 山形鋼の表記がある断面は除く
              var nums = numsNear(p, s2.letter); if (!nums || nums !== h.nums) return;
              done[s2.letter] = 1;
              add(h.shp, Math.round(h.len * 10) / 10, h.k * secTot[s2.letter], s2.sub || '');
            });
          });
        });
      })();
      // 英字の断面(副題 袖壁取合)の山形鋼で、図の中に「袖壁取合 / L-150x150x12」と書いた寸法の列が 3つの数字(梁の端から・山形鋼・梁の端まで)のもの
      // (2026-11-30 ユーザー確認、26-14 NM2B-10: 370.5・300・699.5 の真ん中 300 = 長さ、本数 = 旗の数 1、備考 袖壁取合)
      Object.keys(flagsBySec).forEach(function (L1) {
        var si = secInfo[L1]; if (!si || !/^[A-Za-z]$/.test(L1) || si.title.sub !== '袖壁取合') return;
        var f = flagsBySec[L1], nF = f.matched.length + f.unmatched; if (!nF) return;
        Array.from(new Set(si.shapes)).forEach(function (shp) {
          if (!/^L-[0-9.]+x[0-9.]+x[0-9.]+$/.test(shp) || Object.keys(items).some(function (k) { return items[k].size === shp; })) return;
          T.filter(function (t) { return t.text === shp && inView(v, t) && T.some(function (w) { return w.text === '袖壁取合' && w.y - t.y > 0 && w.y - t.y < 200 && Math.abs(w.x - t.x) < 300; }); }).slice(0, 1).forEach(function (t) {
            var w = T.filter(function (u) { return u.text === '袖壁取合' && u.y - t.y > 0 && u.y - t.y < 200 && Math.abs(u.x - t.x) < 300; })[0];
            // 「袖壁取合」と同じ行(中央の縦の差が高さの0.5倍未満)で右(すき間が高さの33倍未満)の数字(2026-12-19 置き換え。前は記録の座標で 縦40・右3000。回帰で 0.1〜1倍・20〜60倍なら同じ答え)
            var ds = T.filter(function (u) { var g = gapLR(w, u); return /^[0-9]+(\.[0-9]+)?$/.test(u.text) && rowDy(u, w) < 0.5 * tbH(w) && g > -0.5 * tbH(w) && g < 33 * tbH(w) && inView(v, u); }).sort(function (a, b) { return textMidX(a) - textMidX(b); });
            if (ds.length === 3) add(shp, parseFloat(ds[1].text), nF, '袖壁取合');
          });
        });
      });
      // 立面図の「※A参照」と詳細図「※A DET」(2026-11-30 ユーザー確認、26-14 N2B-07 のファスナーリブ):
      // 詳細図 = 見出し「※A」(右に「DET」)の上 2200・左 1600・右 1800 以内の符号。サイズ = 符号の横(同じ高さ・800以内。右側の符号は表記から約700)の板の表記
      // 数 = その製品の図の「※A参照」の数 × 詳細図の中の符号の数、備考 ファスナーリブ。詳細図の符号はほかの読み方で拾ったものを消してから入れる
      // 詳細図の見出し「※A DET」「1 DET」: DET が記号の右の同じ行(文字の箱の中央の縦の差が高さの0.5倍未満、すき間が高さの4倍未満。回帰の198図面で 0.05〜1.2倍・2〜8倍なら同じ答え)。
      // (2026-12-19 実際の文字の位置に置き換え。前は記録の座標の縦の差20未満・右400以内)
      var isDetOf = function (u, t) { var g = gapLR(t, u); return rowDy(u, t) < 0.5 * tbH(t) && g > -0.5 * tbH(t) && g < 4 * tbH(t); };
      var detTtl = T.filter(function (t) { return /^※[A-Z]$/.test(t.text) && T.some(function (u) { return u.text === 'DET' && isDetOf(u, t); }); });
      // 見出しが「1 DET」で、左(800以内)に赤字「※A参照」が書いてある詳細図は ※A DET(2026-12-01 ユーザー回答「※A参照とあるので A の場合」、26-14 N2B-05 N10)
      var detAlias = [];
      T.forEach(function (t) {
        if (!/^[0-9]+$/.test(t.text) || !T.some(function (u) { return u.text === 'DET' && isDetOf(u, t); })) return;
        var r = T.filter(function (u) { return /^※[A-Z]参照$/.test(u.text) && Math.abs(u.y - t.y) < 100 && u.x < t.x && t.x - u.x < 800; })[0];
        // 「※A参照」が「1」の右上(高さの差250以内・横500以内)に書いてあるものも(2026-12-15 ユーザー指摘「ABGR7K(A詳細)の枚数漏れ」、26-14 N3B-04)
        if (!r) r = T.filter(function (u) { return /^※[A-Z]参照$/.test(u.text) && u.y - t.y > 0 && u.y - t.y < 250 && Math.abs(u.x - t.x) < 500; })[0];
        if (r && !detTtl.some(function (d) { return d.text === r.text.slice(0, 2); })) { detTtl.push({ x: t.x, y: t.y, text: r.text.slice(0, 2) }); detAlias.push(r); }
      });
      // 同じ見出し「※B DET」が2つあり、立面図に「※C参照」があるのに ※C DET が無いときは、下の方の見出しを ※C とみなす(2026-12-15、26-14 N3B-04:
      // ※B参照・※C参照 の詳細図が両方「※B DET」と書いてある。上から順に、見出しの無い参照の文字を若い順に当てる)
      (function () {
        var refL = [], seen = {};
        T.forEach(function (u) { var m = /^※([A-Z])参照$/.exec(u.text); if (m && refL.indexOf(m[1]) < 0) refL.push(m[1]); });
        var free = refL.filter(function (c) { return !detTtl.some(function (d) { return d.text === '※' + c; }); }).sort();
        detTtl.slice().sort(function (a, b) { return b.y - a.y || a.x - b.x; }).forEach(function (d) {
          if (!/^※[A-Z]$/.test(d.text)) return;
          if (seen[d.text] && free.length) { var i = detTtl.indexOf(d); detTtl[i] = { x: d.x, y: d.y, text: '※' + free.shift(), dup: d.text.slice(1) }; }
          else seen[d.text] = true;
        });
      })();
      // 見出しが「1 DET」(番号だけ)で、立面図にも同じ番号「1」だけを書いた詳細図(2026-12-01 ユーザー回答「どちらも 1 DET で枚数を拾う」、26-14 N2B-06 N11・N12):
      // 数 = その製品の図の「1」(見出しと同じレイヤ。すぐ下(250以内)に ※A参照 があるものは除く)の数 × 詳細図の中の符号の数。符号の無い 1 DET(N2B-03・07)は何もしない
      T.forEach(function (t) {
        if (!/^[0-9]+$/.test(t.text) || !T.some(function (u) { return u.text === 'DET' && isDetOf(u, t); })) return;
        if (detTtl.some(function (d) { return Math.abs(d.x - t.x) < 1 && Math.abs(d.y - t.y) < 1; })) return;
        detTtl.push({ x: t.x, y: t.y, text: t.text, digit: t.text, lay: t.lay });
      });
      var detRefs = T.filter(function (t) { return inView(v, t) && /^※[A-Z]参照$/.test(t.text) && detAlias.indexOf(t) < 0; });
      if (detTtl.length) {
        var inDetBox = function (dt, u) { return dt.right ? u.x > dt.x + 300 && u.x < dt.x + 3500 && u.y < dt.y + 400 && u.y > dt.y - 2000 : u.y > dt.y && u.y - dt.y < 2600 && u.x > dt.x - 1600 && u.x < dt.x + 1800; };
        // 符号のそば(800以内)の板の表記がどれも詳細図の範囲の外なら、詳細図の符号ではない(2026-12-15 ユーザー指摘「ファスナーリブ(ABG112K)が食い違う」、
        // 26-14 N3B-05: N9 の平面図の ABG112K(表記 PL-16x545 は梁の中)が ※B DET の範囲の右端に入り、N8 のファスナーリブになっていた)
        var detWin = function (dt, u) {
          return RE_MARK.test(u.text) && !RE_NOT_MARK.test(u.text) && !RE_PLATE.test(u.text) && inDetBox(dt, u) &&
            T.some(function (w) { return RE_PLATE.test(w.text) && dist(w, u) < 800 && inDetBox(dt, w); });
        };
        // 見出しが図の左上に書かれた詳細図(2026-12-15 ユーザー指摘「D DET に拾い漏れがある」、26-14 N3B-05「※D DET」: 図は見出しの右下。ABGR21K だけ拾っていた):
        // 見出しの上の符号が2つ未満で、右(300〜3500)・下2000〜上400 の符号の方が多ければ、そちらを詳細図の範囲にする
        //  (ほかの詳細図の範囲の符号は数えない。N2B-03 の「1 DET」は右の ※D DET の符号を取らない)
        detTtl.forEach(function (dt) {
          var others = detTtl.filter(function (d2) { return d2 !== dt; });
          var up = T.filter(function (u) { return detWin(dt, u) && !others.some(function (d2) { return detWin(d2, u) && dist(d2, u) < dist(dt, u); }); }).length;
          if (up >= 2) return;
          dt.right = true;
          var rc = T.filter(function (u) { return detWin(dt, u) && !others.some(function (d2) { return detWin(d2, u); }); }).length;
          if (rc <= up) dt.right = false;
        });
        // 2つの詳細図の範囲に入る符号は、近い方の見出しの詳細図のもの(2026-12-01、26-14 N2B-05: ABGR37K が ※A と ※B の両方の範囲に入っていた)
        var detIn = function (dt) { return T.filter(function (u) { return detWin(dt, u) && !detTtl.some(function (d2) { return d2 !== dt && detWin(d2, u) && dist(d2, u) < dist(dt, u); }); }); };
        var detNames = new Set();
        detTtl.forEach(function (dt) { detIn(dt).forEach(function (u) { detNames.add(u.text); }); });
        Object.keys(items).forEach(function (k) { if (detNames.has(items[k].name)) delete items[k]; });
        detTtl.forEach(function (dt) {
          var nRef = dt.digit ? T.filter(function (r) {
            return r.text === dt.digit && r.lay === dt.lay && inView(v, r) && !(Math.abs(r.x - dt.x) < 1 && Math.abs(r.y - dt.y) < 1) &&
              !T.some(function (u) { return u.text === 'DET' && Math.abs(u.y - r.y) < 20 && u.x > r.x && u.x - r.x < 400; }) &&
              !T.some(function (u) { return /^※[A-Z]参照$/.test(u.text) && r.y - u.y > 0 && r.y - u.y < 250 && Math.abs(u.x - r.x) < 300; });
          }).length : detRefs.filter(function (r) { return r.text === dt.text + '参照'; }).length;
          if (!nRef) return;
          detIn(dt).forEach(function (u) {
            // 同じ高さは 80 → 90(2026-12-15、26-14 N3B-05 ※D DET の右下の ABGR6K: 表記「PL-16 手前側」との高さの差がちょうど 80 で、どちらの探し方にも入らなかった)
            var sz = T.filter(function (w) { return RE_PLATE.test(w.text) && Math.abs(w.y - u.y) < 90 && Math.abs(w.x - u.x) < 800; }).sort(function (a, b) { return Math.abs(a.x - u.x) - Math.abs(b.x - u.x); })[0];
            // 同じ高さに板の表記が無い符号は、すぐ上(350以内・横500以内)の、横に符号の無い板の表記(2026-12-01、26-14 N2B-03・05 の ABGR6K: 「PL-16 手前側」の下に書いてある)
            if (!sz) sz = T.filter(function (w) {
              return RE_PLATE.test(w.text) && w.y - u.y > 80 && w.y - u.y < 350 && Math.abs(w.x - u.x) < 500 &&
                !detIn(dt).some(function (o) { return o !== u && Math.abs(o.y - w.y) < 80 && Math.abs(o.x - w.x) < 800; });
            }).sort(function (a, b) { return dist(a, u) - dist(b, u); })[0];
            // 上にも無ければ、すぐ下(350以内・横500以内)の、横にも上にも符号の無い板の表記(2026-12-15 ユーザー指摘「取込めていない切板」、26-14 N3B-03 の
            // ABGR4K・5K・7K・9K・13K: 「PL-16 手前側」の上に符号、「PL-16 奥側」の下に符号。N2B は片側だけに書いていた)
            if (!sz) sz = T.filter(function (w) {
              return RE_PLATE.test(w.text) && u.y - w.y > 80 && u.y - w.y < 350 && Math.abs(w.x - u.x) < 500 &&
                !detIn(dt).some(function (o) { return o !== u && Math.abs(o.x - w.x) < 800 && o.y - w.y > -350 && o.y - w.y < 80; });
            }).sort(function (a, b) { return dist(a, u) - dist(b, u); })[0];
            if (sz) add(plateSize(sz.text), u.text, nRef * plateCount(sz.text), 'ファスナーリブ');
            // 見出しを ※C とみなした詳細図の板は 備考「図面NG(B　DET重複)」(2026-12-15 ユーザー指示、26-14 N3B-04)
            if (sz && dt.dup) add(plateSize(sz.text), u.text, 0, '図面NG(' + dt.dup + '　DET重複)');
          });
        });
      }
      // 副題「デッキ受け」の断面の山形鋼が、平面図に上から見た形(同じ長さの縦線3本。間隔 = 板厚 と 辺の長さ。例 L-75x75x6 = 0・6・75 か 0・69・75)で
      // 描かれ、そば(横100以内)に同じ長さの数字があるもの(2026-11-30 ユーザー確認、26-14 N2B-07 a断面 L-75x75x6 + FB-6x100 <ABDK1>):
      // 1か所 = 山形鋼1本(切板名 = 長さ)、備考 デッキ受け。断面の中の符号付きの平鋼(FB-6x100 ABDK1)は か所の数。三方枠の図面・ほかの読み方で拾えた山形鋼は除く
      Object.keys(secInfo).forEach(function (k) {
        var si = secInfo[k];
        // 副題「敷居受・はね出しデッキ受」も(2026-12-01、26-14 N2B-16 の e・f断面 L-75x75x6 L=354 + FB-6x100 <ABDK3>: 平面図4か所)
        if (!/デッキ受/.test(si.title.sub || '') || Object.keys(secInfo).some(function (q) { return secInfo[q].title.sub === '三方枠'; })) return;
        si.shapes.forEach(function (shp) {
          var ma = /^L-([0-9.]+)x([0-9.]+)x([0-9.]+)$/.exec(shp); if (!ma || doneShape[shp]) return;
          var found = deckPlan(shp);
          if (!found.length) return;
          // ほかの読み方で同じ山形鋼を拾っていれば、長さがすべて平面図の長さと同じときだけ置き換える(2026-12-01、26-14 N2B-16: 表記のそばの「L=354」で1本だけ拾っていた。平面図は4か所)
          var prev = Object.keys(items).filter(function (q) { return items[q].size === shp; });
          if (prev.length) {
            if (!prev.every(function (q) { return found.some(function (f) { return Math.abs(f.len - items[q].name) < 0.15; }); })) return;
            prev.forEach(function (q) { delete items[q]; });
          }
          found.forEach(function (f) { add(shp, f.len, 1, 'デッキ受け'); });
          doneShape[shp] = 1;
          T.filter(function (t) { return /^FB-[0-9.]+x[0-9.]+$/.test(t.text) && (sectionOf(t, titles) || {}).letter === k; }).forEach(function (t) {
            var mk = T.filter(function (u) { return RE_MARK.test(u.text) && !RE_NOT_MARK.test(u.text) && t.y - u.y > 0 && t.y - u.y < 250 && Math.abs(u.x - t.x) < 400; })[0];
            if (mk) add(t.text, mk.text, found.length, 'デッキ受け');
            else if (!Object.keys(items).some(function (q) { return items[q].size === t.text; })) add(t.text, '', found.length, 'デッキ受け・マーク漏れ');   // 下がり止めなどで拾った平鋼は除く   // 符号の無い平鋼(2026-12-15 ユーザー回答「切板名空欄・デッキ受け・マーク漏れ」、26-14 N3B-03 N4 a断面 FB-6x100)
          });
        });
      });
      // 「L-125×75×7 拡大図」「デッキ受けFB-6×65 拡大図」(2026-12-01 ユーザー回答「L-125 は拾う。備考 デッキ受け」「左側拡大図 = L-125(324・384.5)、右側拡大図 = FB-6x65(430.7・425.5)」、26-14 N2B-05 N8・N9):
      // 拡大図の部材は平面図に実寸で描かれている。山形鋼 = 同じ長さの平行な3本の線(間 = 辺の長さ と 辺 − 板厚)、平鋼 = 幅の長方形(長辺 = 長さ)。
      // 長さは、山形鋼は拡大図(見出しの左3500・右3500・上2600)に書いた数字、平鋼は図面のどこかに書いた数字と同じもの。1か所1本、備考 デッキ受け
      var gotZ = {}, gotFB = [];
      T.forEach(function (tt) {
        var mL = /^(L-([0-9.]+)[x×]([0-9.]+)[x×]([0-9.]+))\s*拡大図$/.exec(tt.text), mF = /^デッキ受け(FB-([0-9.]+)[x×]([0-9.]+))\s*拡大図$/.exec(tt.text);
        if (!mL && !mF) return;
        var segs = L.map(function (l) { return { l: l, n: Math.hypot(l[2] - l[0], l[3] - l[1]), mx: (l[0] + l[2]) / 2, my: (l[1] + l[3]) / 2 }; })
          .filter(function (o) { return o.n > 100 && inView(v, { x: o.mx, y: o.my }) && !sectionOf({ x: o.mx, y: o.my, text: '' }, titles); });
        var par = function (a, b) { var c = Math.abs(((a.l[2] - a.l[0]) * (b.l[3] - b.l[1]) - (a.l[3] - a.l[1]) * (b.l[2] - b.l[0])) / (a.n * b.n)); return c < 0.01; };
        var gap = function (a, b) { return Math.abs(((b.mx - a.l[0]) * (a.l[3] - a.l[1]) - (b.my - a.l[1]) * (a.l[2] - a.l[0])) / a.n); };
        var near = function (a, b) { return Math.hypot(a.mx - b.mx, a.my - b.my) < 150; };
        if (mL) {
          var shp = mL[1].replace(/×/g, 'x'), leg = parseFloat(mL[3]), tk = parseFloat(mL[4]);
          var nums = T.filter(function (u) { return /^[0-9]+(\.[0-9]+)?$/.test(u.text) && parseFloat(u.text) > leg && Math.abs(u.x - tt.x) < 3500 && u.y - tt.y > -200 && u.y - tt.y < 2600; }).map(function (u) { return parseFloat(u.text); });
          nums.forEach(function (n) {
            if (gotZ[shp + '@' + n]) return; gotZ[shp + '@' + n] = 1;
            var ls = segs.filter(function (o) { return Math.abs(o.n - n) < 0.3; }), used = new Set(), c = 0;
            ls.forEach(function (a) {
              if (used.has(a)) return;
              var b1 = ls.find(function (b) { return b !== a && !used.has(b) && par(a, b) && near(a, b) && Math.abs(gap(a, b) - leg) < 1; });
              var b2 = b1 && ls.find(function (b) { return b !== a && b !== b1 && !used.has(b) && par(a, b) && near(a, b) && Math.abs(gap(a, b) - (leg - tk)) < 1; });
              if (b1 && b2) { used.add(a); used.add(b1); used.add(b2); c++; }
            });
            if (c) add(shp, n, c, 'デッキ受け');
          });
        } else {
          var fb = mF[1].replace(/×/g, 'x'), w = parseFloat(mF[3]);
          // 引出線の先(見出しのそば(1000以内)から出る長さ1000以上の線の、もう一方の端)の近く(800以内)の長方形だけ
          // 見出しのそばは 1000 → 2000(2026-12-15 ユーザー指摘「取込めていない切板」、26-14 N3B-03 N3: 引出線は拡大図の端から出て見出しから約1170〜1950。349.9・385.2・423.5 が漏れていた)。
          // 2000 → 2500(2026-12-15 ユーザー指摘「デッキ受け(拡大図左側が拾い漏れ)」、26-14 N3B-05 N8: 左の拡大図(545・448・446.6)の引出線は見出しから約2090)。
          // 板の長さと同じ数字(545 = PL-16x545)も拾う(同日ユーザー指摘「上断面の PL-12 の3方にデッキ受け FB-6x65。拡大図で寸法が入っている」: 拡大図の上の辺 545)。
          // 同じ長方形を2つの拡大図で二重に数えない
          var ends = [];
          L.forEach(function (l) {
            if (Math.hypot(l[2] - l[0], l[3] - l[1]) < 1000) return;
            [[0, 2], [2, 0]].forEach(function (ix) { if (Math.hypot(l[ix[0]] - tt.x, l[ix[0] + 1] - tt.y) < 2500) ends.push({ x: l[ix[1]], y: l[ix[1] + 1] }); });
          });
          var plateLens = {};
          T.forEach(function (u) { var q = /^G?PL-[0-9.]+x([0-9.]+)/.exec(u.text); if (q) plateLens[parseFloat(q[1])] = 1; });
          var numSet = {}; T.forEach(function (u) { if (/^[0-9]+\.?[0-9]*$/.test(u.text)) numSet[parseFloat(u.text)] = 1; });
          var done = [];
          segs.forEach(function (a) {
            var n = Math.round(a.n * 10) / 10;
            if (!numSet[n] || (!ends.some(function (e) { return Math.hypot(e.x - a.mx, e.y - a.my) < 800; }))) return;
            var b = segs.find(function (o) { return o !== a && Math.abs(o.n - a.n) < 0.3 && par(a, o) && Math.abs(gap(a, o) - w) < 1 && Math.hypot(a.mx - o.mx, a.my - o.my) < w + 5; });
            if (!b || done.some(function (d) { return Math.hypot(d.x - (a.mx + b.mx) / 2, d.y - (a.my + b.my) / 2) < 5; })) return;
            if (gotFB.some(function (d) { return Math.hypot(d.x - (a.mx + b.mx) / 2, d.y - (a.my + b.my) / 2) < 5; })) return;
            done.push({ x: (a.mx + b.mx) / 2, y: (a.my + b.my) / 2 }); gotFB.push(done[done.length - 1]);
            add(fb, n, 1, 'デッキ受け');
          });
        }
      });
      // 断面図の「捨てPL / PL-12x100x100 梁芯取付」(符号なし。2026-12-01 ユーザー回答「4枚・備考 捨てPL・FB対応」、26-14 N2B-13 N3 の d断面(間仕切り下地)):
      // 数 = 同じ断面の形鋼(C-100)の本数(無ければ旗の数)、切板名なし、備考 捨てPL(そば(右800以内)に赤字「FB対応」があれば 捨てPL・FB対応)
      Object.keys(secInfo).forEach(function (k) {
        var si = secInfo[k], fl = flagsBySec[k]; if (!fl || !(fl.matched.length + fl.unmatched)) return;
        T.forEach(function (t) {
          if (!/^PL-[0-9.]+x[0-9.]+x[0-9.]+$/.test(t.text)) return;
          var sp0 = T.find(function (u) { return u.text === '捨てPL' && u.y - t.y > 100 && u.y - t.y < 300 && Math.abs(u.x - t.x) < 400; });
          // 「捨てPL」が引出線の上の左に離れて書かれ、表記はその引出線の右の端(2026-12-15、26-14 N3B-16 a・f断面: 左上 約680)。断面は「捨てPL」の位置で決める
          // (f断面の表記は右の g断面の見出しにも近い)
          var sp1 = !sp0 && T.find(function (u) {
            if (u.text !== '捨てPL' || u.y - t.y <= 100 || u.y - t.y >= 300 || t.x - u.x <= 0 || t.x - u.x >= 900) return false;
            return L.some(function (l) { return Math.abs(l[1] - l[3]) < 0.5 && l[1] < u.y && l[1] >= t.y - 20 && Math.min(l[0], l[2]) <= u.x + 50 && Math.max(l[0], l[2]) >= t.x - 50; });
          });
          if (!sp0 && !sp1) return;
          // 表記の下に符号があるもの(N2B-16・N2B-21 の「PL-12×50×100 (下フランジ上端取付) / ABR21」)は、符号の付いた板として別に拾っている
          if (sp1 && T.some(function (u) { return RE_MARK.test(u.text) && !RE_NOT_MARK.test(u.text) && !RE_PLATE.test(u.text) && t.y - u.y > 100 && t.y - u.y < 350 && u.x - t.x > -600 && u.x - t.x < 200; })) return;
          if ((sectionOf(sp1 || t, titles) || {}).letter !== k) return;
          if (T.some(function (u) { return RE_MARK.test(u.text) && !RE_NOT_MARK.test(u.text) && !RE_PLATE.test(u.text) && dist(u, t) < 420; })) return;
          if (items[t.text + '|']) return;
          var n = 0;
          si.shapes.forEach(function (sh) { Object.keys(items).forEach(function (q) { if (items[q].size === sh) n += items[q].n; }); });
          // 間仕切用捨てPL の断面(2026-12-15 ユーザー指摘「a,f断面の捨てPLが漏れてる それぞれ4枚」、26-14 N3B-16): 形鋼が無いとき、数は立面図の
          //  ① 板の印(幅 = 表記の幅 ±5 の縦2本と、その中の斜めの線2本以上の箱。N1: 間仕切り下地の線の 1625・2325・3065・3765 の4か所。4165・4565 は C-100 の印で箱なし)の数
          //  ② 無ければ、断面の副題(間仕切用捨てPL)の書き込みから伸びる寸法の線に立つ縦線の数(N2: 1625・2325・3065・3765 の4本)
          //  ③ どちらも無ければ旗の数(今まで)
          if (!n && /捨てPL/.test(si.title.sub || '')) {
            var pw5 = parseFloat(/^PL-[0-9.]+x([0-9.]+)x/.exec(t.text)[1]);
            var bv = L.filter(function (l) { var h0 = Math.abs(l[1] - l[3]); return Math.abs(l[0] - l[2]) < 0.5 && h0 > 80 && h0 < 200 && inView(v, { x: l[0], y: (l[1] + l[3]) / 2 }) && !sectionOf({ x: l[0], y: (l[1] + l[3]) / 2, text: '' }, titles); });
            var nBox = 0;
            bv.forEach(function (a) {
              var y0 = Math.min(a[1], a[3]), y1 = Math.max(a[1], a[3]);
              var b2 = bv.find(function (q) { return q !== a && Math.abs(q[0] - a[0] - pw5) < 5 && Math.abs(Math.min(q[1], q[3]) - y0) < 1 && Math.abs(Math.max(q[1], q[3]) - y1) < 1; });
              if (!b2) return;
              var nd = L.filter(function (l) { return Math.abs(l[0] - l[2]) > 10 && Math.abs(l[1] - l[3]) > 10 && Math.min(l[0], l[2]) >= a[0] - 1 && Math.max(l[0], l[2]) <= b2[0] + 1 && Math.min(l[1], l[3]) >= y0 - 1 && Math.max(l[1], l[3]) <= y1 + 1; }).length;
              if (nd >= 3) nBox++;
            });
            if (nBox) n = nBox;
            else {
              var lab5 = T.find(function (u) { return u.text === si.title.sub && inView(v, u) && !sectionOf(u, titles); });
              var hl5 = lab5 && L.filter(function (l) { return Math.abs(l[1] - l[3]) < 0.5 && lab5.y - l[1] >= -5 && lab5.y - l[1] <= 120 && Math.max(l[0], l[2]) > lab5.x; })
                .sort(function (p, q) { return (lab5.y - p[1]) - (lab5.y - q[1]); })[0];
              if (hl5) {
                var hy5 = hl5[1], hx0 = Math.min(hl5[0], hl5[2]), hx1 = Math.max(hl5[0], hl5[2]), grown5 = true;
                while (grown5) { grown5 = false; L.forEach(function (l) { if (Math.abs(l[1] - hy5) > 0.5 || Math.abs(l[3] - hy5) > 0.5) return; var p0 = Math.min(l[0], l[2]), p1 = Math.max(l[0], l[2]); if (p1 < hx0 - 1 || p0 > hx1 + 1 || (p0 >= hx0 && p1 <= hx1)) return; hx0 = Math.min(hx0, p0); hx1 = Math.max(hx1, p1); grown5 = true; }); }
                var xs5 = {};
                L.forEach(function (l) {
                  if (Math.abs(l[0] - l[2]) > 0.5 || l[0] <= hx0 + 1 || l[0] >= hx1 - 1 || Math.max(l[1], l[3]) < hy5 - 1 || Math.min(l[1], l[3]) > hy5 + 1 || Math.abs(l[1] - l[3]) < 100) return;
                  // 縦線のもう一方の端に累加寸法の数字(1625 など)があるものだけ(梁の端・柱の線は除く)
                  var ey = Math.abs(l[1] - hy5) < 1 ? l[3] : l[1];
                  if (!T.some(function (u) { return /^[0-9.]+$/.test(u.text) && Math.abs(u.x - l[0]) < 5 && Math.abs(u.y - ey) < 60; })) return;
                  xs5[Math.round(l[0])] = 1;
                });
                if (Object.keys(xs5).length) n = Object.keys(xs5).length;
              }
            }
          }
          if (!n) n = fl.matched.length + fl.unmatched;
          var fbt = T.some(function (u) { return u.text === 'FB対応' && u.x > t.x && u.x - t.x < 800 && Math.abs(u.y - t.y) < 300; });
          add(t.text, '', n, fbt ? '捨てPL・FB対応' : '捨てPL');
        });
      });
      // ブレースの「綴りPL-9×φ65」(AB38)は拾わない(2026-12-01 ユーザー指示「2H75 は加工時は取付けないので拾わない。その綴りPL-9も拾わない」、26-14 N2B-19〜24。
      // 同じ日の午前は拾っていた)
      // ただしブレースそのものが製品の図(製品のサイズが 2L-。26-14 N2B-36 の 2V11)は拾う(2026-12-01 ユーザー指示「綴りPL必要」):
      // 表記1つ = 1枚、サイズ PL-12xφ65、切板名 = そばの赤字の符号(左右1200以内・上400以内。N2B-36 は A-V11)。符号が無ければ マーク漏れ
      if (v.products.some(function (p) { return /^2L-/.test(p.main || p.size || ''); })) T.forEach(function (t) {
        var mt = /^綴り(PL-[0-9.]+)[x×](φ[0-9.]+)$/.exec(t.text); if (!mt || !inView(v, t)) return;
        var mk = T.filter(function (u) { return RE_MARK.test(u.text) && !RE_NOT_MARK.test(u.text) && !RE_PLATE.test(u.text) && u.y - t.y > -50 && u.y - t.y < 400 && Math.abs(u.x - t.x) < 1200; })   // 1100 → 1200(2026-12-15 ユーザー指摘「備考間違い」、26-14 N3B-36 N2: A-V11 が表記の書き始めから1132でマーク漏れにしていた)
          .sort(function (a, b) { return dist(a, t) - dist(b, t); })[0];
        // 枚数 = 立面図の、短い辺が板厚(12)・長い辺 40〜200 の長方形(綴りPL を横から見た形)の数(2026-12-01 ユーザー指示「PL-12 を探して立面図より判断」。
        // N2B-36 は各製品 12x70 が1つ)。見つからなければ表記1つ = 1枚
        var tk = parseFloat(mt[1].replace(/^PL-/, '')), ln = function (l) { return Math.hypot(l[2] - l[0], l[3] - l[1]); };
        var at = function (q, x, y) { return (Math.abs(q[0] - x) < 0.5 && Math.abs(q[1] - y) < 0.5) || (Math.abs(q[2] - x) < 0.5 && Math.abs(q[3] - y) < 0.5); };
        var nr = 0;
        L.forEach(function (a) {
          if (Math.abs(ln(a) - tk) > 0.3 || !inView(v, { x: (a[0] + a[2]) / 2, y: (a[1] + a[3]) / 2 }) || sectionOf({ x: (a[0] + a[2]) / 2, y: (a[1] + a[3]) / 2 }, titles)) return;
          var sides = L.filter(function (l) { var d = ln(l); return d > 40 && d < 200 && (at(l, a[0], a[1]) || at(l, a[2], a[3])); });
          if (sides.length >= 2 && Math.abs(ln(sides[0]) - ln(sides[1])) < 0.5) nr++;
        });
        add(mt[1] + 'x' + mt[2], mk ? mk.text : '', Math.round(nr / 2) || 1, (mk ? [] : ['マーク漏れ']).concat(nr ? [] : ['要確認(枚数)']).join('・'));
      });
      // 「き タイプ / 3階外装ファスナー先端要領図」の枠の中の符号付きの板(2026-12-15 ユーザー回答、26-14 N3B-03「2PL-9 / ABGR67」: 断面 A〜E に「き」が1つずつ → N3 6・N4 4):
      // 数 = 断面の図の中の同じ仮名1文字(枠の見出しの仮名を除く)の、断面の場所の数の合計 × 表記の枚数。符号の無い表記(PL-12・PL-16)は断面の符号の板なので拾わない
      (function () {
        var gen = P.layers.indexOf('GEN') + 1;
        // 「き タイプ」の仮名: タイプと同じ行(箱の縦の中央の差 0.8H 未満)で、左にすき間 −0.5H〜3H(2026-12-19。前は記録の座標で y の差150未満・x の差 0〜400)
        var kanaOfType = function (k, h) { var g = gapLR(k, h), H = tbH(h); return rowDy(k, h) < 0.8 * H && g > -0.5 * H && g < 3 * H; };
        var hdrs = T.filter(function (h) { return h.text === 'タイプ' && T.some(function (k) { return /^[ぁ-んァ-ン]$/.test(k.text) && kanaOfType(k, h); }); });
        hdrs.forEach(function (h) {
          var kana = T.filter(function (k) { return /^[ぁ-んァ-ン]$/.test(k.text) && kanaOfType(k, h); })[0].text;
          var below = hdrs.filter(function (o) { return o !== h && o.y < h.y && Math.abs(o.x - h.x) < 500; }).map(function (o) { return o.y; });
          var yLow = Math.max.apply(null, [h.y - 5500].concat(below));
          var n = 0;
          T.forEach(function (k) { if (k.text !== kana || Math.abs(k.y - h.y) < 150) return; var sc = sectionOf(k, titles); if (sc && secCount[sc.letter]) n += secCount[sc.letter]; });
          if (!n) return;
          T.forEach(function (m) {
            if (m.lay !== gen || !RE_MARK.test(m.text) || RE_NOT_MARK.test(m.text) || RE_PLATE.test(m.text)) return;
            if (m.x < h.x - 700 || m.x > h.x + 2500 || m.y >= h.y || m.y <= yLow) return;
            var pt = T.filter(function (u) { return RE_PLATE.test(u.text) && dist(u, m) < 400; }).sort(function (a, b) { return dist(a, m) - dist(b, m); })[0];
            if (!pt) return;
            // ほかの読み方で同じ符号を拾っていたら、この枠の数に置き換える(2026-12-15 ユーザー指摘「ABGR67=4」、26-14 N3B-04 N7: 枠が N7 の図の範囲に入り 2 で拾われていた)
            Object.keys(items).forEach(function (q) { if (items[q].name === m.text) delete items[q]; });
            add(plateSize(pt.text), m.text, n * plateCount(pt.text), '');
          });
        });
      })();
      // 山括弧の符号「<AB30>」のすぐ横(高さの差250以内・左右800以内)に別の赤字の符号(AB34)があるもの(2026-12-01 ユーザー回答「<AB30> が重複しているもの。そのまま抽出して備考欄に 切板マーク？？」、
      // 26-14 N2B-15・19・20・21 のブレースのガセット GPL-9)
      (function () {
        var gen = P.layers.indexOf('GEN') + 1;
        T.forEach(function (t) {
          var ma = /^<([A-Z][A-Z0-9]*)>$/.exec(t.text); if (!ma) return;
          // 立面図の外の断面図に書かれたもの(2026-12-15 ユーザー指摘「A断面マーク重複が読み取れていない ABR13 が未抽出」、26-14 N3B-02:
          // A断面の「PL-9 <ABR1>」の下に赤字 ABR13)は、その断面の場所の数(この製品の旗の数)だけ横の赤字の符号を数える。旗の無い製品では数えない
          var secT = inView(v, t) ? null : sectionOf(t, titles), nSec = secT ? (secCount[secT.letter] || 0) : 1;
          if (!nSec || (!secT && !inView(v, t))) return;
          var other = T.some(function (u) { return u.lay === gen && u.text !== ma[1] && RE_MARK.test(u.text) && !RE_PLATE.test(u.text) && Math.abs(u.y - t.y) < 250 && Math.abs(t.x - u.x) > 0 && Math.abs(t.x - u.x) < 800; });
          if (!other) return;
          var szA = '';
          Object.keys(items).forEach(function (k) { if (items[k].name === ma[1]) { szA = items[k].size; if (items[k].notes.indexOf('図面NG(符号重複)') < 0) items[k].notes.push('図面NG(符号重複)'); } });
          // 横の赤字の符号(AB34)も同じサイズで1枚(2026-12-01 ユーザー指摘「AB34 漏れ」、N2B-15・19〜24)
          var o2 = T.filter(function (u) { return u.lay === gen && u.text !== ma[1] && RE_MARK.test(u.text) && !RE_PLATE.test(u.text) && Math.abs(u.y - t.y) < 250 && Math.abs(t.x - u.x) > 0 && Math.abs(t.x - u.x) < 800; })
            .sort(function (a, b) { return dist(a, t) - dist(b, t); })[0];
          if (szA && !Object.keys(items).some(function (k) { return items[k].name === o2.text; })) add(szA, o2.text, nSec, '');
        });
      })();
      // 敷居受材(2026-12-01 ユーザー回答「EBS150 敷居受材 [-150 は拾ってください。溶接取付部材です」、26-14 N2B-16):
      // 断面図の「EBS150 / [-150×75×6.5×10 / 敷居受材」の部材名(EBS150)を平面図で探し、そば(上下400以内)の同じ長さの平行な3本の線(間 = ウェブの厚さ と フランジの幅)
      // = 1本(切板名 = 線の長さ 1600)、備考 敷居受材。ほかの読み方で拾った同じ溝形鋼(断面図の寸法 100 など)は消す
      (function () {
        var doneM = {};
        T.forEach(function (lb) {
          var mc = /^\[-([0-9.]+)[x×]([0-9.]+)[x×]([0-9.]+)[x×]([0-9.]+)$/.exec(lb.text); if (!mc || !sectionOf(lb, titles)) return;
          if (!T.some(function (u) { return u.text === '敷居受材' && Math.abs(u.y - lb.y) < 300 && Math.abs(u.x - lb.x) < 900; })) return;
          var nm = T.filter(function (u) { return /^[A-Z]+[0-9]+$/.test(u.text) && u.y - lb.y > 0 && u.y - lb.y < 700 && Math.abs(u.x - lb.x) < 900; }).sort(function (a, b) { return dist(a, lb) - dist(b, lb); })[0];
          if (!nm || doneM[nm.text]) return; doneM[nm.text] = 1;
          var shp = lb.text.replace(/×/g, 'x'), tw = parseFloat(mc[3]), fw = parseFloat(mc[2]);
          var cnt = 0, len = 0;
          T.forEach(function (u) {
            if (u.text !== nm.text || !inView(v, u) || sectionOf(u, titles)) return;
            var hs = hlines.filter(function (h) { return Math.abs(h.y - u.y) < 400 && h.x0 < u.x + 300 && h.x1 > u.x && h.x1 - h.x0 > 300; });
            var tri = hs.filter(function (a) {
              var same = function (d) { return hs.some(function (b) { return b !== a && Math.abs(b.x0 - a.x0) < 1 && Math.abs(b.x1 - a.x1) < 1 && Math.abs(Math.abs(b.y - a.y) - d) < 1; }); };
              return same(fw) && (same(tw) || same(fw - tw));
            });
            if (tri.length) { cnt++; len = Math.round((tri[0].x1 - tri[0].x0) * 10) / 10; }
          });
          if (!cnt) return;
          Object.keys(items).forEach(function (q) { if (items[q].size === shp) delete items[q]; });
          add(shp, len, cnt, '敷居受材');
        });
      })();
      // 「捨てPL-12 拡大図 / 下フランジ上端取付」の図の中の符号の無い板の表記(2026-12-01 ユーザー回答「PL-12・1製品2枚・備考 捨てPL」、26-14 N2B-35):
      // 表記1つ = 1枚、切板名なし、備考 捨てPL。図は引出線の先の製品のもの(符号の付いた拡大図 N2B-05 は上の読み方)
      (views.figTgt || []).forEach(function (f) {
        if (f.v !== v) return;
        var ps = T.filter(function (u) { return RE_PLATE.test(u.text) && u.x > f.bx.x0 && u.x < f.bx.x1 && u.y > f.bx.y0 && u.y < f.bx.y1 &&
          !T.some(function (w) { return RE_MARK.test(w.text) && !RE_NOT_MARK.test(w.text) && !RE_PLATE.test(w.text) && dist(w, u) < 420; }); });
        // 板の形(2026-12-01 ユーザー指摘「捨てPL のマーク漏れ(形状は2種類)」): 図の中の ×印の箱(上から見た板)を表記と組にし、
        // 箱の辺を図の寸法の数字(縮尺 S=1/15 の図なので線の長さ ÷ 倍率)で読んで PL-厚x120x116.2。読めなければ今までどおり厚さだけ
        var nums = T.filter(function (w) { return /^[0-9]+(\.[0-9]+)?$/.test(w.text) && inFig(f, w); }).map(function (w) { return parseFloat(w.text); });
        var bxs = views.xBoxes.filter(function (b) { return inFig(f, b); });
        // 倍率 = すべての箱の2辺が図の数字で読める値(N2B-35 は 2)。N3 の 63.5 と 30 のような偶然の組を避ける
        var hit = function (x) { return nums.filter(function (q) { return Math.abs(x - q) < 0.15; })[0]; };
        var kOf = function (bs) {
          var ks = []; bs.forEach(function (b) { nums.forEach(function (q) { ks.push(b.h / q, b.w / q); }); });
          return ks.filter(function (k) { return k >= 0.5 && k <= 4 && bs.every(function (b) { return hit(b.h / k) !== undefined && hit(b.w / k) !== undefined; }); })
            .sort(function (a, b) { return Math.abs(a - Math.round(a)) - Math.abs(b - Math.round(b)); })[0];
        };
        var dimOf = function (b, k) { return k ? [hit(b.h / k), hit(b.w / k)] : null; };
        // 表記ごとに一番近い箱(図の右の製品の平面図の箱は遠い)。2つの表記が同じ箱になるときは読まない
        var near = ps.map(function (u) { return bxs.slice().sort(function (a, b) { return dist(a, u) - dist(b, u); })[0]; });
        var uniq = near.every(function (b, i) { return b && near.indexOf(b) === i; }), kF = uniq && near.length ? kOf(near) : 0;
        ps.forEach(function (u, i) {
          var d = uniq && plateCount(u.text) === 1 ? dimOf(near[i], kF) : null;
          var sz = plateSize(u.text);
          if (d && /^PL-[0-9.]+$/.test(sz)) sz += 'x' + d[0] + 'x' + d[1];
          add(sz, '', plateCount(u.text), d ? '捨てPL・マーク漏れ' : '捨てPL');
        });
      });
      // 見出し(SEC)の無い「ササラ受け」の断面図の板(2026-12-10 ユーザー回答「ササラ受け OGFR1 = 8枚」、桜島 3G-15 の 3Gc38-CY8CX1):
      // 断面図の下の「ササラ受け」の上(1200以内)の符号と板の表記(PL-12 / OGFR1 が両側に1つずつ)。場所の数 = 平面図の寸法線「── ササラ受け」に端を付ける縦線の数(4か所)
      // 数 = 場所の数 × 断面図の同じ符号の数(4 × 2 = 8)、備考 ササラ受け
      T.forEach(function (t) {
        if (!/^ササラ受け?$/.test(t.text) || isLeft(t)) return;
        var mk = T.filter(function (w) { return RE_MARK.test(w.text) && !RE_NOT_MARK.test(w.text) && !RE_PLATE.test(w.text) && w.y - t.y > 0 && w.y - t.y < 1200 && Math.abs(w.x - t.x) < 800 && !sectionOf(w, titles); });
        if (!mk.length) return;
        var xs = {};
        T.forEach(function (pt) {
          if (pt === t || pt.text !== t.text) return;
          var row = hlines.filter(function (h) { return Math.abs(h.y - pt.y) < 0.5; });
          // 文字の左から来る寸法線。文字の下まで伸びる線も(2026-12-11、桜島 4G-15: 線が文字の右 158 まで)
          var under = row.filter(function (h) { return h.x0 < pt.x - 10 && h.x1 > pt.x - 10 && h.x1 < textRightX(pt) + 3 * tbH(pt); })[0];   // 線の右端は文字の右端 +3H まで(2026-12-19 実際の文字の箱に)
          if (!row.some(function (h) { return Math.abs(h.x1 - pt.x) < 10; }) && !under) return;
          var r0 = under ? under.x0 : pt.x, grown = true;
          while (grown) { grown = false; row.forEach(function (h) { if (h.x1 >= r0 - 1 && h.x0 < r0 - 0.5) { r0 = h.x0; grown = true; } }); }
          var n0 = Object.keys(xs).length;
          if (!under) vlines.forEach(function (l) { if (Math.abs(l.y1 - pt.y) < 0.5 && l.y1 - l.y0 > 300 && l.x > r0 + 1 && l.x < pt.x && inView(v, { x: l.x, y: l.y0 })) xs[Math.round(l.x)] = 1; });
          // 取付位置を寸法線の下の斜線入りの箱(縦線2本・長さ80〜200・間20〜80、間に斜めの線)で描く図面(2026-12-11 ユーザー回答「ササラ受け OGFR5 = 8枚」、桜島 4G-15: 箱4つ。
          // 寸法線が文字の下まで伸びる書き方では、寸法線に付く縦線は寸法の区切りなので数えない)
          // 箱が寸法線の下の別の寸法線(取付位置の寸法)の下に描かれる図面(2026-12-14 ユーザー指摘「ササラが取り込めていない(OGFR5×8枚)」、桜島 5G-15: 箱は文字の約460下)は、
          // 150以内に箱が無いときだけ700まで探し、箱の左右どちらかの辺が「ササラ受け」の寸法線から下りる縦線(箱の上端より下まで伸びる)と同じ位置のものに限る
          [[150, false], [700, true]].forEach(function (lim) {
            if (Object.keys(xs).length !== n0) return;
            var vs = vlines.filter(function (l) { var ln = l.y1 - l.y0; return ln >= 80 && ln <= 200 && pt.y - l.y1 > 0 && pt.y - l.y1 < lim[0] && l.x > r0 - 1 && l.x < pt.x && inView(v, { x: l.x, y: l.y0 }); });
            var ext = function (x, y0) { return vlines.some(function (l) { return Math.abs(l.x - x) < 0.5 && Math.abs(l.y1 - pt.y) < 0.5 && l.y0 <= y0 + 0.5; }); };
            vs.forEach(function (a) {
              var b = vs.filter(function (q) { return q.x - a.x >= 20 && q.x - a.x <= 80 && Math.abs(q.y0 - a.y0) < 0.5 && Math.abs(q.y1 - a.y1) < 0.5; })[0]; if (!b) return;
              if (lim[1] && !ext(a.x, a.y0) && !ext(b.x, a.y0)) return;
              var diag = L.some(function (l) { return Math.abs(l[0] - l[2]) > 5 && Math.abs(l[1] - l[3]) > 5 && Math.min(l[0], l[2]) >= a.x - 0.5 && Math.max(l[0], l[2]) <= b.x + 0.5 && Math.min(l[1], l[3]) >= a.y0 - 0.5 && Math.max(l[1], l[3]) <= a.y1 + 0.5; });
              if (diag) xs['box' + Math.round(a.x)] = 1;
            });
          });
        });
        var np = Object.keys(xs).length; if (!np) return;
        var cnt = {}; mk.forEach(function (w) { cnt[w.text] = (cnt[w.text] || 0) + 1; });
        Object.keys(cnt).forEach(function (m) {
          if (Object.keys(items).some(function (k) { return items[k].name === m; })) return;
          var w0 = mk.filter(function (w) { return w.text === m; })[0];
          var pz = T.filter(function (u) { return RE_PLATE.test(u.text) && dist(u, w0) < 300; }).sort(function (a, b) { return dist(a, w0) - dist(b, w0); })[0]; if (!pz) return;
          add(plateSize(pz.text), m, np * cnt[m], 'ササラ受け');
        });
      });
      // デッキ受けの板の長さの寸法の下に符号だけが縦に並ぶもの(2026-12-11 ユーザー回答「OGDK44・OGDK45(デッキ受け PL-9)1枚ずつ。5337 の長さを2分割している板」、桜島 4G-17):
      // 寸法の数字のすぐ下(250以内・横150以内)の、どこにも拾っていない符号。寸法の上下150以内にデッキ受けのレイヤの横線があり、その線の端(300以内)に
      // 同じレイヤの「PL-9」の表記があれば、符号1つ = 1枚、サイズ = その表記、備考 デッキ受け
      (function () {
        var dkLay = P.layers.reduce(function (a, nm, i) { if (/デッキ受け/.test(nm)) a.push(i + 1); return a; }, []);
        if (!dkLay.length) return;
        T.forEach(function (d) {
          if (!/^[0-9]+(\.[0-9]+)?$/.test(d.text) || !inView(v, d) || sectionOf(d, titles)) return;
          var mk = T.filter(function (w) { return RE_MARK.test(w.text) && !RE_NOT_MARK.test(w.text) && !RE_PLATE.test(w.text) && !secInfo[w.text] && d.y - w.y > 0 && d.y - w.y < 250 && Math.abs(w.x - d.x) < 150 && inView(v, w); });
          if (!mk.length) return;
          var ln = L.filter(function (l) { return dkLay.indexOf(l[4]) >= 0 && Math.abs(l[1] - l[3]) < 0.5 && Math.abs(l[1] - d.y) < 150 && Math.min(l[0], l[2]) < d.x && Math.max(l[0], l[2]) > d.x; });
          var pz = null;
          ln.some(function (l) {
            // 同じ高さで続く線をつないだ端
            var row = L.filter(function (q) { return dkLay.indexOf(q[4]) >= 0 && Math.abs(q[1] - q[3]) < 0.5 && Math.abs(q[1] - l[1]) < 0.5; });
            var a0 = Math.min(l[0], l[2]), a1 = Math.max(l[0], l[2]), grown = true;
            while (grown) { grown = false; row.forEach(function (q) { var q0 = Math.min(q[0], q[2]), q1 = Math.max(q[0], q[2]); if (q0 <= a1 + 1 && q1 >= a0 - 1 && (q0 < a0 - 0.5 || q1 > a1 + 0.5)) { a0 = Math.min(a0, q0); a1 = Math.max(a1, q1); grown = true; } }); }
            pz = T.filter(function (u) { return dkLay.indexOf(u.lay) >= 0 && /^PL-[0-9.]+$/.test(u.text) && Math.abs(u.y - l[1]) < 150 && Math.min(Math.abs(u.x - a0), Math.abs(u.x - a1)) < 300; })[0] || null;
            return !!pz;
          });
          if (!pz) return;
          mk.forEach(function (w) {
            if (Object.keys(items).some(function (k) { return items[k].name === w.text; })) return;
            add(pz.text, w.text, 1, 'デッキ受け');
          });
        });
      })();
      // LGS下地の断面の溝形鋼で、どこにも拾えていないもの(2026-12-11 ユーザー回答「Q・R断面の [-75x40x5x7(LGS下地)は、F断面の一番下に LGS下地 の寸法がある
      // (長さは100で読み取れる)」、桜島 4G-17): 寸法の数字の左右(数字 ÷ 2 の位置)に LGS下地 のレイヤの縦線が1本ずつあり、その上端が数字の上600以内のもの(製品が1つの図面で、別の断面図の中。数字の2500以内に LGS下地 のレイヤの「LGS下地」の書き込み)。
      // 長さ = 数字、本数 = その寸法の数(同じ溝形鋼の断面が2つ以上あっても1行)
      (function () {
        var lgs = P.layers.indexOf('LGS下地') + 1; if (!lgs || views.length !== 1) return;
        var done = {};
        Object.keys(secInfo).forEach(function (L1) {
          var si = secInfo[L1]; if (si.title.sub !== 'LGS下地') return;
          si.shapes.forEach(function (shape) {
            if (shape.charAt(0) !== '[' || done[shape]) return;
            if (Object.keys(items).some(function (k) { return items[k].size === shape; })) return;
            done[shape] = 1;
            var lv = vlines.filter(function (l) { return l.lay === lgs; });
            var hit = {};
            T.forEach(function (d) {
              var sd = sectionOf(d, titles); if (!/^[0-9]+$/.test(d.text) || !sd || sd.letter === L1 || !T.some(function (k) { return k.text === 'LGS下地' && P.layers[k.lay - 1] === 'LGS下地' && dist(k, d) < 2500 && !(secInfo[sd.letter] && secInfo[sd.letter].title.sub === 'LGS下地'); })) return;
              var n = parseFloat(d.text); if (n < 50 || n > 300) return;
              var has = function (x) { return lv.some(function (l) { return Math.abs(l.x - x) < 1 && l.y1 > d.y && l.y1 - d.y < 600; }); };
              if (has(d.x - n / 2) && has(d.x + n / 2)) hit[n + '@' + Math.round(d.x)] = n;
            });
            var ks = Object.keys(hit); if (!ks.length) return;
            var by = {}; ks.forEach(function (k) { by[hit[k]] = (by[hit[k]] || 0) + 1; });
            Object.keys(by).forEach(function (n) { add(shape, parseFloat(n), by[n], 'LGS下地'); });
          });
        });
      })();
      // BT の表記を指す線の先に、符号だけが2つ縦に並ぶもの(2026-12-11 ユーザー回答「OGALR49・OGALR50 は BT-150x100x9x9 を作る2枚の板(どちらも PL-9)」、桜島 4G-18 E断面):
      // BT のウエブとフランジの厚さが同じとき、BT の表記の1500以内の、どこにも拾っていない符号2つ(横50以内・縦200以内)= PL-厚さ 1枚ずつ × 断面の場所の数
      (function () {
        var tot = sectionTotals();
        T.forEach(function (bt) {
          var m = /^BT-[0-9.]+x[0-9.]+x([0-9.]+)x([0-9.]+)$/.exec(bt.text); if (!m || m[1] !== m[2]) return;
          var sb = sectionOf(bt, titles); if (!sb || !tot[sb.letter]) return;
          var mk = T.filter(function (u) { return RE_MARK.test(u.text) && !RE_NOT_MARK.test(u.text) && !RE_PLATE.test(u.text) && /^GEN$/.test(P.layers[u.lay - 1] || '') && dist(u, bt) < 1500 &&
            !Object.keys(items).some(function (k) { return items[k].name === u.text; }); });
          if (mk.length !== 2 || Math.abs(mk[0].x - mk[1].x) > 50 || Math.abs(mk[0].y - mk[1].y) > 200) return;
          mk.forEach(function (u) { add('PL-' + m[1], u.text, tot[sb.letter], secInfo[sb.letter] ? secInfo[sb.letter].title.sub || '' : ''); });
        });
      })();
      // 断面図(平面)の溝形鋼の表記の引出線の先が、上から見た溝形鋼の形(同じ長さの横線4本。間 = フランジ厚・成 − フランジ厚・成)の角に当たるもの
      // (2026-12-11 ユーザー回答「S断面(F断面)の [-150x75x6.5x10 156 が1本」、桜島 4G-17: F断面の「[-150x75x6.5x10」の線の先の箱が 156): 長さ = 線の長さ、
      // 本数 = 断面の場所の数、備考 = 表記のレイヤが「…下地」ならその名前(無ければ断面の副題)。同じ形鋼・同じ長さを拾っていないときだけ
      (function () {
        var tot = sectionTotals();
        T.forEach(function (t) {
          var m = /^\[-([0-9.]+)x([0-9.]+)x([0-9.]+)x([0-9.]+)$/.exec(t.text); if (!m) return;
          var sc = sectionOf(t, titles); if (!sc || !tot[sc.letter]) return;
          var H = parseFloat(m[1]), tf = parseFloat(m[4]);
          var lt1 = leaderTips(t); if (!lt1) return;   // 線が文字の左へ伸びる書き方も(F断面)
          var tips = lt1.tips.filter(function (q) { return Math.abs(q.l[0] - q.l[2]) >= 0.5; });
          if (tips.length !== 1) return;
          var tp = tips[0], len = 0;
          [1, -1].forEach(function (dir) {
            if (len) return;
            var at = function (dy) { return hlines.filter(function (h) { return Math.abs(h.y - (tp.y - dir * dy)) < 0.6 && (Math.abs(h.x0 - tp.x) < 1 || Math.abs(h.x1 - tp.x) < 1); }); };
            at(0).forEach(function (h0) {
              var n = h0.x1 - h0.x0;
              var ok = [tf, H - tf, H].every(function (dy) { return at(dy).some(function (h) { return Math.abs(h.x1 - h.x0 - n) < 0.6; }); });
              if (ok && !len) len = Math.round(n * 10) / 10;
            });
          });
          if (!len || items[t.text + '|' + len]) return;
          var ln = P.layers[t.lay - 1] || '';
          add(t.text, len, tot[sc.letter], /下地$/.test(ln) ? ln : (secInfo[sc.letter] ? secInfo[sc.letter].title.sub || '' : ''));
        });
      })();
      // 斜めの小梁の取合いの [150(2026-12-22 ユーザー回答「-3 に [-150 272.5 を1本」、桜島 3B-31 の 3CSb582-3: 「角度付」の [150 は断面図が横から見た形で、
      // 上から見た溝形鋼の形が無い): この図に「[150」の書き込みがあり、[-150 をまだ拾っていなければ、平面図の同じ向きに回した寸法の「15 / 272.5 / 15.1」
      // (両側がフランジ厚さ程度〈10〜20〉で、真ん中が100〜1000)の真ん中 = 長さ、1本。サイズ = 図面の「[-150x…」の表記、備考 = 副題が「…ALC下地」の断面の副題
      (function () {
        if (!T.some(function (t) { return /^\[150$/.test(t.text) && inView(v, t); })) return;
        if (Object.keys(items).some(function (k) { return items[k].size.indexOf('[-150x') === 0; })) return;
        var shp = T.filter(function (t) { return /^\[-150x[0-9.x]+$/.test(t.text); })[0]; if (!shp) return;
        var num = T.filter(function (t) { return /^[0-9]+(\.[0-9]+)?$/.test(t.text) && t.tb && Math.abs(Math.sin(t.tb.rot)) > 0.5 && inView(v, t) && !sectionOf(t, titles); });
        var hit = null;
        num.forEach(function (m) {
          var X = parseFloat(m.text); if (hit || X < 100 || X > 1000) return;
          var ca = Math.cos(m.tb.rot), sa = Math.sin(m.tb.rot);
          var side = num.filter(function (o) { var w = parseFloat(o.text); return o !== m && w >= 10 && w <= 20 && Math.abs(o.tb.rot - m.tb.rot) < 0.02 && dist(o, m) < 350; })
            .map(function (o) { return (o.x - m.x) * ca + (o.y - m.y) * sa; });
          if (side.some(function (d) { return d > 30; }) && side.some(function (d) { return d < -30; })) hit = X;
        });
        if (!hit) return;
        var subs = Object.keys(secInfo).map(function (L1) { return secInfo[L1].title.sub || ''; }), sub = subs.indexOf('ALC下地') >= 0 ? 'ALC下地' : subs.filter(function (x) { return /ALC下地/.test(x); })[0] || 'ALC下地';
        var ln0 = P.layers[shp.lay - 1] || '';   // 表記のレイヤが「…下地」ならその名前(ほかの製品の断面図の [-150 270 と同じ ALC下地)
        add(shp.text, hit, 1, /下地$/.test(ln0) ? ln0 : sub);
      })();
      // 断面図の中で、表記の組にならなかった符号と板の表記を、近いもの同士で組にする(2026-12-11 ユーザー回答「OGALR37 は、さや管の左にある PL-9」
      // 「OGR184 は、OGR185 の反対側のリブ PL-12」、桜島 4G-17 F断面: 符号が表記から離れて書かれている)。
      // どの読み方でも拾っていない符号と、どの符号とも組になっていない「PL-n」の表記が同じ断面に1つずつ以上あるとき、近い順に900以内で組にする。
      // 数 = 断面の場所の数(旗の数)、備考 = 断面の副題
      (function () {
        var tot = sectionTotals();
        var usedName = function (m) { return Object.keys(items).some(function (k) { return items[k].name === m; }); };
        var usedSize = function (u) { return labels.some(function (lb) { return Math.abs(lb.sx - u.x) < 1 && Math.abs(lb.sy - u.y) < 1; }); };
        Object.keys(secInfo).forEach(function (L1) {
          if (!tot[L1]) return;
          var inSec = function (u) { var s0 = sectionOf(u, titles); return s0 && s0.letter === L1; };
          var mk = T.filter(function (u) { return RE_MARK.test(u.text) && !RE_NOT_MARK.test(u.text) && !RE_PLATE.test(u.text) && /^GEN$/.test(P.layers[u.lay - 1] || '') && inSec(u) && !usedName(u.text); });
          var sz = T.filter(function (u) { return /^PL-[0-9.]+$/.test(u.text) && inSec(u) && !usedSize(u); });
          if (!mk.length || !sz.length) return;
          var pairs = [];
          mk.forEach(function (m) { sz.forEach(function (z) { var d = dist(m, z); if (d < 900) pairs.push({ m: m, z: z, d: d }); }); });
          pairs.sort(function (a, b) { return a.d - b.d; });
          var um = new Set(), uz = new Set();
          pairs.forEach(function (q) {
            if (um.has(q.m) || uz.has(q.z) || usedName(q.m.text)) return;
            um.add(q.m); uz.add(q.z);
            add(q.z.text, q.m.text, tot[L1], secInfo[L1].title.sub || '');
          });
        });
      })();
      // 「捨てPL上FLG天端付 / PL-9x150」の書き込みと、その左の平面図のサイズの無い符号(2026-12-10 ユーザー回答「OGFR3 が2枚・OGFR4 が1枚(平面図)」、桜島 3G-15):
      // 書き込みの左4000以内・上下800以内の、板の表記の付かない符号を、平面図の数だけ数える。サイズは書き込みの表記、備考は書き込みの言葉
      T.forEach(function (t) {
        if (!/^捨てPL.+付$/.test(t.text)) return;
        var st = T.filter(function (u) { return /^PL-[0-9.]+(x[0-9.]+){1,2}$/.test(u.text) && t.y - u.y > 0 && t.y - u.y < 200 && Math.abs(u.x - t.x) < 300; })[0]; if (!st) return;
        var cnt = {};
        T.forEach(function (u) {
          if (!RE_MARK.test(u.text) || RE_NOT_MARK.test(u.text) || RE_PLATE.test(u.text) || !inView(v, u) || Math.abs(u.y - t.y) > 800 || t.x - u.x <= 0 || t.x - u.x > 4000) return;
          if (T.some(function (w) { return (RE_PLATE.test(w.text) || /^G?PL-/.test(w.text)) && dist(w, u) < 250; })) return;
          if (Object.keys(items).some(function (k) { return items[k].name === u.text; })) return;
          cnt[u.text] = (cnt[u.text] || 0) + 1;
        });
        Object.keys(cnt).forEach(function (m) { add(st.text, m, cnt[m], t.text); });
      });
      // 「AB74Mを切断流用願います。」と、そば(1500以内)の「109.5切」は、その符号の板の備考(2026-12-01 ユーザー回答「備考に入れます」、26-14 N2B-27)
      T.forEach(function (t) {
        var mr = /^([A-Z][A-Z0-9]*)を切断流用願います。?$/.exec(t.text); if (!mr) return;
        var cut = T.filter(function (u) { return /^[0-9.]+切$/.test(u.text) && dist(u, t) < 1500; })[0];
        Object.keys(items).forEach(function (k) {
          if (items[k].name !== mr[1]) return;
          if (items[k].notes.indexOf(t.text) < 0) items[k].notes.push(t.text);
          if (cut && items[k].notes.indexOf(cut.text) < 0) items[k].notes.push(cut.text);
        });
      });
      // 形鋼の表記のすぐ右下(下50〜250・右300〜900)の赤字の符号は、その形鋼の切板名(2026-12-01 ユーザー回答「ABR23 はこの C の符号」、26-14 N2B-25 a断面
      // 「C-100×50×20×3.2 / 梁下端取付 / ABR23」)。長さは備考に「L=124」で残す(重さは注文書の符号の重さ)
      (function () {
        var gen = P.layers.indexOf('GEN') + 1;
        T.forEach(function (t) {
          if (!(RE_SHAPE.test(t.text) || RE_CHAN.test(t.text)) || !sectionOf(t, titles)) return;
          var mk = T.filter(function (u) { return u.lay === gen && RE_MARK.test(u.text) && !RE_NOT_MARK.test(u.text) && !RE_PLATE.test(u.text) && t.y - u.y > 50 && t.y - u.y < 250 && u.x - t.x > 300 && u.x - t.x < 900; })[0];
          if (!mk || labels.some(function (lb) { return lb.mark === mk.text; })) return;
          Object.keys(items).forEach(function (k) {
            var it = items[k]; if (it.size !== t.text || typeof it.name !== 'number') return;
            delete items[k];
            add(it.size, mk.text, it.n, undefined);
            var nw = items[it.size + '|' + mk.text]; it.notes.forEach(function (n) { nw.notes.push(n); }); nw.notes.push('L=' + it.name);
          });
        });
      })();
      // 敷居受材(EBS150)の取付の断面(断面図に「EBS150面」。c・d断面の GPL-6 <ABE10A>)の板は、立面図の EBS150 の継手(EP100 の書き込み)の場所の数
      // (2026-12-01 ユーザー回答「d断面も立面図から解析して2か所の2枚」、26-14 N2B-16: N2 は旗 d が1つでも継手は 1995・3595 の2か所)
      // 継手ごとに別の断面があるとき(2026-12-15 ユーザー指摘「b,d断面は1か所しかないのにそれぞれ3枚」、26-14 N3B-16 N1: 左の継手が b断面・右の継手が d断面〈どちらも EBS150面〉):
      // それぞれの継手を一番近い旗の断面に分け、その断面の継手の数にする。継手は300以内を1か所に(N3B-16 は同じ継手の上下に EP100 が書かれる)
      var ebsSecs = Object.keys(secInfo).filter(function (k) {
        var fl = flagsBySec[k]; if (!fl || !(fl.matched.length + fl.unmatched)) return false;
        return T.some(function (u) { return /^[A-Z]+[0-9]+面$/.test(u.text) && (sectionOf(u, titles) || {}).letter === k; });
      });
      var ebsJ = [];
      T.forEach(function (u) { if (/^E?S?P[0-9]+$/.test(u.text) && inView(v, u) && !sectionOf(u, titles) && !ebsJ.some(function (x) { return Math.abs(x - u.x) < 300; })) ebsJ.push(u.x); });
      var ebsFx = function (k) { return T.filter(function (f) { return f.text === k && inView(v, f) && !sectionOf(f, titles); }).map(function (f) { var fx = flagLineX(f); return fx === null ? f.x : fx; }); };
      Object.keys(secInfo).forEach(function (k) {
        var si = secInfo[k], fl = flagsBySec[k]; if (!fl || !(fl.matched.length + fl.unmatched)) return;
        if (ebsSecs.indexOf(k) < 0) return;
        var xs = {};
        T.forEach(function (u) { if (/^E?S?P[0-9]+$/.test(u.text) && inView(v, u) && !sectionOf(u, titles)) if (!Object.keys(xs).some(function (x) { return Math.abs(x - u.x) < 150; })) xs[u.x] = 1; });   // 同じ継手の書き込みは150以内を1つに(300の升目で数えると、図面の原点しだいで数が変わった。2026-12-24)
        var nj = Object.keys(xs).length;
        if (ebsSecs.length >= 2) {
          nj = ebsJ.filter(function (jx) {
            var best = null, bd = Infinity;
            ebsSecs.forEach(function (q) { ebsFx(q).forEach(function (fx) { var d0 = Math.abs(fx - jx); if (d0 < bd) { bd = d0; best = q; } }); });
            return best === k;
          }).length;
        }
        if (nj < 2) return;
        Object.keys(si.plates).forEach(function (m) {
          if (!/^[A-Z]/.test(m)) return;
          var pl = si.plates[m], it = items[pl.size + '|' + m];
          if (it && it.n < nj * pl.n) it.n = nj * pl.n;
        });
      });
      // 形鋼の表記の右(800以内・高さの差300以内)に「FB対応」があれば、長さの欄を「FB対応」にする(2026-12-01 ユーザー指示、26-14 N2B-13 の C-100×50×20×3.2(199))
      T.forEach(function (t) {
        var tx = t.text.replace(/×/g, 'x'); if (!(RE_SHAPE.test(tx) || RE_CHAN.test(tx)) || !(inView(v, t) || sectionOf(t, titles))) return;
        if (!T.some(function (u) { return u.text === 'FB対応' && u.x > t.x && u.x - t.x < 800 && Math.abs(u.y - t.y) < 300; })) return;
        var sz = t.text.replace(/×/g, 'x');
        Object.keys(items).forEach(function (k) {
          var it = items[k]; if (it.size !== sz || typeof it.name !== 'number') return;
          delete items[k]; add(it.size, 'FB対応', it.n, undefined); it.notes.forEach(function (n) { items[it.size + '|FB対応'].notes.push(n); });
        });
      });
      // 「捨てPL-12x120x300芯」(末尾に「芯」。2026-11-30 ユーザー確認、26-14 N2B-07): そば(1500以内)に詳細図「下フランジ上端取付」(ウェブの両側に板)があれば
      // 表記1つ = 2枚、無ければ1枚。サイズ = 「芯」と「捨て」を外した板、切板名なし、備考 捨てPL
      T.forEach(function (t) {
        var ms = /^捨て(G?PL-[0-9.]+x[0-9.]+[x×][0-9.]+)芯$/.exec(t.text);   // 全角の「×」も(2026-12-15 ユーザー指摘「ABR4 が拾い漏れ」、26-14 N3B-05 N9・N10「捨てPL-12x120×300芯」)
        if (ms) ms[1] = ms[1].replace(/×/g, 'x');
        // 長さの無い「捨てPL-12x120芯」(2026-12-15 ユーザー回答、26-14 N3B-03 N3「若番のみ＝左側。左側に200幅のものが ABR32 で2枚、それ以外幅300の4枚が ABR4」):
        // 図の中の ×印の箱(一辺 = 120)を長さごとに分け、サイズ = PL-12x120x長さ。表記の左下の符号の下に「若番のみ:ABR32」があれば、一番左の箱の長さの組はその符号
        var m0 = !ms && /^捨て(G?PL-[0-9.]+x([0-9.]+))芯$/.exec(t.text);
        if (m0 && inView(v, t)) {
          var mk0 = T.filter(function (u) { return RE_MARK.test(u.text) && !RE_NOT_MARK.test(u.text) && !RE_PLATE.test(u.text) && t.y - u.y > 100 && t.y - u.y < 300 && t.x - u.x >= 0 && t.x - u.x < 700; })[0];
          var wk = mk0 && T.filter(function (u) { return /^若番のみ[:：]/.test(u.text) && mk0.y - u.y > 50 && mk0.y - u.y < 300 && Math.abs(u.x - mk0.x) < 300; })[0];
          var pw0 = parseFloat(m0[2]), grp = {};
          views.xBoxes.forEach(function (b) {
            if (!inView(v, b)) return;
            var ln = Math.abs(b.h - pw0) < 2 ? b.w : Math.abs(b.w - pw0) < 2 ? b.h : 0; if (!ln) return;
            var k = Math.round(ln * 10) / 10; grp[k] = grp[k] || { n: 0, x: Infinity }; grp[k].n++; grp[k].x = Math.min(grp[k].x, b.x);
          });
          var ks = Object.keys(grp).filter(function (k) { return Math.abs(k - pw0) > 2; }).sort(function (a, b) { return grp[a].x - grp[b].x; });
          ks.forEach(function (k, i) {
            var nm = i === 0 && wk && ks.length > 1 ? wk.text.replace(/^若番のみ[:：]\s*/, '') : (mk0 ? mk0.text : '');
            add(m0[1] + 'x' + k, nm, grp[k].n, nm ? '捨てPL' : '捨てPL・マーク漏れ');
          });
          return;
        }
        if (!ms || !inView(v, t)) return;
        // 表記の左下(下100〜300・左700以内)に符号があれば切板名(2026-12-01、26-14 N2B-03 の ABR4。N2B-07・05・06 は符号なし)
        var mk4 = T.filter(function (u) { return RE_MARK.test(u.text) && !RE_NOT_MARK.test(u.text) && !RE_PLATE.test(u.text) && t.y - u.y > 100 && t.y - u.y < 300 && t.x - u.x >= 0 && t.x - u.x < 700; })[0];
        // 枚数 = 図の中の ×印の箱(上から見た板。幅x長さ = 表記の 120x300)の数(2026-12-01 ユーザー指摘「ABR4 は1か所に付き両側に2枚。2か所なら4枚」、N2B-03 N3 = 2か所x両側 = 4、
        // N4 = 片側2か所 = 2)。箱が無ければ 詳細図「下フランジ上端取付」があれば2枚・無ければ1枚。符号が無ければ 捨てPL・マーク漏れ(2026-12-01 ユーザー指示、N2B-04〜07)
        var dm4 = /x([0-9.]+)x([0-9.]+)$/.exec(ms[1]), pw = parseFloat(dm4[1]), pl = parseFloat(dm4[2]);
        var nb = views.xBoxes.filter(function (b) { return inView(v, b) && ((Math.abs(b.w - pw) < 2 && Math.abs(b.h - pl) < 2) || (Math.abs(b.w - pl) < 2 && Math.abs(b.h - pw) < 2)); }).length;
        add(ms[1], mk4 ? mk4.text : '', nb || (T.some(function (u) { return u.text === '下フランジ上端取付' && dist(u, t) < 1500; }) ? 2 : 1), mk4 ? '捨てPL' : '捨てPL・マーク漏れ');
      });
      // 製品の行に「メッキ」と書いた製品(2026-11-30 ユーザー指示「全てメッキ」、26-14 NM2B-09): その図の金物はすべて備考に めっき
      // 「めっき範囲」の書き込みがある図面(一部だけめっき。N2G-19)は今のまま
      // 「EV 保留」(2026-12-01 ユーザー指示、26-16 EB3-3B-08・10・11): 文字を横切る平行な横線2本(取り消しの二重線)があれば解除 = 今までどおり。
      // 線が無い(保留のまま)「EV 保留」がこの図にあれば、備考 EV の行に「要確認(EV保留)」
      var evHold = T.some(function (t) {
        if (!/^EV\s*保留$/.test(t.text)) return false;
        // 製品の表のすぐ下に書かれるので、表が一番近い図のもの
        var dv = function (w) { return Math.hypot(t.x - Math.max(w.x, Math.min(w.xr || w.x, t.x)), t.y - w.labelY); };
        if (views.slice().sort(function (a, b) { return dv(a) - dv(b); })[0] !== v) return false;
        var st = L.filter(function (l) { return Math.abs(l[1] - l[3]) < 1 && l[1] - t.y > -250 && l[1] - t.y < 50 && Math.min(l[0], l[2]) < t.x + 50 && Math.max(l[0], l[2]) > t.x + 300; });
        return !st.some(function (a) { return st.some(function (b) { return b !== a && Math.abs(Math.abs(a[1] - b[1]) - 50) < 15; }); });
      });
      // 名前だけの断面図「…ピース」(「SEC」の見出しが無く、図の下に名前だけ。名前・表記・図が同じ「…ピース」のレイヤ)の山形鋼
      // (2026-12-10 ユーザー指摘「Con圧送管ピース断面の2本が漏れている」、桜島 3G-04: 「L-100x100x7」と寸法 400 → L-100x100x7 400 2本・備考 Con圧送管ピース):
      //  長さ = 図の中の数字のうち、同じレイヤの線の長さと同じもの。本数 = 図の外(この製品の図の中)の同じレイヤの縦・横の線で、長さが同じもの(立面図の2本)。
      //  吊りピース・ネット受けのピースは除く(拾わない決まり)
      T.forEach(function (lb) {
        var chM = /^\[-([0-9.]+)x([0-9.]+)x[0-9.]+x[0-9.]+$/.exec(lb.text);
        if (!/^L-[0-9.]+x[0-9.]+x[0-9.]+$/.test(lb.text) && !chM || lb.lay <= 0) return;
        var lname = P.layers[lb.lay - 1] || ''; if (!/ピース/.test(lname) || /吊|ネット/.test(lname)) return;
        if (Object.keys(items).some(function (k) { return items[k].size === lb.text; })) return;
        var ttl = T.filter(function (u) { return u.lay === lb.lay && /ピース$/.test(u.text) && u.y < lb.y && lb.y - u.y < 3000 && Math.abs(u.x - lb.x) < 1500; }).sort(function (a, b) { return (lb.y - a.y) - (lb.y - b.y); })[0];
        if (!ttl) return;
        var box = { x0: ttl.x - 1500, x1: ttl.x + 1500, y0: ttl.y - 100, y1: lb.y + 300 };
        var inBox = function (x, y) { return x > box.x0 && x < box.x1 && y > box.y0 && y < box.y1; };
        var mine = L.filter(function (l) { return l[4] === lb.lay && (Math.abs(l[0] - l[2]) < 0.5 || Math.abs(l[1] - l[3]) < 0.5); });
        var len = 0;
        T.forEach(function (u) {
          if (!/^[0-9]+(\.[0-9]+)?$/.test(u.text) || !inBox(u.x, u.y)) return;
          var n = parseFloat(u.text);
          if (n > len && mine.some(function (l) { return inBox(l[0], l[1]) && Math.abs(Math.hypot(l[2] - l[0], l[3] - l[1]) - n) <= 1; })) len = n;
        });
        // 溝形鋼で寸法の数字が無い図(2026-12-11 ユーザー回答「設備ピース断面2か所」、桜島 4G-15: [-100x50x5x7.5 の横から見た図 400、数字なし):
        //  長さ = 図の中の、間が H(100)の同じ長さの横線2本の長さ。本数 = 図の外(この製品の図の中)の端から見た溝形鋼(長さ B の横線2本・間 H)の数
        var A = chM ? parseFloat(chM[1]) : 0, B = chM ? parseFloat(chM[2]) : 0;
        var hm = mine.filter(function (l) { return Math.abs(l[1] - l[3]) < 0.5; }).map(function (l) { return { y: l[1], x0: Math.min(l[0], l[2]), x1: Math.max(l[0], l[2]) }; });
        var pairOf = function (a) { return hm.some(function (b) { return Math.abs(b.y - a.y - A) <= 1 && Math.abs(b.x0 - a.x0) < 0.5 && Math.abs(b.x1 - a.x1) < 0.5; }); };
        if (!len && chM) hm.forEach(function (a) { if (inBox(a.x0, a.y) && inBox(a.x1, a.y) && a.x1 - a.x0 > len && pairOf(a)) len = Math.round((a.x1 - a.x0) * 10) / 10; });
        if (!len) return;
        var outL = mine.filter(function (l) { var mx = (l[0] + l[2]) / 2, my = (l[1] + l[3]) / 2; return !inBox(mx, my) && inView(v, { x: mx, y: my }) && Math.abs(Math.hypot(l[2] - l[0], l[3] - l[1]) - len) <= 1; });
        var n = outL.length;
        // 溝形鋼は上から見た図に線が2本(間 B)ずつ描かれるので、組(重なりは1つ)で数える
        if (chM) {
          var keys = {};
          outL.forEach(function (a) {
            var vert = Math.abs(a[0] - a[2]) < 0.5, c = vert ? a[0] : a[1], s0 = vert ? Math.min(a[1], a[3]) : Math.min(a[0], a[2]);
            if (outL.some(function (b) { var vb = Math.abs(b[0] - b[2]) < 0.5; return vb === vert && Math.abs((vb ? b[0] : b[1]) - c - B) <= 1 && Math.abs((vb ? Math.min(b[1], b[3]) : Math.min(b[0], b[2])) - s0) < 1; })) keys[Math.round(c) + ':' + Math.round(s0)] = 1;
          });
          n = Object.keys(keys).length;
        }
        if (!n && chM) n = hm.filter(function (a) { var mx = (a.x0 + a.x1) / 2; return !inBox(mx, a.y) && inView(v, { x: mx, y: a.y }) && Math.abs(a.x1 - a.x0 - B) <= 1 && pairOf(a); }).length;
        if (n) add(lb.text, len, n, ttl.text);
      });
      // デッキ受けの山形鋼の長さ(2026-12-10 ユーザー指摘「デッキ受け L-100x75x7 の 3765.2 と 3831 が不足。その下の 1831+2000、1765+2000 を備考に」、
      // 続けて「マークを設けず寸法のままの場合もある。マークが無いと拾えないことは無いか」、桜島 3G-06):
      //  ① 線で読む: デッキ受けのレイヤに、山形鋼(「デッキ受け」のレイヤの L-AxBxt)を横から・上から見た3本の平行線(同じ範囲。間隔 t と A か B)があり、
      //     図の中に線の長さと同じ数字(寸法。線の範囲の中)があれば、長さ = その数字。本数 = 同じ範囲の3本線の組の数(立面図と平面図で同じ材が
      //     2回描かれるので、間隔 A の組と間隔 B の組の多い方)。
      //  ② 寸法の数字のすぐ下か上に「L=1831x1p」「L=2000x1p」(部分の長さの合計 = 数字)があれば、備考を「デッキ受け・1831+2000」にする(本数は ①、
      //     ① が無ければ p)。① ② のどちらかがあれば、ほかの読み方のデッキ受けの山形鋼の行(150・199・232 など)は使わない
      (function () {
        var deckL = T.filter(function (t) { return /^L-[0-9.]+x[0-9.]+x[0-9.]+$/.test(t.text) && t.lay > 0 && /デッキ受け/.test(P.layers[t.lay - 1] || ''); })[0];
        if (!deckL) return;
        var mm = /^L-([0-9.]+)x([0-9.]+)x([0-9.]+)$/.exec(deckL.text), legs = [parseFloat(mm[1]), parseFloat(mm[2])], tk = parseFloat(mm[3]);
        var isDeck = function (l) { return l[4] > 0 && /デッキ受け/.test(P.layers[l[4] - 1] || ''); };
        var nums = T.filter(function (t) { return /^[0-9]+(\.[0-9]+)?$/.test(t.text) && inView(v, t); });
        var lps = T.filter(function (t) { return /^L=[0-9.]+x[0-9]+p$/.test(t.text) && inView(v, t); });
        var byLen = {};
        // ① 線で読む(横向き・縦向き)
        [0, 1].forEach(function (o) {
          var segs = L.filter(function (l) { return isDeck(l) && (o ? Math.abs(l[0] - l[2]) < 0.5 : Math.abs(l[1] - l[3]) < 0.5) && inView(v, { x: (l[0] + l[2]) / 2, y: (l[1] + l[3]) / 2 }); })
            .map(function (l) { return o ? { a0: Math.min(l[1], l[3]), a1: Math.max(l[1], l[3]), c: l[0] } : { a0: Math.min(l[0], l[2]), a1: Math.max(l[0], l[2]), c: l[1] }; })
            // 短い材も(300 → 100。2026-12-16 ユーザー指摘「L-100x75x7(長さ176.4)が漏れてる」、桜島 3B-06: 継手と小梁の間の 176.4)
            .filter(function (g) { return g.a1 - g.a0 > 100; });
          var same = function (a, dc) { return segs.some(function (b) { return Math.abs(b.c - a.c - dc) < 0.5 && Math.abs(b.a0 - a.a0) < 0.5 && Math.abs(b.a1 - a.a1) < 0.5; }); };
          var groups = {};
          segs.forEach(function (a) {
            legs.forEach(function (leg, li) {
              if (!same(a, leg) || !(same(a, tk) || same(a, leg - tk))) return;
              // 平面図と立面図で同じ材の範囲が少しずれて描かれる図面がある(2026-12-16、桜島 3B-06: 勾配のある梁で約9ずれ、同じ L-100x75x7 を2本と数えていた)。
              // 長さが同じ(±0.5)で両端が20以内の範囲は同じ材
              var key = Object.keys(groups).filter(function (q) { var g0 = groups[q]; return Math.abs(g0.a0 - a.a0) < 20 && Math.abs(g0.a1 - a.a1) < 20 && Math.abs((g0.a1 - g0.a0) - (a.a1 - a.a0)) < 0.5; })[0] || (Math.round(a.a0) + '_' + Math.round(a.a1));
              var g = groups[key] = groups[key] || { a0: a.a0, a1: a.a1, c: [[], []] };
              if (!g.c[li].some(function (c) { return Math.abs(c - a.c) < leg + 1; })) g.c[li].push(a.c);
            });
          });
          Object.keys(groups).forEach(function (key) {
            var g = groups[key], len = Math.round((g.a1 - g.a0) * 10) / 10;
            var d = nums.find(function (t) { var p = o ? t.y : t.x; return Math.abs(parseFloat(t.text) - len) < 0.15 && p > g.a0 && p < g.a1; });
            if (!d) return;
            // 同じ範囲の材が平面図と立面図の両方に描かれていれば(位置が1000以上離れる)、多いほうの図の本数(2026-12-16 ユーザー指摘「DK1,2断面の本数が間違い」、
            // 桜島 3B-08: 等辺の L-75x75x6 は平面図と立面図の線が同じ脚の組になり、2290 1→2・2345 2→4 と二重に数えていた)
            var perView = function (cs) {
              var srt = cs.slice().sort(function (a, b) { return a - b; }), best = 0, run = 0;
              srt.forEach(function (c, i) { run = i && c - srt[i - 1] < 1000 ? run + 1 : 1; if (run > best) best = run; });
              return best;
            };
            var n = Math.max(perView(g.c[0]), perView(g.c[1])), k = String(parseFloat(d.text));
            byLen[k] = byLen[k] || { len: parseFloat(d.text), n: 0, d: d };
            byLen[k].n += n;
          });
        });
        // ② 分け方の書き込み
        var splitOf = function (d) {
          // 書き込みは寸法の数字の下(400以内)か上(400以内)
          var side = function (sg) { return lps.filter(function (u) { var dy = (d.y - u.y) * sg; return Math.abs(u.x - d.x) < 50 && dy > 0 && dy < 400; }).sort(function (a, b) { return Math.abs(a.y - d.y) - Math.abs(b.y - d.y); }); };
          var parts = side(1); if (parts.length < 2) parts = side(-1);
          if (parts.length < 2) return null;
          parts = parts.slice().sort(function (a, b) { return b.y - a.y; });   // 備考は図面の上から順(3G-08: 寸法の上の L=1765・L=2000 → 1765+2000)
          var ls = parts.map(function (u) { return parseFloat(/^L=([0-9.]+)/.exec(u.text)[1]); }), ps = parts.map(function (u) { return parseInt(/x([0-9]+)p$/.exec(u.text)[1], 10); });
          if (Math.abs(ls.reduce(function (a, x) { return a + x; }, 0) - parseFloat(d.text)) > 1 || ps.some(function (x) { return x !== ps[0]; })) return null;
          return { ls: ls, p: ps[0] };
        };
        nums.forEach(function (d) {
          var sp = splitOf(d); if (!sp) return;
          var k = String(parseFloat(d.text));
          if (!byLen[k]) byLen[k] = { len: parseFloat(d.text), n: sp.p, d: d };
          byLen[k].note = 'デッキ受け・' + sp.ls.join('+');
        });
        // ③ 寸法の数字のすぐ上か下に「L=2201x2p」が1つだけ(長さ × 本数 = 数字。±2)なら、その長さで本数分(2026-12-16、桜島 3B-06: 4402.8 の上の L=2201x2p。
        //  3B-05 の溝形鋼の L=2883x3p と同じ)
        Object.keys(byLen).forEach(function (k) {
          var b = byLen[k]; if (b.note) return;
          var ps = lps.filter(function (u) { return Math.abs(u.x - b.d.x) < 50 && Math.abs(u.y - b.d.y) < 400; });
          if (ps.length !== 1) return;
          var mm2 = /^L=([0-9.]+)x([0-9]+)p$/.exec(ps[0].text), l2 = parseFloat(mm2[1]), p2 = parseInt(mm2[2], 10);
          if (p2 < 2 || Math.abs(l2 * p2 - b.len) > 2) return;
          b.len = l2; b.n *= p2;
        });
        var got = Object.keys(byLen).map(function (k) { return byLen[k]; });
        if (!got.length) return;
        Object.keys(items).forEach(function (k) { if (items[k].size === deckL.text && items[k].notes.indexOf('デッキ受け') >= 0) delete items[k]; });
        got.sort(function (a, b) { return T.indexOf(a.d) - T.indexOf(b.d); }).forEach(function (g) { add(deckL.text, g.len, g.n, g.note || 'デッキ受け'); });
      })();
      if (evHold) Object.keys(items).forEach(function (k) { if (items[k].notes.some(function (n) { return /^EV(\||#|$)/.test(n); })) items[k].notes.push('要確認(EV保留)'); });
      var allMekki = !T.some(function (t) { return /めっき範囲/.test(t.text); }) && T.some(function (t) { return /^(メッキ|めっき)$/.test(t.text) && v.products.some(function (p) { return Math.abs(t.y - p.y) < 15 && t.x > p.x && t.x < (p.xr || p.x) + 1500; }); });
      // 平面図の符号の無い板の表記で、すぐ上に「◯◯下地」があり、引出線が寸法の行を指すもの(2026-12-22、桜島 3B-25 の 3Sb596B-2:
      // 「ALC下地 / PL-6x75x150」の引出線の先の寸法の行 340・600…・1190 に縦の線が11か所。F断面〈LGS下地〉の [-75 の数 14 で数えていた)
      //  → 符号の無い同じサイズの行を、寸法の行の内側の縦の線の数(場所の数)・備考 ◯◯下地 にする
      T.forEach(function (t) {
        if (!/^PL-[0-9.]+x[0-9.x]+$/.test(t.text) || !inView(v, t)) return;
        var noteOf = function (q) { return T.find(function (u) { return /^[A-Z]+下地$/.test(u.text) && u.y - q.y > 0 && u.y - q.y < 3 * tbH(q) && Math.abs(u.x - q.x) < 400; }); };
        var nt = noteOf(t); if (!nt) return;
        // 断面図の表記だけ幅が違うとき(2026-12-22、桜島 3B-37: 平面図「ALC下地 / PL-6x75x150」と「FB-6x75(L=150)」、L・M断面は「ALC下地 / PL-6x100x150」で絵の寸法は75):
        // 板厚・長さ・「◯◯下地」が同じ符号の無い板が1種類だけで、下の FB の書き込みもあれば、その行を平面図の表記に置き換える
        var key0 = t.text + '|', alt = false;
        if (!items[key0]) {
          var pa = /^PL-([0-9.]+)x[0-9.]+x([0-9.]+)$/.exec(t.text); if (!pa) return;
          var ka = Object.keys(items).filter(function (k) {
            var q = /^PL-([0-9.]+)x[0-9.]+x([0-9.]+)\|$/.exec(k);
            return q && q[1] === pa[1] && q[2] === pa[2] && T.some(function (u) { return u.text + '|' === k && sectionOf(u, titles) && (noteOf(u) || {}).text === nt.text; });
          });
          if (ka.length !== 1) return;
          key0 = ka[0]; alt = true;
        }
        var ld = L.find(function (l) { return Math.abs(l[1] - l[3]) < 0.5 && t.y - l[1] >= 0 && t.y - l[1] < 40 && Math.abs(Math.max(l[0], l[2]) - t.x) < 20 && Math.abs(l[0] - l[2]) > 100; }); if (!ld) return;
        var tx = Math.min(ld[0], ld[2]), ty = ld[1];
        var dim = L.filter(function (l) { return l !== ld && Math.abs(l[1] - l[3]) < 0.5 && Math.abs(l[1] - ty) < 0.5 && Math.max(l[0], l[2]) <= tx + 1; });
        if (dim.length < 2) return;
        var x0 = Math.min.apply(null, dim.map(function (l) { return Math.min(l[0], l[2]); })), x1 = Math.max.apply(null, dim.map(function (l) { return Math.max(l[0], l[2]); }));
        var xs = {};
        L.forEach(function (l) { if (Math.abs(l[0] - l[2]) < 0.5 && Math.abs(Math.max(l[1], l[3]) - ty) < 1 && l[0] > x0 + 1 && l[0] < x1 - 1) xs[Math.round(l[0])] = 1; });
        // 寸法の行が平面図の下にあり、縦の線が行から上へ伸びる図(2026-12-22、桜島 3B-37 の 3Sb50N-1): 下へ伸びる線が無いときだけ、表記と同じレイヤの上へ伸びる線で数える
        if (!Object.keys(xs).length) L.forEach(function (l) { if (l[4] === t.lay && Math.abs(l[0] - l[2]) < 0.5 && Math.abs(Math.min(l[1], l[3]) - ty) < 1 && l[0] > x0 + 1 && l[0] < x1 - 1) xs[Math.round(l[0])] = 1; });
        var n = Object.keys(xs).length; if (!n) return;
        // 同じ図に「FB-6x75(L=150)」(板厚・幅・長さが同じ)と書かれていれば、FB のサイズ・長さで出す(2026-12-22 ユーザー回答「FB-6x75(L=150)と書かれてる。こちらにして」)
        var pm = /^PL-([0-9.]+)x([0-9.]+)x([0-9.]+)$/.exec(t.text);
        var fb = pm && T.find(function (u) { var q = /^FB-([0-9.]+)x([0-9.]+)\(L=([0-9.]+)\)$/.exec(u.text); return q && q[1] === pm[1] && q[2] === pm[2] && q[3] === pm[3] && inView(v, u); });
        if (alt && !fb) return;
        if (fb) { delete items[key0]; items['FB-' + pm[1] + 'x' + pm[2] + '|' + parseFloat(pm[3])] = { size: 'FB-' + pm[1] + 'x' + pm[2], name: parseFloat(pm[3]), n: n, notes: [nt.text] }; return; }
        items[t.text + '|'].n = n; items[t.text + '|'].notes = [nt.text];
      });
      // 塞ぎPL(曲げ)の側板は左右2枚(2026-12-22、桜島 3B-37 の G・H・J・K断面 OBZY57K): 平面図の✕の箱の左右の端に、箱より短い縦の線が板厚だけ内側に描かれた形(コの字)。
      // 横から見た断面(塞ぎPL の符号が1つだけの断面)では手前の1枚しか見えない。正面の板(N・P断面 OBZY58K・59K)は符号が左右に1つずつあるので変えない。
      // 注文書の数(57K 16 : 58K 8 : 59K 8)・重量(57K = 幅70の板)とも合う
      (function () {
        var secOfMark = {}, marksOf = {};
        labels.forEach(function (lb) {
          var st = T.find(function (u) { return u.pre && /^塞ぎPL\(曲げ\)$/.test(u.pre) && Math.abs(u.x - lb.sx) < 1 && Math.abs(u.y - lb.sy) < 1; }); if (!st) return;
          var sc = sectionOf(st, titles); if (!sc) return;
          var k = lb.size + '|' + lb.mark; if (!items[k]) return;
          (secOfMark[k] = secOfMark[k] || {})[sc.letter] = 1; (marksOf[sc.letter] = marksOf[sc.letter] || {})[k] = 1;
        });
        Object.keys(secOfMark).forEach(function (k) {
          var th = thickOf(items[k].size), fxs = [];
          if (Object.keys(secOfMark[k]).some(function (L1) { return Object.keys(marksOf[L1]).length !== 1; })) return;
          T.forEach(function (t) { if (secOfMark[k][t.text] && inView(v, t) && !sectionOf(t, titles)) { var fx = flagLineX(t); if (fx !== null) fxs.push(fx); } });
          if (!fxs.length || fxs.length !== items[k].n) return;
          var both = fxs.every(function (fx) {
            return views.xBoxes.some(function (b) {
              if (!inView(v, b) || Math.abs(b.x - fx) > b.w / 2 + 200) return false;
              return [b.x - b.w / 2 + th, b.x + b.w / 2 - th].every(function (x) {
                return vlines.some(function (l) { return Math.abs(l.x - x) < 0.6 && l.y1 - l.y0 >= 30 && l.y1 - l.y0 < b.h - 20 && l.y0 > b.y - b.h / 2 - 1 && l.y1 < b.y + b.h / 2 + 1; });
              });
            });
          });
          // 同じ図面のほかの製品で左右2枚と分かった符号も2枚(4B-14: -1 の平面図は✕の箱、-2 は✕の無い箱)
          if (both) fusagi2[k] = 1;
          if (both || fusagi2[k]) items[k].n *= 2;
        });
      })();
      // 「止水PL-6」の板の名前(止水PL)を備考に(2026-12-16、桜島 3B-02 イ断面の OBZY49)
      labels.forEach(function (lb) {
        var st = T.find(function (u) { return u.pre && Math.abs(u.x - lb.sx) < 1 && Math.abs(u.y - lb.sy) < 1; });
        var it = st && items[lb.size + '|' + lb.mark];
        if (it && it.notes.indexOf(st.pre) < 0) it.notes.push(st.pre);
      });
      // 桜島 4B-05〜4B-30 の確認表(2026-12-23 ユーザー「とりあえず表で OK」)の、図の形ごとの数え方
      function fix4B() {
        var delB = function (re, f) { Object.keys(items).forEach(function (k) { if (re.test(items[k].size) && f(items[k])) delete items[k]; }); };
        var isNum = function (t) { return /^[0-9]+(\.[0-9]+)?$/.test(t.text); };
        var plan = function (t) { return inView(v, t) && !sectionOf(t, titles); };
        // 平面図の「GPL-16 / OBY329」とウェブを挟んで反対側に、同じ幅の✕の箱(裏当ての板)があるのに「PL-16」の表記が図に無いもの
        // (2026-12-24 ユーザー回答「図面NG。PL-16 が引出線で書かれている 4B が正しい」、桜島 5B-21 の 5CSb48M-1。4B-21 は PL-16 OBRY243): 切板名空欄・1枚・備考「図面NG(表記漏れ)」
        elevLabels.forEach(function (lb) {
          var gm = /^GPL-([0-9.]+)$/.exec(lb.size); if (!gm || !lb.mark || !plan({ x: lb.sx, y: lb.sy, text: lb.size })) return;
          var th = gm[1], rePl = new RegExp('^[0-9]*PL-' + th.replace('.', '\\.') + '(x|$)');
          if (items['PL-' + th + '|'] || T.some(function (u) { return rePl.test(u.text) && plan(u); })) return;
          var near4 = function (a, b) { return Math.abs(a - b) < 0.6; };
          var box = function (l) { return { x0: Math.min(l[0], l[2]), x1: Math.max(l[0], l[2]), y0: Math.min(l[1], l[3]), y1: Math.max(l[1], l[3]) }; };
          var loc = L.filter(function (l) { return Math.abs(l[0] - lb.sx) < 1500 && Math.abs(l[1] - lb.sy) < 2000 && inView(v, { x: l[0], y: l[1] }); });
          var hz = function (x0, x1, y) { return loc.some(function (l) { var b = box(l); return near4(b.y0, y) && near4(b.y1, y) && near4(b.x0, x0) && near4(b.x1, x1); }); };
          var dg = loc.filter(function (l) { return Math.abs(l[0] - l[2]) > 50 && Math.abs(l[1] - l[3]) > 50; }), hit = {};
          dg.forEach(function (d) {
            var b = box(d), up = (d[2] - d[0]) * (d[3] - d[1]) > 0; if (!up) return;
            if (!dg.some(function (e) { var c = box(e); return (e[2] - e[0]) * (e[3] - e[1]) < 0 && near4(c.x0, b.x0) && near4(c.x1, b.x1) && near4(c.y0, b.y0) && near4(c.y1, b.y1); }) || !hz(b.x0, b.x1, b.y0) || !hz(b.x0, b.x1, b.y1)) return;
            // 反対側の GPL: 箱からウェブの厚さ(5〜30)だけ離れた同じ幅の横線の両端から、箱と逆の向きへ縦線が出る
            [[b.y1, 1], [b.y0, -1]].forEach(function (q) {
              if (loc.some(function (l) {
                var c = box(l), gap = (c.y0 - q[0]) * q[1];
                if (!near4(c.y0, c.y1) || !near4(c.x0, b.x0) || !near4(c.x1, b.x1) || gap < 5 || gap > 30) return false;
                return [b.x0, b.x1].every(function (x) { return loc.some(function (w) { var e = box(w), st = q[1] > 0 ? e.y0 : e.y1, len = e.y1 - e.y0; return near4(e.x0, x) && near4(e.x1, x) && near4(st, c.y0) && len > b.y1 - b.y0 + 5; }); });
              })) hit[Math.round(b.x0) + '_' + Math.round(b.y0)] = 1;
            });
          });
          if (Object.keys(hit).length === 1) add('PL-' + th, '', 1, '図面NG(表記漏れ)');
        });
        // (a) 継手の名前(HBJ20W など)は切板の符号ではない(4B-21)
        //     その表記のすぐそば(350以内)に、ほかの同じサイズの表記の符号と同じ赤字が書かれていれば、その符号の板(5B-30 の OBY155: 上下の GPL-9 の片方が HBJ20W と組になっていた)
        elevLabels.forEach(function (lb) {
          if (!/^HBJ[0-9]/.test(lb.mark) || !/^GPL-/.test(lb.size) || !inView(v, { x: lb.sx, y: lb.sy }) || !items[lb.size + '|' + lb.mark]) return;
          var r = T.filter(function (u) { return RE_MARK.test(u.text) && P.layers[u.lay - 1] === 'GEN' && Math.hypot(u.x - lb.sx, u.y - lb.sy) < 350 && items[lb.size + '|' + u.text] &&
            !elevLabels.some(function (q) { return q.mark === u.text && Math.abs(q.x - u.x) < 1 && Math.abs(q.y - u.y) < 1; }); });
          if (r.length === 1) items[lb.size + '|' + r[0].text].n += 1;
        });
        delB(/^G?PL-/, function (it) { return /^HBJ[0-9]/.test(it.name); });
        // (k) 平面図の「2PL-16」のそばに符号が縦に2つ並ぶとき(5B-30: 左の 2PL-16 の上に OBEY88・51、右の 2PL-16 の下に OBEY88・54)、2枚 = 符号ごとに1枚
        var two2 = {};
        elevLabels.forEach(function (lb) {
          if (lb.cnt !== 2 || !/^PL-/.test(lb.size) || !inView(v, { x: lb.sx, y: lb.sy })) return;
          var st = T.filter(function (u) { return RE_MARK.test(u.text) && P.layers[u.lay - 1] === 'GEN' && !RE_PLATE.test(u.text) && Math.abs(u.x - lb.x) < 30 && Math.abs(u.y - lb.y) < 200 && Math.abs(u.y - lb.sy) < 400 && plan(u); });
          if (st.length === 2 && st[0].text !== st[1].text) st.forEach(function (u) { two2[lb.size + '|' + u.text] = (two2[lb.size + '|' + u.text] || 0) + 1; });
        });
        Object.keys(two2).forEach(function (k) {
          if (elevLabels.some(function (lb) { return lb.size + '|' + lb.mark === k && inView(v, { x: lb.sx, y: lb.sy }) && lb.cnt !== 2; })) return;
          if (items[k]) items[k].n = two2[k]; else add(k.split('|')[0], k.split('|')[1], two2[k], '');
        });
        // (m) BT(かさ上げ材)の断面の左右の「PL-12 / 角度付」に符号が無く、同じ図面のほかの断面の「PL-12 / 角度付」には符号があるとき(5B-28 の G断面。C断面は OBRY250): マーク漏れ
        var kaku = T.filter(function (t) { return /^PL-[0-9.]+$/.test(t.text) && T.some(function (u) { return u.text === '角度付' && t.y - u.y > 0 && t.y - u.y < 250 && Math.abs(u.x - t.x) < 300; }); });
        var secRed = function (L1) { return T.some(function (u) { var sc = sectionOf(u, titles); return sc && sc.letter === L1 && RE_MARK.test(u.text) && !RE_NOT_MARK.test(u.text) && !RE_PLATE.test(u.text) && P.layers[u.lay - 1] === 'GEN'; }); };
        var kOf = {}; kaku.forEach(function (t) { var sc = sectionOf(t, titles); if (sc) (kOf[sc.letter] = kOf[sc.letter] || []).push(t); });
        Object.keys(kOf).forEach(function (L1) {
          var fl = flagsBySec[L1]; if (!fl || !secInfo[L1] || Object.keys(secInfo[L1].plates).length || secRed(L1) || !Object.keys(kOf).some(function (q) { return q !== L1 && secRed(q); })) return;
          var sz = kOf[L1][0].text; if (!kOf[L1].every(function (t) { return t.text === sz; })) return;
          add(sz, '', kOf[L1].length * (fl.matched.length + fl.unmatched), 'マーク漏れ');
        });
        // (l) 断面図の左右の同じ板の表記「PL-9」2つの、そばに符号が2つずつ書かれたもの(5B-30 の A断面 OBRY127・128。3B-40 と同じ、水平のガセットで上下に分かれた補剛材): 符号ごとに2枚
        Object.keys(secInfo).forEach(function (L1) {
          var si = secInfo[L1], ms = Object.keys(si.plates), fl = flagsBySec[L1]; if (!fl || fl.matched.length + fl.unmatched !== 1 || ms.length !== 1 || si.plates[ms[0]].n !== 2) return;
          var it = items[si.plates[ms[0]].size + '|' + ms[0]]; if (!it || it.n !== 2) return;
          var inS = function (u) { var sc = sectionOf(u, titles); return !!sc && sc.letter === L1; };
          var isRed = function (u) { return RE_MARK.test(u.text) && !RE_NOT_MARK.test(u.text) && !RE_PLATE.test(u.text) && P.layers[u.lay - 1] === 'GEN'; };
          var own = T.filter(function (u) { return u.text === ms[0] && isRed(u) && inS(u); }); if (!own.length || own.length > 2) return;
          // もう一方の符号は見出しより 47 下で隣の B断面と読まれるので、組の符号からの近さで見る。左右それぞれに1つずつ(組の符号と同じ数)
          var oth = T.filter(function (u) { return isRed(u) && u.text !== ms[0] && own.some(function (w) { return dist(u, w) < 300; }) && !labels.some(function (lb) { return lb.mark === u.text; }); });
          if (oth.length === own.length && oth.every(function (u) { return u.text === oth[0].text; }) && !Object.keys(items).some(function (k) { return items[k].name === oth[0].text; })) add(it.size, oth[0].text, 2, it.notes[0] || '');
        });
        // (b) 外装ALC下地の [150 が現場付けのデッキ受けに付く(「(現場付けデッキ受けに取付)」)とき、現場付けの BT と同じ長さの [150 とその上のスタッドは除く。
        //     残りの [150 は平面図の「[-150x…」の行の寸法(4B-07: 680 を除き 642.6)
        var site = T.filter(function (t) { return t.text === '(現場付けデッキ受けに取付)' && inView(v, t); }).sort(function (a, b) { return a.y - b.y; })[0];   // 上のほうに要領図が描かれることがあるので、下(立面図)のもの
        if (site) {
          var sb = T.filter(function (t) { return /^デッキ受け\(現場付け\)$/.test(t.text) && inView(v, t) && Math.abs(t.y - site.y) < 600; })[0];
          var ln = sb && T.filter(function (t) { return isNum(t) && inView(v, t) && Math.abs(t.y - sb.y) < 200 && t.x > sb.x && t.x - sb.x < 1500 && items['[-150x75x6.5x10|' + parseFloat(t.text)]; })[0];
          var lb = T.filter(function (t) { return t.text === '[-150x75x6.5x10' && plan(t) && t.y > site.y + 3000; })[0];
          var d1 = lb && T.filter(function (t) { return isNum(t) && plan(t) && Math.abs(t.y - lb.y) < 40 && Math.abs(t.x - lb.x) < 1500 && parseFloat(t.text) >= 100; }).sort(function (a, b) { return dist(a, lb) - dist(b, lb); })[0];
          if (ln && d1) {
            delete items['[-150x75x6.5x10|' + parseFloat(ln.text)];
            add('[-150x75x6.5x10', parseFloat(d1.text), 1, '外装ALC下地');
            var stK = 'スタッド 16φ|110', stL = P.layers.indexOf('スタッド') + 1;
            if (items[stK]) {
              // 除いた 680 の [150 より右にある、平面図のスタッド(長さ 110 の線。傾いたものも)
              var seenS = {};
              L.forEach(function (l) {
                if (l[4] !== stL || Math.abs(Math.hypot(l[0] - l[2], l[1] - l[3]) - 110) > 0.6) return;
                var c = { x: (l[0] + l[2]) / 2, y: (l[1] + l[3]) / 2 };
                if (inView(v, c) && !sectionOf(c, titles) && c.y > site.y + 3000 && c.x > ln.x + 400 && c.x < ln.x + 2000) seenS[Math.round(c.x)] = 1;
              });
              if (Object.keys(seenS).length) items[stK].n = Object.keys(seenS).length;
            }
          }
        }
        // (c0) 平面図に斜めに書かれた [150 の寸法(長さ)のそばの同じ向きの書き込みが「外装ALC下地」なら、備考はその通り(5B-07。4B-07 と同じ現場付けデッキ受けのある図だけ。
        //      3B-31・4B-21 の備考は下の gai で直す)。
        //      同じ所の L75 も。スタッドは平面図の同じ向き(寸法に直角)の 110 の線の数(5B-07: 2本)
        if (!site && T.some(function (u) { return u.text === 'デッキ受け(現場付け)' && plan(u); })) T.forEach(function (d) {
          var it = isNum(d) && d.tb && items['[-150x75x6.5x10|' + parseFloat(d.text)]; if (!it || !plan(d) || !it.notes.every(function (n) { return !n || n === 'ALC下地'; })) return;
          var sa = Math.sin(d.tb.rot), ca = Math.cos(d.tb.rot); if (Math.abs(sa) < 0.5 || Math.abs(ca) < 0.05) return;
          if (!T.some(function (u) { return u.text === '外装ALC下地' && u.tb && Math.abs(u.tb.rot - d.tb.rot) < 0.03 && plan(u) && dist(u, d) < 1200; })) return;
          it.notes = ['外装ALC下地'];
          var l75 = items['L-75x75x6|100']; if (l75 && l75.notes.every(function (n) { return !n || n === 'ALC下地'; })) l75.notes = ['外装ALC下地'];
          var st = items['スタッド 16φ|110'], sl = P.layers.indexOf('スタッド') + 1; if (!st) return;
          var n0 = L.filter(function (l) { var c = { x: (l[0] + l[2]) / 2, y: (l[1] + l[3]) / 2 }; return l[4] === sl && Math.abs(Math.hypot(l[0] - l[2], l[1] - l[3]) - 110) < 0.6 && Math.abs((l[2] - l[0]) * ca + (l[3] - l[1]) * sa) < 1 && inView(v, c) && !sectionOf(c, titles); }).length;
          if (n0 > st.n) st.n = n0;
        });
        // (c) 斜めの小梁の取合いの [150: 傾いた「[150」のそばの「外装ALC下地」と同じ寸法線の上の 100 以上の寸法(4B-07 の 240・4B-21 の 262.7)
        T.forEach(function (t) {
          if (t.text !== '[150' || !t.tb || !plan(t)) return;
          var sa = Math.sin(t.tb.rot), ca = Math.cos(t.tb.rot); if (Math.abs(sa) < 0.5 || Math.abs(ca) < 0.05) return;
          var off = function (a, b) { return Math.abs((a.x - b.x) * sa - (a.y - b.y) * ca); };
          var al = T.filter(function (u) { return /ALC下地$/.test(u.text) && u.tb && Math.abs(u.tb.rot - t.tb.rot) < 0.03 && dist(u, t) < 1500; }).sort(function (a, b) { return off(a, t) - off(b, t); })[0]; if (!al) return;
          // 同じ向きに描かれたスタッド(平面図)が、書き込みで数えた数より多ければその数(4B-21 の 4CSb48M-3: 2本。寸法 272.5 が書き込みの行から 123 離れた 3B-31 の 3CSb582-3 も2本、2026-12-24 ユーザー回答)
          var stq = items['スタッド 16φ|110'], sl = P.layers.indexOf('スタッド') + 1;
          if (stq && !site) {
            var ns = L.filter(function (l) { var d = Math.hypot(l[0] - l[2], l[1] - l[3]), c = { x: (l[0] + l[2]) / 2, y: (l[1] + l[3]) / 2 }; return l[4] === sl && Math.abs(d - 110) < 0.6 && Math.abs((l[2] - l[0]) * ca + (l[3] - l[1]) * sa) < 1 && inView(v, c) && !sectionOf(c, titles); }).length;
            if (ns > stq.n) stq.n = ns;
          }
          var ds = T.filter(function (u) { return isNum(u) && u.tb && Math.abs(u.tb.rot - t.tb.rot) < 0.03 && parseFloat(u.text) >= 200 && parseFloat(u.text) < 1000 && plan(u) && dist(u, al) < 1500 && off(u, al) < 60; });
          if (ds.length !== 1) return;
          var len = parseFloat(ds[0].text), sz = '[-150x75x6.5x10';
          if (items[sz + '|' + len] || !T.some(function (u) { return u.text === sz; })) return;
          var o = Object.keys(items).filter(function (k) { return items[k].size === sz; }), ex = o.some(function (k) { return items[k].notes.indexOf('外装ALC下地') >= 0; });
          if (o.length && !site) return;
          add(sz, len, 1, ex ? '外装ALC下地' : 'ALC下地');
          if (site && items['L-75x75x6|100'] && !items['L-75x75x6|100'].notes.filter(Boolean).length) items['L-75x75x6|100'].notes = ['外装ALC下地'];
        });
        // (d) 平面図の GPL の表記「GPL-9 / 2-M20 (HTB)」: 小梁の取合いの箱(幅200・ボルト側)がウェブの両側に1つずつあれば2枚(4B-21 の OBY335)。
        //     ほかの製品の同じ書き方には赤字の符号があるのに、この図だけ無ければ マーク漏れ(4CSb48M-3)
        var htb = function (g) { return T.some(function (u) { return /^2-M20\s*(\(HTB\))?$/.test(u.text) && g.y - u.y > 0 && g.y - u.y < 200 && Math.abs(u.x - g.x) < 400; }); };   // 5B-21 は「2-M20(HTB)」が表記の書き始めから 356 右
        var redOf = function (g) { return T.filter(function (u) { return RE_MARK.test(u.text) && P.layers[u.lay - 1] === 'GEN' && g.y - u.y > 0 && g.y - u.y < 400 && Math.abs(u.x - g.x) < 700; })[0]; };
        var gs = T.filter(function (g) { return /^GPL-[0-9]+$/.test(g.text) && !sectionOf(g, titles) && htb(g); });
        gs.filter(function (g) { return inView(v, g); }).forEach(function (g) {
          var r = redOf(g);
          if (!r) { if (T.some(function (u) { return /^2-M20/.test(u.text) && g.y - u.y > 0 && g.y - u.y < 200 && Math.abs(u.x - g.x) < 300; }) && gs.length >= 3 && gs.filter(redOf).length === gs.length - 1) add(g.text, '', 1, 'マーク漏れ'); return; }
          var it = items[g.text + '|' + r.text]; if (!it || it.n !== 1) return;
          // ウェブの線(梁のレイヤの、すぐ近くに並ぶ長い横線2本の真ん中)をはさんで上下対称の、GPL の板の縦の辺(100〜200)が2か所(板の左右の辺)以上
          var web = L.filter(function (l) { return Math.abs(l[1] - l[3]) < 0.5; }).map(function (l) { return { x0: Math.min(l[0], l[2]), x1: Math.max(l[0], l[2]), y: l[1], lay: l[4] }; }).filter(function (h) { return P.layers[h.lay - 1] === 'BEAM_S' && h.x1 - h.x0 > 300 && Math.abs(h.y - g.y) < 2000 && Math.abs(h.x0 - g.x) < 2000; });
          var ed = vlines.filter(function (l) { return l.lay === g.lay && l.y1 - l.y0 > 99.5 && l.y1 - l.y0 < 200 && Math.abs(l.x - g.x) < 1500 && Math.abs(l.y0 - g.y) < 2000; });
          // ✕の付いた箱(対角線が2本とも同じ端から端まで)の辺は GPL の辺ではない(5B-21 の 12/21版: BT の下に付く FB-12x100 の✕の箱〈50x100〉が上下対称にあり、OBY329 が2枚になった)
          var crossed = function (e) { return L.some(function (d) {
            var w = Math.abs(d[0] - d[2]); if (w < 20 || w > 400 || Math.abs(Math.min(d[1], d[3]) - e.y0) > 1 || Math.abs(Math.max(d[1], d[3]) - e.y1) > 1 || Math.min(Math.abs(d[0] - e.x), Math.abs(d[2] - e.x)) > 1) return false;
            return L.some(function (c) { return Math.abs(Math.min(c[0], c[2]) - Math.min(d[0], d[2])) < 1 && Math.abs(Math.max(c[0], c[2]) - Math.max(d[0], d[2])) < 1 && Math.abs(Math.min(c[1], c[3]) - e.y0) < 1 && Math.abs(Math.max(c[1], c[3]) - e.y1) < 1 && (c[2] - c[0]) * (c[3] - c[1]) * (d[2] - d[0]) * (d[3] - d[1]) < 0; });
          }); };
          ed = ed.filter(function (l) { return !crossed(l); });
          var two = web.some(function (a) { return web.some(function (b) {
            if (b.y - a.y < 5 || b.y - a.y > 20 || Math.abs(a.x0 - b.x0) > 1) return false;
            var xs = {}; ed.forEach(function (l) { if (l.y0 > b.y && l.y0 - b.y < 300 && ed.some(function (q) { return Math.abs(q.x - l.x) < 0.6 && Math.abs(q.y0 + l.y1 - a.y - b.y) < 1 && Math.abs(q.y1 + l.y0 - a.y - b.y) < 1; })) xs[Math.round(l.x)] = 1; });
            return Object.keys(xs).length >= 2;
          }); });
          // 反対側が別の板(「PL-16 OBRY243」のように同じ板厚の表記がある)なら1枚のまま(OBY329)
          if (two && !T.some(function (u) { return u.text === g.text.slice(1) && plan(u) && dist(u, g) < 2000; })) it.n = 2;
        });
        // (e) 旗の無い断面(J)の「HBJ20W」のそばの GPL の赤字(4B-21 の OBY147): その断面と同じ小梁(CHSb40N など)が書かれた断面の旗がある製品に1枚
        T.forEach(function (g) {
          if (!/^GPL-[0-9]+$/.test(g.text) || inView(v, g)) return;
          var r = T.filter(function (u) { return RE_MARK.test(u.text) && P.layers[u.lay - 1] === 'GEN' && Math.abs(u.y - g.y) < 60 && u.x > g.x && u.x - g.x < 700; })[0];
          if (!r || !T.some(function (u) { return /^HBJ[0-9]/.test(u.text) && g.y - u.y > 0 && g.y - u.y < 250 && Math.abs(u.x - g.x) < 400; })) return;
          if (Object.keys(items).some(function (k) { return items[k].name === r.text; })) return;
          var J = titles.filter(function (h) { return g.y - h.y > 0 && g.y - h.y < 2800 && Math.abs(g.x - h.x) < 1000 && !T.some(function (u) { return u.text === h.letter && views.some(function (w) { return inView(w, u) && flagLineX(u) !== null; }); }); })[0]; if (!J) return;
          var bm = T.filter(function (u) { return /^CHSb/.test(u.text) && dist(u, J) < 4000; }).map(function (u) { return u; });
          var near = Object.keys(flagsBySec).some(function (L1) { return secInfo[L1] && bm.some(function (u) { var sc = sectionOf(u, titles); return sc && sc.letter === L1; }); });
          if (near) add(g.text, r.text, 1, '');
        });
        // (f) 副題「ACW下地」の断面の、赤字の無い「PL-9」(ALC下地のレイヤ)は マーク漏れ(4B-21 の 2・3断面)
        if (gs.length >= 3) Object.keys(secInfo).forEach(function (L1) {
          if (secInfo[L1].title.sub !== 'ACW下地' || !Object.keys(flagsBySec).some(function (q) { return secInfo[q] && secInfo[q].nested.indexOf(L1) >= 0; })) return;
          T.forEach(function (u) {
            var sc = sectionOf(u, titles); if (!/^PL-[0-9]+$/.test(u.text) || P.layers[u.lay - 1] !== 'ALC下地' || !sc || sc.letter !== L1) return;
            if (T.some(function (w) { return RE_MARK.test(w.text) && P.layers[w.lay - 1] === 'GEN' && dist(w, u) < 500; })) return;
            add(u.text, '', 1, 'ACW下地・マーク漏れ');
          });
        });
        // (g) 立面図の L75B(L-75x75x12): 上下につながる ALC下地 の縦線の組(4B-21 の 4CSb48M-2: 540 + 107 = 647)。断面で拾えないときだけ
        var l75 = 'L-75x75x12';
        if (T.some(function (u) { return u.text === 'L75B'; }) && T.some(function (u) { return u.text === l75; }) && !Object.keys(items).some(function (k) { return items[k].size === l75; })) {
          var al1 = P.layers.indexOf('ALC下地') + 1, vs = vlines.filter(function (l) { var c = { x: l.x, y: (l.y0 + l.y1) / 2 }; return l.lay === al1 && inView(v, c) && l.y0 > v.labelY && l.y1 < v.labelY + 3500 && !sectionOf(c, titles); }), sum = {};
          vs.forEach(function (a) { vs.forEach(function (b) { if (a !== b && Math.abs(a.x - b.x) < 0.5 && Math.abs(a.y1 - b.y0) < 0.6) sum[Math.round(b.y1 - a.y0)] = 1; }); });
          var ks = Object.keys(sum).map(Number).filter(function (x) { return x > 300; });
          if (ks.length === 1) add(l75, ks[0], 1, '外装ALC下地');
        }
        // (h) 傾いた「FB-6x50」の表記が同じ向きに2つ並び、片方しか長さを読めなかったもの(4B-17 の 4Sb496-8: 継手の左右)
        var rf = T.filter(function (t) { return /^FB-[0-9.]+x[0-9.]+$/.test(t.text) && /デッキ受け/.test(P.layers[t.lay - 1] || '') && plan(t); });
        if (rf.length === 2 && rf[0].text === rf[1].text && rf.every(function (t) { return t.tb && Math.abs(Math.sin(t.tb.rot)) > 0.05; }) && Math.abs(rf[0].tb.rot - rf[1].tb.rot) < 0.02) {
          var fk = Object.keys(items).filter(function (k) { return items[k].size === rf[0].text; }); if (fk.length === 1 && items[fk[0]].n === 1) items[fk[0]].n = 2;
        }
        // (i) BT の符号の組が立面図の✕の箱ごとに書き分けられているとき(4B-11: 左の箱 OBBY174・175、右の箱 OBBY158・159)、断面の旗が両方の箱にあっても1か所ずつ
        var gm = T.filter(function (u) { return RE_MARK.test(u.text) && !RE_NOT_MARK.test(u.text) && !RE_PLATE.test(u.text) && P.layers[u.lay - 1] === 'GEN' && inView(v, u) && elev && u.y > elev.top && u.y < elev.top + 700; });
        var grp = []; gm.forEach(function (u) { var g = grp.filter(function (q) { return Math.abs(q[0].x - u.x) < 30; })[0]; if (g) g.push(u); else grp.push([u]); });
        if (grp.length === 2 && grp.every(function (g) { return g.length === 2; })) {
          var bxs = views.xBoxes.filter(function (b) { return inView(v, b) && b.h > 200 && b.y > elev.top && b.y < elev.top + 450; });
          if (grp.every(function (g) { return bxs.filter(function (b) { return Math.abs(b.x - g[0].x) < 600; }).length === 1; })) grp.forEach(function (g) { g.forEach(function (u) {
            var q = Object.keys(items).filter(function (k) { return items[k].name === u.text; });
            if (q.length !== 1) return;
            var it = items[q[0]]; if (it.n === 2) it.n = 1;
            // BT の表記の上の「デッキ受け」が ✕ で消されていれば備考は空欄
            if (T.some(function (w) { return w.text === 'デッキ受け' && inView(v, w) && crossedOut(w.x, w.x + 100, w.y + 20); })) it.notes = it.notes.filter(function (n) { return n !== 'デッキ受け'; });
          }); });
        }
        // (j) 立面図の BT の表記のせいが、実際の✕の箱の高さと合わず、箱の高さに合う BT が図面に1種類あるとき(4B-28 の 4Sb446C-11: 表記 BT-250x300x9x9、箱 454 =
        //     G断面の BT-454x199x9x12)は、箱に合う BT の板厚
        var reB = /^BT-([0-9.]+)x[0-9.]+x([0-9.]+)x([0-9.]+)$/, kinds = {};
        T.forEach(function (u) { var m = reB.exec(u.text); if (m) kinds[u.text] = m; });
        labels.forEach(function (lb) {
          if (!lb.btH || !inView(v, lb) || !/^PL-[0-9.]+$/.test(lb.size) || !items[lb.size + '|' + lb.mark]) return;
          var hs = views.xBoxes.filter(function (b) { return inView(v, b) && !sectionOf(b, titles) && b.h > 200; }).map(function (b) { return b.h; });
          var fit = function (m) { return hs.some(function (h) { return Math.abs(h - parseFloat(m[1])) < 0.6 || Math.abs(h - parseFloat(m[1]) + parseFloat(m[3])) < 0.6; }); };
          if (!hs.length || hs.some(function (h) { return lb.btH.some(function (x) { return Math.abs(x - h) < 0.6; }); })) return;
          var ok = Object.keys(kinds).filter(function (k) { return fit(kinds[k]); }); if (ok.length !== 1) return;
          var m = kinds[ok[0]]; if (m[2] === m[3]) return;
          var it = items[lb.size + '|' + lb.mark]; delete items[lb.size + '|' + lb.mark];
          it.size = 'PL-' + m[2] + '/' + m[3]; items[it.size + '|' + lb.mark] = it; btOpts[lb.mark] = [parseFloat(m[2]), parseFloat(m[3])];
          it.ngBt = '図面NG(板厚違い)';   // 2026-12-24 ユーザー回答「BT-454x199x9x12 の書き間違い」
        });
      }
      // 平面図の下地の材(2026-12-23 ユーザー確認「表で OK」、桜島 4B-05〜4B-29。4階小梁から平面図の LGS下地 の材も ALC下地 のレイヤに描かれる):
      (function () {
        var alcLay = P.layers.indexOf('ALC下地') + 1;
        // 平面図の w×h の長方形(ALC下地のレイヤ。向きは90度違いも)の数
        var planBoxes = function (w, h) {
          var seen = {};
          [[w, h], [h, w]].forEach(function (z) {
            var H = L.filter(function (l) { return l[4] === alcLay && Math.abs(l[1] - l[3]) < 0.5 && Math.abs(Math.abs(l[0] - l[2]) - z[0]) < 0.6; });
            var V = L.filter(function (l) { return l[4] === alcLay && Math.abs(l[0] - l[2]) < 0.5 && Math.abs(Math.abs(l[1] - l[3]) - z[1]) < 0.6; });
            H.forEach(function (a) {
              var x = Math.min(a[0], a[2]), y = a[1], c = { x: x + z[0] / 2, y: y + z[1] / 2 };
              if (!inView(v, c) || sectionOf(c, titles)) return;
              if (!H.some(function (b) { return Math.abs(b[1] - y - z[1]) < 0.6 && Math.abs(Math.min(b[0], b[2]) - x) < 0.6; })) return;
              if (![x, x + z[0]].every(function (q) { return V.some(function (b) { return Math.abs(b[0] - q) < 0.6 && Math.abs(Math.min(b[1], b[3]) - y) < 0.6; }); })) return;
              seen[Math.round(c.x / 2) + ',' + Math.round(c.y / 2)] = 1;
            });
          });
          return Object.keys(seen).length;
        };
        var twM = (/x([0-9.]+)x[0-9.]+$/.exec(main || '') || [])[1], tw0 = twM ? parseFloat(twM) : 0;
        // 平面図の横向きの旗(5B-15 の LGS下地の D断面)
        var sideFl = function (L1) { return secInfo[L1].title.sub === 'LGS下地' && T.some(function (u) { return u.text === L1 && inView(v, u) && !sectionOf(u, titles) && P.layers[u.lay - 1] === 'LGS下地' && flagLineX(u) === null && flagShapes(u).length > 0; }); };
        var shapesIn = function (re) {   // その副題の断面(この図に旗がある)に書かれた溝形鋼 → 寸法の候補・表記の数
          var o = {};
          Object.keys(secInfo).forEach(function (L1) {
            var si = secInfo[L1]; if (!re.test(si.title.sub || '') || !(flagsBySec[L1] || sideFl(L1))) return;
            si.shapes.forEach(function (sh) {
              if (!/^\[-/.test(sh)) return;
              var q = o[sh] = o[sh] || { dims: [], nLab: 0 };
              q.nLab = Math.max(q.nLab, si.shapes.filter(function (x) { return x === sh; }).length);
              (si.dimT2 || []).forEach(function (d) { var x = parseFloat(d.text); if (q.dims.indexOf(x) < 0) q.dims.push(x); });
            });
          });
          return o;
        };
        var rowsOf = function (sh, re) { return Object.keys(items).filter(function (k) { return items[k].size === sh && typeof items[k].name === 'number' && items[k].notes.every(function (n) { return !n || re.test(n); }); }); };
        var put = function (sh, len, n, re, note) { rowsOf(sh, re).forEach(function (k) { delete items[k]; }); items[sh + '|' + len] = { size: sh, name: len, n: n, notes: [note] }; };
        if (alcLay) {
          // ① LGS下地の溝形鋼: 本数 = 平面図の 長さ×フランジ幅 の箱の数。今までは同じ材を指す断面2つ(4B-18 の B・C)や、BT の下の断面(4B-26 の F)の旗を足して2倍・1本多く、
          //    長さも梁のフランジ幅の寸法(4B-15・16 の 199)になっていた
          var lg = shapesIn(/^(LGS下地|デッキ受け)$/);
          Object.keys(lg).forEach(function (sh) {
            var z = sh.slice(2).split('x').map(parseFloat), best = null;
            if (!T.some(function (u) { return u.text === sh && inView(v, u) && T.some(function (w) { return w.text === 'LGS下地' && w.y - u.y > 0 && w.y - u.y < 400 && Math.abs(w.x - u.x) < 700; }); })) {
              if (!Object.keys(secInfo).some(function (L1) { return secInfo[L1].title.sub === 'LGS下地' && (flagsBySec[L1] || sideFl(L1)) && secInfo[L1].shapes.indexOf(sh) >= 0; })) return;
            }
            rowsOf(sh, /^(LGS下地|デッキ受け)$/).forEach(function (k) { if (lg[sh].dims.indexOf(items[k].name) < 0) lg[sh].dims.push(items[k].name); });   // 断面図に長さの寸法が無い図(4B-18)
            lg[sh].dims.forEach(function (d) { if (d < 80 || d > 300 || d === z[0] || d === z[1]) return; var n = planBoxes(d, z[1]); if (n && (!best || n > best.n)) best = { d: d, n: n }; });
            // 断面図にも今の行にも合う長さが無い図(4B-15・16 の D断面は梁のフランジ幅 199 だけ): 桜島の LGS下地の長さ 80・100
            if (!best) [100, 80].forEach(function (d) { var n = !best && planBoxes(d, z[1]); if (n) best = { d: d, n: n }; });
            if (best) put(sh, best.d, best.n, /^(LGS下地|デッキ受け)$/, 'LGS下地');
          });
          // LGS下地の山形鋼(4B-14 の「L-65x65x6 / 下LG上取付」。上下のフランジの線の切れ目を拾って 21本にしていた): 平面図の 長さ×脚 の箱の数
          Object.keys(items).forEach(function (k) {
            var it = items[k], q = /^L-([0-9.]+)x([0-9.]+)x/.exec(it.size);
            if (!q || typeof it.name !== 'number' || !it.notes.length || !it.notes.every(function (n) { return n === 'LGS下地'; })) return;
            var n = planBoxes(it.name, parseFloat(q[1])); if (n) it.n = n;
          });
          // ② ALC下地の溝形鋼: 本数 = 平面図の フランジ幅×長さ の箱の数 × 断面図の上下の本数、長さ = 断面図の寸法 − ウェブ厚の半分(4B-05 の 144、4B-14・20 の 95)。3か所以上並ぶときだけ
          var al = shapesIn(/^ALC下地$/);
          if (tw0) Object.keys(al).forEach(function (sh) {
            var z = sh.slice(2).split('x').map(parseFloat), best = null;
            al[sh].dims.forEach(function (d) { var len = Math.round((d - tw0 / 2) * 10) / 10; if (len < 50 || d === z[0] && al[sh].dims.length > 1 || d === z[1]) return; var n = planBoxes(z[1], len); if (n >= 3 && (!best || n > best.n)) best = { d: len, n: n }; });
            if (best) put(sh, best.d, best.n * al[sh].nLab, /^ALC下地$/, 'ALC下地');
          });
        }
        // 外装ALC下地の [150 の「L=2900x2p」(1本を分けて付ける。4B-15・5B-15・3B-13): 長さ・本数を書き換える(2026-12-24 ユーザー回答「2900×2本」)
        T.forEach(function (u) {
          var q = /^L=([0-9.]+)x([0-9]+)p$/.exec(u.text); if (!q || !inView(v, u)) return;
          var l1 = parseFloat(q[1]), p1 = parseInt(q[2], 10);
          Object.keys(items).some(function (k) {
            var it = items[k]; if (!/^\[-/.test(it.size) || typeof it.name !== 'number' || it.n !== 1 || Math.abs(it.name - l1 * p1) > 2) return false;
            delete items[k]; items[it.size + '|' + l1] = { size: it.size, name: l1, n: p1, notes: it.notes }; return true;
          });
        });
        // 外装ALC下地の [150 と L75 が同じ断面にあるとき、断面図の寸法 100 は L75 の長さ(4B-16 の F断面。平面図の L75 の線を [150 と数えていた)
        Object.keys(items).forEach(function (k) {
          var it = items[k]; if (!/^\[-150x/.test(it.size) || it.name !== 100 || !it.notes.every(function (n) { return n === '外装ALC下地'; })) return;
          var ks = Object.keys(items);
          if (ks.some(function (q) { return q !== k && items[q].size === it.size && items[q].notes.indexOf('外装ALC下地') >= 0; }) && ks.some(function (q) { return /^L-75x/.test(items[q].size) && items[q].name === it.name && items[q].n === it.n; })) delete items[k];
        });
        fix4B();
        // 平面図の寸法に沿って縦に「外装ALC下地 [150」「外装ALC下地 L75」と書かれた図は、[-150・L-75x75x6 の備考も書き込みどおり「外装ALC下地」
        // (2026-12-24 ユーザー回答、3B-31・4B-21・5B-21)
        var gai = function (tx) { return T.some(function (u) { return u.text === tx && u.tb && u.tb.rot > 1.3 && inView(v, u) &&
          T.some(function (w) { return w.text === '外装ALC下地' && w.tb && Math.abs(w.tb.rot - u.tb.rot) < 0.03 && inView(v, w) && dist(u, w) < 800; }); }); };
        if (gai('[150') && gai('L75')) Object.keys(items).forEach(function (k) {
          var it = items[k]; if (/^(\[-150x|L-75x75x6$)/.test(it.size) && it.notes.every(function (n) { return !n || n === 'ALC下地'; })) it.notes = ['外装ALC下地'];
        });
        // 上下に同じ [150 が描かれた ALC下地の断面(5B-30 の E断面)で、平面図の フランジ幅×長さ の箱の数しか数えていなければ、その2倍
        Object.keys(secInfo).forEach(function (L1) {
          var si = secInfo[L1]; if (si.title.sub !== 'ALC下地' || !flagsBySec[L1] || si.shapes.length !== 2 || si.shapes[0] !== si.shapes[1] || !/^\[-/.test(si.shapes[0])) return;
          var ks = rowsOf(si.shapes[0], /^ALC下地$/); if (ks.length !== 1) return;
          var it = items[ks[0]], z = it.size.slice(2).split('x').map(parseFloat), nB = alcLay ? planBoxes(z[1], it.name) : 0;
          if (nB >= 3 && it.n === nB) it.n = nB * 2;
        });
        // ③ 赤字の「FB-6x100(L=125)」(PL-6x125 の指示の代わり。3B-25 の FB-6x75(L=150) と同じ扱い): 平面図の 100×125 の×の箱の数。備考はすぐ上の「◯◯下地」
        var fbs = {};
        T.forEach(function (u) { var q = /^FB-([0-9.]+)x([0-9.]+)\(L=([0-9.]+)\)$/.exec(u.text); if (q) (fbs[u.text] = fbs[u.text] || { q: q, ts: [] }).ts.push(u); });
        Object.keys(fbs).forEach(function (tx) {
          var q = fbs[tx].q, sz = 'FB-' + q[1] + 'x' + q[2], ln = parseFloat(q[3]), key = sz + '|' + ln; if (items[key]) return;
          var plK = 'PL-' + q[1] + 'x' + q[2] + 'x' + q[3] + '|';
          if (items[plK]) { if (fbs[tx].ts.some(function (u) { return inView(v, u); })) { items[key] = { size: sz, name: ln, n: items[plK].n, notes: items[plK].notes }; delete items[plK]; } return; }
          var n = (views.xBoxes || []).filter(function (b) { return Math.abs(b.w - parseFloat(q[2])) < 0.6 && Math.abs(b.h - ln) < 0.6 && inView(v, b) && !sectionOf(b, titles); }).length; if (!n) return;
          var nt = ''; fbs[tx].ts.some(function (u) { var w = T.filter(function (w) { return /^[A-Z]+下地$/.test(w.text) && w.y - u.y > 0 && w.y - u.y < 600 && Math.abs(w.x - u.x) < 900; })[0]; if (w) nt = w.text; return !!w; });
          items[key] = { size: sz, name: ln, n: n, notes: [nt] };
        });
      })();
      var list = Object.keys(items).map(function (k) {
        var it = items[k];
        var subs = new Set(), mekki = allMekki;
        var qmark = false;
        it.notes.forEach(function (nt) { if (/#Q$/.test(nt)) { qmark = true; nt = nt.slice(0, -2); } var p = nt.split('|'); subs.add(p[0]); if (p[1]) mekki = true; });
        // 符号の末尾の M(番号のすぐあと。MK の M も)= めっき(2026-11-21 ユーザー指示、EA1-RG-01: NG121M・NHG143MK はめっき)
        // 2026-11-27 ユーザー指示「メッキの切板は末尾に M」: 番号のあとに英字が1つ入るもの(26-14 N2G-22 の AGAR50AM)も
        if (typeof it.name === 'string' && /[0-9][A-Z]?M[A-Z]?$/.test(it.name)) mekki = true;
        var parts = [];
        // 備考が違う断面の同じ符号は1行のまま、空でない備考をまとめて書く(2026-11-30 ユーザー指示、26-14 NM2B-03 の N10: ABR24 = C断面(空欄)1 + a断面(ALC下地)5 → 6・ALC下地)
        Array.from(subs).filter(Boolean).forEach(function (x) { parts.push(x); });
        if (mekki) parts.push('めっき');
        if (qmark) parts.push('図面NG(断面記号)');
        if (it.ng) parts.push('図面NG(本数)');   // 2026-11-30 N2G-22 の 2CG4 の L-150(い断面と同じ行)
        // 特記コメントは決まった言葉で備考の最後(2026-12-01 ユーザー決定): 通常の備考(副題・めっき など)→ 図面NG(…)→ マーク漏れ → 要確認(…)
        var toks = []; parts.join('・').split('・').forEach(function (x) { if (x && toks.indexOf(x) < 0) toks.push(x); });
        var rank = function (x) { return /^図面NG/.test(x) ? 1 : x === 'マーク漏れ' ? 2 : /^要確認/.test(x) ? 3 : 0; };
        toks = toks.map(function (x, i) { return { x: x, i: i }; }).sort(function (a, b) { return rank(a.x) - rank(b.x) || a.i - b.i; }).map(function (o) { return o.x; });
        var o = { size: it.size, name: it.name, n: it.n, note: toks.join('・') };
        if (isBhOnly(it.name)) o.bh = true;
        if (btOpts[it.name] && /^PL-[0-9.]+\/[0-9.]+$/.test(it.size)) { o.tOpts = btOpts[it.name]; o.note = it.ngBt || ''; }   // 備考は空欄(ユーザー指示)
        return o;
      });
      // 「(EA12-3TB888-2梁取付)」の書き込みのすぐ下の見出し(LGS下地)の金物は、その製品だけに付ける(2026-11-20 ユーザー指示、EA1-3B-03: -2 だけ LGS下地あり)
      var onlyFor = {};   // 見出し → 製品名の一覧
      T.forEach(function (u) {
        var mm = /^[(（]?(.+?)梁?取付[)）]?$/.exec(u.text); if (!mm) return;
        // 「EB32-3TB587-4,5,6」= -4・-5・-6(2026-12-01、26-16 EB3-3B-10)
        var nmA = mm[1].trim(), mL = /^(.*-)([0-9]+(?:[,、][0-9]+)+)$/.exec(nmA);
        var nms = mL ? mL[2].split(/[,、]/).map(function (x) { return mL[1] + x; }) : [nmA];
        var who = v.products.filter(function (p) { return nms.indexOf(p.name) >= 0; }); if (!who.length) return;
        var lab = T.filter(function (w) { return w !== u && u.y - w.y > 0 && u.y - w.y < 300 && Math.abs(w.x - u.x) < 1500 && !/取付/.test(w.text); })
          .sort(function (a, b) { return (u.y - a.y) - (u.y - b.y); })[0]
          // 下に無ければ上(300以内)も探す(2026-12-01、26-16 EB3-3B-11: 見出し LGS下地 が「(EB32-3B35-6梁取付)」の右上)
          || T.filter(function (w) { return w !== u && w.y - u.y > 0 && w.y - u.y < 300 && Math.abs(w.x - u.x) < 1500 && !/取付/.test(w.text); }).sort(function (a, b) { return (a.y - u.y) - (b.y - u.y); })[0];
        if (!lab) return;
        var key = stripParen(lab.text);
        onlyFor[key] = (onlyFor[key] || []).concat(who.map(function (p) { return p.name; }));
      });
      v.products.forEach(function (p) {
        result.products.push({ view: views.indexOf(v), zuban: info.zuban, name: p.name, fugo: p.fugo, dai: p.dai, size: main, length: length, y: p.y, x: p.x,
          items: list.filter(function (it) { return !(it.note && onlyFor[it.note]) || onlyFor[it.note].indexOf(p.name) >= 0; })
            .map(function (it) { return copyItem(it); }) });
      });
    });
    // 図面の上段の図から順(チェックしやすい)。同じ図の製品は製品名の番号順(GJ9→GJ10→GJ12)
    result.products.sort(function (a, b) { return a.view - b.view || cmpNat(a.name, b.name); });
    // 同じ製品で同じ符号の板が「PL-6」と「GPL-6」のように G の有無だけ違う表記で出たら、枚数の少ない方の表記が図面の誤り。備考に「図面NG(板厚違い)」
    // (2026-12-17 ユーザー回答「E断面の OBRY186 だけ表記が GPL-6。備考に 図面NG(板厚違い) のような言葉を付ける」、桜島 3B-10: ほかの断面は PL-6 OBRY186)
    result.products.forEach(function (p) {
      var byName = {};
      p.items.forEach(function (it) { if (it.name && /^G?PL-/.test(it.size)) (byName[it.name] = byName[it.name] || []).push(it); });
      Object.keys(byName).forEach(function (nm) {
        // 同じ符号が別の板厚(寸法の無い PL どうし)に同じ枚数ずつ付いていれば、どちらかの符号の書き間違いの疑い(2026-12-24 ユーザー回答、5B-13 の OBBY177: PL-6・PL-9 各1)
        var two = byName[nm];
        if (two.length === 2 && two.every(function (it) { return /^PL-[0-9.]+$/.test(it.size); }) && two[0].size !== two[1].size && two[0].n === two[1].n)
          two.forEach(function (it) { it.note = (it.note ? it.note + '・' : '') + '要確認(マーク間違い)'; });
        var g = byName[nm].filter(function (it) { return /^G/.test(it.size); }), pl = byName[nm].filter(function (it) { return !/^G/.test(it.size); });
        if (!g.length || !pl.length || !g.every(function (a) { return pl.every(function (b) { return a.size.slice(1) === b.size; }); })) return;
        var sum = function (a) { return a.reduce(function (s, it) { return s + it.n; }, 0); };
        var ng = sum(g) < sum(pl) ? g : sum(pl) < sum(g) ? pl : [];
        ng.forEach(function (it) { if (!/図面NG\(板厚違い\)/.test(it.note || '')) it.note = (it.note ? it.note + '・' : '') + '図面NG(板厚違い)'; });
      });
    });
    // 柱の詳細図(「図示」の行)は製品だけ読む。柱の金物の拾い出しのルールはまだ決めていない(2026-11-20、EB1-0C-04)
    // columnDrawing: 長さを tdf-master-web の柱モード(py/tdf_column.py)で求める目印(梁の図面には付けない)
    if (pr.rows.some(function (r) { return r.column; })) {
      result.columnDrawing = true;
      var colItems = columnItems();
      result.products.forEach(function (p) { if (pr.rows.some(function (r) { return r.column && r.name === p.name; })) p.items = colItems.map(function (it) { return copyItem(it); }); });   // 製品ごとに別の行(画面で1台だけ直せるように)
      if (!colItems.length) result.warnings.push('柱の詳細図です。製品は読みましたが、GENレイヤのマークが見つからないため金物は抽出していません');
    }
    // 「図示」の行が無い柱の図面(2026-12-09 ユーザー指摘、26-14 N1P-1「1階間柱詳細図」): 図面名が「…柱詳細図」なら、長さだけ柱モード(tdf_column)で読む。
    // tdf-master-web で柱モードを選ぶのと同じ(梁モードの 4733 は柱の 12 の板を除いた長さ、柱モードの 4745 が正しい)。金物の拾い出しは今までどおり
    if (!result.columnDrawing && T.some(function (t) { return /柱\s*詳細図/.test(t.text) && !/参照/.test(t.text); })) result.columnLength = true;
    // 間柱の図面(columnLength)の断面の中の符号付きの板(2026-12-09 ユーザー指摘「断面のリブPLが漏れている」、26-14 N1P-2 の B断面「2PL-9 <APR3>」2つ):
    // 断面の記号は柱の図面と同じく立面図の左の横向きの記号で、梁の旗(縦線)ではないため、梁の読み方では断面の場所が0か所になっていた。
    // 数 = 表記の枚数(2PL = 2)× 立面図の同じ記号の数(見出し「SEC」と同じレイヤの英字1文字。見出しの文字は除く。無ければ1)。ほかの読み方で拾った符号は足さない
    if (result.columnLength) (function () {
      var have = {};
      result.products.forEach(function (p) { p.items.forEach(function (it) { if (it.name) have[it.name] = 1; }); });
      var secT = T.filter(function (t) { return t.text === 'SEC'; }), secLay = (secT[0] || {}).lay;
      var isTitleKey = function (u) { return secT.some(function (s) { return Math.abs(s.y - u.y) < 10 && s.x - u.x > 100 && s.x - u.x < 400; }); };
      var add = {};
      labels.forEach(function (lb) {
        if (!lb.mark || have[lb.mark]) return;
        var s = sectionOf({ x: lb.x, y: lb.y, text: lb.mark }, titles); if (!s || !/^[A-Za-z]$/.test(s.letter)) return;
        var n = T.filter(function (u) { return u.lay === secLay && u.text === s.letter && !isTitleKey(u) && Math.hypot(u.x - s.x, u.y - s.y) > 50; }).length || 1;
        var k = lb.size + '|' + lb.mark;
        add[k] = add[k] || { size: lb.size, name: lb.mark, n: 0, note: lb.mekki ? 'めっき' : '' };
        add[k].n += (lb.cnt || 1) * n;
      });
      // ベースPL(2026-12-09 ユーザー指摘「ベースPLも漏れている」、26-14 N1P-1・N1P-2 の A断面): アンカーボルト「ABT …」のある断面の、符号の無い板の表記
      // (PL-12x240x240)= 1枚 × 立面図の同じ記号の数。切板名は空欄、備考 ベースPL・マーク漏れ(図面に符号が無い。ユーザー確認)
      T.forEach(function (t) {
        if (!/^PL-[0-9.]+x[0-9.]+x[0-9.]+$/.test(t.text)) return;
        if (labels.some(function (lb) { return lb.mark && Math.abs(lb.sx - t.x) < 1 && Math.abs(lb.sy - t.y) < 1; })) return;
        var s = sectionOf(t, titles); if (!s || !/^[A-Za-z]$/.test(s.letter)) return;
        if (!T.some(function (u) { return /^ABT\s/.test(u.text) && (sectionOf(u, titles) || {}).letter === s.letter; })) return;
        var n = T.filter(function (u) { return u.lay === secLay && u.text === s.letter && !isTitleKey(u) && Math.hypot(u.x - s.x, u.y - s.y) > 50; }).length || 1;
        var k = t.text + '|';
        add[k] = add[k] || { size: t.text, name: '', n: 0, note: 'ベースPL・マーク漏れ' };
        add[k].n += n;
      });
      var list = Object.keys(add).map(function (k) { return add[k]; });
      if (!list.length) return;
      result.products.forEach(function (p) { list.forEach(function (it) { p.items.push(copyItem(it)); }); });
    })();
    // ---------- 柱の金物(2026-11-20 ユーザー指示、EB1-0C-04): レイヤ GEN のマークとその数量 ----------
    //  - マーク = GEN レイヤの文字(ND9H・N-R61K など。L-270 のような寸法の書き方は除く)。サイズ = マークのそば(800以内)で一番近い板の表記(PL-50・R.PL-28・PL-36・PL-50xφ1750・FB-90x12x4面)
    //  - 数量 = GEN レイヤに書かれたそのマークの数(十文字補強: N-R10BK・N-R70BK は2か所、N-R10AK・N-R70AK は1か所 = ユーザー確認)。「FB-90x12x4面」は ×4(NCKE1 = 4枚、ユーザー確認)
    //  - マークが断面図(E・F)の中にあり、その断面の旗が図(A断面のベースプレートの平面図)にあるときは、図に描かれた同じ板
    //    (板厚だけ離れた平行な2本の線で、長さが断面図の寸法と1.5%以内)の数(E=328.6 が8か所、F=200.9 が4か所 = ユーザー確認)
    function columnItems() {
      var pairCache = {};
      var genNo = P.layers.indexOf('GEN') + 1;
      // 山括弧のマーク(<ACAR2>)の図面(2026-11-26 ユーザー指示、26-14 N1C-1): GEN に文字が無く、マークが「<…>」で書かれている
      var angleMarks = T.filter(function (t) { return /^<[A-Z][A-Z0-9]*(?:-[A-Z0-9]+)*>$/.test(t.text); });   // ハイフン入り(<A450-28H> = 柱頭の八角形の PL-9。2026-11-27、N1C-5)
      // GEN も山括弧のマークも無い図面(N1C-14 = 1CN5ND下: 間仕切用捨てPL と建方用ピースだけ)も、山括弧の図面と同じ処理で拾う(2026-11-27)
      var noMarkCol = !genNo && !angleMarks.length && T.some(function (t) { return /間仕切用捨てPL/.test(t.text); });
      if (!genNo && !angleMarks.length && !noMarkCol) return [];
      var gen = !genNo ? [] : T.filter(function (t) { return t.lay === genNo &&/^[A-Z][A-Z0-9]*(-[A-Z0-9]+)*$/.test(t.text) && !/^(L|C|H|PL|FB|G?PL)-/.test(t.text) && /[0-9]/.test(t.text); });
      var sizesT = T.filter(function (t) { return /(^|[ .])(G?PL|FB)-[0-9]/.test(t.text) || /^(G?PL|FB)-[0-9]/.test(t.text) || /^[0-9]+-R?PL-[0-9]/.test(t.text) || /^[0-9]+G?PL-[0-9]/.test(t.text); });   // 「2PL-6」= 2枚(EA2-1C-09 NCZ11M の水切り板)   // 「3-RPL-6」= リブ PL-6 が3枚(2026-11-24、EA2-1C-06 NCR21)
      // 表記の引出線(表記のそばから縦にのびる線)の先(端から300以内)にあるマーク → その表記(2026-11-24、EA2-1C-06 B断面: NC79 は GPL-12 の引出線の先。近くの PL-12 は NCR23 の表記)
      function leaderSize(o) {
        return sizesT.filter(function (a) {
          return L.some(function (l) {
            if (Math.abs(l[0] - l[2]) > 1 || Math.abs(l[1] - l[3]) < 200) return false;   // 縦の線だけ
            var lo = l[1] < l[3] ? [l[0], l[1]] : [l[2], l[3]], hi = l[1] < l[3] ? [l[2], l[3]] : [l[0], l[1]];
            var near = function (p, q) { return Math.abs(p[0] - q.x) <= 100 && Math.abs(p[1] - q.y) <= 100; };
            var far = function (p, q) { return Math.hypot(p[0] - (q.x + 9 * q.text.length), p[1] - q.y) <= 400; };   // マークは文字の中央で測る   // 300 → 400(EA2-1C-09 B断面の NCR23・NCR25 は線の端から 360〜380)
            return (near(lo, a) && far(hi, o) && o.y > a.y) || (near(hi, a) && far(lo, o) && o.y < a.y);
          });
        })[0];
      }
      var byMark = {}, usedSizes = [];   // usedSizes = GEN のマークのサイズに使った表記(デッキ受けとして数えない)
      gen.forEach(function (t) { (byMark[t.text] = byMark[t.text] || []).push(t); });
      var out = [];
      if (!gen.length && (angleMarks.length || noMarkCol)) angleItems();
      // ---------- 山括弧のマークの図面(2026-11-26 ユーザー指示、26-14 N1C-1。GEN にマークが無いときだけ) ----------
      //  - 切板名 = 「<ACAR2>」の中。サイズ = マークのそばの横の引出線(線の左端がマークの左200〜右900・高さの差が上130〜下240)に書かれた板の表記(2PL-9 = 2枚)。
      //    引出線が無いとき(下がり止め)はマークから600以内で一番近い表記。同じマークで「PL-9x100x160」と「PL-9x100」なら長いほう
      //  - 数 = マークの数 × 表記の枚数。備考 = 引出線の上か表記のそば(250以内)の「ALC下地」「下がり止め」、無ければ断面の副題(「5 SEC」の下の「袖壁取合」など)
      //  - ALC下地の「PL-厚x幅x長さ」もマークの数のまま(ACAR5K は 2CG4 の仕口のフランジの上下 = C・D断面の2枚。c断面の ACAR6 の上下。2026-11-27 ユーザー指示で4→2)
      //  - E断面(柱頭)の「FB-12x90x400」(厚さ9以上)は建方用のピース: 数 = その断面の図の 長さx幅 の箱の数(4面)、備考なし(デッキ受けにしない)
      //  - BT の表記(N1C-2 の「BT-150x100x9x9 ALC下地 <ACAR12K>」)のマークは、ACAR9・10 と溶接組立して BT になる板 → サイズ PL-板厚(PL-9)。引出線の先の✕の箱(板の絵)があれば 幅x長さ も(PL-9x100x130)
      //  - 備考が ALC下地 のマークと英字が同じ(ACAR)マークは、備考が無くても ALC下地(相方の板。ACAR2・3 = ACAR5K の相方、ACAR9・10 = ACAR11K・12K の相方)
      //  - 間仕切用捨てPL(2026-11-26 ユーザー指示「X-Xで東西面に取り付く絵(板厚12mm)で判断できる」、N1C-2 = 31枚): 見出し「間仕切用捨てPL」の断面の
      //    「PL-厚x幅x長さ」の板が立面図に横から描かれた絵(幅の長さの平行な2本の線で、間が板厚)の数(X-X 立面は東西の2面、Y-Y 立面は1面に描かれている)。
      //    絵が無ければ、図面の節のレイヤ「1節間仕切用捨てPL」の表記の数(2節のレイヤは数えない)
      //  - 「現場付け」と書かれたデッキ受け(FB-6x65x295 現場付け)は拾わない(ユーザー指示)
      //  - ✕が重なったマークは中止で拾わない(代わりのマークを拾う。N1C-4 の <AC1> → <AC1S>)
      //  - 避雷針ピース(支給品): 「避雷針ピース(支給品)」のそば(300以内)の PL の表記1つ = 1枚(断面の副題の「避雷針ピース」は数えない)
      function angleItems() {
        var RE_SZ = /^(?:ファスナー|捨て)?([0-9]+)?((?:G?PL|FB|BT)-[0-9.]+(?:x[0-9.]+)*)$/;   // 頭の「ファスナー」「捨て」は読み飛ばす(N1C-6 の <ACGF1K> ファスナーPL-16・<ACGS50> 捨てPL-12x200x140)
        var szT = T.filter(function (t) { return RE_SZ.test(t.text); });
        var hl = L.filter(function (l) { return Math.abs(l[1] - l[3]) < 0.5 && Math.abs(l[0] - l[2]) > 100; });
        var secT = T.filter(function (t) { return t.text === 'SEC'; });
        function subOf(m) {   // 断面の副題(見出し「◯ SEC」のすぐ下の日本語)
          var s = secT.filter(function (x) { var dy = m.y - x.y; return dy > 0 && dy <= 2800 && Math.abs(m.x - x.x) <= 1900; }).sort(function (a, b) { return (m.y - a.y + 2 * Math.abs(m.x - a.x)) - (m.y - b.y + 2 * Math.abs(m.x - b.x)); })[0];
          if (!s) return null;
          var sub = T.find(function (u) { return s.y - u.y > 50 && s.y - u.y < 200 && u.x > s.x - 500 && u.x < s.x + 200 && /[ぁ-んァ-ヶ一-龠]/.test(u.text); });
          return { sec: s, sub: sub ? sub.text : '' };
        }
        function isSubtitle(u) { return secT.some(function (s) { return s.y - u.y > 50 && s.y - u.y < 200 && u.x > s.x - 500 && u.x < s.x + 200; }); }
        var RE_NOTE = /^(ALC下地|下がり止め|デッキ受け)$/;   // デッキ受け(N1C-13 の <ACAR23> FB-6x100。表記に重なって「デッキ受け」)
        // 断面図の中の表記は、立面図の左に縦に並ぶ断面の記号(同じ x に英字1文字が3つ以上)のうち、その断面の記号の数だけある
        // (2026-11-27 ユーザー指示「AC113は2枚」、N1C-8: B断面の <AC113> GPL-9。記号 B が2か所 = 小梁 2EHB200W の2段)。記号が1つ以下なら1
        var secLay = (secT[0] || {}).lay;   // 断面の記号は見出し「SEC」と同じレイヤ(材質の「N B」の B などは数えない。N1C-1・N1C-6)
        // 断面の見出しの文字(すぐ右に「SEC」。N1C-10 は見出しの A・E・B が同じ x に縦に並ぶ)は数えない
        var isTitleKey = function (u) { return secT.some(function (s) { return Math.abs(s.y - u.y) < 10 && s.x - u.x > 100 && s.x - u.x < 400; }); };
        var lvC = T.filter(function (u) { return u.lay === secLay && /^[A-Z]$/.test(u.text) && !isTitleKey(u); });
        var lvT = lvC.filter(function (u) { return lvC.filter(function (w) { return Math.abs(w.x - u.x) < 5; }).length >= 3; });
        function secTimes(t) {
          var s = (subOf(t) || {}).sec; if (!s) return 1;
          var key = T.find(function (u) { return /^[A-Z]$/.test(u.text) && Math.abs(u.y - s.y) < 10 && s.x - u.x > 100 && s.x - u.x < 400; });
          if (!key) return 1;
          var n = lvT.filter(function (u) { return u.text === key.text; }).length;
          return n >= 2 ? n : 1;
        }
        var byM = {};
        // ✕が重なったマーク(<AC1> に斜めの線2本)は中止 → 拾わない。代わりの右隣のマーク(<AC1S>)が同じ引出線のサイズで拾われる
        // (2026-11-27 ユーザー指示「✕印がある切板名は中止となったもの。その代わりにAC1Sが代用される」、26-14 N1C-4)。
        // 中止の✕ = 向きの違う斜めの線2本で囲む範囲が同じ・横長(幅が高さの1.5倍以上)・その範囲の左下にマークの文字がある(板を表す正方形の✕ PL-12x100x100 とは違う)
        var diag = L.filter(function (l) { var dx = Math.abs(l[0] - l[2]), dy = Math.abs(l[1] - l[3]); return dx > 40 && dy > 20 && dx < 1500 && dx >= dy * 1.5; });
        function cancelled(m) {
          return diag.some(function (a, i) {
            var ax0 = Math.min(a[0], a[2]), ay0 = Math.min(a[1], a[3]), ax1 = Math.max(a[0], a[2]), ay1 = Math.max(a[1], a[3]);
            // 引出線の上の✕(2026-11-27、N1C-6: 「N B PL-28」の線に✕、元のマーク <ACR4> は✕の右上(または左上)の角。代わりのマーク <ACGS1K> がそばにある)
            var onCorner = Math.abs(m.y - ay1) < 30 && (Math.abs(m.x - ax0) < 60 || Math.abs(m.x - ax1) < 10);   // 右上は10以内(N1C-4 の代わりのマーク <AC1S> は✕の右上の角の30右)
            // 中止のマークは✕の左上・右上の角だけ(N1C-4 の <AC1> も左上の角)。✕の左下のすぐ外は代わりのマーク(N1C-12 の <ACGS38K>・<ACGS35K>)
            if (!onCorner) return false;
            return diag.some(function (c, j) {
              if (j === i || Math.sign((a[3] - a[1]) * (a[2] - a[0])) === Math.sign((c[3] - c[1]) * (c[2] - c[0]))) return false;
              return Math.abs(Math.min(c[0], c[2]) - ax0) < 2 && Math.abs(Math.max(c[0], c[2]) - ax1) < 2 && Math.abs(Math.min(c[1], c[3]) - ay0) < 2 && Math.abs(Math.max(c[1], c[3]) - ay1) < 2;
            });
          });
        }
        // 表記の引出線の端(表記の左下)から出る斜めの線の本数(1本以上。それぞれが板を指す)
        function branches(t, lines) {
          var br = 1;
          lines.forEach(function (ln) {
            [[ln[0], ln[1]], [ln[2], ln[3]]].forEach(function (e) {
              if (Math.abs(t.x - e[0]) > 60 || t.y - e[1] < -20 || t.y - e[1] > 80) return;
              var from = function (p, skip) {
                return L.filter(function (l) {
                  if (l === skip || Math.abs(l[1] - l[3]) < 10 || Math.abs(l[0] - l[2]) < 10) return false;
                  return Math.hypot(l[0] - p[0], l[1] - p[1]) < 5 || Math.hypot(l[2] - p[0], l[3] - p[1]) < 5;
                });
              };
              var ds = from(e), c = ds.length;
              // 斜めの線が1本で、その先で2本以上に分かれるもの(N1C-12 c断面の 捨てPL-12: 引出線 → 斜めの線 → 板2つ)
              if (c === 1) {
                var d = ds[0], far = Math.hypot(d[0] - e[0], d[1] - e[1]) < 5 ? [d[2], d[3]] : [d[0], d[1]];
                // 分かれる点は宙(縦・横の線が無い)で、分かれた線は2〜3本・どれも手前の斜めの線より短い。
                // 板の絵の角に当たる斜めの引出線(N1C-12 D断面の ファスナーPL-16 <ACGF3K>: 角から6本)は数えない
                var len = function (l) { return Math.hypot(l[2] - l[0], l[3] - l[1]); };
                var bs = from(far, d).filter(function (l) { return l[4] === d[4]; });
                var hv = L.some(function (l) { return (Math.abs(l[1] - l[3]) < 10 || Math.abs(l[0] - l[2]) < 10) && (Math.hypot(l[0] - far[0], l[1] - far[1]) < 5 || Math.hypot(l[2] - far[0], l[3] - far[1]) < 5); });
                if (!hv && bs.length >= 2 && bs.length <= 3 && bs.every(function (l) { return len(l) < len(d); })) c = bs.length;
              }
              if (c > br) br = c;
            });
          });
          return br;
        }
        angleMarks.filter(function (m) { return !cancelled(m); }).forEach(function (m) {
          var name = m.text.slice(1, -1), sz = null, line = null;
          hl.forEach(function (l) {
            var x0 = Math.min(l[0], l[2]), x1 = Math.max(l[0], l[2]), dy = l[1] - m.y;
            if (x0 - m.x < -250 || x0 - m.x > 900 || dy > 200 || dy < -260) return;   // 左 200 → 250(N1C-12 の <ACGS48> は引出線の左端がマークの 215 左)   // 上 130 → 200(N1C-2 B断面の <ACAR11K> は引出線の 160 下)。下 240 → 260(N1C-9 の代わりのマーク <ACGS12K>・<ACGS15K> は引出線の 245〜250 上)
            var on = szT.filter(function (t) { return t.y - l[1] > -20 && t.y - l[1] < 80 && t.x >= x0 - 150 && t.x <= x1 + 150; })
              .sort(function (p, q) { return (p.x >= x0 - 1 && p.x <= x1 ? 0 : 1) - (q.x >= x0 - 1 && q.x <= x1 ? 0 : 1); });   // 線の範囲の中の表記を先に(N1C-7 D断面: <ADF5> の線「N C PL-36」の右端の外に別の線の「FB-6x65x443.6」)
            if (!on.length) return;
            if (!line || Math.abs(dy) < Math.abs(line[1] - m.y)) { line = l; sz = on[0]; }
          });
          // 引出線の右端にマークが書かれているとき(2026-11-26、N1C-2 D断面の <ACAR12K>: 「BT-150x100x9x9 ALC下地」の線の右端の上)
          if (!sz) hl.forEach(function (l) {
            var x0 = Math.min(l[0], l[2]), x1 = Math.max(l[0], l[2]), dy = l[1] - m.y;
            if (Math.abs(x1 - m.x) > 300 || dy > 200 || dy < -240) return;
            var on = szT.filter(function (t) { return t.y - l[1] > -20 && t.y - l[1] < 80 && t.x >= x0 - 150 && t.x <= x1 + 150; })
              .sort(function (p, q) { return (p.x >= x0 - 1 && p.x <= x1 ? 0 : 1) - (q.x >= x0 - 1 && q.x <= x1 ? 0 : 1); });   // 線の範囲の中の表記を先に(N1C-7 D断面: <ADF5> の線「N C PL-36」の右端の外に別の線の「FB-6x65x443.6」)
            if (!on.length) return;
            if (!line || Math.abs(dy) < Math.abs(line[1] - m.y)) { line = l; sz = on[0]; }
          });
          if (!sz) sz = szT.filter(function (t) { return dist(t, m) <= 600; }).sort(function (a, b) { return dist(a, m) - dist(b, m); })[0];
          // 位置が図面の原点のそば(±1000)に記録された表記(2026-11-27 ユーザー指示、N1C-11 の <ACA3M> = PL-9x60x250。図面では <ACA3M> のすぐ上に見える):
          // マークのそばに表記が無く、そういう表記が図面に1つだけなら、それをサイズにする
          if (!sz && (Math.abs(m.x) > 5000 || Math.abs(m.y) > 5000)) {
            var orph = szT.filter(function (t) { return Math.abs(t.x) < 1000 && Math.abs(t.y) < 1000; });
            if (orph.length === 1) sz = orph[0];
          }
          if (!sz) return;
          var note = T.find(function (u) {
            if (!RE_NOTE.test(u.text)) return false;
            return sameTextGroup(L, sz, u);
          });
          // 「止水PL-6」と書かれた表記のそば(800以内。N1C-15 は約720)のマークは 止水PL(2026-11-27、N1C-15 の <ACAR29M>。英字 ACAR でも ALC下地 にしない)
          if (!note) note = T.find(function (u) { return /^止水PL/.test(u.text) && dist(u, sz) <= 800; });
          var noteText = note ? (/^止水PL/.test(note.text) ? '止水PL' : note.text) : ((subOf(sz) || {}).sub || '');   // 断面は表記の位置で決める(<ACA4> は4断面寄りに書かれているが、表記 GPL-9 は5断面の中)
          var mm = RE_SZ.exec(sz.text);
          usedSizes.push(sz);
          // 「PL-12x150」のそば(同じ高さ・左右800以内)の「L=545」は長さ → PL-12x150x545(2026-11-27、N1C-9・N1C-12 の <ACGS22>。「サイズが読めるものは幅や長さも入れる」)
          var szText = mm[2];
          if (/^PL-[0-9.]+x[0-9.]+$/.test(szText)) {
            var lq = lenLabelOf(T, sz);
            if (lq) szText += 'x' + lenVal(lq);
          }
          // 引出線の端から斜めの線が2本以上出て、それぞれ板を指すとき(2026-11-27 ユーザー指示「ACGS48は2枚。B断面に2つの板へ引っ張るパターン」、N1C-12 の 捨てPL-12x120x120)
          // → 枚数 = 斜めの線の本数。表記に枚数(2PL-9)があるときは数えない。線が出る点は表記の左下(表記が書かれた引出線の端)だけ
          // (N1C-6 の <ACGS67> は表記 PL-16 の下の板の絵の横線の端に縦の線が2本あるが、引出線ではない)
          var br = line && !mm[1] ? branches(sz, [line]) : 1;
          (byM[name] = byM[name] || []).push({ size: szText, mult: (mm[1] ? parseInt(mm[1], 10) : br) * secTimes(sz), note: noteText, t: sz });
        });
        // 表記の斜めの引出線の先の✕の箱(板の絵。N1C-2 D断面 100x130・B断面 100x120)の 幅x長さ。無ければ空
        function boxDims(t) { var b = xBoxAtLeader(t); return b ? 'x' + Math.min(b.w, b.h) + 'x' + Math.max(b.w, b.h) : ''; }
        Object.keys(byM).forEach(function (name) {
          var occ = byM[name];
          var size = occ.map(function (o) { return o.size; }).sort(function (a, b) { return b.length - a.length; })[0];
          if (!occ.every(function (o) { return size.indexOf(o.size) === 0; })) {   // 同じマークでサイズが食い違うときはサイズごと
            occ.forEach(function (o) { out.push({ size: o.size, name: name, n: o.mult, note: o.note }); });
            return;
          }
          var note = (occ.find(function (o) { return o.note; }) || {}).note || '';
          var n = occ.reduce(function (s, o) { return s + o.mult; }, 0);
          // BT の表記が付いたマーク(N1C-2 の ACAR11K・12K)は、ACAR9・10 と溶接組立して BT になる板 → サイズは PL-板厚(2026-11-27 ユーザー指示「ACAR9,10の相方のACAR11K,12Kが漏れている」)
          var bt = /^BT-[0-9.]+x[0-9.]+x[0-9.]+x([0-9.]+)$/.exec(size);
          if (bt) size = 'PL-' + bt[1] + boxDims(occ[0].t);   // 幅・長さが読めれば足す(2026-11-27 ユーザー指示「サイズが読めるものは幅や長さも入れる」)
          out.push({ size: size, name: name, n: n, note: note });
        });
        // ALC下地の相方の板(2026-11-27 ユーザー指示「ACAR2,3の備考にもALC下地(ACAR5Kの相方)」、N1C-2 の ACAR9・10 は ACAR11K・12K の相方):
        // 備考が ALC下地 のマークと英字が同じ(ACAR)マークで、備考の無いものも ALC下地
        var alcPre = out.filter(function (it) { return it.note === 'ALC下地'; }).map(function (it) { return (/^[A-Z]+(?=[0-9])/.exec(String(it.name)) || [''])[0]; }).filter(Boolean);
        out.forEach(function (it) { var p = (/^[A-Z]+(?=[0-9])/.exec(String(it.name)) || [''])[0]; if (!it.note && p && alcPre.indexOf(p) >= 0) it.note = 'ALC下地'; });
        // マークの無い「捨てPL-12」(2026-11-27 ユーザー指示「サイズは PL-12 だけでOK」、N1C-6 の a・b断面に1つずつ): 表記1つ = 1枚、備考 捨てPL。
        // マークのサイズに使った表記(<ACGS50> の 捨てPL-12x200x140)は除く
        var suteT = T.filter(function (u) { return /^捨てPL-[0-9.]+(?:x[0-9.]+)*$/.test(u.text) && usedSizes.indexOf(u) < 0; });
        Array.from(new Set(suteT.map(function (u) { return u.text.slice(2); }))).forEach(function (sz) {
          // 引出線が2本に分かれて板2つを指すものは2枚(2026-11-27 ユーザー指示、N1C-12 c断面の <ACGS39> PL-16 の下の 捨てPL-12)
          var nearHl = function (u) { return hl.filter(function (l) { return Math.abs(l[1] - l[3]) < 0.5 && u.y - l[1] > -20 && u.y - l[1] < 80; }); };
          out.push({ size: sz, name: '', n: suteT.filter(function (u) { return u.text.slice(2) === sz; }).reduce(function (a, u) { return a + branches(u, nearHl(u)); }, 0), note: '捨てPL' });
        });
        // 建方用のピース(E断面の FB-12x90x400)
        T.filter(function (u) { var m = RE_FB.exec(u.text); return m && parseFloat(m[1]) >= 9; }).forEach(function (u) {
          var m = RE_FB.exec(u.text), w = parseFloat(m[2]), len = parseFloat(m[3]);
          var s = (subOf(u) || {}).sec; if (!s) return;
          var inSec = function (l) { var mx = (l[0] + l[2]) / 2, my = (l[1] + l[3]) / 2; return my < s.y + 2800 && my > s.y && Math.abs(mx - s.x) < 1900; };
          var ls = L.filter(function (l) { return Math.abs(Math.hypot(l[2] - l[0], l[3] - l[1]) - len) <= 1 && inSec(l); });
          var nBox = 0;
          ls.forEach(function (a, i) { ls.slice(i + 1).forEach(function (b) {
            var ah = Math.abs(a[1] - a[3]) < 1, bh = Math.abs(b[1] - b[3]) < 1;
            if (ah !== bh) return;
            var d = ah ? Math.abs(a[1] - b[1]) : Math.abs(a[0] - b[0]);
            var o = ah ? Math.abs(Math.min(a[0], a[2]) - Math.min(b[0], b[2])) : Math.abs(Math.min(a[1], a[3]) - Math.min(b[1], b[3]));
            if (Math.abs(d - w) <= 1 && o <= 1) nBox++;
          }); });
          usedSizes.push(u);
          out.push({ size: 'FB-' + m[1] + 'x' + m[2], name: len, n: nBox || 1, note: nBox ? '' : '要確認(枚数)' });
        });
        // 間仕切用捨てPL: 立面図の板の絵の数
        function inAnySec(x, y) { return secT.some(function (s) { return y - s.y > 0 && y - s.y <= 2800 && Math.abs(x - s.x) <= 1900; }); }
        var kDone = false;
        var kCand = T.filter(function (u) { return /^PL-[0-9.]+x[0-9.]+x[0-9.]+$/.test(u.text) && (subOf(u) || {}).sub === '間仕切用捨てPL'; });
        // 表記が隣の断面のほうに近いとき(N1C-5: 3断面の上の「PL-12x100x100」が4断面 ALC下地 の見出しに近い)は、副題「間仕切用捨てPL」の断面の範囲(上へ2800・左右1900)の表記で一番近いもの
        if (!kCand.length) T.filter(function (v) { return v.text === '間仕切用捨てPL' && isSubtitle(v); }).forEach(function (v) {
          var s = secT.find(function (x) { return x.y - v.y > 50 && x.y - v.y < 200 && v.x > x.x - 500 && v.x < x.x + 200; });
          var c = T.filter(function (u) { return /^PL-[0-9.]+x[0-9.]+x[0-9.]+$/.test(u.text) && u.y - s.y > 0 && u.y - s.y <= 2800 && Math.abs(u.x - s.x) <= 1900; }).sort(function (a, b) { return dist(a, s) - dist(b, s); })[0];
          if (c && !kCand.length) kCand.push(c);
        });
        kCand.slice(0, 1).forEach(function (u) {
          var d = u.text.slice(3).split('x').map(parseFloat), t = d[0], w = d[1];
          var ls = L.filter(function (l) {
            var vt = Math.abs(l[0] - l[2]) < 0.5, hz = Math.abs(l[1] - l[3]) < 0.5;
            return (vt || hz) && Math.abs(Math.hypot(l[2] - l[0], l[3] - l[1]) - w) <= 1 && !inAnySec((l[0] + l[2]) / 2, (l[1] + l[3]) / 2);
          });
          var nPic = 0;
          ls.forEach(function (a, i) { ls.slice(i + 1).forEach(function (b) {
            var av = Math.abs(a[0] - a[2]) < 0.5, bv = Math.abs(b[0] - b[2]) < 0.5;
            if (av !== bv) return;
            var gap = av ? Math.abs(a[0] - b[0]) : Math.abs(a[1] - b[1]);
            var off = av ? Math.abs(Math.min(a[1], a[3]) - Math.min(b[1], b[3])) : Math.abs(Math.min(a[0], a[2]) - Math.min(b[0], b[2]));
            if (Math.abs(gap - t) <= 0.6 && off <= 1) nPic++;
          }); });
          if (!nPic) return;
          out.push({ size: u.text, name: '', n: nPic, note: '間仕切用捨てPL' });
          kDone = true;
        });
        var setsu = (T.map(function (u) { return /\(([0-9]+)節\)/.exec(u.text); }).find(Boolean) || [])[1];
        var kTexts = T.filter(function (u) {
          var ln = P.layers[u.lay - 1] || '';
          if (!/間仕切用捨てPL/.test(ln) || !/^PL-[0-9.x]+$/.test(u.text)) return false;
          var ms = /^([0-9]+)節/.exec(ln);
          return !ms || !setsu || ms[1] === setsu;
        });
        if (!kDone) Array.from(new Set(kTexts.map(function (u) { return u.text; }))).forEach(function (s) {
          out.push({ size: s, name: '', n: kTexts.filter(function (u) { return u.text === s; }).length, note: '間仕切用捨てPL' });
        });
        // マークの無い板(2026-11-27 ユーザー指示、N1C-11):
        //  - めっき抜き孔のある断面(Z断面の柱脚の八角形の板)の「PL-9」= 1枚、切板名・備考は空欄
        //  - 「PL-厚x幅x長さ」(F断面の PL-6x50x100)= 1枚。そば(600以内)に山形鋼の表記があれば備考 デッキ受け
        //    (間仕切用捨てPL・避雷針ピースなど、ほかで拾った表記は除く)
        var kSz = (T.find(function (u) { return /^PL-[0-9.]+x[0-9.]+x[0-9.]+$/.test(u.text) && (subOf(u) || {}).sub === '間仕切用捨てPL'; }) || {}).text;
        var kLay = P.layers.findIndex(function (n) { return /間仕切用捨てPL/.test(n); }) + 1;
        szT.forEach(function (u) {
          if (usedSizes.indexOf(u) >= 0 || Math.abs(u.x) < 1000 && Math.abs(u.y) < 1000) return;
          if (/^PL-[0-9.]+$/.test(u.text)) {
            var s0 = (subOf(u) || {}).sec; if (!s0) return;
            if (!T.some(function (w) { return /めっき抜き孔|メッキ抜き孔/.test(w.text) && w.y - s0.y > 0 && w.y - s0.y <= 2800 && Math.abs(w.x - s0.x) <= 1900 && dist(w, u) <= 1200; })) return;   // N1C-11 Z断面は 827
            if (angleMarks.some(function (m) { return dist(m, u) <= 600; })) return;
            usedSizes.push(u);
            out.push({ size: u.text, name: '', n: 1, note: '' });
            return;
          }
          if (!/^PL-[0-9.]+x[0-9.]+x[0-9.]+$/.test(u.text) || u.text === kSz || u.lay === kLay) return;
          if (out.some(function (it) { return it.note === '間仕切用捨てPL' && it.size === u.text; })) return;   // 間仕切用捨てPL の表記(N1C-5・N1C-8 の3断面の上)
          if (/避雷針|支給/.test(T.filter(function (w) { return dist(w, u) <= 300; }).map(function (w) { return w.text; }).join(''))) return;
          if (angleMarks.some(function (m) { return dist(m, u) <= 600; })) return;
          usedSizes.push(u);
          out.push({ size: u.text, name: '', n: 1, note: T.some(function (w) { return /^L-[0-9]/.test(w.text) && dist(w, u) <= 600; }) ? 'デッキ受け' : '' });
        });
        // 「下がり止め(4面)」のそば(800以内。N1C-15 は約670)の長さの無い「FB-12x75」= 4枚・備考 下がり止め(2026-11-27、N1C-15 A断面)
        T.filter(function (u) { return /^FB-[0-9.]+x[0-9.]+$/.test(u.text) && usedSizes.indexOf(u) < 0; }).forEach(function (u) {
          var k = T.find(function (w) { return /^下がり止め\(([0-9]+)面\)$/.test(w.text) && dist(w, u) <= 800; });
          if (!k) return;
          usedSizes.push(u);
          out.push({ size: u.text, name: '', n: parseInt(/([0-9]+)面/.exec(k.text)[1], 10), note: '下がり止め' });
        });
        // 避雷針ピース(支給品)
        T.filter(function (u) { return /避雷針ピース/.test(u.text) && /支給/.test(u.text) && !isSubtitle(u); }).forEach(function (u) {
          var s = szT.filter(function (t) { return /^PL-/.test(t.text) && dist(t, u) <= 300; }).sort(function (a, b) { return dist(a, u) - dist(b, u); })[0];
          if (!s) return;
          usedSizes.push(s);
          out.push({ size: s.text, name: '', n: 1, note: '避雷針ピース・支給品' });
        });
      }
      Object.keys(byMark).forEach(function (mk) {
        var occ = byMark[mk];
        // 同じ高さ(±60)に書かれた表記を優先(十文字補強の「N BPL-36 (十文字補強)  N-R70AK」。そばの F.PL-40x450 と取り違えない)、無ければ一番近いもの
        var o0 = occ[0];
        // 下がり止めピース(2026-11-24 ユーザー指示「GK6Bと書かれているものは拾ってください。備考欄に『下がり止め』」、WA1-1C-01):
        // マークのすぐ上(上へ250以内・左右300以内)にピースの記号「K6B」があり、図面に「下がり止めピース」の詳細図があるとき、
        // サイズ = K6B・数 = マークの数・備考 = 下がり止め。マークの無い K6B は拾わない(ユーザー指示)
        var piece = T.find(function (u) { return /^K[0-9]+[A-Z]?$/.test(u.text) && u.y - o0.y > 50 && u.y - o0.y <= 250 && Math.abs(u.x - o0.x) <= 300; });
        if (piece && T.some(function (u) { return /下がり止めピース/.test(u.text) && T.some(function (k) { return k.text === piece.text && k.y > u.y && k.y - u.y < 2500 && Math.abs(k.x - u.x) < 1500; }); })) {
          out.push({ size: piece.text, name: mk, n: occ.length, note: '下がり止め' });
          return;
        }
        // マークが見出し「下がり止めピース」のすぐ下(下へ250以内・左右300以内)に書かれているとき(2026-11-25、WA2-1C-04 の MCSA1):
        // サイズ = その図(見出しの上 2500・左右 1500 以内)のピースの記号(K6B)・数 = 図の中のその記号の数(平面図の3か所)・備考 = 下がり止め
        var pTtl = T.find(function (u) { return /^下がり止めピース$/.test(u.text) && u.y - o0.y > 50 && u.y - o0.y <= 250 && Math.abs(u.x - o0.x) <= 300; });
        if (pTtl) {
          var pin = T.filter(function (k) { return /^K[0-9]+[A-Z]?$/.test(k.text) && k.y > pTtl.y && k.y - pTtl.y < 2500 && Math.abs(k.x - pTtl.x) < 1500; });
          if (pin.length) { out.push({ size: pin[0].text, name: mk, n: pin.filter(function (k) { return k.text === pin[0].text; }).length, note: '下がり止め' }); return; }
        }
        var sameRow = sizesT.filter(function (a) { return Math.abs(a.y - o0.y) <= 60 && dist(a, o0) <= 800; }).sort(function (a, b) { return dist(a, o0) - dist(b, o0); });
        // 引出線の上に表記・下にマークの書き方(「T C PL-50 / ND20」)は、マークのすぐ上(上へ250以内・左右300以内)の表記を使う
        // (2026-11-24、EA2-1C-02 D断面: 同じ高さの小梁側の FB-6x50x440(680離れている)を ND20 のサイズにしていた)
        var above = sizesT.filter(function (a) { return a.y - o0.y > 60 && a.y - o0.y <= 250 && Math.abs(a.x - o0.x) <= 300; }).sort(function (a, b) { return dist(a, o0) - dist(b, o0); })[0];
        if (above && sameRow[0] && dist(sameRow[0], o0) <= dist(above, o0) * 2) above = null;   // 同じ高さの表記のほうが十分近ければ今までどおり
        var sz = leaderSize(o0) || above || sameRow[0] || sizesT.slice().sort(function (a, b) { return dist(a, o0) - dist(b, o0); })[0];
        // 800以内に無いときは、同じ高さ(±60)の1200以内まで見る(EB2-1C-03 の NCKE1 は「FB-90x12x4面」と同じ高さで970離れている。2026-11-20 ユーザー指摘「NCKE1の漏れ」)
        if (!sz || dist(sz, o0) > 800) sz = sizesT.filter(function (a) { return Math.abs(a.y - o0.y) <= 60 && dist(a, o0) <= 1200; }).sort(function (a, b) { return dist(a, o0) - dist(b, o0); })[0];
        if (!sz) return;
        var mult = 1, mc = /^([0-9]+)-R?PL-/.exec(sz.text) || /^([0-9]+)G\.PL-/.exec(sz.text) || /^([0-9]+)(?=G?PL-)/.exec(sz.text); if (mc) mult = parseInt(mc[1], 10);   // 「3-RPL-6」= 3枚、「2G.PL-6」= GPL-6 が2枚(2026-11-24 ユーザー説明、EA2-1C-06 NCN1)
        var st = sz.text.replace(/^[0-9]+-R?PL-/, 'PL-').replace(/^[0-9]+(?=G?PL-)/, '').replace(/^[0-9]*G\.PL-/, 'GPL-').replace(/^.*?((?:G?PL|FB)-)/, '$1');
        var mm2 = /x([0-9]+)面/.exec(st); if (mm2) { mult = parseInt(mm2[1], 10); st = st.replace(/x[0-9]+面.*$/, ''); }   // 「FB-90x12x4面」= 4枚
        var m = /^((?:G?PL|FB)-[0-9.]+(?:x[φ0-9.]+)*)/.exec(st);
        if (!m) return;
        var size = m[1];
        usedSizes.push(sz);
        var n = occ.length * mult;
        // 断面図の中のマーク → その断面の旗がある図で、同じ板の数を数える
        var sec = sectionOf(occ[0], titles);
        if (sec) {
          // 柱の図面の旗は文字のそばに縦線が無い(A断面の E・F)。断面の記号と同じ1文字で、見出しではなく、その断面の図の外にあり、同じ行のすぐ横(250以内)にほかの文字が無いもの
          var flags = T.filter(function (t) {
            if (t.text !== sec.letter || titles.some(function (x) { return x.letter === t.text && Math.abs(x.y - t.y) < 10; })) return false;
            if ((sectionOf(t, titles) || {}).letter === sec.letter) return false;
            return !T.some(function (u) { return u !== t && Math.abs(u.y - t.y) < 60 && Math.abs(u.x - t.x) < 250; });
          });
          var th = parseFloat((/-([0-9.]+)/.exec(size) || [])[1]);
          var dims = (secInfo[sec.letter] && secInfo[sec.letter].dimT2 || []).map(function (d) { return parseFloat(d.text); });
          if (flags.length && th && dims.length) {
            // 板 = 板厚だけ離れた平行な同じ長さの2本の線(長さ50以上)。その断面(E・F)自身の図の線は除く
            // 平行な同じ長さの2本の線の組は、断面の記号と板厚ごとに1回だけ求める(マークごとに作り直さない)。長さ順に並べ、長さの差が1を超えたら打ち切る
            var pk = sec.letter + '|' + th;
            var allPairs = pairCache[pk];
            if (!allPairs) {
              var cand = L.map(function (l) { return { l: l, len: Math.hypot(l[2] - l[0], l[3] - l[1]) }; })
                .filter(function (c) { return c.len >= 50 && (sectionOf({ x: (c.l[0] + c.l[2]) / 2, y: (c.l[1] + c.l[3]) / 2 }, titles) || {}).letter !== sec.letter; });
              cand.forEach(function (c, k) { c.k = k; });
              var byLen = cand.slice().sort(function (p, q) { return p.len - q.len; });
              var found = [];
              for (var ia = 0; ia < byLen.length; ia++) {
                var A = byLen[ia], a = A.l, la = A.len, ux = (a[2] - a[0]) / la, uy = (a[3] - a[1]) / la;
                for (var ib = ia + 1; ib < byLen.length && byLen[ib].len - la <= 1; ib++) {
                  var B = byLen[ib], b = B.l, lb = B.len;
                  if (Math.abs(ux * (b[3] - b[1]) / lb - uy * (b[2] - b[0]) / lb) > 0.01) continue;   // 平行
                  var mx = (b[0] + b[2] - a[0] - a[2]) / 2, my = (b[1] + b[3] - a[1] - a[3]) / 2;
                  if (Math.abs(Math.abs(mx * uy - my * ux) - th) > 1 || Math.abs(mx * ux + my * uy) > 5) continue;
                  // 前と同じ組・同じ向き(元の線の順で前にある線を a とする)で値を作る
                  var P = A.k < B.k ? A : B, Q = A.k < B.k ? B : A, pl = P.l, ql = Q.l;
                  found.push({ k1: P.k, k2: Q.k, x: (pl[0] + pl[2] + ql[0] + ql[2]) / 4, y: (pl[1] + pl[3] + ql[1] + ql[3]) / 4, len: Math.round(P.len * 10) / 10 });
                }
              }
              found.sort(function (p, q) { return p.k1 - q.k1 || p.k2 - q.k2; });   // 前と同じ順番(元の線の順)
              allPairs = pairCache[pk] = found;
            }
            // 数える板は長さが断面図の寸法と1.5%以内のもの
            var pairs = allPairs.filter(function (q) { return dims.some(function (d) { return Math.abs(q.len - d) <= d * 0.015; }); });
            // 旗に一番近い板の長さの板をすべて数える(旗が指す図の中の同じ板)
            var near = pairs.slice().sort(function (a, b) { return Math.min.apply(null, flags.map(function (f) { return dist(f, a); })) - Math.min.apply(null, flags.map(function (f) { return dist(f, b); })); })[0];
            if (near && Math.min.apply(null, flags.map(function (f) { return dist(f, near); })) < 1500) {
              // 同じ図の板だけ: 旗に一番近い板から、800以内に続いて並ぶ同じ長さの板(B断面の図にも同じリブが描かれているので、そちらは数えない)
              //   つながりは長さに関係なくすべての板でたどり(角の短いリブ F は互いに離れているが、長いリブ E がつなぐ)、その中の同じ長さの板を数える
              var grp = [near], added = true;
              while (added) { added = false; allPairs.forEach(function (q) { if (grp.indexOf(q) < 0 && grp.some(function (g) { return dist(g, q) <= 800; })) { grp.push(q); added = true; } }); }
              var cnt = grp.filter(function (q) { return Math.abs(q.len - near.len) <= 0.5; }).length;
              if (cnt > n) n = cnt * mult;
            }
          }
        }
        // 備考(2026-11-24、EA2-1C-09): 断面の副題(「(水切り板)」「(ササラ受)」。<空気抜き…> は除く)と、符号の番号のすぐあとの M = めっき(梁と同じ決まり)
        var notes = [];
        if (sec && sec.sub && !/空気抜き/.test(sec.sub)) notes.push(sec.sub);
        if (/[0-9][A-Z]?M[A-Z]?$/.test(mk)) notes.push('めっき');   // 末尾の M = めっき(番号のあとに英字が1つ入るものも。2026-11-27)
        out.push({ size: size, name: mk, n: n, note: notes.join('・') });
      });
      // 形鋼の表記のそばに長さ「L=250」があるもの(2026-11-27、N1C-11 F断面「L=250 L-75x75x6」「L=210 L-150x90x9」、N1C-12・13「C-100x50x20x3.2 L=500 間仕切り下地」):
      // 表記1つ = 1本、長さ = L= の数字。L= は表記の左(同じ高さ・800以内)か真下(200以内)。備考 = 表記と同じ引出線の文字のまとまり(sameTextGroup)の「…下地」「デッキ受け」、
      // 無ければ表記の断面の副題、それも無ければ同じ形鋼の表記のそば(700以内。N1C-11 の X-X は 627)の「デッキ受け」・副題「デッキ受け」の断面に同じ形鋼があれば デッキ受け
      var lEqDone = {};
      T.filter(function (t) { return RE_SHAPE.test(t.text) || /^\[-[0-9]/.test(t.text); }).forEach(function (t) {
        var lq = lenLabelOf(T, t);
        if (!lq) return;
        var nt = T.find(function (u) { return /(下地|^デッキ受け)$/.test(u.text) && sameTextGroup(L, t, u); });
        var note = nt ? nt.text : '';
        if (!note) { var sl = (sectionOf(t, titles) || {}).letter; note = (sl && secInfo[sl] && secInfo[sl].title.sub) || ''; }
        if (!note && (T.some(function (o) { return o.text === t.text && T.some(function (u) { return /^デッキ受け/.test(u.text) && dist(u, o) <= 700; }); }) ||
            Object.keys(secInfo).some(function (k) { return secInfo[k].title.sub === 'デッキ受け' && secInfo[k].shapes.indexOf(t.text) >= 0; }))) note = 'デッキ受け';
        lEqDone[t.text] = 1;
        // 本数(2026-11-27 ユーザー指示「間仕切り下地C-100は2つ」、N1C-13 B断面): 表記の引出線(表記の下の横線)からつながる横の線に
        // 600 間隔で縦の線が下がり、そのうち斜めの短い線(2本以上)の印が付いた縦の線が形鋼1本。印が無ければ1本(N1C-12 は1か所)
        var nShape = 1, h0 = L.find(function (l) { return Math.abs(l[1] - l[3]) < 0.5 && t.y - l[1] > -20 && t.y - l[1] < 80 && Math.min(l[0], l[2]) - 60 <= t.x && Math.max(l[0], l[2]) >= t.x - 60; });
        if (h0) {
          var hy = h0[1], cx0 = Math.min(h0[0], h0[2]), cx1 = Math.max(h0[0], h0[2]), grown = true;
          while (grown) {
            grown = false;
            L.forEach(function (l) {
              if (Math.abs(l[1] - hy) > 1 || Math.abs(l[3] - hy) > 1) return;
              var a = Math.min(l[0], l[2]), b = Math.max(l[0], l[2]);
              if (b < cx0 - 2 || a > cx1 + 2 || (a >= cx0 && b <= cx1)) return;
              cx0 = Math.min(cx0, a); cx1 = Math.max(cx1, b); grown = true;
            });
          }
          var marks = L.filter(function (v) {
            if (Math.abs(v[0] - v[2]) > 0.5 || v[0] < cx0 - 2 || v[0] > cx1 + 2 || (Math.abs(v[1] - hy) > 5 && Math.abs(v[3] - hy) > 5)) return false;
            return L.filter(function (l) {
              var dx = Math.abs(l[0] - l[2]), dy = Math.abs(l[1] - l[3]);
              return dx > 10 && dy > 10 && Math.hypot(dx, dy) < 150 && [[l[0], l[1]], [l[2], l[3]]].some(function (e) { return Math.abs(e[0] - v[0]) < 3 && e[1] >= Math.min(v[1], v[3]) - 3 && e[1] <= Math.max(v[1], v[3]) + 3; });
            }).length >= 2;
          }).length;
          if (marks >= 1) nShape = marks;
        }
        out.push({ size: t.text, name: lenVal(lq), n: nShape, note: note });
      });
      // 「デッキ受け」と重なって書かれた山形鋼の表記で、断面図の中でも L= も無いもの(2026-11-27 ユーザー指示、N1C-13 X-X の L-75x75x6 = 219.7):
      // 引出線の先の、山形鋼を横から見た絵(同じ長さの平行な2本の線で、間が板厚)の長さで1本
      T.filter(function (t) { return /^L-[0-9.]+x[0-9.]+x[0-9.]+$/.test(t.text) && !sectionOf(t, titles) && T.some(function (u) { return u.text === 'デッキ受け' && dist(u, t) < 60; }); }).forEach(function (t) {
        if (lenLabelOf(T, t)) return;
        var len2 = angleSideLen(t, t.text);
        if (len2) out.push({ size: t.text, name: len2, n: 1, note: 'デッキ受け' });
      });
      // 柱の図面の形鋼の断面(ア・イ の L-75x75x6。2026-11-20 ユーザー指示「アイ断面があるのでそちらのL-75も拾って欲しい」):
      // 本数 = 図の中のその断面の旗の数 × 断面図の表記の数。長さ = 断面図に長さの寸法が無いので、旗のそば(1000以内)に描かれた線(300〜3000)で一番多い長さ(C断面の八角形の斜めの辺 707.1)
      Object.keys(secInfo).forEach(function (L1) {
        var si = secInfo[L1];
        Array.from(new Set(si.shapes.filter(function (x) { return (/^L-/.test(x) || /^\[-/.test(x)) && !lEqDone[x]; }))).forEach(function (shape) {   // 溝形鋼「[-100x50x5x7.5」も(2026-11-25、WA2-1C-06 D断面)。L= で拾った形鋼は除く
          var flagsFor = function (K) { return T.filter(function (t) {
            if (t.text !== K || titles.some(function (x) { return x.letter === t.text && Math.abs(x.y - t.y) < 10; })) return false;
            if ((sectionOf(t, titles) || {}).letter === K) return false;
            // そばの文字が別の旗(英字1文字)なら旗のまま(2026-11-27、N1C-13: D断面の中に旗 c・f・g・e が並ぶ)
            if (T.some(function (u) { return u !== t && !/^[A-Za-z]$/.test(u.text) && Math.abs(u.y - t.y) < 60 && Math.abs(u.x - t.x) < 250; })) return false;
            // 立面図の左に縦に並ぶ高さの記号(F・E・D・C・B・A。同じ x に英字1文字が3つ以上)は旗ではない(2026-11-25、WA2-1C-04)
            return T.filter(function (u) { return /^[A-Z]$/.test(u.text) && Math.abs(u.x - t.x) < 5; }).length < 3;
          }); };
          var flags = flagsFor(L1);
          if (!flags.length) { pushLeaderBoxes(shape, L1); return; }
          // 旗がほかの断面図の中にあり、その断面図に同じ形鋼の表記があるときは、そちらで数えている(2026-11-25、WA2-1C-06: B断面の中の旗 a の a断面 = B断面の L-65x65x6 と同じ山形鋼)
          if (flags.every(function (f) {
            return titles.some(function (ps) { var dy = f.y - ps.y, dx = Math.abs(f.x - (ps.x + ps.sx) / 2); return ps.letter !== L1 && dy > 0 && dy <= 2800 && dx <= 2500 && secInfo[ps.letter] && secInfo[ps.letter].shapes.indexOf(shape) >= 0; });   // 旗 a は B断面の見出しから左へ約1950(sectionOf の範囲の外)
          })) return;
          // 断面図の表記の引出線の先に、山形鋼を横から見た絵(同じ長さの平行な2本の線で、間が板厚)があればその長さ
          // (2026-11-27、N1C-6 c断面 デッキ受け L-75x75x6: 397。旗 c は C断面の中にあり、旗のそばの線では長さが分からない)
          var thk = parseFloat((/^L-[0-9.]+x[0-9.]+x([0-9.]+)$/.exec(shape) || [])[1]);
          // 表記の断面 = sectionOf(2026-12-21。前は「表記の下の一番近い見出し」で決め直していた〈N1C-12 の g・h断面の L-75x75x6 が両方 h断面になっていた〉。
          // 範囲のすぐ外の文字も断面の図で決めるようになり、g断面の表記が g断面に入る。決め直すと g断面の山形鋼を g・h の両方で数えるため、sectionOf だけにした)
          var secOfLab = function (t) { return (sectionOf(t, titles) || {}).letter; };
          var sideOf = function (t) { return angleSideLen(t, shape); };
          // 表記1つずつ: 長さ = その表記の絵、本数 = その表記の断面の旗の数(N1C-12: g断面 369.3・h断面 453.2 が secInfo では同じ h断面に入る)
          var labs = thk ? T.filter(function (t) { return t.text === shape && ((sectionOf(t, titles) || {}).letter === L1 || secOfLab(t) === L1); }) : [];
          var sides = labs.map(function (t) { var K = secOfLab(t); return { len: sideOf(t), K: K, nf: K === L1 ? flags.length : flagsFor(K).length }; });
          if (sides.length && sides.every(function (o) { return o.len && o.nf; })) {
            sides.forEach(function (o) { out.push({ size: shape, name: o.len, n: o.nf, note: (secInfo[o.K] && secInfo[o.K].title.sub) || si.title.sub || '' }); });
            return;
          }
          var cnt = {};
          L.forEach(function (l) {
            var len = Math.hypot(l[2] - l[0], l[3] - l[1]); if (len < 300 || len > 3000) return;
            var mid = { x: (l[0] + l[2]) / 2, y: (l[1] + l[3]) / 2 };
            if (!flags.some(function (f) { return dist(f, mid) <= 1000; })) return;
            var k = (Math.round(len * 10) / 10).toFixed(1); cnt[k] = (cnt[k] || 0) + 1;
          });
          var best = Object.keys(cnt).sort(function (a, b) { return cnt[b] - cnt[a]; })[0];
          if (!best) return;
          var nLab = si.shapes.filter(function (x) { return x === shape; }).length;
          out.push({ size: shape, name: parseFloat(best), n: flags.length * nLab, note: si.title.sub || '' });
        });
      });
      // 旗の無い断面図の中の形鋼(2026-11-25、WA2-1C-04 B断面の L-65x65x6): 表記の引出線の先の小さな箱(長さ x 脚)が1本ずつ。
      // 本数 = 先が箱に当たる引出線の数、長さ = 箱の長い辺(脚の長さより長いもの。150)。箱の長さが食い違うときは拾わない
      function pushLeaderBoxes(shape, L1) {
        var leg = parseFloat((/^(?:L|\[)-([0-9.]+)/.exec(shape) || [])[1]);
        T.filter(function (t) { return t.text === shape && ((sectionOf(t, titles) || {}).letter === L1); }).forEach(function (t) {   // その断面図の表記だけ
          var lens = [];
          L.forEach(function (l) {
            if (Math.abs(l[1] - l[3]) < 100) return;   // 斜め・縦の引出線だけ
            var a = [l[0], l[1]], b = [l[2], l[3]];
            if (Math.hypot(b[0] - t.x, b[1] - t.y) < Math.hypot(a[0] - t.x, a[1] - t.y)) { var c = a; a = b; b = c; }
            if (Math.hypot(a[0] - t.x, a[1] - t.y) > 30) return;
            var segD = function (m) { var dx = m[2] - m[0], dy = m[3] - m[1], q = Math.max(0, Math.min(1, ((b[0] - m[0]) * dx + (b[1] - m[1]) * dy) / (dx * dx + dy * dy || 1))); return Math.hypot(m[0] + q * dx - b[0], m[1] + q * dy - b[1]); };
            var lenOf = function (m) { return Math.round(Math.hypot(m[2] - m[0], m[3] - m[1]) * 10) / 10; };
            var cand = L.filter(function (m) {
              if (Math.hypot(m[0] - t.x, m[1] - t.y) < 30 || Math.hypot(m[2] - t.x, m[3] - t.y) < 30) return false;   // 表記から出るほかの引出線は除く
              var v = lenOf(m); return v > leg + 1 && v <= leg * 4;   // 脚より長く脚の4倍以下(B断面のフランジ 745 は箱ではない)
            });
            // 長さ = 引出線の先から40以内を通る線で一番長いもの(箱の長い辺)。
            // そばの平行な線で、端がそろっていてもっと長いものがあればそちら(2026-11-25 ユーザー指示、WA2-1C-06 D断面: L-100x100x7 は柱面からの 195。[-100x50x5x7.5 は 165)
            var near = cand.filter(function (m) { return segD(m) <= 40; }).sort(function (x, y) { return lenOf(y) - lenOf(x); });
            if (!near.length) return;
            var base = near[0], hz = Math.abs(base[1] - base[3]) < 1, vt = Math.abs(base[0] - base[2]) < 1;
            var ends = hz ? [base[0], base[2]] : [base[1], base[3]];
            cand.forEach(function (m) {
              if (segD(m) > leg || lenOf(m) <= lenOf(base)) return;
              if (!((hz && Math.abs(m[1] - m[3]) < 1) || (vt && Math.abs(m[0] - m[2]) < 1))) return;
              var me = hz ? [m[0], m[2]] : [m[1], m[3]];
              if (me.some(function (e) { return ends.some(function (f) { return Math.abs(e - f) < 1; }); })) base = m;
            });
            lens.push(lenOf(base));
          });
          if (lens.length && lens.every(function (v) { return v === lens[0]; })) out.push({ size: shape, name: lens[0], n: lens.length, note: '' });
        });
      }
      // GEN レイヤの「L-270」(2026-11-20 ユーザー説明、EB1-0C-04): 親綱掛けフックの断面の K-9 が2本、長さ270。
      // 書き方は形鋼と同じ: サイズ = そば(1500以内)の「K-9」、切板名(長さ)= 270、本数 = その図の中の「K-9」の数、備考 = そばの見出し(「…フック」など。1000以内)
      T.filter(function (t) { return t.lay === genNo && /^L[-=][0-9.]+$/.test(t.text); }).forEach(function (t) {   // 「L=220」も同じ(2026-11-25、WA2-1C-04)
        var bar = T.filter(function (u) { return /^[A-Z]{1,2}-[0-9.]+$/.test(u.text) && !/^(L|C|H|PL|FB)-/.test(u.text) && dist(u, t) <= 1500; }).sort(function (a, b) { return dist(a, t) - dist(b, t); })[0];
        if (!bar) return;
        var ttl = T.filter(function (u) { return /フック|ピース|金物/.test(u.text) && dist(u, t) <= 1000; }).sort(function (a, b) { return dist(a, t) - dist(b, t); })[0];
        // 本数 = その図(見出しの上 2500・左右 1500 以内)の中の「K-9」の数(柱の立面図の K-9 は数えない)。見出しが無ければ L-270 から1500以内
        var nBar = T.filter(function (u) { return u.text === bar.text && (ttl ? u.y > ttl.y && u.y - ttl.y < 2500 && Math.abs(u.x - ttl.x) < 1500 : dist(u, t) <= 1500); }).length;
        out.push({ size: bar.text, name: parseFloat(t.text.slice(2)), n: nBar, note: ttl ? ttl.text : '' });
      });
      // GEN に長さ(L-270)が無い親綱掛けフック(2026-11-24 ユーザー指示「入れるようにします」、EA2-1C-02・EB2-1C-03 の1節柱):
      // 見出し「親綱掛けフック」の図(見出しの上 2500・左右 1500 以内)の中の「K-9」の数。長さは図面に無いので空欄
      if (!out.some(function (it) { return /フック/.test(it.note); })) {
        T.filter(function (u) { return /^親綱掛けフック$/.test(u.text); }).slice(0, 1).forEach(function (ttl) {
          var inFig = T.filter(function (u) { return /^K-[0-9]+$/.test(u.text) && u.y > ttl.y && u.y - ttl.y < 2500 && Math.abs(u.x - ttl.x) < 1500; });
          if (!inFig.length) return;
          var bar = inFig[0].text;
          out.push({ size: bar, name: '', n: inFig.filter(function (u) { return u.text === bar; }).length, note: ttl.text });
        });
      }
      // デッキ受けの「FB-6x50x440」(2026-11-24 ユーザー説明「FB-6x50x440これはデッキ受けです。FB-6x50長さ440が2枚」、EA2-1C-02 D断面の小梁 CG1000A の両側):
      // 柱の図面で、GEN のマークのサイズに使っていない「FB-幅x厚x長さ」の表記1つ = 1枚。サイズ FB-6x50・切板名(長さ)440・備考 デッキ受け
      //   EB1-0C-04(C断面の梁3か所×2 = 6)・EB2-0C-05(4か所×2 = 8)も同じ描き方
      T.filter(function (u) {
        if (!/^FB-[0-9.]+x[0-9.]+x[0-9.]+$/.test(u.text) || usedSizes.indexOf(u) >= 0) return false;
        // 「現場付け」と書かれたもの(表記の右横 300 以内・同じ高さ)は拾わない(2026-11-26 ユーザー指示、26-14 N1C-2 の FB-6x65x295)
        return !T.some(function (k) { return /^現場付け?$/.test(k.text) && k.y - u.y < 30 && k.y - u.y > -120 && k.x - u.x > -50 && k.x - u.x < 300; });   // 表記のすぐ下(120以内)も(N1C-12 の FB-6x65x295 の 77 下)
      }).forEach(function (u) {
        var m = /^(FB-[0-9.]+x[0-9.]+)x([0-9.]+)$/.exec(u.text);
        out.push({ size: m[1], name: parseFloat(m[2]), n: 1, note: 'デッキ受け' });
      });
      // 仕口の上フランジの上に立つさや管(2026-11-20 ユーザー説明、EB2-0C-05): 立面図に縦書きの「K-11」とそばの長さの寸法「190」。
      // サイズの表記は無いので、サイズ = K-11、切板名(長さ)= そば(400以内)の数字だけの寸法、本数 = 図面の中のその「K-11」の数、備考 = サヤ管。
      // 親綱掛けフックの K-9(上の L-270 の部材と同じ記号)は数えない。レイヤは見ない(図面では「-親綱ピース」になっているが間違い = ユーザー説明)
      var hookBars = out.filter(function (it) { return /フック/.test(it.note); }).map(function (it) { return it.size; });
      var kMarks = T.filter(function (t) { return /^K-[0-9]+$/.test(t.text) && hookBars.indexOf(t.text) < 0; });
      Array.from(new Set(kMarks.map(function (t) { return t.text; }))).forEach(function (mk) {
        var occ = kMarks.filter(function (t) { return t.text === mk; });
        // 長さ = 同じ向きの数字で、文字の箱の中央どうしが一番近いもの(高さの6倍以内)(2026-12-19 置き換え。前は記録の座標で400以内。
        // 縦書きの K-11 は中央で測ると横書きの 350 が近くなるので、縦書きの 190 と同じ向きのものに限る。回帰で 4.4〜25倍なら同じ答え)
        var lens = occ.map(function (t) { var d = T.filter(function (u) { return /^[0-9]+(\.[0-9]+)?$/.test(u.text) && sameDir(u, t) && midDist(u, t) <= 6 * tbH(t); }).sort(function (a, b) { return midDist(a, t) - midDist(b, t); })[0]; return d ? parseFloat(d.text) : null; });
        if (lens.some(function (x) { return !x; }) || lens.some(function (x) { return x !== lens[0]; })) return;   // 長さが分からない・食い違うときは拾わない
        out.push({ size: mk, name: lens[0], n: occ.length, note: 'サヤ管' });
      });
      // 樋受け下地(2026-11-25 ユーザー指示「樋受け下地の PL-9x100x100 で6か所拾って」、WA2-1C-06):
      // 見出し「樋受け下地」の図(見出しの上 2500・左右 1500 以内)の「PL-厚x幅x長さ」1種類。か所の数 = 立面図の、樋受け下地のレイヤの
      // 板の幅の半分の寸法(50)が上下に2つ並ぶ組の数(板は描かれず「50/50」の寸法だけ。高さ 6266・5066・3866・2666・1466・466 の6か所)
      T.filter(function (u) { return /^樋受け下地$/.test(u.text); }).some(function (ttl) {
        var lab = T.find(function (u) { return /^PL-[0-9.]+x[0-9.]+x[0-9.]+$/.test(u.text) && u.y > ttl.y && u.y - ttl.y < 2500 && Math.abs(u.x - ttl.x) < 1500; });
        if (!lab) return false;
        var half = String(parseFloat(lab.text.split('x')[1]) / 2);
        var hl = P.layers.findIndex(function (n) { return /樋受け/.test(n); }) + 1;
        var ds = T.filter(function (u) { return u.text === half && (!hl || u.lay === hl); });
        var nPos = ds.filter(function (u) { return ds.some(function (v) { return v !== u && Math.abs(v.x - u.x) < 5 && u.y - v.y > 0 && u.y - v.y < 80; }); }).length;
        if (!nPos) return false;
        out.push({ size: lab.text, name: '', n: nPos, note: '樋受け下地' });
        return true;
      });
      // 同じサイズ・切板名(長さ)・備考は1行に(ア・イ の L-75x75x6 707.1 → 4本)
      var merged = [];
      out.forEach(function (it) { var m = merged.find(function (x) { return x.size === it.size && x.name === it.name && x.note === it.note; }); if (m) m.n += it.n; else merged.push(it); });
      return merged;
    }
    if (sayaCounted) { excluded.delete('サヤ管'); result.included.push('サヤ管'); }   // サイズ・長さ・本数が分かったので金物リストに入れた(お知らせで「抽出しました」と出す)
    result.excluded = Array.from(excluded);
    return result;
  }

  // ---------- 並べ替え(Excel・画面共通) ----------
  function kindOf(size) { return /^GPL-/.test(size) ? 'GPL' : (/^PL-/.test(size) ? 'PL' : 'STEEL'); }
  // 空の文字(スリーブ 150S のように切板名が空欄)でも止まらないように(2026-11-21。以前は空欄どうしを比べると match が null で止まった)
  function natKey(v) { return (String(v).match(/\d+|\D+/g) || []).map(function (t) { return /^\d+$/.test(t) ? [0, parseInt(t, 10)] : [1, t]; }); }
  function cmpNat(a, b) {
    var x = natKey(a), y = natKey(b);
    for (var i = 0; i < Math.min(x.length, y.length); i++) {
      if (x[i][0] !== y[i][0]) return x[i][0] - y[i][0];
      if (x[i][1] < y[i][1]) return -1; if (x[i][1] > y[i][1]) return 1;
    }
    return x.length - y.length;
  }
  var KORD = { GPL: 0, PL: 1, STEEL: 2 };
  function cmpItem(a, b) {
    var ka = kindOf(a.size), kb = kindOf(b.size);
    if (ka !== kb) return KORD[ka] - KORD[kb];
    if (ka === 'STEEL') {
      var fa = /^FB-/.test(a.size) ? 0 : 1, fb = /^FB-/.test(b.size) ? 0 : 1;
      if (fa !== fb) return fa - fb;
      if (a.size !== b.size) return a.size < b.size ? -1 : 1;
      return cmpNat(a.name, b.name);
    }
    var ta = thickOf(a.size), tb = thickOf(b.size);
    if (ta !== tb) return ta - tb;
    if (a.size !== b.size) return a.size < b.size ? -1 : 1;
    return cmpNat(a.name, b.name);
  }

  // 出力の行の写し(BH の表記から作った板の印 bh、板厚の候補 tOpts〈2026-12-16〉も残す。2026-12-10)
  function copyItem(it) { var o = { size: it.size, name: it.name, n: it.n, note: it.note }; if (it.bh) o.bh = true; if (it.tOpts) o.tOpts = it.tOpts.slice(); return o; }
  var api = { parse: parse, extract: extract, parentZubanOf: parentZubanOf, kindOf: kindOf, cmpItem: cmpItem, cmpNat: cmpNat };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.KanamonoExtract = api;
})(typeof window !== 'undefined' ? window : this);
