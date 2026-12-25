'use strict';
// 実寸法師の図面(.tdf)を、iPad・携帯の画面にそのまま描く。読むだけで、書き込みはしない。
// 記録の形は 4バイトの頭(下3バイト=長さ、いちばん上が 0x80 なら生きている記録)+種類+属性。長さの下2ビットは別の印なので落とす。
// 属性が4の倍数のときは「属性を足す記録」の場所で、その記録の属性へ順にたどる(円弧の角度もここにある)。発行PDFと比べて確かめた(2026-12-24)
window.PaintZumen = (function () {
  const LINE = 1, CIRCLE = 2, TEXT = 8, POLY = 16, ANGLE = 0x130000, BOLD = 0x1a0000, BASE = 4;
  // 線種(属性の上3ビット)ごとの、紙の上での 線・すき間 の長さ(mm)
  const DASH = { 1: [0.4, 0.8], 2: [1.78, 1.19], 3: [10.85, 1.19, 0.85, 1.19], 4: [10.85, 1.19, 0.85, 1.19, 0.85, 1.19] };

  // 画像を貼った図面は、TDFの中身が別の入れ物(複合ファイル)の「Contents」に入っている。取り出して返す(column-sekkai の tdf.js と同じ)
  function unwrap(bytes) {
    if (bytes.length < 512 || bytes[0] !== 0xd0 || bytes[1] !== 0xcf || bytes[2] !== 0x11 || bytes[3] !== 0xe0) return bytes;
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength), u32 = (at) => view.getUint32(at, true);
    const size = 1 << view.getUint16(30, true), END = 0xfffffffa, start = (s) => (s + 1) * size, tables = [];
    for (let i = 0; i < 109; i++) tables.push(u32(76 + i * 4));
    for (let next = u32(68), left = u32(72); next < END && left > 0; left--) {
      for (let i = 0; i < size / 4 - 1; i++) tables.push(u32(start(next) + i * 4));
      next = u32(start(next) + size - 4);
    }
    const after = (s) => u32(start(tables[Math.floor(s / (size / 4))]) + (s % (size / 4)) * 4);
    const read = (first, length) => {
      const parts = [];
      for (let s = first, n = 0; s < END && n * size < Math.min(length, bytes.length); s = after(s), n++) parts.push(bytes.subarray(start(s), start(s) + size));
      const out = new Uint8Array(parts.length * size); parts.forEach((p, i) => out.set(p, i * size));
      return out.subarray(0, Math.min(length, out.length));
    };
    const folder = read(u32(48), Infinity), entry = new DataView(folder.buffer, folder.byteOffset, folder.byteLength);
    for (let at = 0; at + 128 <= folder.length; at += 128) {
      const name = new TextDecoder('utf-16le').decode(folder.subarray(at, at + Math.max(0, entry.getUint16(at + 64, true) - 2)));
      if (name !== 'Contents' || folder[at + 66] !== 2) continue;
      const found = read(entry.getUint32(at + 116, true), entry.getUint32(at + 120, true));
      if (found[0] === 0x54 && found[1] === 0x44 && found[2] === 0x46) return found;
    }
    return bytes;
  }

  // 用紙の外に下書きが残っている図面は、用紙の枠(横841:縦594)に合わせる。左下の角を共有する、いちばん大きい横線と縦線の組を枠とみる
  function paper(lines, box) {
    const RATE = 841 / 594, like = (w, h) => Math.abs(w / h / RATE - 1) < 0.005, near = (a, b) => Math.abs(a - b) < 1;
    if (like(box[2] - box[0], box[3] - box[1])) return box;
    const across = [], up = [];
    lines.forEach((l) => {
      const p = l.points;
      for (let i = 0; i + 3 < p.length; i += 2) {
        if (near(p[i + 1], p[i + 3])) across.push([Math.min(p[i], p[i + 2]), p[i + 1], Math.abs(p[i] - p[i + 2])]);
        else if (near(p[i], p[i + 2])) up.push([p[i], Math.min(p[i + 1], p[i + 3]), Math.abs(p[i + 1] - p[i + 3])]);
      }
    });
    const long = (list, least) => list.filter((a) => a[2] > least).sort((a, b) => b[2] - a[2]).slice(0, 200), tall = long(up, 3000);
    for (const a of long(across, 4000)) { const b = tall.find((u) => near(u[0], a[0]) && near(u[1], a[1]) && like(a[2], u[2])); if (b) return [a[0], a[1], a[0] + a[2], a[1] + b[2]]; }
    return box;
  }

  function read(input) {
    const bytes = unwrap(input), view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength), size = bytes.length;
    if (size < 0x28 || bytes[0] !== 0x54 || bytes[1] !== 0x44 || bytes[2] !== 0x46 || bytes[3] !== 0) throw new Error('この形式の図面は、まだ表示できません');
    const u32 = (at) => view.getUint32(at, true), f64 = (at) => view.getFloat64(at, true), sjis = new TextDecoder('shift_jis'), words = new Map();
    const string = (ptr) => {
      if (ptr <= 0 || ptr + BASE >= size) return '';
      if (!words.has(ptr)) { const to = bytes.indexOf(0, ptr + BASE); words.set(ptr, sjis.decode(bytes.subarray(ptr + BASE, to < 0 ? size : to)).trimEnd()); }
      return words.get(ptr);
    };
    // 属性と、途中にある 円弧の角度・太線の印
    const look = (at) => {
      let v = u32(at + 8), arc = null, bold = false;
      for (let i = 0; i < 8 && v && (v & 3) === 0 && v + BASE + 16 <= size; i++) {
        const r = v + BASE, kind = u32(r + 4);
        if (kind === ANGLE && r + 32 <= size) arc = [f64(r + 16), f64(r + 24)]; else if (kind === BOLD) bold = true;
        v = u32(r + 8);
      }
      return { arc, bold, type: (v & 0xff) >> 5, anchor: (v >> 8) & 0xff };
    };
    const good = (...n) => n.every((x) => Math.abs(x) < 1e8);         // 壊れた値(NaNも)は描かない
    const lines = [], arcs = [], texts = [], box = [Infinity, Infinity, -Infinity, -Infinity];
    const grow = (x, y) => { if (x < box[0]) box[0] = x; if (y < box[1]) box[1] = y; if (x > box[2]) box[2] = x; if (y > box[3]) box[3] = y; };
    let at = u32(0x10) + BASE;
    while (at < size - 8) {
      const head = u32(at), len = head & 0xfffffc;
      if (len < 8 || at + len > size) break;
      if (head >>> 24 === 0x80) {
        const kind = u32(at + 4);
        if (kind === LINE && len >= 56) {
          const p = [f64(at + 24), f64(at + 32), f64(at + 40), f64(at + 48)];
          if (good(...p)) { const a = look(at); lines.push({ points: p, type: a.type, bold: a.bold }); grow(p[0], p[1]); grow(p[2], p[3]); }
        } else if (kind === POLY && len >= 60) {
          const n = Math.min(u32(at + 24), Math.floor((len - 28) / 16)), p = [];
          for (let i = 0; i < n * 2; i++) p.push(f64(at + 28 + i * 8));
          if (n > 1 && good(...p)) { const a = look(at); lines.push({ points: p, type: a.type, bold: a.bold }); for (let i = 0; i < p.length; i += 2) grow(p[i], p[i + 1]); }
        } else if (kind === CIRCLE && len >= 48) {
          const x = f64(at + 24), y = f64(at + 32), r = f64(at + 40);
          if (good(x, y, r) && r > 0) { const a = look(at); arcs.push({ x, y, r, arc: a.arc, type: a.type, bold: a.bold }); }
        } else if (kind === TEXT && len >= 76) {
          const text = string(u32(at + 68)), x = f64(at + 24), y = f64(at + 32), h = f64(at + 40), half = f64(at + 48), angle = f64(at + 56);
          if (text && good(x, y, h, angle) && h > 0) {
            // 座標は、9つから選べる基準の位置。横 0左・1中央・2右、縦 0下・1中・2上
            const a = look(at).anchor, known = (a & 15) === 0 && ((a >> 4) & 3) < 3 && a >> 6 < 3, count = [...text].length;
            const w = half > 0 && half < 2 * h ? 2 * half * count : h * 0.7 * count;
            texts.push({ text, x, y, h, w, angle, dx: known ? -((a >> 4) & 3) * w / 2 : 0, dy: known ? -(a >> 6) * h / 2 : 0 });
          }
        }
      }
      at += len;
    }
    if (!lines.length) throw new Error('図面の線を読み取れませんでした');
    return { lines, arcs, texts, box: paper(lines, box), whole: at >= size - 8 };
  }

  // 線の種類ごとに1本の道にまとめておく(拡大のたびに作り直さない)。原点は図面の左下
  function prepare(d) {
    const [x0, y0] = d.box, groups = new Map();
    const of = (o) => { const k = o.type + (o.bold ? 'b' : ''); if (!groups.has(k)) groups.set(k, { path: new Path2D(), type: o.type, bold: o.bold }); return groups.get(k).path; };
    d.lines.forEach((l) => { const p = of(l); p.moveTo(l.points[0] - x0, l.points[1] - y0); for (let i = 2; i < l.points.length; i += 2) p.lineTo(l.points[i] - x0, l.points[i + 1] - y0); });
    d.arcs.forEach((c) => {
      const p = of(c), x = c.x - x0, y = c.y - y0, s = c.arc ? c.arc[0] : 0; let t = c.arc ? c.arc[1] : 2 * Math.PI;
      while (t <= s) t += 2 * Math.PI;
      p.moveTo(x + c.r * Math.cos(s), y + c.r * Math.sin(s)); p.arc(x, y, c.r, s, t);
    });
    return { groups: [...groups.values()], texts: d.texts.map((t) => ({ ...t, x: t.x - x0, y: t.y - y0 })), width: d.box[2] - x0, height: d.box[3] - y0, left: x0, bottom: y0, raw: d };
  }
  // k=1単位が何ドットか、x・y=図面の左上が来るドット
  function paint(ctx, s, k, x, y) {
    const { width: W, height: H } = ctx.canvas, mm = s.width / 841;          // 図枠はA1(幅841mm)。線の長さの目安にだけ使う
    ctx.setTransform(1, 0, 0, 1, 0, 0); ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, W, H);
    const bottom = y + s.height * k, thin = Math.max(1, mm * k * 0.13);
    ctx.strokeStyle = ctx.fillStyle = '#111';
    s.groups.forEach((g) => {
      ctx.setTransform(k, 0, 0, -k, x, bottom);
      ctx.lineWidth = thin * (g.bold ? 2 : g.type >= 3 ? 0.6 : 1) / k; ctx.setLineDash((DASH[g.type] || []).map((n) => n * mm)); ctx.stroke(g.path);
    });
    ctx.textBaseline = 'alphabetic';
    const far = Math.max(W, H);
    s.texts.forEach((t) => {
      const px = x + t.x * k, py = bottom - t.y * k, size = t.h * k * 1.2;
      if (size < 3 || px < -far || py < -far || px > W + far || py > H + far) return;
      ctx.font = `${size}px "MS Gothic","Hiragino Kaku Gothic ProN",sans-serif`;
      const w = ctx.measureText(t.text).width; if (!w) return;
      const c = Math.cos(t.angle), n = Math.sin(t.angle), q = t.w * k / w;
      ctx.setTransform(c * q, -n * q, n, c, px + (t.dx * c - t.dy * n) * k, py - (t.dx * n + t.dy * c) * k);
      ctx.fillText(t.text, 0, 0);
    });
  }

  // canvas に図面を出し、1本指で動かし、2本指・ダブルタップ・ホイールで拡大できるようにする
  function viewer(canvas) {
    let s = null, k = 1, x = 0, y = 0, fit = 1, waiting = false, lastTap = null, tool = null, using = false;      // tool: 指1本の動きを受け取る道具(zumen-tools.js)
    const ctx = canvas.getContext('2d'), fingers = new Map(), dpr = () => Math.min(window.devicePixelRatio || 1, 2);
    const draw = () => { if (waiting) return; waiting = true; requestAnimationFrame(() => { waiting = false; if (s) paint(ctx, s, k, x, y); if (tool) tool.drawn(); }); };
    const keep = () => {           // 図面が画面の外へ行きすぎないようにする
      const hold = (at, len, view) => (len <= view ? (view - len) / 2 : Math.min(view * 0.3, Math.max(view * 0.7 - len, at)));
      x = hold(x, s.width * k, canvas.width); y = hold(y, s.height * k, canvas.height);
    };
    const zoom = (r, cx, cy) => { const to = Math.min(fit * 40, Math.max(fit, k * r)); x = cx - (cx - x) * to / k; y = cy - (cy - y) * to / k; k = to; keep(); draw(); };
    const whole = () => { if (!s) return; fit = Math.min(canvas.width / s.width, canvas.height / s.height) * 0.98; k = fit; x = y = 0; keep(); draw(); };
    const size = () => {
      const b = canvas.getBoundingClientRect(), w = Math.round(b.width * dpr()), h = Math.round(b.height * dpr());
      if (!w || !h || (w === canvas.width && h === canvas.height)) return;
      // iPadの向きを変えても、広げて見ていた所の真ん中と大きさを保つ
      const kept = s && k > fit * 1.01 && [(canvas.width / 2 - x) / k, (canvas.height / 2 - y) / k];
      canvas.width = w; canvas.height = h; if (!kept) { whole(); return; }
      fit = Math.min(w / s.width, h / s.height) * 0.98; k = Math.min(fit * 40, Math.max(fit, k)); x = w / 2 - kept[0] * k; y = h / 2 - kept[1] * k; keep(); draw();
    };
    const at = (e) => { const b = canvas.getBoundingClientRect(); return [(e.clientX - b.left) * dpr(), (e.clientY - b.top) * dpr()]; };
    const middle = () => { const p = [...fingers.values()].slice(0, 2), n = p.length; return { x: p.reduce((a, q) => a + q[0], 0) / n, y: p.reduce((a, q) => a + q[1], 0) / n, gap: n > 1 ? Math.hypot(p[0][0] - p[1][0], p[0][1] - p[1][1]) : 0 }; };
    // 道具を使う間、2本目の指が触れたら、広げるつもりか、置いた手のひら(離れたことが届かなかった指も)かを見分ける。
    // どれかの指が動けば拡大。STILLだけ動かなければ、あとから触れた指を道具に渡し、先の指は無いものとする
    const STILL = 250, SLIP = 12, REST = 400;       // ミリ秒・px・ミリ秒(これより長く置いてある指は、手のひらとみる)
    let owner = null, pen = null, penTime = 0, doubt = null;      // owner: 道具を使っている指。pen: 触れているペン。doubt: 見分けている途中
    const drop = () => { if (using) { using = false; tool.cancel(); } owner = null; if (doubt) clearTimeout(doubt.timer); doubt = null; };
    const forget = () => { drop(); fingers.clear(); pen = null; };
    const give = (id, now) => { owner = id; using = tool.down(fingers.get(id), now); if (!using) owner = null; return using; };
    const slid = (id, p, far) => { const f = fingers.get(id); return Math.hypot(p[0] - f.from[0], p[1] - f.from[1]) > far * dpr(); };
    canvas.addEventListener('pointerdown', (e) => {
      if (pen !== null && e.pointerType === 'touch') { if (e.timeStamp - penTime < 1500) return; forget(); }      // ペンで押している間の指は、手のひら。しばらく動きの無いペンは、離れたことが届かなかったとみる
      if (e.isPrimary || e.pointerType === 'pen') forget();              // ほかに触れている指は無い。残っていれば、離れたことが届かなかった指
      const p = at(e); p.from = p; p.time = e.timeStamp; p.type = e.pointerType; canvas.setPointerCapture(e.pointerId);
      const before = [...fingers.values()]; fingers.set(e.pointerId, p); if (e.pointerType === 'pen') { pen = e.pointerId; penTime = e.timeStamp; }
      if (s && tool && tool.busy()) {
        lastTap = null;
        if (!before.length) { give(e.pointerId, false); return; }
        drop(); fingers.forEach((f) => { f.from = [f[0], f[1]]; });
        const mine = doubt = { id: e.pointerId, rest: before.every((f) => e.timeStamp - f.time > REST) };
        mine.timer = setTimeout(() => { if (doubt === mine) { doubt = null; give(mine.id, true); } }, STILL);
        return;
      }
      const twice = fingers.size === 1 && lastTap && e.timeStamp - lastTap.time < 320 && Math.hypot(p[0] - lastTap.p[0], p[1] - lastTap.p[1]) < 40 * dpr();
      lastTap = twice || fingers.size > 1 ? null : { time: e.timeStamp, p };
      if (twice && s) { if (k > fit * 1.5) whole(); else zoom(4, ...p); }
    });
    canvas.addEventListener('pointermove', (e) => {
      if (!s || !fingers.has(e.pointerId)) return;
      if (e.pointerId === pen) penTime = e.timeStamp;
      const q = at(e), old = fingers.get(e.pointerId), put = () => fingers.set(e.pointerId, Object.assign(q, { from: old.from, time: old.time, type: old.type }));
      if (doubt) { if (!slid(e.pointerId, q, SLIP)) return; drop(); }
      if (using) {
        if (e.pointerId === owner) { put(); tool.move(q); return; }
        if (!slid(e.pointerId, q, SLIP * 2)) return;       // 置いた手のひらの、わずかな動き
        drop();
      }
      const a = middle(); put(); const b = middle();
      x += b.x - a.x; y += b.y - a.y;
      if (lastTap && Math.hypot(q[0] - lastTap.p[0], q[1] - lastTap.p[1]) > 12 * dpr()) lastTap = null;
      if (a.gap > 10 && b.gap > 10) zoom(b.gap / a.gap, b.x, b.y); else { keep(); draw(); }
    });
    ['pointerup', 'pointercancel'].forEach((n) => canvas.addEventListener(n, (e) => {
      if (!fingers.has(e.pointerId)) return;
      if (doubt) {            // 手のひらを置いたまま、軽く押した
        const tap = n === 'pointerup' && doubt.id === e.pointerId && doubt.rest; drop();
        if (tap) give(e.pointerId, false);
      }
      fingers.delete(e.pointerId); if (pen === e.pointerId) pen = null;
      if (!using || owner !== e.pointerId) return;
      using = false; owner = null; if (n === 'pointerup') tool.up(); else tool.cancel();
    }));
    document.addEventListener('visibilitychange', () => { if (document.hidden) forget(); });        // ほかのアプリへ移ると、離れたことが届かない
    canvas.addEventListener('wheel', (e) => { e.preventDefault(); if (s) zoom(Math.exp(-e.deltaY / 400), ...at(e)); }, { passive: false });
    new ResizeObserver(size).observe(canvas);
    return {
      show(sheet) { forget(); s = sheet; k = fit; lastTap = null; if (!s) { ctx.setTransform(1, 0, 0, 1, 0, 0); ctx.clearRect(0, 0, canvas.width, canvas.height); if (tool) tool.drawn(); return; } size(); whole(); },
      zoom: (r) => s && zoom(r, canvas.width / 2, canvas.height / 2), whole,
      use(t) { tool = t; }, dpr, pan(dx, dy) { x += dx; y += dy; keep(); draw(); }, now: () => ({ sheet: s, k, x, y, width: canvas.width, height: canvas.height }),
    };
  }
  return { read, prepare, paint, viewer };
})();
