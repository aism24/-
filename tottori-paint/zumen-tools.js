'use strict';
// 図面の画面(zumen.js)の上で、寸法を測り、文字を書く。元の図面には書き込まない。
// 寸法も文字も、図面を閉じると消える(ユーザー指示)。
// 点は図面の座標(mm)で持つので、拡大しても、図枠の位置が変わっても、同じ場所に出る。
window.PaintZumenTools = (function () {
  const RED = '#d0021b', BLUE = '#0057d9', SIZES = { s: 4, m: 7, l: 12 }, LEAST = 13;      // 文字の高さ(A1の紙の上でのmm)と、画面でこれより小さくしない大きさ(px)
  const WRAP = 15;                                // 文字は15字で折り返す(長い1行が図面をおおわないように)
  const FINE = 3;                                 // 吸い付く距離が、紙の上でこれ(mm)より広い間は、点を選ばせない。全体表示のiPadでは17mm(1/30で約50cm)あり、違う点に付くため
  const GRAB = 24, LOUPE = 74, POWER = 3;         // 吸い付く距離・虫めがねの半径(px)と倍率
  // 重ねた指2本は、iPadには1本に見える。触れてすぐは点を選ばず、HOLDだけ止めたら選び始める。離したあともSPLITの間は決めず、近くに指が触れ直したら、広げる途中とみて取り消す
  const HOLD = 250, SPLIT = 220, STILL = 12, CLOSE = 160;      // ミリ秒・ミリ秒・px・px
  const hyp = Math.hypot;

  // 線と円のうち (x,y) から r 以内を通るもの
  function around(raw, x, y, r) {
    const segs = [], rings = [];
    for (const l of raw.lines) {
      const p = l.points;
      for (let i = 0; i + 3 < p.length; i += 2) {
        const ax = p[i], ay = p[i + 1], bx = p[i + 2], by = p[i + 3];
        if (Math.min(ax, bx) > x + r || Math.max(ax, bx) < x - r || Math.min(ay, by) > y + r || Math.max(ay, by) < y - r) continue;
        const dx = bx - ax, dy = by - ay, q = dx * dx + dy * dy, t = q ? Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / q)) : 0;
        const fx = ax + dx * t, fy = ay + dy * t, d = hyp(fx - x, fy - y);
        if (d <= r) segs.push({ ax, ay, bx, by, dx, dy, x: fx, y: fy, d });
      }
    }
    for (const c of raw.arcs) {
      const d = hyp(x - c.x, y - c.y); if (d > c.r + r) continue;
      const on = (a) => { if (!c.arc) return true; const s = c.arc[0]; let e = c.arc[1], n = a; while (e <= s) e += 2 * Math.PI; while (n < s) n += 2 * Math.PI; while (n >= s + 2 * Math.PI) n -= 2 * Math.PI; return n <= e; };
      rings.push({ c, d, on });
    }
    return { segs, rings };
  }

  // 寸法線は、端の黒丸の手前(丸の直径ぶん)で切れ、短い線で丸の中心(二重丸なら、ふち)につながっている。切れ目や短い線の途中に付くと、両端で48mm短く出るので、丸の中心にする(26-16 で確認)
  function toDot(raw, segs, p) {
    for (const s of segs) {
      const long = hyp(s.dx, s.dy); if (long > 200 || long < 1) continue;
      const on = Math.abs((p.x - s.ax) * s.dy - (p.y - s.ay) * s.dx) / long < 0.5 && (p.x - s.ax) * (p.x - s.bx) + (p.y - s.ay) * (p.y - s.by) < 1;
      if (!on) continue;
      // 短い線は、中心から直径ぶん離れた所(切れ目)と、丸の中心か、丸のふちを結ぶ
      const dot = raw.arcs.find((c) => {
        const a = hyp(c.x - s.ax, c.y - s.ay), b = hyp(c.x - s.bx, c.y - s.by), far = Math.max(a, b), near = Math.min(a, b);
        return !c.arc && Math.abs(far - c.r * 2) < 0.5 && Math.abs(far - near - long) < 0.5 && (near < 0.5 || Math.abs(near - c.r) < 0.5);
      });
      if (dot) return { ...p, x: dot.x, y: dot.y, kind: '寸法の端' };
    }
    return p;
  }

  // 指の近くの、測るのに向く点。角・線の端・円の中心・線の交わる所 → 無ければ線や円の上 → それも無ければ指の場所
  function snap(raw, x, y, r) {
    const { segs, rings } = around(raw, x, y, r), found = [];
    const add = (px, py, kind) => { const d = hyp(px - x, py - y); if (d <= r) found.push({ x: px, y: py, kind, d }); };
    segs.forEach((s) => { add(s.ax, s.ay, '端'); add(s.bx, s.by, '端'); });
    rings.forEach(({ c }) => { add(c.x, c.y, '中心'); if (c.arc) c.arc.forEach((a) => add(c.x + c.r * Math.cos(a), c.y + c.r * Math.sin(a), '端')); });
    const near = segs.sort((a, b) => a.d - b.d).slice(0, 80);
    for (let i = 0; i < near.length; i++) for (let j = i + 1; j < near.length; j++) {
      const a = near[i], b = near[j], w = a.dx * b.dy - a.dy * b.dx;
      if (Math.abs(w) < 1e-6 * hyp(a.dx, a.dy) * hyp(b.dx, b.dy)) continue;
      const t = ((b.ax - a.ax) * b.dy - (b.ay - a.ay) * b.dx) / w, u = ((b.ax - a.ax) * a.dy - (b.ay - a.ay) * a.dx) / w;
      if (t >= 0 && t <= 1 && u >= 0 && u <= 1) add(a.ax + a.dx * t, a.ay + a.dy * t, '交点');
    }
    const best = (list) => list.reduce((a, b) => (a && a.d <= b.d ? a : b), null);
    const point = best(found); if (point) return toDot(raw, segs, point);
    const edge = near.filter((s) => s.d <= r * 0.7).map((s) => ({ x: s.x, y: s.y, kind: '線上', d: s.d }));
    rings.forEach(({ c, d, on }) => { const off = Math.abs(d - c.r); if (d > 0 && off <= r * 0.7 && on(Math.atan2(y - c.y, x - c.x))) edge.push({ x: c.x + (x - c.x) * c.r / d, y: c.y + (y - c.y) * c.r / d, kind: '線上', d: off }); });
    const side = best(edge); return side ? toDot(raw, segs, side) : { x, y, kind: '', d: 0 };
  }

  // 図面に書いてある寸法 {値, 寸法線の両端}。数字のすぐ下の、向きの同じ線を寸法線とみる
  // 別の線の数字を拾うことがあるので、描かれた長さと数字の比が SCALES のどれかに合うものだけを使う(rate。1=そのまま、2=2倍に拡大)
  const known = new WeakMap(), SCALES = [1, 1.5, 2, 2.5, 3, 4, 5, 0.5];
  function written(raw, mm) {
    if (known.has(raw)) return known.get(raw);
    const list = [], lines = raw.lines.filter((l) => l.points.length === 4).map(({ points: p }) => { const long = hyp(p[2] - p[0], p[3] - p[1]); return { p, long, ux: (p[2] - p[0]) / long, uy: (p[3] - p[1]) / long }; }).filter((l) => l.long > mm);
    raw.texts.forEach((t) => {
      const m = t.text.replace(/[,\s]/g, ''); if (!/^\d{2,5}(\.\d)?$/.test(m)) return;
      const c = Math.cos(t.angle), n = Math.sin(t.angle), a = t.dx + t.w / 2, b = t.dy + t.h / 2, x = t.x + a * c - b * n, y = t.y + a * n + b * c, v = Number(m); let best = null;
      lines.forEach(({ p, long, ux, uy }) => {
        if (Math.abs(ux * n - uy * c) > 0.02) return;
        const rx = x - (p[0] + p[2]) / 2, ry = y - (p[1] + p[3]) / 2, off = Math.abs(ry * ux - rx * uy);
        if (Math.abs(rx * ux + ry * uy) > t.h || off > t.h * 1.6) return;
        if (!best || off < best.off) best = { v, x, y, p, long, ux, uy, off };
      });
      const rate = best && SCALES.find((r) => Math.min(Math.abs(best.long / r - v), Math.abs((best.long + 1.6 * mm) / r - v)) <= 1);
      if (rate) list.push({ ...best, rate });
    });
    known.set(raw, list); return list;
  }
  // 測った2点と同じ幅の寸法線があり、書いてある数字が違えば、その数字を返す(拡大して描いた所など)。
  // 同じ幅の寸法線が無ければ、近くの寸法が 2倍・3倍 などにそろって描かれているかを見る。何も無ければ null
  function differs(raw, mm, a, b) {
    const span = hyp(b.x - a.x, b.y - a.y), ux = (b.x - a.x) / span, uy = (b.y - a.y) / span, on = (x, y) => (x - a.x) * ux + (y - a.y) * uy, off = (x, y) => Math.abs((y - a.y) * ux - (x - a.x) * uy);
    const all = written(raw, mm), same = all.filter((d) => {
      if (Math.abs(d.ux * uy - d.uy * ux) > 0.02) return false;
      const p = on(d.p[0], d.p[1]), q = on(d.p[2], d.p[3]);
      return Math.abs(Math.min(p, q)) < mm && Math.abs(Math.max(p, q) - span) < mm && off(d.x, d.y) < 100 * mm;       // 寸法線は、端の黒丸の手前で切れていることがある
    }).sort((p, q) => off(p.x, p.y) - off(q.x, q.y));
    if (same.length) return same.some((d) => Math.abs(d.v - span) <= 1.5) ? null : { value: same[0].v };
    const near = all.filter((d) => Math.min(hyp(d.x - a.x, d.y - a.y), hyp(d.x - b.x, d.y - b.y)) < 60 * mm); let big = 0, plain = 0;
    near.forEach((d) => { if (d.rate === 1) plain++; else big++; });
    return big > 1 && big > plain ? { value: 0 } : null;
  }

  const digits = (v) => { const n = Math.round(v * 10) / 10; return (Math.abs(n - Math.round(n)) < 0.05 ? Math.round(n) : n).toLocaleString('ja-JP'); };

  // view = zumen.js の viewer。over = 図面に重ねるcanvas。on = { change(状態), edit(文字, 新しいか), short(すぐ離した), far(広げ方が足りない) }
  function tools(view, over, on) {
    const ctx = over.getContext('2d'), glass = document.createElement('canvas');
    let mode = 'move', sizes = [], first = null, aim = null, notes = [], held = null, touched = null, waiting = false, press = null, ending = null;      // press: 触れてから点を選び始めるまで。ending: 離してから点が決まるまで
    const dpr = () => view.dpr();
    const toScreen = (p) => { const v = view.now(), s = v.sheet; return [v.x + (p.x - s.left) * v.k, v.y + (s.height - (p.y - s.bottom)) * v.k]; };
    const toSheet = (q) => { const v = view.now(), s = v.sheet; return { x: s.left + (q[0] - v.x) / v.k, y: s.bottom + s.height - (q[1] - v.y) / v.k }; };
    const tell = () => on.change({ mode, count: sizes.length, half: !!first });

    const label = (text, x, y, size, color) => {
      ctx.font = `700 ${size}px "Hiragino Sans","Yu Gothic UI",sans-serif`; ctx.textBaseline = 'middle'; ctx.textAlign = 'center';
      const w = ctx.measureText(text).width + size * 0.6, h = size * 1.35;
      ctx.fillStyle = 'rgba(255,255,255,.92)'; ctx.fillRect(x - w / 2, y - h / 2, w, h);
      ctx.fillStyle = color; ctx.fillText(text, x, y);
    };
    const cross = (p, color) => { const d = dpr(), r = 7 * d; ctx.strokeStyle = color; ctx.lineWidth = 2 * d; ctx.beginPath(); ctx.moveTo(p[0] - r, p[1]); ctx.lineTo(p[0] + r, p[1]); ctx.moveTo(p[0], p[1] - r); ctx.lineTo(p[0], p[1] + r); ctx.stroke(); };
    const measure = (m) => {
      const d = dpr(), a = toScreen(m.a), b = toScreen(m.b), long = hyp(b[0] - a[0], b[1] - a[1]) || 1, nx = -(b[1] - a[1]) / long, ny = (b[0] - a[0]) / long;
      ctx.strokeStyle = BLUE; ctx.lineWidth = 2.5 * d; ctx.beginPath(); ctx.moveTo(...a); ctx.lineTo(...b); ctx.stroke(); cross(a, BLUE); cross(b, BLUE);
      const side = ny > 0 || (ny === 0 && nx > 0) ? -1 : 1, away = 18 * d, x = (a[0] + b[0]) / 2 + nx * side * away, y = (a[1] + b[1]) / 2 + ny * side * away;
      label(digits(m.span), x, y, 17 * d, BLUE);
      if (m.wrong) label(m.wrong.value ? `図面の数字は ${digits(m.wrong.value)}` : '拡大した図かも', x, y - 23 * d, 14 * d, RED);
      const w = Math.abs(m.a.x - m.b.x), h = Math.abs(m.a.y - m.b.y);
      if (w > 1 && h > 1) label(`横${digits(w)} 縦${digits(h)}`, x, y + 21 * d, 12 * d, BLUE);
    };
    // 文字の置き場所。点が左下
    const shape = (n) => {
      const v = view.now(), d = dpr(), size = Math.max(LEAST * d, SIZES[n.size] * v.sheet.width / 841 * v.k), rows = n.text.split('\n').flatMap((r) => { const c = [...r], out = []; for (let i = 0; i < c.length || !i; i += WRAP) out.push(c.slice(i, i + WRAP).join('')); return out; });
      ctx.font = `700 ${size}px "Hiragino Sans","Yu Gothic UI",sans-serif`;
      const w = Math.max(...rows.map((r) => ctx.measureText(r).width)) + size * 0.6, h = rows.length * size * 1.3 + size * 0.2, [x, y] = toScreen(n);
      return { size, rows, x, y: y - h, w, h };
    };
    const note = (n) => {
      const b = shape(n), d = dpr();
      ctx.fillStyle = 'rgba(255,250,205,.94)'; ctx.strokeStyle = RED; ctx.lineWidth = (n === touched ? 3 : 1.2) * d;
      ctx.fillRect(b.x, b.y, b.w, b.h); ctx.strokeRect(b.x, b.y, b.w, b.h);
      ctx.fillStyle = RED; ctx.textAlign = 'left'; ctx.textBaseline = 'middle';
      b.rows.forEach((r, i) => ctx.fillText(r, b.x + b.size * 0.3, b.y + b.size * (0.75 + i * 1.3)));
      ctx.beginPath(); ctx.arc(b.x, b.y + b.h, 3.5 * d, 0, 7); ctx.fill();
    };
    // 指で隠れるので、指の上(無理なら下)に広げて見せる
    const loupe = () => {
      const v = view.now(), d = dpr(), r = LOUPE * d, p = aim.at, [cx, cy] = [Math.min(over.width - r, Math.max(r, p[0])), p[1] - r * 1.75 > r ? p[1] - r * 1.75 : p[1] + r * 1.75], k = v.k * POWER;
      glass.width = glass.height = r * 2;
      const c = toScreen(aim.point);
      window.PaintZumen.paint(glass.getContext('2d'), v.sheet, k, r - (c[0] - v.x) * POWER, r - (c[1] - v.y) * POWER);
      ctx.save(); ctx.beginPath(); ctx.arc(cx, cy, r, 0, 7); ctx.clip(); ctx.drawImage(glass, cx - r, cy - r); ctx.restore();
      ctx.strokeStyle = '#444'; ctx.lineWidth = 3 * d; ctx.beginPath(); ctx.arc(cx, cy, r, 0, 7); ctx.stroke();
      cross([cx, cy], RED); if (aim.point.kind) label(aim.point.kind, cx, cy + r * 0.72, 12 * d, RED);
    };
    const paint = () => {
      const v = view.now();
      if (over.width !== v.width || over.height !== v.height) { over.width = v.width; over.height = v.height; }
      ctx.setTransform(1, 0, 0, 1, 0, 0); ctx.clearRect(0, 0, over.width, over.height);
      if (!v.sheet) return;
      notes.forEach(note); sizes.forEach(measure);
      if (first && aim) measure({ a: first, b: aim.point, span: hyp(aim.point.x - first.x, aim.point.y - first.y) });
      else if (first) cross(toScreen(first), BLUE);
      if (aim) { cross(toScreen(aim.point), RED); loupe(); }
    };
    const draw = () => { if (waiting) return; waiting = true; requestAnimationFrame(() => { waiting = false; paint(); }); };
    const aimAt = (q) => { const p = toSheet(q); aim = { at: q, point: snap(view.now().sheet.raw, p.x, p.y, GRAB * dpr() / view.now().k) }; };
    const under = (q) => { const m = 6 * dpr(); return [...notes].reverse().find((n) => { const b = shape(n); return q[0] >= b.x - m && q[0] <= b.x + b.w + m && q[1] >= b.y - m && q[1] <= b.y + b.h + m; }); };

    const settle = () => {
      if (!ending) return; clearTimeout(ending.timer); ending = null;
      const p = aim.point, span = first ? hyp(p.x - first.x, p.y - first.y) : 0; aim = null;
      if (!first) first = p; else if (span > 0) { const s = view.now().sheet; sizes.push({ a: first, b: p, span, wrong: differs(s.raw, s.width / 841, first, p) }); first = null; }
      tell(); draw();
    };
    const drop = () => { if (press) clearTimeout(press.timer); if (ending) clearTimeout(ending.timer); press = ending = aim = null; };

    view.use({
      drawn: paint, busy: () => mode !== 'move',
      // now=true は、もう指が止まっていると分かっているとき
      down(q, now) {
        if (mode === 'move') return false;
        if (mode === 'size') {
          if (ending) { if (hyp(q[0] - aim.at[0], q[1] - aim.at[1]) < CLOSE * dpr()) drop(); else settle(); }
          const mine = press = { from: q, last: q, moved: false };
          mine.timer = setTimeout(() => {
            if (press !== mine) return;
            const v = view.now(); if (GRAB * dpr() / v.k > FINE * v.sheet.width / 841) { mine.moved = true; on.far(); return; }      // このまま動かせば、図面が動く
            press = null; aimAt(mine.last); draw();
          }, now ? 0 : HOLD);
        } else { const n = under(q); held = { from: q, last: q, moved: false, note: n, was: n && { x: n.x, y: n.y } }; touched = n || null; }
        draw(); return true;
      },
      move(q) {
        if (mode === 'size') {
          if (aim) aimAt(q);
          else if (press) {
            if (!press.moved && hyp(q[0] - press.from[0], q[1] - press.from[1]) >= STILL * dpr()) { press.moved = true; clearTimeout(press.timer); }
            if (press.moved) view.pan(q[0] - press.last[0], q[1] - press.last[1]);
            press.last = q;
          }
        }
        else if (held) {
          if (!held.moved && hyp(q[0] - held.from[0], q[1] - held.from[1]) < 10 * dpr()) return;
          held.moved = true;
          if (held.note) { const a = toSheet(held.from), b = toSheet(q); held.note.x = held.was.x + b.x - a.x; held.note.y = held.was.y + b.y - a.y; }
          else view.pan(q[0] - held.last[0], q[1] - held.last[1]);
          held.last = q;
        }
        draw();
      },
      up() {
        if (mode === 'size') {
          if (aim) ending = { timer: setTimeout(settle, SPLIT) };
          else if (press) { const quick = !press.moved; drop(); if (quick) on.short(); }
        } else if (held) {
          const h = held; held = null; touched = null;
          if (h.note) { if (!h.moved) on.edit(h.note, false); }
          else if (!h.moved) on.edit({ ...toSheet(h.from), text: '', size: 'm' }, true);
        }
        draw();
      },
      // 2本目の指が触れた(拡大に切り替わる)
      cancel() { drop(); if (held && held.note) Object.assign(held.note, held.was); held = null; touched = null; draw(); },
    });
    return {
      mode(m) { drop(); mode = m; first = held = touched = null; tell(); draw(); },
      back() { settle(); if (first) first = null; else sizes.pop(); tell(); draw(); },
      clear() { drop(); sizes = []; first = null; tell(); draw(); },
      reset(list) { drop(); sizes = []; first = held = touched = null; mode = 'move'; notes = list || []; tell(); draw(); },
      notes(list) { notes = list; draw(); },
    };
  }
  return { tools, snap, written, differs };
})();
