'use strict';
// 塗装工程進捗グラフ・工程表: 締め期間(前月21日〜当月20日)に塗装した本数。
// 上に柱・大梁・他の1日ごとの棒グラフ、下に工事別の工程表(どちらもユーザー指示。重さと折れ線は出さない)。
// グラフと工程表を1つの表の中に置き、日付の列をそろえる
window.PaintChart = (function () {
  const PARTS = [['柱', '#257de0'], ['大梁', '#f47230'], ['他', '#007a2e']];      // 色はユーザー指定(青・オレンジ・緑)。小梁などは「他」
  const MONTHS = 12, STEPS = 5;
  const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text !== undefined) e.textContent = text; return e; };
  const pad = (n) => String(n).padStart(2, '0');
  const ymd = (d) => `${d.getFullYear()}/${pad(d.getMonth() + 1)}/${pad(d.getDate())}`;
  const num = (n) => n.toLocaleString('ja-JP');
  const total = (list) => list.reduce((a, b) => a + b, 0);
  const full = (s) => { const d = new Date(s); return `${d.getMonth() + 1}/${d.getDate()}(${'日月火水木金土'[d.getDay()]})`; };
  let back = 0, only = '';       // back: 何か月前の締めか。only: 選んでいる工事(''=全工事)

  // 21日からは次の月の締め
  function period(n) {
    const now = new Date(), m = now.getMonth() + (now.getDate() > 20 ? 1 : 0) - n;
    const end = new Date(now.getFullYear(), m, 20), days = [];
    for (let d = new Date(end.getFullYear(), end.getMonth() - 1, 21); d <= end; d.setDate(d.getDate() + 1)) days.push(ymd(d));
    return { days, name: `R${end.getFullYear() - 2018}年${end.getMonth() + 1}月20日〆`, close: `${end.getMonth() + 1}/20〆` };
  }
  // 目盛りの1つ分(本数なので整数)
  function step(max) {
    const raw = Math.max(max / STEPS, 1), p = Math.pow(10, Math.floor(Math.log10(raw)));
    return [1, 2, 3, 4, 5, 6, 8, 10].map((x) => x * p).find((x) => x >= raw - 1e-9);
  }

  function draw(root, data, again) {
    root.textContent = '';
    const { days, name, close } = period(back), at = new Map(days.map((d, i) => [d, i]));
    // ボタンに出すのは、この期間に1本でも塗装した工事だけ(ユーザー指示)。選んでいた工事が無くなったら全工事に戻す
    const has = new Set(data.days.filter((r) => at.has(r[0])).map((r) => r[1]));
    const kojis = data.koji.filter((k) => has.has(k.no)).sort((a, b) => a.no.localeCompare(b.no));
    if (only && !kojis.some((k) => k.no === only)) only = '';
    // 部位別の本数を日付の列へ入れる。sum=工事ごと、all=グラフに出す合計
    const zero = () => PARTS.map(() => days.map(() => 0)), sum = {}, all = zero();
    data.days.forEach(([d, no, part, n]) => {
      const i = at.get(d); if (i === undefined || (only && no !== only)) return;
      const p = PARTS.findIndex((x) => x[0] === part); (sum[no] = sum[no] || zero())[p][i] += n; all[p][i] += n;
    });
    const shown = kojis.filter((k) => sum[k.no]), day = days.map((_, i) => total(all.map((p) => p[i]))), sumAll = total(day);
    const off = (d) => data.calendar[d] === false, hasCal = days.some((d) => data.calendar[d] !== undefined);

    // ---- 期間と工事の選択 ----
    const bar = el('div', 'row chart-tools'), sel = el('select'), prev = el('button', '', '◀'), next = el('button', '', '▶');
    prev.type = next.type = 'button'; prev.setAttribute('aria-label', '前の月'); next.setAttribute('aria-label', '次の月'); sel.setAttribute('aria-label', '期間(締め)');
    for (let i = 0; i < MONTHS; i++) sel.append(new Option(period(i).name, i));
    sel.value = back; prev.disabled = back >= MONTHS - 1; next.disabled = back <= 0;
    const go = (n) => { back = n; again(); };
    sel.addEventListener('change', () => go(Number(sel.value))); prev.addEventListener('click', () => go(back + 1)); next.addEventListener('click', () => go(back - 1));
    bar.append(prev, sel, next);
    [{ no: '', name: '全工事' }].concat(kojis).forEach((k) => {
      const b = el('button', k.no === only ? 'on' : '', k.no ? `${k.no} ${k.name}` : k.name); b.type = 'button';
      b.addEventListener('click', () => { only = k.no; again(); }); bar.append(b);
    });
    root.append(bar);

    // ---- 期間の合計本数(グラフの色の見本も兼ねる) ----
    const panel = el('div', 'chart-panel'), head = el('div', 'chart-head'), cards = el('div', 'chart-cards');
    const card = (label, n, unit, color) => { const c = el('div', 'chart-card'), i = el('i'); if (color) { i.style.background = color; c.append(i); } c.append(el('span', '', label), el('b', '', num(n)), el('span', '', unit)); cards.append(c); };
    PARTS.forEach(([p, c], i) => card(p, total(all[i]), '本', c)); card('合計', sumAll, '本');
    if (hasCal) card('営業日数', days.filter((d) => data.calendar[d]).length, '日');
    head.append(el('h2', '', `塗装本数　${name}`), cards); panel.append(head);

    // ---- グラフ(表の1行目) ----
    const scroll = el('div', 'chart-scroll'), table = el('table', 'chart-table'), cols = el('colgroup'); scroll.append(table); table.append(cols);
    ['c-part'].concat(days.map(() => ''), 'c-sum').forEach((c) => cols.append(el('col', c)));
    const s = step(Math.max(...all.flat())), top = s * STEPS, row = el('tr', 'plot-row'), left = el('td', 'lead'), mid = el('td'), plot = el('div', 'plot'), axis = el('div', 'axis');
    axis.append(el('em', '', '本数'));
    for (let i = 0; i <= STEPS; i++) {
      const x = el('span', '', num(s * i)), g = el('div', 'grid'); x.style.bottom = g.style.bottom = i * 100 / STEPS + '%'; axis.append(x); plot.append(g);
    }
    days.forEach((d, i) => {
      const c = el('div', 'day' + (off(d) ? ' off' : '')); c.dataset.day = i;
      all.forEach((p, k) => { const b = el('div', 'bar'); b.style.height = p[i] / top * 100 + '%'; b.style.background = PARTS[k][1]; if (p[i]) b.append(el('b', p[i] > 99 ? 'long' : '', p[i])); c.append(b); });
      plot.append(c);
    });
    if (!sumAll) plot.append(el('p', 'none', 'この期間の塗装の記録は、まだありません'));
    const tip = el('div', 'chart-tip'); tip.hidden = true; plot.append(tip);
    mid.colSpan = days.length; left.append(axis); mid.append(plot); row.append(left, mid, el('td')); table.append(row);

    // ---- 工程表。グラフのすぐ下に全工事の合計、その下に工事別 ----
    const line = (cls, label, color, list) => {
      const tr = el('tr', cls), h = el('td', 'lead'), i = el('i'); if (color) { i.style.background = color; h.append(i); } h.append(label); tr.append(h);
      list.forEach((v, k) => { const td = el('td', off(days[k]) ? 'off' : '', v ? num(v) : ''); td.dataset.day = k; tr.append(td); });
      const n = total(list); tr.append(el('td', 'sum', n ? num(n) : '')); table.append(tr);
    };
    const block = (title, parts) => {
      if (title) { const tr = el('tr', 'title'), td = el('td'); td.colSpan = days.length + 2; td.append(el('span', '', title)); tr.append(td); table.append(tr); }
      const dates = el('tr', 'dates'); dates.append(el('th', 'lead', '部位'));
      days.forEach((d, i) => { const n = Number(d.slice(8)), x = el('th', off(d) ? 'off' : '', i === 0 || n === 1 ? `${Number(d.slice(5, 7))}/${n}` : n); x.dataset.day = i; dates.append(x); });
      dates.append(el('th', 'sum', '計')); table.append(dates);
      PARTS.forEach(([p, c], i) => line('', p, c, parts[i]));
      line('total', title ? '合計' : '全工事 合計', '', days.map((_, i) => total(parts.map((p) => p[i]))));
    };
    if (!only) block('', all);
    shown.forEach((k) => block(`${k.no} ${k.name}「${close}工程表」`, sum[k.no]));
    panel.append(scroll);
    const notes = [['数字は塗装した本数です。', '小梁・間柱などは「他」に入ります。'], ['「データ保存」を押す前の分は', '入っていません。']];
    const undated = total(data.koji.filter((k) => !only || k.no === only).map((k) => k.undated || 0));
    if (undated) notes.push(['塗装日が分からない製品', `${undated}件は入っていません。`, '（出荷リストに「済」とだけあるもの）']);
    if (!hasCal) notes.push(['会社カレンダーを読めなかったので、', '休日の色は出していません。']);
    notes.forEach((n) => { const p = el('p', 'hint'); n.forEach((x) => p.append(el('span', '', x))); panel.append(p); });      // 折り返しは文の切れ目だけ
    root.append(panel);

    // ---- 指した日の列に色を付け、グラフの上では内訳を出す ----
    let now = null;
    const point = (i) => {
      if (i === now) return; now = i;
      table.querySelectorAll('.at').forEach((x) => x.classList.remove('at')); tip.hidden = true;
      if (i !== null) table.querySelectorAll(`[data-day="${i}"]`).forEach((x) => x.classList.add('at'));
    };
    const show = (e) => {
      const c = e.target.closest('[data-day]'); if (!c) return point(null);
      const i = Number(c.dataset.day); point(i);
      if (!c.classList.contains('day') || !day[i]) { tip.hidden = true; return; }
      tip.textContent = ''; tip.append(el('strong', '', full(days[i])));
      const item = (cc, text, v) => { const p = el('div'), k = el('i'); k.style.background = cc; p.append(k, `${text} `, el('b', '', `${num(v)}本`)); tip.append(p); };
      PARTS.forEach(([p, cc], k) => item(cc, p, all[k][i])); item('transparent', '合計', day[i]);
      tip.hidden = false; tip.style.left = i < days.length / 2 ? (i + 1.2) * 100 / days.length + '%' : 'auto'; tip.style.right = i < days.length / 2 ? 'auto' : (days.length - i + 0.2) * 100 / days.length + '%';
    };
    table.addEventListener('pointermove', show); table.addEventListener('pointerdown', show); table.addEventListener('pointerleave', () => point(null));
  }
  return { draw };
})();
