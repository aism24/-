// 短管リストの Excel を作る(ExcelJS)。ひな形 template/tankan-template.xlsx の「階」シートの表A・表Bを写して値を入れる。
// 決まりはローカルの Python 版(build_all.py・draw_all.py)と同じ。ブラウザでも Node.js(試験用。絵は貼らない)でも動く。
//   表A = 3〜16行目(サイズ1つの柱)、表B = 17〜32行目(サイズ3つ。テーパーの柱)。どちらも
//   サイズの行(ns行) → コラム長さの行(rr) → 「板マーク・板厚・重量」の行 → 板の行9行 → 合計の行2行
(function (root) {
  'use strict';
  const EXCELJS_URL = 'https://cdnjs.cloudflare.com/ajax/libs/exceljs/4.4.0/exceljs.min.js';
  const TEMPLATE_URL = 'template/tankan-template.xlsx?v=20261125b';
  const NCOL = 24;                                   // A〜X
  const PROTO = { 1: { top: 3, ns: 1 }, 3: { top: 17, ns: 3 } };
  const YEL = 'FFFFFF99', ORG = 'FFFFCC66';        // 図面と手配書が合わない(黄色)・図面から取れない(橙色)
  const PAGE_ROWS = 58;                              // 1ページに入れる行の上限(A4縦・見出し2行を除く。提出済みExcelの改ページと同じくらい)

  let ExcelJS = root.ExcelJS || null, tplBuf = null, UW = null;

  function loadScript(src) {
    return new Promise((res, rej) => { const s = document.createElement('script'); s.src = src; s.onload = res; s.onerror = () => rej(new Error('Excelを作る部品を読み込めませんでした')); document.head.appendChild(s); });
  }
  // ExcelJS とひな形を読む(単重表もここで読む)。何度呼んでも1回だけ
  let prepP = null;
  function prepare(opts) {
    if (prepP) return prepP;
    prepP = (async () => {
      if (opts && opts.ExcelJS) ExcelJS = opts.ExcelJS;
      if (!ExcelJS) { await loadScript(EXCELJS_URL); ExcelJS = root.ExcelJS; }
      if (opts && opts.template) tplBuf = opts.template;
      else { const r = await fetch(TEMPLATE_URL); if (!r.ok) throw new Error('ひな形を読み込めませんでした'); tplBuf = await r.arrayBuffer(); }
      const wb = new ExcelJS.Workbook(); await wb.xlsx.load(tplBuf);
      UW = {};
      wb.getWorksheet('板').eachRow((row, n) => { const a = row.getCell(1).value, b = row.getCell(2).value; if (n > 1 && a && typeof b === 'number') UW[String(a)] = b; });
    })();
    prepP.catch(() => { prepP = null; });
    return prepP;
  }

  // 角形鋼管の単重(kg/m)。テーパーは中間サイズの単重(build_all.py の unit_w)
  function unitW(size, mat) {
    if (!UW) return null;
    const m = /^□-(\d+)-(\d+)\*\d+-\d+\*(\d+)$/.exec(size || '');
    if (m) { const a = Math.floor((+m[1] + +m[2]) / 2); return UW[`□-${a}*${a}*${m[3]}`] || null; }
    if (UW[size]) return UW[size];
    // 「□-」の行が無い BCR の角形鋼管はひな形の「BCR-」の行(26-14 N棟4節 RF上 □-350x350x22 BCR295 の単重が空欄だった。2026-12-09 ユーザー指摘)。
    //   「□-」の行があればそちら(26-16 の BCR295 □-400 等の正解は 345)
    if (/^BCR/.test(mat || '') && /^□-/.test(size || '') && UW['BCR' + size.slice(1)]) return UW['BCR' + size.slice(1)];
    // BH: ひな形の「板」シートに無いサイズは断面から(鋼 7.85t/m³、溶接・フィレットは含まない)
    // H形鋼(圧延。26-14 N棟5節の柱 H-300x300x10x15)は JIS の単位質量(フィレットを含む)
    const RH = { 'H-300*300*10*15': 94.0 };
    if (RH[size]) return RH[size];
    const h = /^B?H-(\d+)\*(\d+)\*([\d.]+)\*([\d.]+)$/.exec(size || '');
    if (h) { const [H, B, tw, tf] = h.slice(1).map(Number); return Number(((2 * B * tf + (H - 2 * tf) * tw) * 7.85 / 1000).toFixed(1)); }
    return null;
  }
  // 小数第2位に丸める。Python の round と同じ結果にするため、v*100 を Math.round せず toFixed を使う(366.885 → 366.88)
  const r2 = v => Number(v.toFixed(2));
  function sizesOf(segs) { return segs.map(s => s[0]).filter((s, j, a) => j === 0 || s !== a[j - 1]); }
  // 短管の重量: サイズ(sizesOf の行)ごとに 単重×そのサイズの区間の長さの合計。表のサイズの行と同じ数・同じ順
  //   以前はサイズが複数だと区間ごとに返していて、同じサイズの区間が続く柱(26-17 北伊丹 D1M2C-02: □-600 が2区間・□-650 が2区間)では
  //   3つ目・4つ目の単重がコラム長さの行(P列)に上書きされ(610 → 580)、重量も区間1つ分になっていた(2026-12-08 ユーザー指摘)
  function pipeWeights(segs, mat) {
    const runs = [];
    segs.forEach((s, j) => { if (j === 0 || s[0] !== segs[j - 1][0]) runs.push([s[0], 0]); runs[runs.length - 1][1] += s[1] || 0; });
    return runs.map(([sz, len]) => { const uw = unitW(sz, mat); return { uw, w: uw ? r2(uw * len / 1000) : null }; });
  }
  // ダイア出寸法 = (図面で測った板の外形 − 接する角形の外寸) ÷ 2。板の並び(上→下)と同じ順に返す。
  //   図面の「30」「80」の文字は書き間違いがありうるので使わない。測れない板・内ダイア(OUDY)・形の違う板(PL形状注意の絵で示す)は null
  // 内ダイア(短管を区切らない柱の中の板)の板マーク: OUDY○○(26-12)・K65-32-19K(26-17 北伊丹)。py の _isinner と同じ
  const isInner = m => /^OUDY/.test(m || '') || /^[MK]\d{2,3}-\d{1,3}-\d{1,3}[A-Z]?$/.test(m || '');
  function sideOf(size, below) {   // 板に接する角形の外寸(テーパーは下側の板=1つ目の数字)
    let m = /^□-(\d+)-(\d+)\*/.exec(size || '');
    if (m) return +(below ? m[1] : m[2]);
    m = /^□-(\d+)\*/.exec(size || '');
    return m ? +m[1] : null;
  }
  //   サイズの変わる所の板は、接する上下の角形の大きい方に対しての出寸法(26-17 北伊丹 D1M2C-02: □-650→□-600 の K650-50T は 30。
  //   小さい方の □-600 に対しては 55 だが、短管リストは 30 でよい。2026-12-08 ユーザー指示)。
  //   板マークの数字と柱の外寸が合わない板(b.plate_ng。手配間違いの疑い)は出寸法に数えない
  function diaOut(b, verify, odd) {
    const segs = b.segs || [], pl = b.plates || [], n = segs.length;
    if (!n) return pl.map(() => null);
    const skip = new Set((odd || []).map(o => o.mark));
    const outer = [];   // 下→上の、外ダイアの pl の番号
    for (let i = pl.length - 1; i >= 0; i--) if (!isInner(String(pl[i][0]))) outer.push(i);
    return pl.map(([m], i) => {
      const k = pl.length - 1 - i;   // 下から何枚目か
      if (isInner(String(m)) || skip.has(m) || (b.plate_ng && b.plate_ng[i])) return null;
      let col = sideOf((k < n ? segs[k] : segs[n - 1])[0], k < n);
      const ko = outer.indexOf(i);
      if (outer.length === n + 1 && ko >= 0) {
        const cs = [ko > 0 ? sideOf(segs[ko - 1][0], false) : null, ko < n ? sideOf(segs[ko][0], true) : null].filter(c => c);
        if (cs.length) col = Math.max(...cs);
      }
      // 手配間違いの疑いの板マークは、図面で測った形(間違えて描いた所で測っていることがある)ではなく手配書の形で
      //   (D1M2C-02 F の K650-32 は 660 に描かれ、正しく □-650 に使っているほかの柱で出寸法 5 になっていた)
      const v = verify[m], d = v && (v.kinds || []).includes('col') && v.ab && v.ab.length === 1 ? v.ab[0] : v && v.dim;
      if (!col || !d) return null;
      return Math.round((Math.min(d[0], d[1]) - col) / 2);
    });
  }
  function plateInfo(m, t, verify) {
    const v = verify[m];
    if (!v) return { t, w: null, ng: true };
    // 黄色: 重量が手配書のグロスでない(図面から計算した値)とき。枚数が足りないだけの板は手配書のグロスなので黄色にしない(2026-12-03 ユーザー指示)
    // 板厚は図面の板厚(その柱の断面図の PL-○○。無ければ他の断面・手配書の板厚)。手配書の板厚と違えば黄色
    //   (26-14 N棟3節 N3C-5 の ADF29: 図面 PL-32・手配 28。以前は手配書の 28 を書いていた。2026-12-09 ユーザー指示「図面通りの板厚」)
    const td = t != null ? t : (v.t_dwg != null ? v.t_dwg : (v.t_csv && v.t_csv.length ? v.t_csv[0] : null));
    const tng = td != null && !!(v.t_csv && v.t_csv.length) && !v.t_csv.some(x => Math.abs(x - td) < 0.01);
    return { t: td, tng, w: v.weight, ng: v.w_csv === undefined ? !v.ok : !v.w_csv };
  }
  // 柱1本の重量(短管+板)。画面の表と Excel の合計で同じ
  function groupWeight(g, verify) {
    const b = g.block;
    if (!b.segs || !UW) return null;
    let s = 0;
    pipeWeights(b.segs, b.mat).forEach(p => { s += p.w || 0; });
    b.plates.forEach(([m, t]) => { s += plateInfo(m, t, verify).w || 0; });
    return r2(s);
  }
  // 階ごとの表の並び(提出済みExcelと同じ): 角形が先・BHが後 → 外寸の大きい順 → 板厚の厚い順 → 1台の重量の重い順 → 図番順。
  //   (1節の正解で、□-800*32(単重730)が□-750*36(755)より先 = 単重ではなく外寸→板厚の順と判明)
  //   res.floors をその場で並べ替える(画面の表と Excel で同じ番号にするため、読み取り直後に1回呼ぶ)
  function sortFloors(res) {
    Object.values(res.floors || {}).forEach(gs => {
      const key = new Map(gs.map(g => {
        const b = g.block, segs = b.segs || [];
        // 柱の中でいちばん大きいサイズ(外寸, 板厚)。テーパーは大きい側の外寸
        const dims = (segs.length ? sizesOf(segs) : [b.size]).map(s => { const m = /^□-(\d+)(?:-\d+)?\*.*\*([\d.]+)$/.exec(s || ''); return m ? [+m[1], +m[2]] : [0, 0]; });
        const big = dims.reduce((p, d) => (d[0] > p[0] || (d[0] === p[0] && d[1] > p[1])) ? d : p, [0, 0]);
        return [g, [/^B?H-/.test(String(b.size || '')) || !b.segs ? 1 : 0, -big[0], -big[1], -(groupWeight(g, res.verify) || 0), g.members.map(m => m.dwg).sort()[0] || '']];
      }));
      gs.sort((a, c) => {
        const x = key.get(a), y = key.get(c);
        for (let i = 0; i < 4; i++) if (x[i] !== y[i]) return x[i] - y[i];
        return x[4] < y[4] ? -1 : x[4] > y[4] ? 1 : 0;
      });
    });
    return res;
  }
  // 板の行(9行)のどこに板マークを置くか(上から)
  function platePos(k, b) {
    // 板5枚以上で内ダイア(OUDY)の無い柱: 図面の高さの割合で 0〜8 行目に置く(提出済みExcelと同じ。例 2CCY8CX2 4階 = 0,2,3,6,8)
    //   4枚以下は下の決まった並び(提出済みExcelはこちら。割合にすると合わなくなる)
    const segs = b && b.segs, pl = b && b.plates;
    if (segs && pl && pl.length === k && k >= 5 && segs.length === k - 1 && !pl.some(p => isInner(String(p[0]))) && segs.every(s => s[1] > 0)) {
      const fromTop = segs.map(s => s[1]).reverse(), tot = fromTop.reduce((a, v) => a + v, 0);
      let acc = 0; const out = [0];
      fromTop.forEach(v => { acc += v; out.push(Math.round(acc / tot * 8)); });
      for (let i = 1; i < out.length; i++) if (out[i] <= out[i - 1]) out[i] = out[i - 1] + 1;   // 同じ行に重ねない
      if (out[out.length - 1] <= 8) return out;
    }
    // 角形の柱で板3・4枚(内ダイア無し): 高さの割合で置き、板と板の間は2行以上あける(1節の正解。2節の 250/956/250 = 0,2,6,8 もこれで同じ)
    if (segs && pl && (k === 3 || k === 4) && pl.length === k && segs.length === k - 1 && !pl.some(p => isInner(String(p[0])))
        && segs.every(s => s[1] > 0 && String(s[0] || '').startsWith('□'))) {
      const fromTop = segs.map(s => s[1]).reverse(), tot = fromTop.reduce((a, v) => a + v, 0);
      let acc = 0; const out = [0];
      fromTop.forEach(v => { acc += v; out.push(Math.round(acc / tot * 8)); });
      out[k - 1] = 8;
      for (let i = 1; i < k; i++) if (out[i] < out[i - 1] + 2) out[i] = out[i - 1] + 2;
      out[k - 1] = 8;
      for (let i = k - 2; i > 0; i--) if (out[i] > out[i + 1] - 2) out[i] = out[i + 1] - 2;
      if (out.every((v, i) => i === 0 || v >= out[i - 1] + 2)) return out;
    }
    if (k <= 1) return [0];
    if (k === 2) return [0, 8];
    if (k === 3) return [0, 4, 8];
    if (k === 4) return [0, 2, 6, 8];
    if (k === 5) return [0, 2, 4, 6, 8];
    return Array.from({ length: Math.min(k, 9) }, (_, i) => Math.round(i * 8 / (Math.min(k, 9) - 1)));
  }

  const clone = o => JSON.parse(JSON.stringify(o || {}));
  const colName = n => { let s = ''; for (; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + (n - 1) % 26) + s; return s; };   // 22 → V、25 → Y、28 → AB
  const isPlaceholder = v => typeof v === 'string' && v.includes('{');
  function copyRows(tpl, merges, src, n, ws, dst, styleOnly) {
    for (let i = 0; i < n; i++) {
      const sr = tpl.getRow(src + i), dr = ws.getRow(dst + i);
      if (sr.height) dr.height = sr.height;
      for (let c = 1; c <= NCOL; c++) {
        const s = sr.getCell(c), d = dr.getCell(c);
        d.style = clone(s.style);
        const v = s.value;
        if (!styleOnly && v !== null && v !== undefined && typeof v !== 'object' && !isPlaceholder(v)) d.value = v;   // 見出しの文字・数字だけ(式と置き換え文字は写さない)
      }
    }
    merges.forEach(m => {
      if (!(m.top >= src && m.bottom < src + n)) return;
      // ひな形の板の行にある R:S・T:U の結合は使わない(2026-11-26 ユーザー指示)。結合を外したセルの罫線は、すぐ上の行の同じ列にそろえる
      //   (結合のままの罫線だと R|S の間に太い線が出る)。見出しの R1:U1・R2:U2 は結合のまま
      if (m.left >= 18 && m.top > 2) {
        for (let q = m.top; q <= m.bottom; q++) for (let c = m.left; c <= m.right; c++)
          ws.getRow(q - src + dst).getCell(c).border = clone(tpl.getRow(m.top - 1).getCell(c).border);
        return;
      }
      ws.mergeCells(m.top - src + dst, m.left, m.bottom - src + dst, m.right);
    });
  }
  function parseMerges(tpl) {
    const col = s => s.split('').reduce((a, ch) => a * 26 + ch.charCodeAt(0) - 64, 0);
    return (tpl.model.merges || []).map(r => {
      const m = /^([A-Z]+)(\d+):([A-Z]+)(\d+)$/.exec(r);
      return m && { left: col(m[1]), top: +m[2], right: col(m[3]), bottom: +m[4] };
    }).filter(Boolean);
  }
  // 結合セルの中の左上以外には書かない(書くと左上の値が変わる)
  function put(ws, addr, v, fill) {
    const c = ws.getCell(addr);
    if (c.isMerged && c.master && c.master.address !== c.address) return;
    c.value = v;
    if (fill) c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: fill } };
  }
  function linkCell(ws, addr, text, url) {
    const c = ws.getCell(addr);
    if (url) { c.value = { text, hyperlink: url }; c.font = Object.assign(clone(c.font), { color: { argb: 'FF0000FF' }, underline: true }); }
    else c.value = text;
  }

  // ---------- 絵(ブラウザだけ) ----------
  const colPx = w => Math.floor((w || 9) * 7 + 5);
  const rowPx = h => (h || 15) * 96 / 72;
  // 短管の絵: 板=四角、短管=実線(外面)と点線(内面。テーパーは斜め)、3枚以上は上の板からの寸法、内ダイアは点線の四角。
  // 実物の比率で描く(2026-11-26 ユーザー指示「絵の描き方は実際のものと同じように」):
  //   横 = 板の短い辺(手配書の縦横)・柱の外寸・板厚(管の厚さ)を mm の比で。いちばん大きいものを絵の幅いっぱいに
  //   縦 = 区間の長さと板の厚さを mm の比で(板は最低 3px)
  //   以前は板をいつも幅いっぱい・柱の太さを決まった割合(0.37 等)で描いており、板の出寸法が実物より大きく見えていた
  function pipePng(b, Wpx, Hpx, verify) {
    const S = 3, cv = document.createElement('canvas'); cv.width = Math.round(Wpx * S); cv.height = Math.round(Hpx * S);
    const x = cv.getContext('2d'); x.scale(S, S); x.lineWidth = 1; x.strokeStyle = '#000'; x.fillStyle = '#000';
    const plates = b.plates.slice().reverse(), segs = b.segs;   // 下→上
    const outer = plates.filter(p => !isInner(p[0]));
    // 手配間違いの疑いの板(b.plate_ng。上→下)は、本来の大きさ(柱の外寸+出寸法)で描く(26-17 D1M2C-02 E: K650-36 は □-650 の所で測った
    //   710 で描かれ、□-600 に対して 55 出て見えていた。660 で描く。2026-12-08 ユーザー指摘)
    const ngOuter = [];
    plates.forEach((p, j) => { if (!isInner(p[0])) ngOuter.push(b.plate_ng ? b.plate_ng[b.plates.length - 1 - j] : null); });
    // 梁を挟む板の外面どうしの寸法(b.beam_spans [下の板, 上の板, 梁のせい]、板は外ダイアの下からの番号。2026-12-08 ユーザー指示
    //   「取合う梁のサイズにダイアフラムが規定通り入っているか確認しやすく」26-17 北伊丹 D1M2C-11 3FL: 720(SH-700)・906(BH-900))。
    //   ブラケットは出さない。今の寸法(いちばん上の板の上面から・仕上がり)と同じ値は出さない。絵の左(仕上がりと短管の間)に、
    //   重なる寸法は別の列にして寸法線が交差しないようにする
    const bms = [];
    {
      const tk = outer.map(p => p[1] || 0), sm = segs.map(s => (s[1] || 0) + ((s[0] || '').startsWith('□') ? 10 : 0));
      if (outer.length > 2 && tk.every(t => t > 0) && sm.length === outer.length - 1 && segs.every(s => s[1] > 0)) {
        const span = (i, j) => Math.round((tk.slice(i, j + 1).reduce((a, v) => a + v, 0) + sm.slice(i, j).reduce((a, v) => a + v, 0)) * 10) / 10;
        const top = outer.length - 1, have = [span(0, top)];
        if (b.taper_top) {
          const jb = outer.length - 2;
          have.push(span(0, jb), Math.round((tk.slice(jb + 1).reduce((a, v) => a + v, 0) + sm.slice(jb).reduce((a, v) => a + v, 0)) * 10) / 10);
        } else for (let j = 1; j < top; j++) have.push(span(j, top));
        (b.beam_spans || []).forEach(([i, j]) => {
          if (!(i >= 0 && j <= top && i < j)) return;
          const v = span(i, j);
          if (!have.some(h => Math.abs(h - v) < 0.6) && !bms.some(m => m.i === i && m.j === j)) bms.push({ i, j, v });
        });
        // 列: 板を共有する寸法も重なるとみる(906 の上端 = C の上面、720 の下端 = C の下面)
        bms.sort((a, c) => (c.j - c.i) - (a.j - a.i) || a.i - c.i);
        const lanes = [];
        bms.forEach(m => {
          let l = lanes.findIndex(ls => ls.every(o => m.j < o.i || o.j < m.i));
          if (l < 0) { l = lanes.length; lanes.push([]); }
          lanes[l].push(m); m.lane = l;
        });
        bms.nl = lanes.length;
      }
    }
    const BLW = 15, LM = bms.length ? bms.nl * BLW + 4 : 0;   // 梁の寸法の1列の幅(px)
    const L0 = 1 + LM, W = Wpx - 3 - LM, T0 = 1, H = Hpx - 3;
    // 区間の外寸 [下端, 上端](mm)。テーパー「□-1000-900」は1つ目が下。BH は H(せい)
    const dimsOf = s => {
      let m = /^□-(\d+)(?:-(\d+))?\*/.exec(s || ''); if (m) return [+m[1], +(m[2] || m[1])];
      m = /^B?H-(\d+)\*/.exec(s || ''); return m ? [+m[1], +m[1]] : null;
    };
    const thkOf = s => { const m = /\*([\d.]+)$/.exec(s || ''); return m ? +m[1] : 0; };   // 管の厚さ(BH はフランジ)
    const isBH = /^B?H-/.test(segs[0] && segs[0][0] || '');   // H形鋼の柱も BH と同じ(26-14 N棟5節)
    const allD = segs.map(s => dimsOf(s[0]) || [0, 0]);
    const colNear = k => Math.max(k > 0 ? allD[k - 1][1] : 0, k < segs.length ? allD[k][0] : 0);   // 板 k(下から)に接する柱の外寸
    const plW = outer.map((p, k) => {
      if (ngOuter[k] && ngOuter[k].expect) return ngOuter[k].expect;
      const d = verify && verify[p[0]] && verify[p[0]].dim;
      if (d && d[0] && d[1]) return isBH ? Math.max(d[0], d[1]) : Math.min(d[0], d[1]);
      return colNear(k) ? colNear(k) + 60 : 0;   // 手配書に無い板: 出寸法30として
    });
    const maxMM = Math.max(1, ...plW, ...allD.flat());
    const sx = W / maxMM, cx = L0 + W / 2;
    // 縦: 板の厚さと区間の長さ(□は板厚を引く前の長さ=コラム長さ+10)
    const segMM = segs.map(s => (s[1] || 0) + ((s[0] || '').startsWith('□') ? 10 : 0));
    const plMM = outer.map(p => p[1] || 0);
    const totMM = segMM.reduce((a, v) => a + v, 0) + plMM.reduce((a, v) => a + v, 0) || 1;
    const ph = plMM.map(t => Math.max(3, t * H / totMM));
    const sy = Math.max(0, H - ph.reduce((a, v) => a + v, 0)) / Math.max(segMM.reduce((a, v) => a + v, 0), 1);
    let y = T0 + H; const ys = [];
    outer.forEach((p, k) => {
      y -= ph[k]; x.setLineDash([]); x.lineWidth = 1;
      const pw = (plW[k] || maxMM) * sx; x.strokeRect(cx - pw / 2, y, pw, ph[k]); ys.push(y);
      if (k >= segs.length) return;
      const hseg = segMM[k] * sy, ytop = y - hseg, [db, dt] = allD[k], tw = Math.max(2, thkOf(segs[k][0]) * sx);
      [1, -1].forEach(sgn => {
        const xb = cx - sgn * db * sx / 2, xt = cx - sgn * dt * sx / 2;
        x.setLineDash([]); x.lineWidth = 1; x.beginPath(); x.moveTo(xb, y); x.lineTo(xt, ytop); x.stroke();
        // 内側の線: 角形は管の内面(見えない)なので破線。BH はフランジの内面(見える)なので実線(2026-12-03 ユーザー指示)
        x.setLineDash(isBH ? [] : [3, 2]); x.lineWidth = isBH ? 1 : 0.7; x.beginPath(); x.moveTo(xb + sgn * tw, y); x.lineTo(xt + sgn * tw, ytop); x.stroke();
      });
      y = ytop;
    });
    x.setLineDash([]); x.lineWidth = 1;
    const ch = b.chain || [];
    // 内ダイア: 区切らない板。点線の四角 [上端y, 高さ, 下端y, 下にある板の数]。
    //   高さが測れたもの(b.inner_at。26-17 北伊丹 K65-32-19K)は実際の位置、測れないもの(OUDY。26-12)は今までどおり区間の中ほど
    const inAt = (b.inner_at || []).slice().reverse();   // 下→上(plates と同じ)
    const innerRect = k => {
      const p = plates[k];
      if (!isInner(p[0]) || k === 0 || k === plates.length - 1) return null;
      const below = plates.slice(0, k).filter(q => !isInner(q[0])).length;
      if (!(below > 0 && below <= ys.length - 1)) return null;
      const h = Math.max(3, (p[1] || 0) * H / totMM), at = inAt[k];
      if (at && at[0] > 0) { const yb = ys[below - 1] - at[0] * sy; return [yb - h, h, yb, below]; }
      const yy = (ys[below - 1] + ys[below]) / 2;
      return [yy, h, yy + h, below];
    };
    // 寸法: いちばん上の板の上面から、中間の板の下面まで(3枚以上)と、高さの測れた内ダイアの下面まで(2026-12-02 ユーザー指示)
    const dims = [];
    // 数字は板厚とすき間(コラム長さ+10)から計算する: いちばん上の板の上面〜板 j の下面 = 板 j から上の板厚 + その間のすき間。
    //   図面の寸法の連なりは区切りが板の上面だったり下面だったりする(26-12 2節 C3F 2CCY2CX2: 連なり 250 は2段目の板の上面まで、
    //   ●は下面なので 286 が正しい。2026-12-03 ユーザー指摘)。測れない板・区間があるときだけ今までどおり連なりを使う
    const geoOK = outer.length > 2 && plMM.every(t => t > 0) && segMM.length === outer.length - 1 && segs.every(s => s[1] > 0);
    const distTo = j => geoOK ? Math.round((plMM.slice(j).reduce((a, v) => a + v, 0) + segMM.slice(j).reduce((a, v) => a + v, 0)) * 10) / 10
      : ch.slice(j).reduce((a, v) => a + v, 0);
    // 上にテーパーが取り付く柱(b.taper_top。26-17 北伊丹 D2M3C-06 4FL。2026-12-08 ユーザー指示): 上から2段目の外ダイアの天端を基準に、
    //   上へ いちばん上の板の上面まで(916)・下へ いちばん下の板の下面まで(806)・内ダイアの下面まで(394.5)を描く。
    //   全体(1722)は左の「仕上がり」と同じなので描かない(2026-12-08 ユーザー指摘「仕上がりが2か所。短管内は不要」26-17 D1M3C 4F-1〜4)。
    //   寸法線の並べ方・数字の置き方は今までと同じ
    const tTop = !!b.taper_top && geoOK;
    const r1 = v => Math.round(v * 10) / 10;
    if (tTop) {
      const jb = outer.length - 2, yBase = ys[jb], yBot = ys[0] + ph[0];
      const upMM = plMM.slice(jb + 1).reduce((a, v) => a + v, 0) + segMM.slice(jb).reduce((a, v) => a + v, 0);
      const dnMM = plMM.slice(0, jb + 1).reduce((a, v) => a + v, 0) + segMM.slice(0, jb).reduce((a, v) => a + v, 0);
      dims.push({ dist: r1(upMM), ya: ys[ys.length - 1], yb: yBase });
      dims.push({ dist: r1(dnMM), ya: yBase, yb: yBot });
      plates.forEach((p, k) => {
        const r = innerRect(k);
        // 内ダイアまでの寸法は数字を線の左に縦書きで置く(右の 335.5 と並んで、どの線の数字か分かりにくかった。2026-12-08 ユーザー指摘)
        if (r && inAt[k] && inAt[k][1] > upMM) dims.push({ dist: r1(inAt[k][1] - upMM), ya: yBase, yb: r[2], left: true });
      });
    } else {
      if (outer.length > 2 && (geoOK || ch.length === outer.length - 1)) {
        for (let j = outer.length - 2; j > 0; j--) dims.push({ dist: distTo(j), yb: ys[j] + ph[j], k0: j, cut: null });
      }
      plates.forEach((p, k) => {
        const r = innerRect(k);
        if (r && inAt[k] && inAt[k][1] > 0) dims.push({ dist: inAt[k][1], yb: r[2], k0: r[3] - 1, cut: r[2] });
      });
    }
    // 内ダイアを基準にした寸法(イレギュラー。2026-12-02 ユーザー指示 26-17 北伊丹 B2M1C-13: 335.5・371.5):
    //   内ダイアの上面〜上の板の下面、内ダイアの下面〜下の板の上面。柱の内側の右に縦の寸法線、数字は線の左に縦書き(入らなければ横書き)。
    //   先に位置を決め、上の寸法の数字はこの線と数字を避ける(2026-12-03 ユーザー指摘 26-12 2節 C3F-6: 587.5 と 275.5 が重なっていた)
    const taken = [], vlines = [], rdims = [];   // 書いた数字の枠 [x0,y0,x1,y1]・縦の寸法線 [x, y0, y1]
    plates.forEach((p, k) => {
      const r = innerRect(k), at = inAt[k];
      if (!r || !at || !(at[0] > 0) || !(at[2] > 0)) return;
      const d = allD[r[3] - 1], tw = thkOf(segs[r[3] - 1][0]);
      const xr = cx + Math.max(10, (Math.min(d[0], d[1]) / 2 - tw) * sx) - 5;   // 内面の点線の内側(右)
      const yUp = ys[r[3]] + ph[r[3]], yDn = ys[r[3] - 1];   // 上の板の下面・下の板の上面
      x.font = '11px sans-serif';
      [[yUp, r[0], at[2]], [r[2], yDn, at[0]]].forEach(([a, c, v]) => {
        const label = String(Math.round(v * 10) / 10), w = x.measureText(label).width;
        const vert = c - a >= w + 6;
        rdims.push({ xr, a, c, label, vert });
        vlines.push([xr, a, c]);
        taken.push(vert ? [xr - 3 - 11, (a + c) / 2 - w / 2, xr - 3, (a + c) / 2 + w / 2] : [xr - 4 - w, (a + c) / 2 - 6, xr - 4, (a + c) / 2 + 6]);
      });
    });
    if (dims.length) {
      dims.sort((a, c) => a.dist - c.dist);   // 短い寸法から左に並べる(今までの並びと同じ)
      // 端の●: 上側=いちばん上の板の上面、下側=相手の板の下面(板の中心ではない)
      // 寸法線は柱の内側(点線の内側)の左に寄せて並べる(2026-11-26 ユーザー指示「全体的に寸法を左に寄せる」)。
      // 数字は板(ダイアフラム)の線・柱の外面の線・内面の点線・内ダイアの点線と重ねない(同じ指示)。隣の数字と同じ高さでよい
      const ytop = ys[ys.length - 1], nd = dims.length;
      const inL = cx - Math.max(20, Math.min(...allD.map((d, k) => Math.min(d[0], d[1]) / 2 - thkOf(segs[k][0]))) * sx) + 3;   // 内面の点線の内側(左)
      const inR = 2 * cx - inL;
      const FH = 11, step = Math.max(FH + 6, Math.min(26, (inR - inL - FH - 6) / Math.max(nd, 1)));
      const xs = Array.from({ length: nd }, (_, i) => inL + FH + 5 + i * step);   // いちばん左の線の左に縦書きの数字が入る
      // 内ダイアの点線の四角の高さ(数字を置かない)
      const ou = [];
      plates.forEach((p, k) => { const r = innerRect(k); if (r) ou.push([r[0] - 2, r[2] + 2]); });
      x.font = FH + 'px sans-serif'; x.textAlign = 'center';
      dims.forEach((d, i) => vlines.push([xs[i], Math.min(d.ya ?? ytop, d.yb), Math.max(d.ya ?? ytop, d.yb)]));
      // 数字の枠が他の数字・縦の寸法線(自分の線を除く)にかからないか
      const free = (bx, own) => !taken.some(t => bx[0] < t[2] - 0.5 && t[0] < bx[2] - 0.5 && bx[1] < t[3] - 0.5 && t[1] < bx[3] - 0.5)
        && !vlines.some(([lx, l0, l1]) => lx !== own && lx > bx[0] - 1 && lx < bx[2] + 1 && l0 < bx[3] && bx[1] < l1);
      dims.forEach((d, i) => {
        const label = String(Math.round(d.dist * 10) / 10), xx = xs[i];
        const ya = Math.min(d.ya ?? ytop, d.yb), yb = Math.max(d.ya ?? ytop, d.yb);
        x.beginPath(); x.moveTo(xx, ya); x.lineTo(xx, yb); x.stroke();
        [ya, yb].forEach(yy => { x.beginPath(); x.arc(xx, yy, 3, 0, Math.PI * 2); x.fill(); });
        // 寸法の範囲の中の、板と板のすき間(上の板の下面〜下の板の上面。内ダイアの所は除く)。内ダイアまでの寸法は、その区間の内ダイアより上だけ
        let gaps = [];
        if (d.k0 === undefined) {   // 上にテーパーが取り付く柱の寸法: 板と板のすき間のうち、寸法の範囲に入る所
          for (let k = 0; k < outer.length - 1; k++) {
            const a = Math.max(ys[k + 1] + ph[k + 1], ya), c = Math.min(ys[k], yb);
            if (c > a) gaps.push([a, c]);
          }
        } else for (let k = d.k0; k < outer.length - 1; k++) gaps.push([ys[k + 1] + ph[k + 1], k === d.k0 && d.cut !== null ? Math.min(ys[k], d.cut) : ys[k]]);
        ou.forEach(([o0, o1]) => { gaps = gaps.flatMap(([a, c]) => (o1 <= a || o0 >= c) ? [[a, c]] : [[a, o0], [o1, c]].filter(([u, v]) => v > u)); });
        const wTxt = x.measureText(label).width, need = wTxt + 6, mid = (ya + yb) / 2;
        const near = arr => arr.reduce((p, q) => Math.abs((q[0] + q[1]) / 2 - mid) < Math.abs((p[0] + p[1]) / 2 - mid) ? q : p);
        const fit = gaps.filter(([a, c]) => c - a >= need);
        const vbox = g => { const m = (g[0] + g[1]) / 2; return [xx - 3 - FH, m - wTxt / 2, xx - 3, m + wTxt / 2]; };
        const byNear = arr => arr.slice().sort((p, q) => Math.abs((p[0] + p[1]) / 2 - mid) - Math.abs((q[0] + q[1]) / 2 - mid));
        const gv = byNear(fit).find(g => free(vbox(g), xx));
        // 線の左に置く寸法(上にテーパーが取り付く柱の内ダイアまでの寸法): すき間に縦書きが入らなければ、内ダイアの点線にかかってもよいので
        //   寸法の範囲(板を除く)の真ん中に縦書き。それでも長ければ字を小さくする(最小 8px)
        let lv = null;
        if (!gv && d.left) {
          const span = [Math.min(...gaps.map(g => g[0]).concat([yb])), yb];
          const hh = span[1] - span[0];
          let fs = FH;
          x.font = fs + 'px sans-serif';
          while (fs > 8 && x.measureText(label).width + 4 > hh) { fs--; x.font = fs + 'px sans-serif'; }
          lv = { fs, m: (span[0] + span[1]) / 2, w: x.measureText(label).width };
          x.font = FH + 'px sans-serif';
        }
        if (lv) {   // 線の左に縦書き(内ダイアの点線にかかってもよい)
          taken.push([xx - 3 - lv.fs, lv.m - lv.w / 2, xx - 3, lv.m + lv.w / 2]);
          x.save(); x.font = lv.fs + 'px sans-serif'; x.translate(xx - 3, lv.m); x.rotate(-Math.PI / 2); x.fillText(label, 0, 0); x.restore();
        } else if (gv) {   // 縦書き(線の左。左の線との間に入る)
          const g = gv;
          taken.push(vbox(g));
          x.save(); x.translate(xx - 3, (g[0] + g[1]) / 2); x.rotate(-Math.PI / 2); x.fillText(label, 0, 0); x.restore();
        } else if (gaps.length) {   // 縦書きが入らない短いすき間: 横書き。右の線・内面の点線にかからない所(線の右、無理なら右端の線の右)
          const fitH = gaps.filter(([a, c]) => c - a >= FH + 2), g = fitH.length ? near(fitH) : gaps.reduce((p, q) => (q[1] - q[0] > p[1] - p[0] ? q : p));
          const nextX = i + 1 < nd ? xs[i + 1] : inR;
          let tx = xx + 3 + wTxt + 2 <= nextX ? xx + 3 : Math.min(xs[nd - 1] + 3, inR - wTxt - 2), ty = (g[0] + g[1]) / 2;
          // 他の数字・寸法線にかかるときは、すき間の中で 線の右 → 線の左 → 右端 の順に、高さも少しずらして空いた所を探す
          const hb = (u, v) => [u, v - FH / 2, u + wTxt, v + FH / 2];
          if (!free(hb(tx, ty), xx)) {
            const cand = [];
            for (const gg of byNear(fitH.length ? fitH : [g])) {
              const ym = (gg[0] + gg[1]) / 2, half = Math.max(0, (gg[1] - gg[0] - FH) / 2 - 1);
              for (const dy of [0, -half, half, -half / 2, half / 2])
                for (const u of [xx + 3, xx - 4 - wTxt, xs[nd - 1] + 3, inR - wTxt - 2]) if (u >= inL && u + wTxt <= inR) cand.push([u, ym + dy]);
            }
            const ok = cand.find(([u, v]) => free(hb(u, v), xx));
            if (ok) [tx, ty] = ok;
          }
          taken.push(hb(tx, ty));
          x.save(); x.textAlign = 'left'; x.textBaseline = 'middle'; x.fillText(label, tx, ty); x.restore();
        }
      });
    }
    plates.forEach((p, k) => {   // 内ダイア: 区切らない板は点線の四角(柱の内側の幅)
      const r = innerRect(k);
      if (!r) return;
      const d = allD[r[3] - 1], iw = Math.max(8, ((d[0] + d[1]) / 2 - 2 * thkOf(segs[r[3] - 1][0])) * sx);
      x.setLineDash([3, 2]); x.strokeRect(cx - iw / 2, r[0], iw, r[1]); x.setLineDash([]);
    });
    // 内ダイアを基準にした寸法(位置は上で決めたもの)
    x.font = '11px sans-serif';
    rdims.forEach(({ xr, a, c, label, vert }) => {
      x.beginPath(); x.moveTo(xr, a); x.lineTo(xr, c); x.stroke();
      [a, c].forEach(yy => { x.beginPath(); x.arc(xr, yy, 2.5, 0, Math.PI * 2); x.fill(); });
      x.save();
      if (vert) { x.textAlign = 'center'; x.translate(xr - 3, (a + c) / 2); x.rotate(-Math.PI / 2); x.fillText(label, 0, 0); }
      else { x.textAlign = 'right'; x.textBaseline = 'middle'; x.fillText(label, xr - 4, (a + c) / 2); }
      x.restore();
    });
    // 梁を挟む板の外面どうしの寸法(位置は上で決めた列)。外側の列ほど左。板の左端から寸法線まで細い引き出し線
    const bx = m => 1 + LM - 6 - m.lane * BLW, bya = m => ys[m.j], byb = m => ys[m.i] + ph[m.i];
    bms.forEach(m => {
      const xx = bx(m), ya = bya(m), yb = byb(m);
      const pl = k => cx - (plW[k] || maxMM) * sx / 2;
      x.lineWidth = 0.5;
      // 引き出し線は、右の列の寸法線を横切る所で切る(寸法線と交差させない)
      [[ya, m.j], [yb, m.i]].forEach(([yy, k]) => {
        const cut = bms.filter(o => o !== m && bx(o) > xx && bya(o) < yy - 0.5 && yy + 0.5 < byb(o)).map(o => bx(o)).sort((p, q) => p - q);
        let x0 = xx - 2;
        cut.concat([pl(k) - 1]).forEach((c, n) => {
          const x1 = n < cut.length ? c - 3 : c;
          if (x1 > x0) { x.beginPath(); x.moveTo(x0, yy); x.lineTo(x1, yy); x.stroke(); }
          x0 = c + 3;
        });
      });
      x.lineWidth = 1;
      x.beginPath(); x.moveTo(xx, ya); x.lineTo(xx, yb); x.stroke();
      [ya, yb].forEach(yy => { x.beginPath(); x.arc(xx, yy, 2.5, 0, Math.PI * 2); x.fill(); });
      const label = String(m.v);
      let fs = 11; x.font = fs + 'px sans-serif';
      while (fs > 8 && x.measureText(label).width + 4 > yb - ya) { fs--; x.font = fs + 'px sans-serif'; }
      x.save(); x.textAlign = 'center'; x.translate(xx - 3, (ya + yb) / 2); x.rotate(-Math.PI / 2); x.fillText(label, 0, 0); x.restore();
    });
    return cv.toDataURL('image/png');
  }
  // 方位記号(案2: 丸+黒い矢じり+N)。deg = 北の向き(図面の右=0・反時計回り)。背景は透明(セルの罫線を隠さない)
  function northPng(deg, Wpx, Hpx) {
    const S = 3, cv = document.createElement('canvas'); cv.width = Math.round(Wpx * S); cv.height = Math.round(Hpx * S);
    const x = cv.getContext('2d'); x.scale(S, S);
    const a = deg * Math.PI / 180, dx = Math.cos(a), dy = -Math.sin(a);   // 画面は下向きがプラス
    const cx = Wpx / 2, cy = Hpx / 2, r = Math.min(Hpx, Wpx) * 0.46;
    const pt = (u, v) => [cx + (-dy * u + dx * v) * r, cy + (dx * u + dy * v) * r];   // v=北向き・u=北に向かって右の局所座標
    x.lineWidth = Math.max(1, r * 0.06); x.strokeStyle = '#000'; x.fillStyle = '#000';
    x.beginPath(); x.arc(cx, cy, r * 0.62, 0, Math.PI * 2); x.stroke();
    x.beginPath(); [[0, 0.72], [-0.26, -0.5], [0, -0.3], [0.26, -0.5]].forEach(([u, v], i) => { const [X, Y] = pt(u, v); i ? x.lineTo(X, Y) : x.moveTo(X, Y); }); x.closePath(); x.fill();
    x.font = `bold ${r * 0.52}px sans-serif`; x.textAlign = 'center'; x.textBaseline = 'middle';
    x.fillText('N', cx + dx * r * 0.98, cy + dy * r * 0.98);
    return cv.toDataURL('image/png');
  }
  // 板の線画(SVG)を PNG に(黒い枠)
  // maxW・maxH(px): 置ける枠の大きさ。縦横の比を保って枠いっぱいに(2026-11-26 ユーザー指摘: 高さ 80pt 固定では、
  //   サイズ1つの表で3枚のときに次の表の柱符号の上に重なり、7行ある所では小さすぎた)
  function svgPng(svg, maxW, maxH) {
    return new Promise((res, rej) => {
      const img = new Image();
      // 縦横の比は SVG の viewBox から(width・height の mm 指定は画像にするとき使えないので置き換える)
      const vb = /viewBox="0 0 ([\d.]+) ([\d.]+)"/.exec(svg), ar = vb ? (+vb[1] / +vb[2]) : 1;
      img.onload = () => {
        const mh = maxH || 80 * 96 / 72, mw = maxW || mh * ar;
        const Hh = Math.min(mh, mw / ar), Ww = Hh * ar, S = 3;
        const cv = document.createElement('canvas'); cv.width = Math.round(Ww * S); cv.height = Math.round(Hh * S);
        const x = cv.getContext('2d'); x.fillStyle = '#fff'; x.fillRect(0, 0, cv.width, cv.height);
        x.drawImage(img, 0, 0, cv.width, cv.height); x.lineWidth = 2; x.strokeStyle = '#000'; x.strokeRect(1, 1, cv.width - 2, cv.height - 2);
        res({ data: cv.toDataURL('image/png'), w: Ww, h: Hh });
      };
      img.onerror = () => rej(new Error('板の絵を画像にできませんでした'));
      img.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg.replace(/width="[^"]*mm" height="[^"]*mm"/, `width="${Math.round(800 * ar)}" height="800"`).replace(/font-family="MS Gothic"/g, 'font-family="MS Gothic, sans-serif"'));
    });
  }

  // ---------- 本体 ----------
  // args: {res: tankan_core.run の結果, kojiName, factory, link(ファイル名) → file:// の URL, onProgress(文, 0〜1), images(既定 true)}
  async function build(args) {
    await prepare();
    const { res, kojiName, factory } = args;
    const link = args.link || (() => '');
    const images = args.images !== false && typeof document !== 'undefined';
    const prog = args.onProgress || (() => {});
    const tw = new ExcelJS.Workbook(); await tw.xlsx.load(tplBuf);
    const tpl = tw.getWorksheet('階'), merges = parseMerges(tpl);
    const out = new ExcelJS.Workbook();
    out.creator = ''; out.title = '短管リスト';
    sortFloors(res);   // 画面側で並べ替え済みでも同じ結果(重量が同じなら図番順)
    const floors = Object.keys(res.floors).sort();
    const nAll = floors.reduce((a, fl) => a + res.floors[fl].length, 0);
    let done = 0;
    for (const fl of floors) {
      const ws = out.addWorksheet(fl, { pageSetup: clone(tpl.pageSetup), views: clone(tpl.views), properties: clone(tpl.properties), headerFooter: clone(tpl.headerFooter) });
      for (let c = 1; c <= NCOL; c++) { const w = tpl.getColumn(c).width; if (w) ws.getColumn(c).width = w; }
      ['V', 'W', 'X'].forEach(c => { ws.getColumn(c).width = 15; });   // リンクの列(図面番号・A付き図面番号・製品名)は幅15(2026-12-03 ユーザー指示。以前は13)
      copyRows(tpl, merges, 1, 2, ws, 1);
      const f0 = clone(ws.getCell('V2').font);   // 見出し V1:X2 の文字は V2 と同じに(セルごとに別のオブジェクト)
      [1, 2].forEach(q => ['V', 'W', 'X'].forEach(c => { ws.getCell(`${c}${q}`).font = Object.keys(f0).length ? clone(f0) : { name: 'Calibri', size: 11, family: 2 }; }));
      put(ws, 'B1', kojiName || ''); put(ws, 'P1', fl.replace(/L$/, ''));
      // 方位記号(O1:O2。2026-11-26 ユーザー指示、形は案2=丸+黒い矢じり+N)。北の向きは大組図の KEY PLAN から(tankan_core.north_tip)
      const nd = res.north && res.north[fl];
      if (images && nd !== null && nd !== undefined) {
        const w = colPx(ws.getColumn(15).width), hh = ((ws.getRow(1).height || 17.25) + (ws.getRow(2).height || 17.25)) * 96 / 72;
        const id = out.addImage({ base64: northPng(nd, w, hh), extension: 'png' });
        ws.addImage(id, { tl: { col: 14, row: 0 }, ext: { width: w, height: hh } });
      }
      // ダイア出寸法: この階でいちばん多い値を「特記外」に、違う板だけ板の行に「←ダイア出寸法：80」(提出済みExcelと同じ)
      const outs = res.floors[fl].map(g => diaOut(g.block, res.verify, g.odd));
      const cnt = {}; outs.flat().forEach(v => { if (v !== null) cnt[v] = (cnt[v] || 0) + 1; });
      const dflt = Object.keys(cnt).length ? +Object.keys(cnt).sort((a, b) => cnt[b] - cnt[a])[0] : null;
      // シーム方向: この階でいちばん多い向きを「特記外」に、違う柱だけ柱符号の右に「←シーム方向：…」(提出済みExcelと同じ)
      const seam = res.seam || {}, sc = {};
      res.floors[fl].forEach(g => g.members.forEach(mb => { const v = seam[mb.dwg]; if (v) sc[v] = (sc[v] || 0) + 1; }));
      const sdef = Object.keys(sc).sort((a, b) => sc[b] - sc[a])[0] || '';
      // 「特記外」は、その階に違う所(←の書き込み)があるときだけ付ける(1節の正解は特記なしで「●ダイア出寸法：30」)
      const seamEx = Object.keys(sc).length > 1;
      const diaEx = Object.keys(cnt).length > 1 ||   // BH柱の「ダイア出寸法注意」の絵も違う所に数える(2節 4・5階の正解は「特記外 30」)
        res.floors[fl].some(g => (g.bhdia || []).some(d => dflt !== null && (d.ox !== dflt || d.oy !== dflt)));
      put(ws, 'R1', '●シーム方向：' + (seamEx ? '特記外 ' : '') + sdef); put(ws, 'R2', '●ダイア出寸法：' + (diaEx ? '特記外 ' : '') + (dflt === null ? '' : dflt));
      put(ws, 'W1', '');   // 工場名は出さない(2026-12-03 ユーザー指示。以前は「鳥取工場」等)
      let r = 3, acc = 0, linkGroups = 0;
      // 「2F下」「2F上」の短管(2026-12-04 ユーザー指示): 表の名前(B:C)は通し番号のまま、柱符号の右(S列)に「2F下-1」「2F下-2」。
      //   番号はシートの中で場所ごとに、表の順・同じ表の中は上から
      const posLabel = new Map(), posCnt = {};
      res.floors[fl].forEach(g => g.members.filter(mb => mb.pos).slice().sort((a, c) => (c.y || 0) - (a.y || 0))
        .forEach(mb => { posCnt[mb.pos] = (posCnt[mb.pos] || 0) + 1; posLabel.set(mb, `${mb.pos}-${posCnt[mb.pos]}`); }));
      for (const [gi, g] of res.floors[fl].entries()) {
        prog(`Excelを作っています…\n${fl} ${g.members[0] ? g.members[0].sym : ''}`, 0.05 + 0.85 * done / Math.max(nAll, 1)); done++;
        // 表のサイズ・コラム長さは上の区間から書く(2026-11-26 ユーザー指示「上=テーパー、下=ストレート」、全部の工事)。b.segs は下→上なので逆に
        const b = g.block, segs = (b.segs || []).slice().reverse();
        const sizes = b.segs ? sizesOf(segs) : [b.size];
        const proto = PROTO[sizes.length === 1 ? 1 : 3], tns = proto.ns;   // tns = ひな形のサイズの行数
        // サイズが2つの表は、3行のひな形の上2行だけ使い、表を1行短くする(空いた行を作らない。2026-11-26 ユーザー指示、26-16 2F-1)
        const size2 = tns === 3 && sizes.length === 2, ns = size2 ? 2 : tns;
        const e = segs.length > 3 ? 1 : 0;   // コラム長さが4つある柱(次の行のJまで使う)は1行足す(提出済みExcelと同じ。板の見出しと重ならないように)
        const h = ns + 13 + e;
        // 柱符号が13本以上の表(2026-12-04 ユーザー指示): 同じ表(同じ「2F-3」・同じ短管の絵)を段に分けて続けて書く。
        //   上の段 = 柱符号だけを R→S→T→U の順に縦に詰める(1段に 表の行数×4 本まで。入らなければ同じ表をもう1段)。台数・重量は1段目に全部
        //   下の段 = コメントだけ(PL形状注意などの絵・柱符号つきの←シーム方向・←ダイア出寸法)。台数・合計重量は空欄。コメントが無い表は作らない
        //   12本以下の表は今までどおり(R・S の2列、コメントも同じ段)
        const nm = g.members.length;
        const posP = platePos(b.plates.length, b);
        const hasNote = b.plates.some((_, k) => k < posP.length && outs[gi][k] !== null && dflt !== null && outs[gi][k] !== dflt);
        const seamDiff = g.members.filter(mb => { const sv = seam[mb.dwg]; return sv && sdef && sv !== sdef; });
        const hasPic = (g.odd || []).length > 0 || (g.bhdia || []).length > 0;
        const plan = [];
        if (nm <= 12) plan.push({ kind: 'all', names: g.members });
        else {
          for (let i = 0; i < nm; i += h * 4) plan.push({ kind: 'names', names: g.members.slice(i, i + h * 4) });
          if (hasNote || seamDiff.length || hasPic) plan.push({ kind: 'notes', names: [] });
        }
        const r0 = r;
        plan.forEach((p, k) => { p.r = r0 + k * h; });
        for (const [bi, blk] of plan.entries()) {
        if (acc && acc + h > PAGE_ROWS) { ws.getRow(r - 1).addPageBreak(); acc = 0; }
        acc += h;
        if (size2) {
          copyRows(tpl, merges, proto.top, 2, ws, r);                          // サイズの行(上2行)
          copyRows(tpl, merges, proto.top + tns, 1, ws, r + 2);                // コラム長さの行
          ws.mergeCells(r, 1, r + 2, 1); ws.mergeCells(r, 2, r + 2, 3);        // 表の番号(A・B:C)はサイズ2行+コラム長さの行
        } else copyRows(tpl, merges, proto.top, ns + 1, ws, r);              // サイズの行+コラム長さの行
        // サイズ1つの表: ひな形はサイズの J:P が結合で単重(P)を書けないので J:O に(提出済みExcelと同じ。サイズ3つの表は元から J:O)
        if (ns === 1) { ws.unMergeCells(`J${r}:P${r}`); ws.mergeCells(`J${r}:O${r}`); }
        if (e) copyRows(tpl, merges, proto.top + tns, 1, ws, r + ns + 1, true);   // 足した行(書式だけ。結合の中の値を写さない)
        copyRows(tpl, merges, proto.top + tns + 1, 12, ws, r + ns + 1 + e);     // 板の見出し〜合計
        const rr = r + ns, f1 = rr + 11 + e, f2 = rr + 12 + e;
        // 短管の絵を貼る所(D〜N列 × 板の見出し〜合計の行)は白で塗る。ひな形はところどころ塗りが抜けていて、
        //   絵(背景は透明)の後ろに Excel の枠線が少しだけ見えていた(2026-12-03 ユーザー指摘「鼻と口だけ見えるようで怖い」)
        const white = clone(tpl.getRow(PROTO[1].top + 3).getCell(4).fill);
        for (let q = rr + 1 + e; q <= f1; q++) for (let c = 4; c <= 14; c++) {
          const cl = ws.getRow(q).getCell(c);
          if (!cl.fill || cl.fill.type !== 'pattern' || cl.fill.pattern !== 'solid') cl.fill = clone(white);
        }
        if (e) {
          // コラム長さが4つ(足した行がある)表: 表の番号(A・B:C)は足した行まで、「コラム長さ」(D:I)は2行で結合(2026-11-26 ユーザー指示。見やすく)
          [`A${r}:A${rr}`, `B${r}:C${rr}`, `D${rr}:I${rr}`, `D${rr + 1}:I${rr + 1}`].forEach(a => { try { ws.unMergeCells(a); } catch (er) { /* 結合なし */ } });
          ws.mergeCells(`A${r}:A${rr + 1}`); ws.mergeCells(`B${r}:C${rr + 1}`); ws.mergeCells(`D${rr}:I${rr + 1}`);
          [`A${r}`, `B${r}`, `D${rr}`].forEach(a => { const cl = ws.getCell(a); cl.alignment = Object.assign(clone(cl.alignment), { vertical: 'middle' }); });   // 2〜3行の真ん中に
        }
        put(ws, `A${r}`, gi + 1);
        put(ws, `B${r}`, { formula: `IF(J${rr}="","",$P$1&$A$1&A${r})`, result: `${fl.replace(/L$/, '')}-${gi + 1}` });
        // 材質(大組図の柱サイズの左の印から。読めなければ空欄・黄色)
        // サイズが2つで3行の表を使うときは、空いた3行目には書かない(2026-11-26 ユーザー指示。26-16 2F-1)
        // 上にテーパーが取り付く柱(b.seg_mats。26-17 D2M3C-06: テーパー BCP325B・下の □-600x600x25 BCP325C)は、サイズの行ごとにその区間の材質
        const rowMats = b.seg_mats && b.segs ? b.seg_mats.slice().reverse().filter((m, j) => j === 0 || segs[j][0] !== segs[j - 1][0]) : null;
        if (/^(□|B?H-)/.test(String(b.size || ''))) for (let k = 0; k < Math.min(ns, sizes.length); k++) {
          const mk = rowMats ? rowMats[k] || b.mat : b.mat;
          put(ws, `D${r + k}`, mk || null, mk ? null : YEL);
        }
        let sumQ = 0;
        if (!b.segs) {
          for (let k = r; k < rr; k++) put(ws, `J${k}`, null, ORG);
          put(ws, `J${rr}`, null, ORG); put(ws, `B${rr + 6 + e}`, null, ORG);
        } else {
          sizes.forEach((s, k) => {
            put(ws, `J${r + k}`, s);
            // テーパー等でサイズの文字が長いとき見えなくならないよう「縮小して全体を表示する」(2026-11-26 ユーザー指示)
            const jc = ws.getCell(`J${r + k}`); jc.alignment = Object.assign(clone(jc.alignment) || {}, { shrinkToFit: true, wrapText: false });
          });
          // サイズが2つ以上の表: テーパーの行は J:P を結合(単重なし)、まっすぐの行は J:O+単重(P)。ひな形は2行目がテーパーの形なので、
          //   上の区間から書いてテーパーが1行目に来たとき(26-16 WA1 等)に合わせて付け替える
          if (ns > 1) sizes.forEach((s_, k) => {
            const q = r + k, tpz = /^□-\d+-\d+\*/.test(s_ || ''), pMerged = ws.getCell(`P${q}`).isMerged;
            if (tpz === pMerged) return;
            try { ws.unMergeCells(tpz ? `J${q}:O${q}` : `J${q}:P${q}`); } catch (er) { /* 結合なし */ }
            ws.mergeCells(tpz ? `J${q}:P${q}` : `J${q}:O${q}`);
            if (!tpz) ws.getCell(`P${q}`).style = clone(tpl.getRow(proto.top).getCell(16).style);
          });
          // コラム長さは6つまで: コラム長さの行の J・O・P と、足した行の J・O・P(2026-11-26 ユーザー指示。1節 1C-12 の区間5つで1つ入らなかった)
          [['J', rr], ['O', rr], ['P', rr], ['J', rr + 1], ['O', rr + 1], ['P', rr + 1]].forEach(([c, q], k) => { if (k < segs.length) put(ws, `${c}${q}`, segs[k][1]); });
          put(ws, `B${rr + 6 + e}`, b.fin);
          const pw = pipeWeights(segs, b.mat);
          pw.forEach((p, k) => {
            // 単重: サイズ1つの柱も入れる(テーパーだけの柱は空欄。提出済みExcelと同じ)
            if (ns > 1 || !/^□-\d+-\d+\*/.test(sizes[0] || '')) {
              put(ws, `P${r + k}`, p.uw);
              // サイズ1つの表は J:P の結合を外した P がひな形の書式を持たない(Calibri 11 で列に入らず「#」になる)。提出済みExcelと同じ ＭＳ Ｐ明朝 9 に
              if (ns === 1) { const pc = ws.getCell(`P${r + k}`); pc.font = { name: 'ＭＳ Ｐ明朝', size: 9 }; pc.alignment = { shrinkToFit: true, vertical: 'middle' }; }   // 縮小して全体を表示
            }
            put(ws, `Q${r + k}`, p.w, p.w === null ? ORG : null);
            sumQ += p.w || 0;
          });
        }
        // 板(上→下)
        const pos = platePos(b.plates.length, b);
        const markRow = {};   // 板マーク → 行(同じ板マークが上下にあれば両方)
        const notes = [];     // [行, 出寸法] 特記外と違う板
        const sizeNg = [];    // [行, 文] 板マークの数字と柱の外寸が合わない板(手配間違いの疑い。2026-12-08 ユーザー指示)
        b.plates.forEach(([m, t], k) => {
          const dv = outs[gi][k], ng = b.plate_ng && b.plate_ng[k];
          if (k < pos.length && ng) sizeNg.push([rr + 2 + e + pos[k], `←マークor手配の間違い：${m} は□-${ng.msize}用` + (ng.dim ? `(${ng.dim}x${ng.dim})` : '') +
            `。柱は□-${ng.cols.join('・')}` + (ng.expect ? `(${ng.expect}x${ng.expect})` : '')]);
          else if (k < pos.length && dv !== null && dflt !== null && dv !== dflt) notes.push([rr + 2 + e + pos[k], dv]);
          if (k >= pos.length) return;
          const q = rr + 2 + e + pos[k], pi = plateInfo(m, t, res.verify);
          (markRow[m] = markRow[m] || []).push(q);
          put(ws, `O${q}`, m); put(ws, `P${q}`, pi.t, pi.tng ? YEL : null); put(ws, `Q${q}`, pi.w, pi.ng ? YEL : null);
          sumQ += pi.w || 0;
        });
        put(ws, `Q${f1}`, { formula: `SUM(Q${r}:Q${rr - 1},Q${rr + 2 + e}:Q${rr + 10 + e})`, result: r2(sumQ) });
        // 柱符号(R列に縦に。7つ目からS列)と、大組図を開くリンク(V=図面番号・W=A付き図面番号・X=製品名。柱符号1つにつき1行)
        // 板の行(R列)に出寸法を書く柱は、柱符号を板の行より上に収める(入らなければ R・S の2列。提出済みExcelの 2CCY4CX1 3階と同じ)
        const seamNotes = [];   // [セル, 向き] 柱符号の右
        const mem = blk.names, room = rr + 2 + e - r;
        let nr = 0;   // 柱符号(または柱符号つきの←シーム方向)の1列の行数
        // 柱符号の文字の書式は、置く行・列に関係なくひな形の R3 と同じ(2026-12-03 ユーザー指示)。
        //   以前はひな形のそのセルの書式のままで、R22・R24(赤・左詰め)、R9・T9(赤)、S列(9ポイント)、S9・S22(ＭＳ Ｐゴシック11)等に当たると書式が違っていた。罫線はそのまま
        const r3 = tpl.getRow(3).getCell(18);
        const symCell = (sa, v) => { put(ws, sa, v); const sc = ws.getCell(sa); sc.font = clone(r3.font); sc.alignment = clone(r3.alignment); };
        if (blk.kind === 'all' && mem.some(mb => posLabel.has(mb))) {
          // 場所つきの柱: R=柱符号・S=「2F下-1」の組を縦に(7本以上は T・U に続ける)
          nr = Math.min(mem.length, 6);
          const ord = mem.slice().sort((a, c) => (c.y || 0) - (a.y || 0));   // 上から(「2F下-1」が先)
          ord.forEach((mb, i) => {
            const c = Math.floor(i / nr) * 2, q = r + (i % nr);
            symCell(`${'RT'[c / 2]}${q}`, mb.sym);
            if (posLabel.has(mb)) symCell(`${'SU'[c / 2]}${q}`, posLabel.get(mb));
            const sv = seam[mb.dwg];
            if (sv && sdef && sv !== sdef && c === 0) seamNotes.push([`T${q}`, sv]);
          });
          put(ws, `O${f2}`, { formula: mem.length > 6 ? `COUNTA(R${r}:R${r + nr - 1},T${r}:T${r + nr - 1})` : `COUNTA(R${r}:R${r + nr - 1})`, result: mem.length });
        } else if (blk.kind === 'all') {
          const two = mem.length > 6 || ((notes.length > 0 || sizeNg.length > 0) && mem.length > room);
          nr = two ? (mem.length > 6 ? 6 : Math.ceil(mem.length / 2)) : mem.length;
          mem.forEach((mb, i) => {
            symCell(`${i < nr ? 'R' : 'S'}${r + (i % nr)}`, mb.sym);
            const sv = seam[mb.dwg];
            if (sv && sdef && sv !== sdef) seamNotes.push([`${i < nr ? 'S' : 'T'}${r + (i % nr)}`, sv]);
          });
          put(ws, `O${f2}`, { formula: two ? `COUNTA(R${r}:S${r + nr - 1})` : `COUNTA(R${r}:R${r + Math.max(mem.length, 1) - 1})`, result: mem.length });
        } else if (blk.kind === 'names') {
          // R→S→T→U の順に縦に。列は要るだけ使い、1列の行数は 本数÷列数 の切り上げ
          const nc = Math.ceil(mem.length / h);
          nr = Math.ceil(mem.length / nc);
          mem.forEach((mb, i) => symCell(`${'RSTU'[Math.floor(i / nr)]}${r + (i % nr)}`, mb.sym));
          // 台数は1段目に全部(柱符号の段の R〜U をまとめて数える)。2段目からは空欄
          put(ws, `O${f2}`, bi === 0 ? { formula: 'COUNTA(' + plan.filter(p => p.kind === 'names').map(p => `R${p.r}:U${p.r + h - 1}`).join(',') + ')', result: nm } : null);
        } else {
          // コメントの段: 柱符号は書かず、特記外と違う柱だけ「柱符号 ←シーム方向：…」を上から1行ずつ(赤字・ＭＳ Ｐ明朝 9・左詰め。今までの←シーム方向と同じ書式)
          seamDiff.forEach((mb, j) => {
            const c = ws.getCell(`R${r + j}`);
            c.value = `${mb.sym} ←シーム方向：${seam[mb.dwg]}`;
            c.font = { name: 'ＭＳ Ｐ明朝', size: 9, color: { argb: 'FFFF0000' } };
            c.alignment = { horizontal: 'left', vertical: 'middle' };
          });
          nr = seamDiff.length;
          put(ws, `O${f2}`, null);
        }
        if (blk.kind === 'names') notes.length = 0;   // 柱符号の段には←ダイア出寸法を書かない(コメントの段に書く)
        for (const [addr, sv] of seamNotes) {   // 赤字・ＭＳ Ｐ明朝 9(提出済みExcelと同じ)。右のセルが空いているときだけ
          const c = ws.getCell(addr);
          if (c.value) continue;
          c.value = '←シーム方向：' + sv;
          c.font = { name: 'ＭＳ Ｐ明朝', size: 9, color: { argb: 'FFFF0000' } };
          c.alignment = { horizontal: 'left', vertical: 'middle' };
        }
        if (blk.kind === 'names') sizeNg.length = 0;
        for (const [q, tx] of sizeNg) {   // 赤の太字(←ダイア出寸法より目立たせる)
          const c = ws.getCell(`R${q}`);
          c.value = tx;
          c.font = { name: 'ＭＳ Ｐ明朝', size: 10, bold: true, color: { argb: 'FFFF0000' } };
          c.alignment = { horizontal: 'left', vertical: 'middle' };
        }
        for (const [q, dv] of notes) {   // 赤字・ＭＳ Ｐ明朝 10(提出済みExcelと同じ)
          const c = ws.getCell(`R${q}`);
          if (c.value) continue;
          c.value = '←ダイア出寸法：' + dv;
          c.font = { name: 'ＭＳ Ｐ明朝', size: 10, color: { argb: 'FFFF0000' } };
          c.alignment = { horizontal: 'left', vertical: 'middle' };
        }
        put(ws, `Q${f2}`, blk.kind === 'all' || bi === 0 ? { formula: `Q${f1}*O${f2}`, result: r2(sumQ * nm) } : null);
        // めっきの製品: 台数の2行の R〜S(柱符号・注記・絵を置かない所)に「メッキ製品」を紫の太字で大きめに(2026-12-08 ユーザー指示 26-14 N1C-11。
        //   文字が切れないよう2行×2列をつなげ、縮小して全体を表示)
        if (b.plating && (blk.kind === 'all' || bi === 0)) {
          ws.mergeCells(`R${f1}:S${f2}`);
          const c = ws.getCell(`R${f1}`);
          c.value = 'メッキ製品';
          c.font = { name: 'ＭＳ Ｐゴシック', size: 16, bold: true, color: { argb: 'FF7030A0' } };
          c.alignment = { horizontal: 'center', vertical: 'middle', shrinkToFit: true };
        }
        // PL形状注意(odd は下→上)。番号は提出済みExcelと同じ: ①=いちばん下の板、②③…=その上の板の順
        //   置き場所: 1枚=T列 / 2枚=①R・②T(同じ高さ) / 3枚以上=①R(下段)・②T(上段)・③T(下段)・④R(上段)
        // BH柱: 板は出寸法に関係なく必ず「ダイア出寸法注意」の絵(同じ出寸法の板は1枚の絵にまとめ、※は全部の板に)。
        //   2026-11-26 ユーザー指示「BH柱は必ず出す」。以前は特記外と同じ出寸法の板(3C-14 8階の ODY112、30/30)では絵が出なかった
        const odd = (g.odd || []).slice();
        const bhd = (g.bhdia || []).slice();
        const bseen = {};
        for (const d of bhd) {
          const k = `${d.ox}/${d.oy}`;
          if (bseen[k]) { bseen[k].marks.push(d.mark); continue; }
          odd.push(bseen[k] = { mark: d.mark, marks: [d.mark], svg: d.svg, title: 'ダイア出寸法注意' });
        }
        if (blk.kind === 'names') odd.length = 0;   // 柱符号の段には絵を置かない(コメントの段に置く)
        // 置く行(q=絵の1行目。見出しは q-1)。2026-11-26 ユーザー指示: 1・2枚は大きめに、3枚以上ははみ出さない・絵どうしも重ねない。
        //   R〜U 列に字がある行(柱符号・←シーム方向・←ダイア出寸法)より下に置く(字は右の空いたセルにはみ出して見えるので R〜U をまとめて見る)
        const lastRow = r + h - 1;
        const used = (from, to) => { let u = from - 1; for (let n = from; n <= to; n++) if (['R', 'S', 'T', 'U'].some(cc => { const v = ws.getCell(`${cc}${n}`).value; return v !== null && v !== undefined && v !== ''; })) u = n; return u; };
        const head = rr + 1 + e;   // 板の見出しの行(ここより上には置かない)
        let place = [];
        if (odd.length && odd.length <= 2) {
          // 1・2枚: 板の見出しの行から表の最後の行までを使い、字のある行の下から(2枚は ①R・②T を同じ高さに)
          let q = Math.max(head, used(r, lastRow) + 1) + 1;
          if (lastRow - q + 1 < 5) q = Math.max(head, used(r, r + nr - 1) + 1) + 1;   // ←ダイア出寸法が下の方にあって狭すぎるときは、柱符号の下から
          // 1枚は R〜U の4列の幅を使い、真ん中に置く(T・U の2列では幅で大きさが決まってしまい大きくできなかった)。見出しは S 列
          place = odd.length === 1 ? [[odd[0], 'R', q, '', 4, 'S']] : [[odd[0], 'R', q, ' ①'], [odd[1], 'T', q, ' ②']];
        } else if (odd.length > 2) {
          // 3枚以上: ①R(下段)・②T(上段)・③T(下段)・④R(上段)。上段は字のある行の下から、下段は表の下半分から
          const up = Math.max(r + 3, used(r, r + nr - 1) + 2), low = Math.max(r + 9, up + 4);
          place = [[odd[0], 'R', low, ' ①'], [odd[1], 'T', up, ' ②'], [odd[2], 'T', low, ' ③']]
            .concat(odd.length > 3 ? [[odd[3], 'R', up, ' ④']] : []);
        }
        for (const [o, c, q, lab, span = 2, tc = c] of place) {
          // ※と見出しは置く行のひな形の書式に関係なく、赤・ＭＳ Ｐ明朝 10・中央(提出済みExcelと同じ)
          const red = addr => { const cl = ws.getCell(addr); cl.font = { name: 'ＭＳ Ｐ明朝', size: 10, color: { argb: 'FFFF0000' } }; cl.alignment = { horizontal: 'center', vertical: 'middle' }; };
          put(ws, `${tc}${q - 1}`, '※　' + (o.title || 'PL形状注意') + lab); red(`${tc}${q - 1}`);
          (o.marks || [o.mark]).forEach(mk => (markRow[mk] || []).forEach(q2 => { put(ws, `C${q2}`, '※' + lab.trim()); red(`C${q2}`); }));
          if (images && o.svg) {
            // 置ける枠: 横=その列から span 列(R・S か T・U。1枚は R〜U)、縦=絵の行から、同じ列の下の絵の見出しの上(無ければ表の最後の行)まで。
            //   印刷・PDF では画面の計算より少し大きく出るので 0.92 倍(はみ出して次の表の柱符号や隣の絵に重ならないように)
            const below = place.filter(p => p[1] === c && p[2] > q).map(p => p[2] - 2);
            const last = below.length ? Math.min(...below) : lastRow;
            let hpx = 0; for (let n = q; n <= last; n++) hpx += (ws.getRow(n).height || 14.25) * 96 / 72;
            const c0 = c.charCodeAt(0) - 64, cws = [];
            for (let k = 0; k < span; k++) cws.push(colPx(ws.getColumn(c0 + k).width));
            const wpx = cws.reduce((a, v) => a + v, 0) - 8.5;
            const im = await svgPng(o.svg, (wpx - 6) * 0.92, (hpx - 6) * 0.92);
            const id = out.addImage({ base64: im.data, extension: 'png' });
            // 左の余白: 2列の枠は 8.5(今まで通り)、4列の枠は真ん中に置く。列をまたぐ分は次の列へ進める
            let off = span > 2 ? 8.5 + Math.max(0, (wpx - im.w) / 2) : 8.5, k = 0;
            while (k < span - 1 && off >= cws[k]) { off -= cws[k]; k++; }
            ws.addImage(id, { tl: { col: c0 - 1 + k + off / (cws[k] * 0.75), row: q - 1 + 3 / ((ws.getRow(q).height || 14.25)) }, ext: { width: im.w, height: im.h } });
          }
        }
        // 短管の絵(D〜M列 × 板の行)
        if (images && b.segs) {
          let wpx = 0, hpx = 0;
          for (let c = 4; c <= 13; c++) wpx += colPx(ws.getColumn(c).width);
          for (let q = rr + 2 + e; q < f1; q++) hpx += rowPx(ws.getRow(q).height);
          const id = out.addImage({ base64: pipePng(b, wpx, hpx, res.verify), extension: 'png' });
          ws.addImage(id, { tl: { col: 3, row: rr + 1 + e }, br: { col: 13, row: f1 - 1 }, editAs: 'oneCell' });
        }
        r += h;
        }   // 段ごと
        // 大組図を開くリンク(V=図面番号・W=A付き図面番号・X=製品名。柱符号1つにつき1行)。この表の段の行の中に書き、
        //   入りきらない分は右の Y〜AA、AB〜AD…に続ける(2026-12-04 ユーザー指示。以前は表の行を超えて次の表の行にはみ出していた)
        const H = plan.length * h;
        g.members.forEach((mb, i) => {
          const k = Math.floor(i / H), q = r0 + (i % H), cv = 22 + 3 * k;
          linkGroups = Math.max(linkGroups, k);
          // 図番の頭が複数(26-16 EB1・EB2・EB3 を一緒に)のときは鍵が図番そのもの、1つのときは番号
          const no = mb.dwg in res.files.full ? mb.dwg : mb.dwg.split('-').pop(), fn = res.files.full[no], fa = res.files.sec[no];
          linkCell(ws, colName(cv) + q, mb.dwg, fn ? link(fn) : '');
          // W列は A付きのファイルがある図面だけ(無い図面に架空の「図番A」を書かない。2026-12-09 ユーザー指摘)。
          //   断面図が立面図と同じファイルの中にある工事(26-16。A付きのファイルが1つも無い)は W列が全部空く
          if (fa) linkCell(ws, colName(cv + 1) + q, mb.dwg + 'A', fa ? link(fa) : '');
          linkCell(ws, colName(cv + 2) + q, mb.sym, fn ? link(fn) : '');
        });
      }
      // リンクの列を右に足したときは、見出し(1・2行目)と幅も V〜X と同じに
      for (let k = 1; k <= linkGroups; k++) for (let j = 0; j < 3; j++) {
        const cn = colName(22 + 3 * k + j);
        ws.getColumn(22 + 3 * k + j).width = 15;
        [1, 2].forEach(q => { const s = ws.getCell(colName(22 + j) + q), d = ws.getCell(cn + q); d.value = s.value; d.style = clone(s.style); });
      }
      ws.pageSetup.printArea = `B1:U${r - 1}`;
      ws.pageSetup.printTitlesRow = '1:2';
    }
    // 板シート: 照合に使った手配書CSVの行(図面で使う板は全部の節の同じ切板。2026-12-04)と、図面で使わないこの節の柱ダイアの行を、列も含めてそのまま
    prog('Excelを作っています…(板・照合)', 0.92);
    const ps = out.addWorksheet('板');
    const pr = res.plate_rows;
    ps.addRow(pr.header); pr.rows.forEach(row => ps.addRow(row.map(v => String(v))));
    ps.getRow(1).font = { bold: true };
    pr.header.forEach((hd, i) => { ps.getColumn(i + 1).width = Math.min(40, Math.max(8, String(hd).length * 2 + 2)); });
    // 照合シート(2026-12-03 ユーザー指示で作り直し): 図面で使っている板だけを、図面と手配を並べて比べる。
    //   板マーク|図面板厚|手配板厚|図面形状|手配形状|図面枚数|手配枚数|残数|注文番号|注文者|判定
    //   残数 = 手配枚数 − 図面枚数。プラスはほかの図面の分(問題なし)、マイナスだけ不足。
    //   食い違うセル(板厚・形状・枚数・手配書に無い)と判定は黄色・赤太文字。重量の食い違いは判定だけ(重量の列は無い)
    const vs = out.addWorksheet('照合');
    const hd = ['板マーク', '図面板厚', '手配板厚', '図面形状', '手配形状', '図面枚数', '手配枚数', '残数', '注文番号', '注文者', '判定'];
    vs.addRow(hd); vs.getRow(1).font = { bold: true };
    // 注文者: キャッシュの注文番号リスト(GAS が工事で絞って返す [発注番号, 作成者])から引く。
    // リストに無い注文・作成者が空の注文は出さない(2026-12-02 ユーザー指示)。同じ注文者は1つ、違う注文者はアンダーバーでつなぐ(2026-12-03)
    const who = new Map((args.chumon || []).map(([no, n]) => [String(no).trim(), String(n || '').trim()]));
    const whoOf = v => [...new Set((v.nos || []).map(no => who.get(no) || '').filter(Boolean))].join('_');
    // 注文番号: 発注番号(例 11-2-097A)の最後の数字だけ(頭の0を取る。末尾の英字は残す → 97A)。複数の注文はアンダーバーでつなぐ
    const noOf = v => [...new Set((v.nos || []).map(no => String(no).trim().split('-').pop().replace(/^0+(?=\d)/, '')).filter(Boolean))].join('_');
    // 値が1つなら数値のまま(Excelで計算できるように)。複数あるときはアンダーバーでつないだ文字
    const jn = a => !a || !a.length ? '' : (a.length === 1 && typeof a[0] === 'number' ? a[0] : a.map(String).join('_'));
    const BAD = { fill: { type: 'pattern', pattern: 'solid', fgColor: { argb: YEL } }, font: { bold: true, color: { argb: 'FFFF0000' } } };
    Object.entries(res.verify).filter(([m, v]) => v.use > 0).forEach(([m, v]) => {   // 図面で使っている板だけ(手配だけの板は出さない)
      const row = vs.addRow([m, v.t_dwg, jn(v.t_csv), v.dim ? `${v.dim[0]}x${v.dim[1]}` : '', v.ab ? v.ab.map(([a, b]) => `${a}x${b}`).join('_') : '',
        v.use, v.n || 0, (v.n || 0) - v.use, /^\d+$/.test(noOf(v)) ? +noOf(v) : noOf(v), whoOf(v), v.ok ? 'OK' : v.ng.join('、')].map(x => x === null || x === undefined ? '' : x));
      const k = new Set(v.kinds || (v.ok ? [] : ['w']));
      const cols = [];
      if (k.has('none')) cols.push(1, 6, 7, 8);   // 手配書に無い: 手配枚数 0・残数マイナス
      if (k.has('t')) cols.push(2, 3);
      if (k.has('dim')) cols.push(4, 5);
      if (k.has('n')) cols.push(6, 7, 8);
      if (k.has('col')) cols.push(1);   // 板マークの数字と柱の外寸が合わない(手配間違いの疑い)
      if (!v.ok) cols.push(11);
      cols.forEach(ci => { const c = row.getCell(ci); c.fill = BAD.fill; c.font = BAD.font; });
    });
    [10, 9, 9, 13, 13, 9, 9, 7, 12, 14, 60].forEach((w, i) => { vs.getColumn(i + 1).width = w; });
    prog('Excelを保存しています…', 0.97);
    const buf = await out.xlsx.writeBuffer();
    return typeof Blob !== 'undefined' ? new Blob([buf], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }) : buf;
  }

  const api = { prepare, build, groupWeight, unitW, platePos, sortFloors };
  root.TankanExcel = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
