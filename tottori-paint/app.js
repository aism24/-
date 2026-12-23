'use strict';
(function () {
  const $ = (id) => document.getElementById(id);
  const GAS = window.PAINT_GAS_URL;
  const FIELDS = ['key', 'setsu', 'block', 'date', 'part', 'plant', 'zu', 'mark', 'size', 'len', 'n', 'weight', 'kind', 'shape', 'made', 'excel'];
  const store = {
    get(k, d) { try { const v = localStorage.getItem('tottori-paint:' + k); return v === null ? d : JSON.parse(v); } catch (e) { return d; } },
    set(k, v) { try { localStorage.setItem('tottori-paint:' + k, JSON.stringify(v)); return true; } catch (e) { return false; } },
    del(k) { localStorage.removeItem('tottori-paint:' + k); },
  };
  const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text !== undefined) e.textContent = text; return e; };
  const pad = (n) => String(n).padStart(2, '0');
  const ymd = (d) => `${d.getFullYear()}/${pad(d.getMonth() + 1)}/${pad(d.getDate())}`;
  const today = () => ymd(new Date());
  const newId = () => Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 12);
  function dayText(s) {
    if (!s) return '日付なし';
    const d = new Date(s.replace(/\//g, '-') + 'T00:00:00');
    return isNaN(d) ? s : `${d.getMonth() + 1}/${d.getDate()}(${'日月火水木金土'[d.getDay()]})`;
  }
  const ton = (list) => { const t = list.reduce((a, p) => a + (Number(p.weight) || 0), 0); return t.toFixed(t && t < 1 ? 2 : 1) + 't'; };

  let pass = store.get('pass', ''), kojis = store.get('kojis', []), koji = store.get('koji', '');
  let view = store.get('view', 'paint'), mode = 'todo', part = null;     // part: null=まだ選んでいない、''=全部
  let info = null, products = [], marks = {};
  let queue = store.get('queue', []);       // まだ送れていない記録。電波が無いときはここに残る
  let sending = false, offline = false, lastSync = '', problem = '';
  const selected = new Set(), opened = new Set();

  // ---- 通信 ----
  async function call(body, tries = 3) {
    let error;
    for (let i = 0; i < tries; i++) {
      const stop = new AbortController(), timer = setTimeout(() => stop.abort(), 60000);
      let answer = null;
      try {
        const res = await fetch(GAS, { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: JSON.stringify({ ...body, pass }), signal: stop.signal });
        answer = JSON.parse(await res.text());
      } catch (e) { error = e; }
      clearTimeout(timer);
      if (answer) {
        if (answer.status === 'success') return answer;
        const e = new Error(answer.message || '返事がありません'); e.server = true; throw e;
      }
      if (navigator.onLine === false) break;
      if (i < tries - 1) await new Promise((r) => setTimeout(r, 1000 * (i + 1)));
    }
    throw error;
  }
  const badPass = (e) => e.server && /合言葉が違います/.test(e.message);

  function showSync() {
    const box = $('sync'); box.textContent = '';
    if (!info) return;
    box.append(el('div', '', '出荷リスト: ' + info.file));
    const line = el('div');
    if (queue.length) line.append(el('span', 'wait', `未送信 ${queue.length}件`), ' ');
    line.append(offline ? '電波なし(つながると自動で送ります)' : problem ? problem : lastSync ? `${lastSync} 更新` : '確認中…');
    box.append(line);
  }

  function saveCache(no) { store.set('data:' + no, { info, products, marks }); }

  async function refresh() {
    const no = koji;
    if (!no) return;
    try {
      const a = await call({ action: 'state', koji: no, version: products.length && info ? info.version : '' });
      if (no !== koji) return;
      info = a.koji; marks = a.marks;
      if (a.products) products = a.products.map((r) => Object.fromEntries(FIELDS.map((f, i) => [f, r[i]])));
      offline = false; problem = '';
      const d = new Date(); lastSync = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
      saveCache(no); render();
    } catch (e) { failed(e); }
  }
  function failed(e) {
    if (badPass(e)) return askPass('合言葉が違います');
    offline = !e.server; problem = e.server ? e.message : '';
    showSync();
  }

  // ためてある記録を、工事ごとにまとめて送る。送れた分だけ消す
  async function flush() {
    if (sending || !queue.length || !pass) return;
    sending = true;
    try {
      while (queue.length) {
        const no = queue[0].koji, part = queue.filter((q) => q.koji === no).slice(0, 300);
        await call({ action: 'record', koji: no, events: part.map(({ id, key, value }) => ({ id, key, value })) });
        const sent = new Set(part.map((q) => q.id));
        if (no === koji) { part.forEach((q) => { marks[q.key] = q.value; }); }
        queue = queue.filter((q) => !sent.has(q.id));
        store.set('queue', queue);
        if (no === koji && info) saveCache(no);
        offline = false; problem = '';
        showSync();
      }
    } catch (e) { failed(e); } finally { sending = false; }
  }

  // ---- 状態: '' 未塗装 / '×' 対象外 / '済' 日付なしの塗装済 / 日付 ----
  // アプリの記録があればそれ、無ければ出荷リストの塗装の列
  let waiting = {};
  function state(p) {
    const v = p.key in waiting ? waiting[p.key] : p.key in marks ? marks[p.key] : p.excel;
    return v === '未' ? '' : v;
  }
  const group = (p) => { const s = state(p); return !s ? 'todo' : s === '×' ? 'out' : 'done'; };

  function record(value) {
    const items = products.filter((p) => selected.has(p.key));
    if (!items.length) return;
    queue = queue.concat(items.map((p) => ({ id: newId(), koji, key: p.key, value })));
    if (!store.set('queue', queue)) alert('このiPadに記録をためられませんでした。\n送信が終わるまで、この画面を閉じないでください。');
    selected.clear();
    toast(value === '未' ? `${items.length}件を未塗装に戻しました` : value === '×' ? `${items.length}件を対象外にしました` : `${items.length}件を ${dayText(value)} の塗装済にしました`);
    render(); flush();
  }

  // ---- 塗装の記録 ----
  const byDate = (a, b) => (a.date || '9999').localeCompare(b.date || '9999') || a.block.localeCompare(b.block, 'ja');
  // anyPart=true は部位を絞らない(部位ごとの件数用)。文字で探すときも、全部の部位から探す
  function shown(anyPart) {
    const setsu = $('f-setsu').value, made = $('f-made').checked;
    const word = $('f-text').value.normalize('NFKC').trim().toUpperCase();
    return products.filter((p) => group(p) === mode && (!setsu || p.setsu === setsu) && (anyPart || word || !part || p.part === part) && (!made || p.made)
      && (!word || (p.mark + ' ' + p.zu).normalize('NFKC').toUpperCase().includes(word)));
  }
  function options(select, values, all) {
    const now = select.value; select.textContent = '';
    select.append(new Option(all, ''));
    values.forEach((v) => select.append(new Option(v, v)));
    if (values.includes(now)) select.value = now;
  }
  const uniq = (f) => [...new Set(products.map((p) => p[f]).filter(Boolean))];

  function itemRow(p) {
    const b = el('button', 'item' + (selected.has(p.key) ? ' sel' : '')); b.type = 'button'; b.dataset.key = p.key;
    b.setAttribute('aria-pressed', selected.has(p.key));
    const kind = p.kind ? el('span', 'kind', p.kind) : el('span', 'kind none', '区分未入力');
    const s = state(p), etc = [p.shape, s && s !== '×' ? (s === '済' ? '済(日付なし)' : dayText(s) + ' 塗装') : ''].filter(Boolean).join('　');
    b.append(el('span', 'box', '✓'), el('span', 'mk', p.mark), el('span', 'zu sub', p.zu), el('span', 'part' + (p.made ? ' made' : ''), p.part),
      el('span', 'size sub', p.size), el('span', 'len num sub', p.len), el('span', 'w num', p.weight ? Number(p.weight).toFixed(2) + 't' : '−'), kind, el('span', 'etc sub', etc));
    return b;
  }

  function renderParts() {
    const counts = new Map(uniq('part').map((v) => [v, 0])), all = shown(true);
    all.forEach((p) => counts.set(p.part, (counts.get(p.part) || 0) + 1));
    const names = [...counts.keys()].filter((v) => counts.get(v));
    if (names.length && (part === null || (part && !counts.has(part)))) part = names[0];
    if (part && !names.includes(part)) names.push(part);         // 0件になっても、選んでいる部位は残す
    const box = $('parts'), searching = $('f-text').value.trim() !== ''; box.textContent = '';
    names.concat('').forEach((v) => {
      const b = el('button', !searching && v === part ? 'on' : '', `${v || '全部'} ${v ? counts.get(v) || 0 : all.length}`);
      b.type = 'button'; b.dataset.part = v; box.append(b);
    });
  }
  function renderPaint() {
    renderParts();
    document.querySelectorAll('#mode button').forEach((b) => {
      const n = products.filter((p) => group(p) === b.dataset.mode).length;
      b.textContent = { todo: '未塗装', done: '塗装済', out: '対象外' }[b.dataset.mode] + ` ${n}`;
      b.classList.toggle('on', b.dataset.mode === mode);
    });
    const list = $('list'), items = shown(), blocks = new Map(), searching = $('f-text').value.trim() !== '';
    items.forEach((p) => { if (!blocks.has(p.block)) blocks.set(p.block, []); blocks.get(p.block).push(p); });
    list.textContent = '';
    if (!items.length) list.append(el('p', '', products.length ? '当てはまる製品はありません' : '読み込み中…'));
    [...blocks.values()].sort((a, b) => byDate(a[0], b[0])).forEach((ps) => {
      const block = ps[0].block, open = searching || opened.has(block), chosen = ps.filter((p) => selected.has(p.key)).length;
      const box = el('section', 'block'), head = el('div', 'head'), title = el('button', 'open'); title.type = 'button'; title.dataset.block = block;
      title.setAttribute('aria-expanded', open);
      const late = mode === 'todo' && ps[0].date && ps[0].date < today();
      title.append(el('span', '', open ? '▼' : '▶'), el('b', '', block), el('span', late ? 'late' : '', '建方 ' + dayText(ps[0].date) + (late ? ' 過ぎています' : '')),
        el('span', '', `${ps.length}件　${ton(ps)}`));
      if (chosen) title.append(el('span', 'made', `選択 ${chosen}`));
      head.append(title);
      if (open) {
        const all = el('button', '', chosen === ps.length ? '全部はずす' : '全部選ぶ'); all.type = 'button'; all.dataset.all = block; head.append(all);
      }
      box.append(head);
      if (open) ps.forEach((p) => box.append(itemRow(p)));
      list.append(box);
    });
    renderBar();
  }

  function renderBar() {
    const items = products.filter((p) => selected.has(p.key));
    $('bar').hidden = !items.length || view !== 'paint';
    if (!items.length) return;
    $('bar-sum').textContent = `${items.length}件　${ton(items)}`;
    $('bar-date').hidden = $('bar-ok').hidden = mode === 'out';
    $('bar-out').hidden = mode !== 'todo';
    $('bar-undo').hidden = mode === 'todo';
    $('bar-ok').textContent = mode === 'todo' ? '塗装完了にする' : '塗装日を変える';
  }

  // ---- 事務所 ----
  let officeDay = '';
  function table(head, rows, left) {
    const t = el('table'), tr = el('tr'); head.forEach((h, i) => tr.append(el('th', left && left.includes(i) ? 'l' : '', h))); t.append(tr);
    rows.forEach((r) => { const x = el('tr'); r.forEach((c, i) => x.append(el('td', left && left.includes(i) ? 'l' : '', c))); t.append(x); });
    const w = el('div', 'scroll'); w.append(t); return w;
  }
  const cell = (ps) => `${ps.length}件　${ton(ps)}`;
  function renderOffice() {
    const root = $('office'); root.textContent = '';
    const pick = (ps, g) => ps.filter((p) => group(p) === g);

    const keys = new Set(products.map((p) => p.key));
    const gone = [...new Set([...Object.keys(marks), ...Object.keys(waiting)])].filter((k) => !keys.has(k));
    if (gone.length) {
      root.append(el('div', 'note', `塗装の記録はあるのに、今の出荷リストに無い製品が${gone.length}件あります(図番や製品マークが変わった可能性): `
        + gone.slice(0, 20).map((k) => k.replace('|', ' ')).join('、') + (gone.length > 20 ? ' ほか' : '')));
    }
    const differ = products.filter((p) => p.key in marks && p.excel && state(p) !== p.excel);
    if (differ.length) {
      root.append(el('div', 'note', `アプリの記録と出荷リストの塗装の列が違う製品が${differ.length}件あります(アプリの記録を表示): `
        + differ.slice(0, 20).map((p) => `${p.mark} アプリ=${state(p) || '未塗装'} 出荷リスト=${p.excel}`).join('、') + (differ.length > 20 ? ' ほか' : '')));
    }

    root.append(el('h2', '', '節ごとの進み具合'));
    const row = (name, ps) => [name, cell(pick(ps, 'done')), cell(pick(ps, 'todo')), cell(pick(ps, 'out'))];
    root.append(table(['節', '塗装済', '未塗装', '対象外'], uniq('setsu').sort().map((s) => row(s, products.filter((p) => p.setsu === s))).concat([row('合計', products)])));

    // 出荷リストへ写すための、塗装日ごとの一覧
    root.append(el('h2', '', '塗装日ごとの一覧'));
    const days = [...new Set(products.map(state).filter((s) => /^\d/.test(s)))].sort().reverse();
    if (!days.includes(officeDay)) officeDay = days[0] || '';
    if (officeDay) {
      const line = el('div', 'row'), sel = el('select'); sel.id = 'office-day'; sel.setAttribute('aria-label', '塗装日');
      days.forEach((d) => sel.append(new Option(`${d} ${dayText(d).slice(-3)}`, d))); sel.value = officeDay;
      const ps = products.filter((p) => state(p) === officeDay), csv = el('button', '', 'CSVで保存'); csv.type = 'button'; csv.id = 'csv';
      line.append(sel, el('span', '', cell(ps)), csv); root.append(line);
      root.append(table(['節', 'ブロック', '部位', '図番', '製品マーク', '重量(t)', '出荷リストの塗装の列'],
        ps.map((p) => [p.setsu, p.block, p.part, p.zu, p.mark, p.weight ? Number(p.weight).toFixed(3) : '', p.excel === officeDay ? '記入済み' : p.excel || '未記入']), [1, 2, 3, 4, 6]));
    } else root.append(el('p', '', '塗装済の製品はまだありません'));

    root.append(el('h2', '', '未塗装の残り(建方日順)'));
    const left = new Map(); pick(products, 'todo').forEach((p) => { if (!left.has(p.block)) left.set(p.block, []); left.get(p.block).push(p); });
    root.append(table(['ブロック', '建方日', '未塗装', 'うち加工済'], [...left.values()].sort((a, b) => byDate(a[0], b[0]))
      .map((ps) => [ps[0].block, dayText(ps[0].date), cell(ps), cell(ps.filter((p) => p.made))])));
  }
  function saveCsv() {
    const q = (v) => '"' + String(v).replace(/"/g, '""') + '"';
    const rows = [['塗装日', '節', 'ブロック', '部位', '図番', '製品マーク', '重量', '出荷リストの塗装の列']]
      .concat(products.filter((p) => state(p) === officeDay).map((p) => [officeDay, p.setsu, p.block, p.part, p.zu, p.mark, p.weight, p.excel]));
    const a = el('a'); a.href = URL.createObjectURL(new Blob(['\ufeff' + rows.map((r) => r.map(q).join(',')).join('\r\n')], { type: 'text/csv' }));
    a.download = `塗装_${koji}_${officeDay.replace(/\//g, '')}.csv`; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  }

  // ---- 画面 ----
  function render() {
    waiting = {}; queue.forEach((q) => { if (q.koji === koji) waiting[q.key] = q.value; });
    const keys = new Set(products.map((p) => p.key)); selected.forEach((k) => { if (!keys.has(k)) selected.delete(k); });
    $('login').hidden = true;
    $('paint').hidden = view !== 'paint'; $('office').hidden = view !== 'office';
    document.querySelectorAll('nav button').forEach((b) => b.classList.toggle('on', b.dataset.view === view));
    options($('f-setsu'), uniq('setsu').sort(), '全部の節');
    if (view === 'paint') renderPaint(); else { renderOffice(); renderBar(); }
    showSync();
  }
  let toastTimer;
  function toast(text) { const t = $('toast'); t.textContent = text; t.classList.add('show'); clearTimeout(toastTimer); toastTimer = setTimeout(() => t.classList.remove('show'), 2500); }

  function askPass(msg) {
    $('login').hidden = false; $('paint').hidden = $('office').hidden = $('bar').hidden = true;
    $('login-msg').textContent = msg || ''; $('pass').focus();
  }
  function fillKojis() {
    const s = $('koji'); s.textContent = ''; kojis.forEach((k) => s.append(new Option(`${k.no} ${k.name}`, k.no)));
    if (!kojis.some((k) => k.no === koji)) koji = kojis.length ? kojis[0].no : '';
    s.value = koji;
  }
  function openKoji(no) {
    koji = no; store.set('koji', no); selected.clear(); opened.clear(); lastSync = ''; part = null;
    const c = store.get('data:' + no, null);
    info = c ? c.info : null; products = c ? c.products : []; marks = c ? c.marks : {};
    render(); refresh();
  }
  async function start() {
    if (!GAS) return askPass('GASのURLがまだ設定されていません');
    if (!pass) return askPass();
    if (kojis.length) { fillKojis(); openKoji(koji); }        // 前回の内容を先に出す
    try {
      const had = kojis.length > 0;
      kojis = (await call({ action: 'list' })).koji; store.set('kojis', kojis); store.set('pass', pass);
      const before = koji; fillKojis();
      if (!kojis.length) return askPass('取り込まれた工事がまだありません');
      if (!had || before !== koji) openKoji(koji);
      flush();
    } catch (e) {
      if (!kojis.length || badPass(e)) { if (badPass(e)) store.del('pass'); return askPass(e.server ? e.message : 'つながりません。電波を確かめてください'); }
      failed(e);
    }
  }

  $('login').addEventListener('submit', (e) => { e.preventDefault(); pass = $('pass').value.trim(); $('login-msg').textContent = '確認しています…'; start(); });
  $('koji').addEventListener('change', (e) => openKoji(e.target.value));
  document.querySelector('nav').addEventListener('click', (e) => { const v = e.target.dataset.view; if (v && info) { view = v; store.set('view', v); render(); } });
  $('mode').addEventListener('click', (e) => { const m = e.target.dataset.mode; if (m) { mode = m; selected.clear(); renderPaint(); } });
  // 絞り込みを変えたら、見えなくなった製品を選んだままにしない
  const refilter = () => { const keys = new Set(shown().map((p) => p.key)); selected.forEach((k) => { if (!keys.has(k)) selected.delete(k); }); renderPaint(); };
  $('parts').addEventListener('click', (e) => { const v = e.target.dataset.part; if (v !== undefined) { part = v; $('f-text').value = ''; refilter(); } });
  ['f-setsu', 'f-made'].forEach((id) => $(id).addEventListener('change', refilter));
  $('f-text').addEventListener('input', refilter);
  $('list').addEventListener('click', (e) => {
    const item = e.target.closest('.item'), open = e.target.closest('[data-block]'), all = e.target.closest('[data-all]');
    if (item) { const k = item.dataset.key; if (!selected.delete(k)) selected.add(k); }
    else if (open) { const b = open.dataset.block; if (!opened.delete(b)) opened.add(b); }
    else if (all) { const ps = shown().filter((p) => p.block === all.dataset.all), full = ps.every((p) => selected.has(p.key)); ps.forEach((p) => { if (full) selected.delete(p.key); else selected.add(p.key); }); }
    else return;
    const y = window.scrollY; renderPaint(); window.scrollTo(0, y);
  });
  $('office').addEventListener('change', (e) => { if (e.target.id === 'office-day') { officeDay = e.target.value; renderOffice(); } });
  $('office').addEventListener('click', (e) => { if (e.target.id === 'csv') saveCsv(); });
  $('bar-clear').addEventListener('click', () => { selected.clear(); renderPaint(); });
  $('bar-ok').addEventListener('click', () => {
    const d = $('date').value.replace(/-/g, '/');
    if (!/^\d{4}\/\d\d\/\d\d$/.test(d)) return alert('塗装日を入れてください');
    if (d > today()) return alert('塗装日が今日より先の日付です');
    record(d);
  });
  $('bar-out').addEventListener('click', () => { if (confirm(`${selected.size}件を「塗装の対象外」にします。`)) record('×'); });
  $('bar-undo').addEventListener('click', () => { if (confirm(`${selected.size}件を「未塗装」に戻します。`)) record('未'); });

  // 日付は、日が変わったら今日に直す
  let dateDay = '';
  const setDate = () => { if (dateDay !== today()) { dateDay = today(); $('date').value = dateDay.replace(/\//g, '-'); } };
  setDate();
  const again = async () => { if (document.hidden || !pass || !info) return; setDate(); await flush(); if (!selected.size) refresh(); };
  window.addEventListener('online', again);
  document.addEventListener('visibilitychange', again);
  setInterval(again, 120000);
  // 電波が無くても、開き直せるようにする
  if ('serviceWorker' in navigator && location.protocol.startsWith('http')) navigator.serviceWorker.register('sw.js').catch(() => {});
  start();
})();
