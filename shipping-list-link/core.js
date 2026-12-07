/* 照合・リンク付与のコア処理(ブラウザ/Node共通)。
 * 行の中の英数字トークンを総当たりし、(図番, 製品名)がマスタと完全一致したら製品名にリンクを付ける。 */
(function (root) {
  var TOKEN_RE = /[A-Za-z0-9][A-Za-z0-9\-_.\/]*/g;
  var TOKEN_JP_RE = /[A-Za-z0-9][A-Za-z0-9\-_.\/]*[぀-ヿ一-鿿]+/g;

  function charWeight(ch) {
    var c = ch.charCodeAt(0);
    if (c < 0x80 || (c >= 0xff61 && c <= 0xff9f)) return 0.55;
    return 1;
  }

  // item内の[start,end)に対応するx範囲を、全角1/半角0.55の重みで按分して求める
  function spanX(item, start, end) {
    var s = item.str, tot = 0, a = 0, b = 0, i;
    for (i = 0; i < s.length; i++) {
      var w = charWeight(s[i]);
      if (i === start) a = tot;
      tot += w;
      if (i + 1 === end) b = tot;
    }
    var x = item.transform[4], width = item.width || 0;
    return { x0: x + width * (a / tot), x1: x + width * (b / tot) };
  }

  function clusterRows(items) {
    var arr = items.filter(function (it) { return it.str && it.str.trim(); })
      .sort(function (p, q) { return q.transform[5] - p.transform[5]; });
    var rows = [], cur = null;
    arr.forEach(function (it) {
      var y = it.transform[5], h = it.height || 8;
      if (cur && Math.abs(cur.y - y) <= Math.max(2, h * 0.4)) cur.items.push(it);
      else { cur = { y: y, items: [it] }; rows.push(cur); }
    });
    return rows;
  }

  function rowTokens(row) {
    var toks = [];
    row.items.forEach(function (it) {
      [TOKEN_RE, TOKEN_JP_RE].forEach(function (re) {
        re.lastIndex = 0;
        var m;
        while ((m = re.exec(it.str))) {
          var sp = spanX(it, m.index, m.index + m[0].length);
          toks.push({ text: m[0], x0: sp.x0, x1: sp.x1, y: it.transform[5], h: it.height || 8 });
        }
      });
    });
    return toks;
  }

  // 図番の「形」(数字→9, 英大文字→A, 英小文字→a)。マスタの図番と同じ形のトークンを図番らしいとみなす
  function shape(t) { return t.replace(/[0-9]/g, '9').replace(/[A-Z]/g, 'A').replace(/[a-z]/g, 'a'); }

  function encodeUri(u) {
    return u.replace(/[^\x21-\x7e]/g, function (c) { return encodeURIComponent(c); })
      .replace(/\(/g, '%28').replace(/\)/g, '%29');
  }

  // 加工予定表: 1行に日付ごとの列(製品名・台数・重量・図番)が並ぶ。同じ列の「製品名 台数 重量 図番」だけを組にして照合し、
  // 付かなかった列(図番らしい語があるのにマスタに完全一致が無い)を列単位でNGに数える。図番が空・「バリ取り」等は対象外
  // ページが回転(/Rotate 90等)していても、表示上の座標(viewport)で行・列を判定し、リンクは元のページ座標に置く
  function schedTokens(items, vp) {
    var T = vp.transform, toks = [];
    function disp(x, y) { return { X: T[0] * x + T[2] * y + T[4], Y: T[1] * x + T[3] * y + T[5] }; }
    items.forEach(function (it) {
      if (!it.str || !it.str.trim()) return;
      var m = it.transform, a = m[0], b = m[1], c = m[2], d = m[3];
      var ul = Math.sqrt(a * a + b * b) || 1, vl = Math.sqrt(c * c + d * d) || 1;
      var ux = a / ul, uy = b / ul, vx = c / vl, vy = d / vl, h = it.height || vl;
      var re = /[A-Za-z0-9][A-Za-z0-9\-_.\/]*/g, mt;
      while ((mt = re.exec(it.str))) {
        // spanX は水平前提のため、item の向きに沿った長さ(0〜width)を文字幅の重みで按分する
        var w = it.width || 0, tot = 0, p0 = 0, p1 = 0, i;
        for (i = 0; i < it.str.length; i++) { if (i === mt.index) p0 = tot; tot += charWeight(it.str[i]); if (i + 1 === mt.index + mt[0].length) p1 = tot; }
        var s0 = w * p0 / tot, s1 = w * p1 / tot;
        var lo = -0.25 * h, hi = 0.85 * h;
        var pts = [[s0, lo], [s1, lo], [s0, hi], [s1, hi]].map(function (q) { return [m[4] + ux * q[0] + vx * q[1], m[5] + uy * q[0] + vy * q[1]]; });
        var xs = pts.map(function (q) { return q[0]; }), ys = pts.map(function (q) { return q[1]; });
        var ds = disp(m[4] + ux * s0, m[5] + uy * s0), de = disp(m[4] + ux * s1, m[5] + uy * s1);
        toks.push({ text: mt[0], X0: Math.min(ds.X, de.X), X1: Math.max(ds.X, de.X), Y: ds.Y, h: h,
          rect: [Math.min.apply(null, xs), Math.min.apply(null, ys), Math.max.apply(null, xs), Math.max.apply(null, ys)],
          ul: [m[4] + ux * s0 + vx * lo, m[5] + uy * s0 + vy * lo, m[4] + ux * s1 + vx * lo, m[5] + uy * s1 + vy * lo] });
      }
    });
    return toks;
  }
  function schedRows(toks) {
    toks.sort(function (p, q) { return p.Y - q.Y; });
    var rows = [], cur = null;
    toks.forEach(function (t) {
      if (cur && Math.abs(cur.Y - t.Y) <= Math.max(1, t.h * 0.4)) cur.toks.push(t);
      else { cur = { Y: t.Y, toks: [t] }; rows.push(cur); }
    });
    rows.forEach(function (r) { r.toks.sort(function (p, q) { return p.X0 - q.X0; }); });
    return rows;
  }
  function scheduleRows(items, vp, links, shapes, zset, stats, annots, pn, mapUri) {
    schedRows(schedTokens(items, vp)).forEach(function (row) {
      var u = row.toks;
      stats.rows++;
      for (var i = 0; i + 3 < u.length; i++) {
        var n = u[i], q = u[i + 1], w = u[i + 2], z = u[i + 3];
        if (!/^\d+$/.test(q.text) || !/^\d+\.\d+$/.test(w.text) || z.X0 - w.X1 > 45) continue;   // 同じ列の「製品名 台数 重量 図番」だけ
        if (z.text.indexOf('-') < 0 || !shapes[shape(z.text)]) continue;
        var v = links[z.text + '\t' + n.text];
        // 重複(マスタに複数リンク)はリンクを付けないので、通常の出荷リストと同じくNGにも数える
        if (Array.isArray(v)) { stats.dup++; stats.ng++; stats.partial.push({ page: pn, zuban: z.text, name: n.text, reason: '重複' }); continue; }
        if (v) { annots.push({ rect: n.rect, ul: n.ul, uri: mapUri(v) }); stats.linked++; continue; }
        stats.ng++;
        stats.partial.push({ page: pn, zuban: z.text, name: n.text, reason: zset[z.text] ? '製品名が不一致' : 'マスタに無い図番' });
      }
    });
  }

  // 文字化けの読み戻し: 文字コードの対応表(ToUnicode・cmap)が無いフォントで出力されたPDF(例: 仮想プリンタ「PDF reDirect」)は、
  // 英数字が一定の幅だけずれた別の文字(「1G-37」→「㻝㻳㻙㻟㻣」、または英数字・記号・制御文字「2C-X20Y2」→「\x14%\x0f:\x14\x12;\x14」)として取り出される。
  // フォントごとに、ずれ幅の候補(よく出る文字 − 数字・ハイフン)を試し、読み戻した語がマスタの図番・製品名に最も多く一致する幅を採る。
  // 2026-12-07〜 ずれた先が英数字・記号の場合(PDF reDirect v2 の工程会議資料)も対象にした。呼ぶのは文字のままの照合でリンク0件・NG0件のときだけ。
  // 図番と製品名が1つずつ以上一致したフォントだけを直す(英数字以外の文字=漢字などは戻せないので、そのまま残す)。直したら true
  function shiftBack(s, k) {
    var o = '';
    for (var i = 0; i < s.length; i++) { var d = s.charCodeAt(i) - k; o += d >= 0x20 && d <= 0x7e ? String.fromCharCode(d) : s[i]; }
    return o;
  }
  function repairGarbled(tcs, zset, nset) {
    var fonts = {};
    tcs.forEach(function (tc) { if (tc) tc.items.forEach(function (it) { if (it.str) (fonts[it.fontName] = fonts[it.fontName] || []).push(it); }); });
    var fixed = false;
    Object.keys(fonts).forEach(function (fn) {
      var items = fonts[fn], raw = items.map(function (it) { return it.str; }).join(' ');
      // 英数字が読めているフォントは対象外(正常なPDFは変えない)。ただし制御文字(0x01〜0x1F)を含むフォントは、数字・ハイフンが制御文字にずれた化け方なので対象にする
      if (/[A-Za-z0-9]/.test(raw) && !/[\x01-\x1f]/.test(raw)) return;
      var freq = {};
      for (var i = 0; i < raw.length; i++) { var c = raw.charCodeAt(i); if (c !== 0x20) freq[c] = (freq[c] || 0) + 1; }
      var top = Object.keys(freq).sort(function (a, b) { return freq[b] - freq[a] || a - b; }).slice(0, 15), seen = {}, best = null;
      top.forEach(function (c) {
        '0123456789-'.split('').forEach(function (t) {
          var k = +c - t.charCodeAt(0);
          if (!k || seen[k]) return;   // ずれ0(そのままの文字)は文字のままの照合で済んでいる
          seen[k] = 1;
          var zh = 0, nh = 0;
          items.forEach(function (it) {
            var m, d = shiftBack(it.str, k);
            TOKEN_RE.lastIndex = 0;
            while ((m = TOKEN_RE.exec(d))) { if (zset[m[0]]) zh++; if (nset[m[0]]) nh++; }
          });
          if (zh && nh && (!best || zh + nh > best.n)) best = { k: k, n: zh + nh };
        });
      });
      if (!best || best.n < 2) return;
      items.forEach(function (it) { it.str = shiftBack(it.str, best.k); });
      fixed = true;
    });
    return fixed;
  }

  // links: { "図番\t製品名": url | [url,...](重複) }
  // opts.mapUri(url): PDFに埋め込むリンク先の変換(省略時はマスタのURLそのまま)
  async function linkPdf(pdfjsLib, PDFLib, data, links, opts) {
    var mapUri = (opts && opts.mapUri) || function (u) { return u; };
    var doc = await pdfjsLib.getDocument({ data: new Uint8Array(data.slice(0)) }).promise;
    var out, stats;
    var zset = {}, nset = {}, shapes = {};
    Object.keys(links).forEach(function (k) { var p = k.split('\t'); zset[p[0]] = 1; nset[p[1]] = 1; shapes[shape(p[0])] = 1; });
    var tcs = [], vps = [], sched = [];
    try {
    var qs = [];
    for (var q0 = 1; q0 <= doc.numPages; q0++) qs.push(q0);
    await Promise.all(qs.map(async function (q) {   // 全ページのテキスト取得を並列化(結果は添字で格納するので順序は不変)
      var pj = await doc.getPage(q); vps[q] = pj.getViewport({ scale: 1 }); tcs[q] = await pj.getTextContent();
      sched[q] = tcs[q].items.map(function (it) { return it.str; }).join('').replace(/\s/g, '').indexOf('加工予定表') >= 0;   // タイトルは1文字ずつ分かれている場合がある
    }));
    await pass();
    // 図番らしい語が1つも無かったときだけ、文字化けを読み戻してもう一度照合する(読み戻せなければ結果はそのまま=詳細図の読み取りへ)
    if (stats.linked === 0 && stats.ng === 0 && repairGarbled(tcs, zset, nset)) {
      await pass();
      // 読み戻した PDF はタイトル「加工予定表」(漢字)が化けたまま見つからないことがある(2026-12-07〜)。
      // 加工予定表と判定できなかったページは、加工予定表(列ごと)としても照合し、リンクの多い方を採る(同数なら行ごとのまま)
      var asRow = stats.byPage, cand = sched.slice(), alt = false;
      for (var q1 = 1; q1 <= doc.numPages; q1++) if (!sched[q1]) { cand[q1] = true; alt = true; }
      if (alt) {
        var orig = sched; sched = cand;
        await pass();
        var asSched = stats.byPage;
        sched = orig.slice();
        for (var q2 = 1; q2 <= doc.numPages; q2++) if (!orig[q2] && asSched[q2] > asRow[q2]) sched[q2] = true;
        await pass();   // 採った方の組み合わせで作り直す(変更が無ければ1回目と同じ結果)
      }
    }
    } finally { doc.destroy(); }   // pdf.js のworker・ページ資源を解放(処理のたびに残らないように)
    return { bytes: await out.save(), stats: stats };

    async function pass() {
    out = await PDFLib.PDFDocument.load(data, { ignoreEncryption: true });
    stats = { pages: doc.numPages, linked: 0, dup: 0, ng: 0, partial: [], rows: 0, byPage: [] };
    for (var pn = 1; pn <= doc.numPages; pn++) {
      var pageStartLinked = stats.linked;
      // 「加工予定表」のタイトルがあるページは列単位、ほかのページ(同じPDFに綴じた出荷リストなど)は行単位で照合する(2026-11-02〜。以前は加工予定表のページだけを対象にしていた)
      var tc = tcs[pn];
      var page = out.getPage(pn - 1), annots = [];
      var rows = sched[pn] ? [] : clusterRows(tc.items);
      if (sched[pn]) scheduleRows(tc.items, vps[pn], links, shapes, zset, stats, annots, pn, mapUri);
      for (var r = 0; r < rows.length; r++) {
        var toks = rowTokens(rows[r]), done = {}, hasAny = false;
        stats.rows++;
        var rowStartLinked = stats.linked;
        // マスタに図番として在る語(zi)と製品名として在る語(nj)の組だけを調べる(全トークンの総当たりをしない。順序・結果は同じ)
        var zi = [], nj = [];
        toks.forEach(function (t, k) { if (zset[t.text]) zi.push(k); if (nset[t.text]) nj.push(k); });
        for (var a = 0; a < zi.length; a++) for (var b = 0; b < nj.length; b++) {
          var i = zi[a], j = nj[b];
          if (i === j || toks[i].text === toks[j].text) continue;
          var key = toks[i].text + '\t' + toks[j].text, v = links[key];
          if (!v) continue;
          hasAny = true;
          var t = toks[j], id = key + '@' + Math.round(t.x0) + ',' + Math.round(t.y);
          if (done[id]) continue;
          done[id] = 1;
          if (Array.isArray(v)) { stats.dup++; stats.partial.push({ page: pn, zuban: toks[i].text, name: t.text, reason: '重複' }); continue; }
          var rect = [t.x0, t.y - t.h * 0.25, t.x1, t.y + t.h * 0.85];
          annots.push({ rect: rect, ul: [rect[0], rect[1] + 0.5, rect[2], rect[1] + 0.5], uri: mapUri(v) });
          stats.linked++;
        }
        if (stats.linked === rowStartLinked) {
          // 図番らしい(マスタの図番と同じ形の)トークンがあるのにリンクが付かなかった行 = NG
          var z = toks.filter(function (t) { return shapes[shape(t.text)] && t.text.indexOf('-') >= 0; })[0];
          if (z) {
            stats.ng++;
            if (!hasAny) stats.partial.push({ page: pn, zuban: z.text, name: '', reason: zset[z.text] ? '製品名が不一致' : 'マスタに無い図番' });
          }
        }
      }
      annots.forEach(function (a) {
        var ctx = out.context, rect = a.rect;
        var act = ctx.obj({ S: 'URI', URI: PDFLib.PDFString.of(encodeUri(a.uri)) });
        var ann = ctx.obj({ Type: 'Annot', Subtype: 'Link', Rect: rect, Border: [0, 0, 0], A: act });
        page.node.addAnnot(ctx.register(ann));
        // リンクが付いた製品名は、青い下線で示す(文字色・背景は変えない)
        page.drawLine({ start: { x: a.ul[0], y: a.ul[1] }, end: { x: a.ul[2], y: a.ul[3] },
          thickness: 0.9, color: PDFLib.rgb(0, 0.2, 0.9) });
      });
      stats.byPage[pn] = stats.linked - pageStartLinked;
    }
    }
  }

  // マスタのリンク(file://192.168.1.2/share/….tdf)を、Webページ経由の起動リンク(open.html?p=…)に変換する
  function toOpenUrl(base, fileUrl) {
    var m = /^file:\/\/(.+)$/i.exec(fileUrl);
    if (!m) return fileUrl;
    var path;
    try { path = decodeURIComponent(m[1]); } catch (e) { path = m[1]; }
    return base + '?p=' + encodeURIComponent(path);
  }

  // 圧縮形式のリンク表({d:[フォルダ…], links:{キー:"番号|ファイル名"}})を、従来の {キー:URL} に戻す。従来形式はそのまま返す
  function expandMaster(m) {
    if (!m || !m.d) return m;
    var links = {}, k, v;
    var one = function (s) { var i = s.indexOf('|'); return (i > 0 ? m.d[+s.slice(0, i)] : '') + s.slice(i + 1); };
    for (k in m.links) {
      v = m.links[k];
      links[k] = Array.isArray(v) ? v.map(one) : one(v);   // 重複(リンクが複数)は配列のまま戻す
    }
    return { updated: m.updated, sources: m.sources, links: links };
  }

  var api = { expandMaster: expandMaster, linkPdf: linkPdf, encodeUri: encodeUri, toOpenUrl: toOpenUrl };
  if (typeof module !== 'undefined' && module.exports) module.exports = api; else root.ShippingCore = api;
})(typeof window !== 'undefined' ? window : this);
