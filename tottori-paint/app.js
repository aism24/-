'use strict';
(function () {
  const $ = (id) => document.getElementById(id);
  const GAS = window.PAINT_GAS_URL;
  const FIELDS = ['key', 'setsu', 'block', 'date', 'part', 'plant', 'zu', 'mark', 'size', 'len', 'n', 'weight', 'kind', 'shape', 'made', 'excel'];
  // 一覧に出せる列。出す列と順番は index.html の PAINT_COLUMNS
  const COLUMNS = {
    mark: ['製品マーク', '2fr', (p) => p.mark], zu: ['図番', '1.4fr', (p) => p.zu], size: ['サイズ', '2fr', (p) => p.size],
    weight: ['重量', '72px', (p) => (p.weight ? Number(p.weight).toFixed(2) + 't' : '−')], kind: ['塗装区分', '76px', (p) => p.kind],
    len: ['長さ', '72px', (p) => p.len], n: ['本数', '52px', (p) => p.n], part: ['部位', '1fr', (p) => p.part], plant: ['加工先', '1fr', (p) => p.plant],
    setsu: ['節', '60px', (p) => p.setsu], block: ['ブロック', '1fr', (p) => p.block], date: ['建方日', '1fr', (p) => dayText(p.date)],
    shape: ['形状', '1fr', (p) => p.shape], made: ['加工日', '72px', (p) => p.made],
  };
  const SHOW = window.PAINT_COLUMNS.filter((c) => COLUMNS[c]);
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
  // 「完了」「戻す」を押して、まだデータ保存していないもの。端末に残るので、閉じても消えない
  let drafts = store.get('drafts', []), want = store.get('want', []);     // want: 電波が無くて保存できなかった工事。つながると送る
  let me = store.get('me', ''), people = store.get('people', []), excel = null;
  let saving = false, epoch = 0, offline = false, lastSync = '', problem = '';
  const opened = new Set();
  const mine = () => drafts.filter((d) => d.koji === koji);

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
    const box = $('sync'), n = mine().length; box.textContent = '';
    const k = kojis.find((x) => x.no === koji); $('who').textContent = `${k ? k.no + ' ' + k.name : ''}　担当: ${me}`;
    $('save').textContent = saving ? '保存中…' : n ? `データ保存 ${n}件` : 'データ保存'; $('save').classList.toggle('has', n > 0);
    $('save').disabled = saving; $('saves').hidden = !info;
    const busy = excel && excel.state === '依頼中'; $('excel').textContent = busy ? 'Excel保存中…' : 'Excel保存';
    if (!info) return;
    box.append(el('div', '', `出荷リスト: ${info.file}　${lastSync ? lastSync + ' 更新' : '確認中…'}`));
    if (offline) box.append(el('div', 'bad', '電波がありません。' + (want.includes(koji) ? `未保存の${n}件は、つながると自動で保存します` : '押した内容はこの端末に残ります')));
    else if (problem) box.append(el('div', 'bad', problem));
    if (excel) {
      const late = busy && Date.now() - new Date(excel.at.replace(/\//g, '-').replace(' ', 'T') + '+09:00') > 180000;
      box.append(el('div', late || excel.state === '失敗' ? 'bad' : '', `Excel保存: ${excel.state} ${excel.at.slice(5, 16)} ${excel.who}` + (excel.result ? `　${excel.result}` : '')
        + (late ? '　社内PCの「Excel保存の受付」が動いているか確かめてください' : '')));
    }
  }

  function saveCache(no) { store.set('data:' + no, { info, products, marks }); }
  const markOf = (key) => (key in marks ? marks[key][0] : '');

  async function refresh() {
    const no = koji, started = epoch;
    if (!no) return;
    try {
      const a = await call({ action: 'state', koji: no, version: products.length && info ? info.version : '' });
      if (no !== koji || started !== epoch) return;       // 待つ間に保存や工事の切り替えがあった返事は古いので使わない
      info = a.koji; marks = a.marks; excel = a.excel; people = a.people; store.set('people', people);
      if (a.products) products = a.products.map((r) => Object.fromEntries(FIELDS.map((f, i) => [f, r[i]])));
      offline = false; problem = '';
      const d = new Date(); lastSync = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
      // ほかの人が先に保存した製品は、自分の未保存から外す
      const lost = mine().filter((q) => markOf(q.key) !== q.base && marks[q.key] && marks[q.key][1] !== q.name);
      if (lost.length) drop(lost, lost.map((q) => ({ key: q.key, value: marks[q.key][0], name: marks[q.key][1] })));
      saveCache(no); render();
    } catch (e) { failed(e); }
  }
  function drop(list, conflicts) {
    const ids = new Set(list.map((q) => q.id)); drafts = drafts.filter((q) => !ids.has(q.id)); store.set('drafts', drafts);
    if (conflicts.length) {
      alert('ほかの担当者が先に保存していたため、次の製品は保存していません。\n' + conflicts.slice(0, 10)
        .map((c) => `${c.key.split('|')[1]}　${c.value === '未' ? '未塗装に戻した' : dayText(c.value) + ' 塗装'}(${c.name})`).join('\n') + (conflicts.length > 10 ? `\nほか${conflicts.length - 10}件` : ''));
    }
  }
  function failed(e) {
    if (badPass(e)) return askPass('合言葉が違います');
    offline = !e.server; problem = e.server ? e.message : '';
    showSync();
  }

  // データ保存。送れた分だけ未保存から消す
  async function save(no = koji) {
    if (saving) return false;
    let list = drafts.filter((d) => d.koji === no);
    if (!list.length) { want = want.filter((w) => w !== no); store.set('want', want); return true; }
    saving = true; epoch++; showSync();
    let count = 0, ok = false;
    try {
      while (list.length) {
        const part = list.slice(0, 300);
        const a = await call({ action: 'record', koji: no, events: part.map(({ id, key, value, name, base }) => ({ id, key, value, name, base })) });
        const bad = new Map(a.conflicts.map((c) => [c.key, c]));
        if (no === koji) part.forEach((q) => { const c = bad.get(q.key); marks[q.key] = c ? [c.value, c.name] : [q.value, q.name]; });
        count += part.length - bad.size;
        drop(part, a.conflicts);
        list = drafts.filter((d) => d.koji === no && list.some((q) => q.id === d.id));
      }
      want = want.filter((w) => w !== no); store.set('want', want);
      offline = false; problem = ''; ok = true;
      if (no === koji) saveCache(no);
      toast(`${count}件をデータ保存しました`);
    } catch (e) {
      if (!e.server && !want.includes(no)) { want.push(no); store.set('want', want); }
      failed(e);
    } finally { saving = false; epoch++; render(); }
    if (ok) refresh();
    return ok;
  }
  // Excel保存。先に自分の未保存を保存してから、社内PCに頼む
  async function saveExcel() {
    if (saving || (excel && excel.state === '依頼中' && !mine().length)) return;
    if (!(await save())) return;
    const no = koji, d = new Date();
    try {
      await call({ action: 'excel', koji: no, name: me, id: newId() });
      if (no !== koji) return;
      epoch++; excel = { at: `${ymd(d)} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`, who: me, state: '依頼中', result: '' };
      toast('Excel保存を頼みました'); showSync(); refresh();
    } catch (e) { failed(e); if (!e.server) toast('電波がないため、Excel保存を頼めませんでした'); }
  }

  // ---- 状態: '' 未塗装 / '×' 対象外 / '済' 日付なしの塗装済 / 日付 ----
  // 保存した記録があればそれ、無ければ出荷リストの塗装の列。未保存のものは、保存するまで元の一覧に残す
  let waiting = {};
  function state(p) { const v = p.key in marks ? marks[p.key][0] : p.excel; return v === '未' ? '' : v; }
  const whoOf = (p) => (p.key in marks && state(p) ? marks[p.key][1] : '');
  const savedAt = (p) => (p.key in marks && state(p) ? (marks[p.key][2] || '').slice(5, 16) : '');
  const group = (p) => { const s = state(p); return !s ? 'todo' : s === '×' ? 'out' : 'done'; };

  function press(list, on) {
    const day = $('date').value.replace(/-/g, '/');
    if (on && mode === 'todo') {
      if (!/^\d{4}\/\d\d\/\d\d$/.test(day)) return alert('塗装日を入れてください');
      if (day > today()) return alert('塗装日が今日より先の日付です');
    }
    const keys = new Set(list.map((p) => p.key));
    drafts = drafts.filter((d) => d.koji !== koji || !keys.has(d.key));
    if (on) list.forEach((p) => drafts.push({ id: newId(), koji, key: p.key, value: mode === 'todo' ? day : '未', name: me, base: markOf(p.key) }));
    if (!store.set('drafts', drafts)) alert('この端末に残せませんでした。\n画面を閉じる前に「データ保存」を押してください。');
    const y = window.scrollY; render(); window.scrollTo(0, y);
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

  function cells(make) {
    const c = el('div', 'cells'); c.style.setProperty('--cols', SHOW.map((k) => COLUMNS[k][1]).join(' ') + (mode === 'done' ? ' 1.6fr' : ''));
    SHOW.forEach((k) => c.append(make(k))); return c;
  }
  function labels() {
    const row = el('div', 'labels'), c = cells((k) => el('span', k === 'weight' || k === 'len' ? 'num' : '', COLUMNS[k][0]));
    if (mode === 'done') c.append(el('span', '', '塗装日・担当者・保存'));
    row.append(el('span'), c); return row;
  }
  function itemRow(p) {
    const d = waiting[p.key], row = el('div', 'item' + (d ? ' draft' : ''));
    if (mode === 'out') row.append(el('span', 'none', '対象外'));
    else {
      const b = el('button', 'do' + (mode === 'done' ? ' back' : ''), mode === 'done' ? (d ? '✓ 戻す' : '戻す') : d ? '✓ 完了' : '完了');
      b.type = 'button'; b.dataset.key = p.key; b.setAttribute('aria-pressed', !!d); b.setAttribute('aria-label', `${p.mark} ${b.textContent}`); row.append(b);
    }
    const c = cells((k) => {
      const v = COLUMNS[k][2](p);
      if (k === 'mark') { const s = el('span', 'mark'); s.append(el('i', p.made ? 'made' : '', v)); return s; }
      return k === 'kind' && !v ? el('span', 'none', '区分未入力') : el('span', k === 'weight' || k === 'len' ? 'num' : '', v);
    });
    if (mode === 'done') c.append(el('span', '', [state(p) === '済' ? '済(日付なし)' : dayText(state(p)), whoOf(p), savedAt(p) && savedAt(p) + ' 保存'].filter(Boolean).join('　')));
    row.append(c); return row;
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
      const block = ps[0].block, open = searching || opened.has(block), chosen = ps.filter((p) => waiting[p.key]).length;
      const box = el('section', 'block'), head = el('div', 'head'), title = el('button', 'open'); title.type = 'button'; title.dataset.block = block;
      title.setAttribute('aria-expanded', open);
      const late = mode === 'todo' && ps[0].date && ps[0].date < today();
      title.append(el('span', '', open ? '▼' : '▶'), el('b', '', block), el('span', late ? 'late' : '', '建方 ' + dayText(ps[0].date) + (late ? ' 過ぎています' : '')),
        el('span', '', `${ps.length}件　${ton(ps)}`));
      if (chosen) title.append(el('span', 'made', `未保存 ${chosen}`));
      head.append(title);
      if (open && mode === 'todo') {
        const all = el('button', '', chosen === ps.length ? '全部とりけす' : '全部完了'); all.type = 'button'; all.dataset.all = block; head.append(all);
      }
      box.append(head);
      if (open) { box.append(labels()); ps.forEach((p) => box.append(itemRow(p))); }
      list.append(box);
    });
    $('day-box').hidden = mode !== 'todo';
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
    const gone = Object.keys(marks).filter((k) => !keys.has(k));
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
      root.append(table(['節', 'ブロック', '部位', '図番', '製品マーク', '重量(t)', '担当者', '保存日時', '出荷リストの塗装の列'],
        ps.map((p) => [p.setsu, p.block, p.part, p.zu, p.mark, p.weight ? Number(p.weight).toFixed(3) : '', whoOf(p), savedAt(p), p.excel === officeDay ? '記入済み' : p.excel || '未記入']), [1, 2, 3, 4, 6, 7, 8]));
    } else root.append(el('p', '', '塗装済の製品はまだありません'));

    root.append(el('h2', '', '未塗装の残り(建方日順)'));
    const left = new Map(); pick(products, 'todo').forEach((p) => { if (!left.has(p.block)) left.set(p.block, []); left.get(p.block).push(p); });
    root.append(table(['ブロック', '建方日', '未塗装', 'うち加工済'], [...left.values()].sort((a, b) => byDate(a[0], b[0]))
      .map((ps) => [ps[0].block, dayText(ps[0].date), cell(ps), cell(ps.filter((p) => p.made))])));
  }
  function saveCsv() {
    const q = (v) => '"' + String(v).replace(/"/g, '""') + '"';
    const rows = [['塗装日', '節', 'ブロック', '部位', '図番', '製品マーク', '重量', '担当者', '保存日時', '出荷リストの塗装の列']]
      .concat(products.filter((p) => state(p) === officeDay).map((p) => [officeDay, p.setsu, p.block, p.part, p.zu, p.mark, p.weight, whoOf(p), savedAt(p), p.excel]));
    const a = el('a'); a.href = URL.createObjectURL(new Blob(['\ufeff' + rows.map((r) => r.map(q).join(',')).join('\r\n')], { type: 'text/csv' }));
    a.download = `塗装_${koji}_${officeDay.replace(/\//g, '')}.csv`; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  }

  // ---- 画面 ----
  function render() {
    waiting = {}; mine().forEach((q) => { waiting[q.key] = q; });
    if (!$('login').hidden) return;
    $('paint').hidden = view !== 'paint'; $('office').hidden = view !== 'office';
    document.querySelectorAll('nav button').forEach((b) => b.classList.toggle('on', b.dataset.view === view));
    options($('f-setsu'), uniq('setsu').sort(), '全部の節');
    if (view === 'paint') renderPaint(); else renderOffice();
    showSync();
  }
  let toastTimer;
  function toast(text) { const t = $('toast'); t.textContent = text; t.classList.add('show'); clearTimeout(toastTimer); toastTimer = setTimeout(() => t.classList.remove('show'), 2500); }

  // 開いたときの画面。合言葉は初めてのときだけ。工事名と担当者は、この端末で前に選んだものを最初から選んでおく
  function entry(needPass, msg) {
    $('login').hidden = false; $('paint').hidden = $('office').hidden = $('sync').hidden = $('saves').hidden = $('who').hidden = document.querySelector('nav').hidden = true;
    $('pass-box').hidden = !needPass; $('pick-box').hidden = needPass; $('enter').textContent = needPass ? '次へ' : '開く';
    $('login-msg').textContent = msg || '';
    if (needPass) $('pass').focus(); else fillPick(koji, me);
  }
  const askPass = (msg) => { pass = ''; store.del('pass'); entry(true, msg); };
  function fillPick(no, name) {
    const k = $('koji'), n = $('name'); k.textContent = n.textContent = '';
    k.append(new Option('選んでください', '')); n.append(new Option('選んでください', ''));
    kojis.forEach((x) => { const o = new Option(`${x.no} ${x.name}${x.ready ? '' : '(出荷リスト未取込)'}`, x.no); o.disabled = !x.ready; k.append(o); });
    people.forEach((x) => n.append(new Option(x, x)));
    k.value = kojis.some((x) => x.no === no && x.ready) ? no : ''; n.value = people.includes(name) ? name : '';
  }
  async function loadList() {
    const a = await call({ action: 'list' });
    kojis = a.koji; people = a.people; store.set('kojis', kojis); store.set('people', people); store.set('pass', pass);
  }
  function openKoji(no, name) {
    koji = no; me = name; store.set('koji', koji); store.set('me', me);
    opened.clear(); lastSync = ''; part = null; excel = null; problem = '';
    const c = store.get('data:' + no, null);
    info = c ? c.info : null; products = c ? c.products : []; marks = c ? c.marks : {};
    $('login').hidden = true; $('sync').hidden = $('who').hidden = document.querySelector('nav').hidden = false;
    render(); refresh();
  }
  async function start() {
    if (!GAS) { entry(true, 'GASのURLがまだ設定されていません'); return; }
    if (!pass) return entry(true);
    entry(false);                                   // 覚えている一覧で先に出し、裏で最新にする
    try {
      await loadList();
      if (!$('login').hidden) fillPick($('koji').value || koji, $('name').value || me);
      for (const no of [...want]) await save(no);
    } catch (e) {
      if (badPass(e)) return askPass('合言葉が違います');
      if (!$('login').hidden && !kojis.length) $('login-msg').textContent = e.server ? e.message : 'つながりません。電波を確かめてください';
    }
  }

  $('login').addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!$('pass-box').hidden) {
      pass = $('pass').value.trim(); if (!pass || !GAS) return;
      $('login-msg').textContent = '確認しています…';
      try { await loadList(); entry(false); } catch (err) { if (badPass(err)) askPass('合言葉が違います'); else { pass = ''; $('login-msg').textContent = err.server ? err.message : 'つながりません。電波を確かめてください'; } }
      return;
    }
    if (!$('koji').value || !$('name').value) { $('login-msg').textContent = `${$('koji').value ? '担当者' : '工事名'}を選んでください`; return; }
    openKoji($('koji').value, $('name').value);
  });
  document.querySelector('nav').addEventListener('click', (e) => { const v = e.target.dataset.view; if (v && info) { view = v; store.set('view', v); render(); } });
  $('mode').addEventListener('click', (e) => { const m = e.target.dataset.mode; if (m) { mode = m; renderPaint(); } });
  const refilter = () => renderPaint();
  $('parts').addEventListener('click', (e) => { const v = e.target.dataset.part; if (v !== undefined) { part = v; $('f-text').value = ''; refilter(); } });
  ['f-setsu', 'f-made'].forEach((id) => $(id).addEventListener('change', refilter));
  $('f-text').addEventListener('input', refilter);
  $('list').addEventListener('click', (e) => {
    const done = e.target.closest('.do'), open = e.target.closest('[data-block]'), all = e.target.closest('[data-all]');
    if (done) return press(products.filter((p) => p.key === done.dataset.key), !waiting[done.dataset.key]);
    if (all) {
      const ps = shown().filter((p) => p.block === all.dataset.all), full = ps.every((p) => waiting[p.key]);
      if (full || confirm(`${all.dataset.all} の${ps.length}件を、全部「完了」にします。`)) press(ps, !full);
      return;
    }
    if (!open) return;
    const b = open.dataset.block; if (!opened.delete(b)) opened.add(b);
    const y = window.scrollY; renderPaint(); window.scrollTo(0, y);
  });
  $('office').addEventListener('change', (e) => { if (e.target.id === 'office-day') { officeDay = e.target.value; renderOffice(); } });
  $('office').addEventListener('click', (e) => { if (e.target.id === 'csv') saveCsv(); });
  $('save').addEventListener('click', () => { if (mine().length) save(); else toast('未保存のものはありません'); });
  $('excel').addEventListener('click', saveExcel);
  $('who').addEventListener('click', start);

  // 日付は、日が変わったら今日に直す
  let dateDay = '';
  const setDate = () => { if (dateDay !== today()) { dateDay = today(); $('date').value = dateDay.replace(/\//g, '-'); } };
  setDate();
  const again = async () => {
    if (document.hidden || !pass || !info || !$('login').hidden) return;
    setDate(); for (const no of [...want]) await save(no);
    refresh();
  };
  window.addEventListener('online', again);
  document.addEventListener('visibilitychange', again);
  // ほかの担当者の保存を1分ごとに取り込む。Excel保存を待つ間は10秒ごと
  let tick = 0;
  setInterval(() => { tick++; if (tick % 6 === 0 || (excel && excel.state === '依頼中')) again(); }, 10000);
  // 電波が無くても、開き直せるようにする
  if ('serviceWorker' in navigator && location.protocol.startsWith('http')) navigator.serviceWorker.register('sw.js').catch(() => {});
  start();
})();
