'use strict';
(function () {
  const $ = (id) => document.getElementById(id);
  const GAS = window.PAINT_GAS_URL;
  const FIELDS = ['key', 'setsu', 'block', 'date', 'part', 'plant', 'zu', 'mark', 'size', 'len', 'n', 'weight', 'kind', 'shape', 'made', 'excel'];
  // 一覧に出せる列: [見出し, 出荷リストの「リスト」シートの値が無いときの値, 寄せ(l=左 r=右、無ければ中央)]。出す列と順番は index.html の PAINT_COLUMNS。幅は中身に合わせて決まる。
  // 並び順は import.py の LIST と同じ。値は製品の後ろに付いてくる(p.cells。未塗装の製品だけ)
  const COLUMNS = {
    plant: ['加工先', (p) => p.plant], zu: ['図番', (p) => p.zu], mark: ['製品名', (p) => p.mark, 'l'], size: ['ｻｲｽﾞ', (p) => p.size, 'l'],
    note1: ['備考①', () => ''], note2: ['備考②', () => ''], len: ['製品長', (p) => p.len, 'r'], n: ['P', (p) => p.n],
    weight: ['重量', (p) => p.weight, 'r'], kind: ['塗装', (p) => p.kind], shape: ['形状', (p) => p.shape],
    j1: ['J若番', () => ''], j2: ['J老番', () => ''], splf: ['SPLF', () => ''],
  };
  const LIST = Object.assign(Object.create(null), Object.fromEntries(['plant', 'zu', 'mark', 'size', 'note1', 'note2', 'len', 'n', 'weight', 'kind', 'shape', 'j1', 'j2', 'splf'].map((k, i) => [k, i])));
  const valueOf = (p, k) => { const v = p.cells ? p.cells[LIST[k]] : COLUMNS[k][1](p); return k === 'weight' && v && !isNaN(v) ? Number(v).toFixed(3) : v || ''; };
  // 図面を開けるのは、実寸法師の入ったWindowsのパソコンだけ。iPad・携帯では普通の文字にする
  const TRIAL = !!window.PAINT_TRIAL;          // 試作。本物の記録には書き込まない
  const PC = !TRIAL && /Windows NT/.test(navigator.userAgent);       // 試作は、パソコンでも図面をこの画面で開く
  // iPad・携帯では、製品名と図番を押すと、社内PCが送っておいた図面をこの画面の中で見られる(zumen.js)。図面を送っていない工事では普通の文字
  const SHOW = window.PAINT_COLUMNS.filter((c) => COLUMNS[c]);
  const store = {
    get(k, d) { try { const v = localStorage.getItem('tottori-paint:' + k); return v === null ? d : JSON.parse(v); } catch (e) { return d; } },
    set(k, v) {
      const put = () => localStorage.setItem('tottori-paint:' + k, JSON.stringify(v));
      try { put(); return true; } catch (e) { /* いっぱい */ }
      // いっぱいのときは、取り直せる製品の控えを、入るまで1工事ずつ消す。製品の控えを残すときは、自分の前の控えは消さない
      let old = [];
      try { old = Object.keys(localStorage).filter((x) => x.startsWith('tottori-paint:data:') && x !== 'tottori-paint:' + k); } catch (e) { return false; }
      for (const x of old) { localStorage.removeItem(x); try { put(); return true; } catch (e) { /* まだ入らない */ } }
      return false;
    },
  };
  const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text !== undefined) e.textContent = text; return e; };
  // 塗装日は、端末の時計ではなくGASの時刻(日本時間)で決める。gap=端末の時計とのずれ(ミリ秒)。つながるたびに測り直し、電波が無い間は前のずれを使う
  let gap = store.get('gap', 0);
  const parse = (t) => new Date(t.replace(/\//g, '-').replace(' ', 'T') + '+09:00').getTime();
  const japan = (days = 0) => new Date(Date.now() + gap + 9 * 3600000 + days * 86400000).toISOString();
  const today = () => japan().slice(0, 10).replace(/-/g, '/');
  const nowText = () => `${today()} ${japan().slice(11, 19)}`;
  function setClock(now) {
    const g = now ? parse(now) - Date.now() : 0, use = Math.abs(g) < 60000 || isNaN(g) ? 0 : g;         // 通信の間の数秒は、ずれとみない
    if (Math.abs(use - gap) > 5000 || (!use && gap)) { gap = use; store.set('gap', gap); }
  }
  const newId = () => Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 12);
  function dayText(s) {
    if (!s) return '日付なし';
    const d = new Date(s.replace(/\//g, '-') + 'T00:00:00');
    return isNaN(d) ? s : `${d.getMonth() + 1}/${d.getDate()}(${'日月火水木金土'[d.getDay()]})`;
  }
  const ton = (list) => { const t = list.reduce((a, p) => a + (Number(p.weight) || 0), 0); return t.toFixed(t && t < 1 ? 2 : 1) + 't'; };

  let kojis = store.get('kojis', []), koji = store.get('koji', '');
  let view = store.get('view', 'paint'), part = '';     // part: ''=全部(開いたときはいつも全部。ユーザー指示)
  let info = null, raw = [], products = [], marks = {};       // raw: GASから来たままの製品
  function setProducts(rows) {
    raw = rows;
    products = rows.map((r) => {
      const p = Object.fromEntries(FIELDS.map((f, i) => [f, r[i]]));
      if (r.length > FIELDS.length) { p.cells = r.slice(FIELDS.length, -1); p.link = r[r.length - 1]; }
      return p;
    });
  }
  // 「完了」「戻す」を押して、まだデータ保存していないもの。端末に残るので、閉じても消えない
  let drafts = store.get('drafts', []), want = store.get('want', []);     // want: 電波が無くて保存できなかった工事。つながると送る
  let me = store.get('me', ''), people = store.get('people', []), offices = store.get('offices', []), excel = null;
  let saving = false, epoch = 0, offline = false, lastSync = '', problem = '';
  const opened = new Set();
  let pick = null;       // 製品名撮影で絞り込んでいるブロックと建方日 {block, date, keys(撮影した製品), names}
  const isOffice = () => offices.includes(me);        // Excel保存は事務所担当者だけ(GASでも確かめる)
  let regFile = store.get('regFile', '');        // 図面のリンクを使えるようにする登録ファイルの場所(「情報」シート)
  function setNames(a) { people = a.people; offices = a.offices || []; store.set('people', people); store.set('offices', offices); }
  // 同じ端末の別のタブでも押していることがあるので、書く前に、残してあるものを読み直す。残せなかったとき(kept=false)は、画面が持っているものが正しい
  let kept = true;
  function reload() { if (kept) { drafts = store.get('drafts', []); want = store.get('want', []); } }
  function keepDrafts() { kept = store.set('drafts', drafts); return kept; }
  const mine = () => drafts.filter((d) => d.koji === koji);
  // 開いていない工事の未保存 [[工事番号, 件数]]。最初の画面では、全部の工事
  function others() {
    const n = new Map(), all = !$('login').hidden; drafts.forEach((d) => { if (all || d.koji !== koji) n.set(d.koji, (n.get(d.koji) || 0) + 1); });
    return [...n];
  }
  function showOthers() {
    const box = $('others'); box.textContent = ''; const list = others(); box.hidden = !list.length;
    list.forEach(([no, n]) => {
      const k = kojis.find((x) => x.no === no), row = el('div'), b = el('button', '', saving ? '保存中…' : 'ここで保存'); b.type = 'button'; b.dataset.save = no; b.disabled = saving;
      row.append(el('span', '', `${no}${k ? ' ' + k.name : ''} に`), el('b', '', `未保存が${n}件`), el('span', '', 'あります'), b); box.append(row);
    });
  }

  // ---- 通信 ----
  async function call(body, tries = 3) {
    if (TRIAL && ['record', 'excel', 'people', 'opened'].includes(body.action)) { const e = new Error('試作の画面なので、保存はしません'); e.server = true; throw e; }
    let error;
    for (let i = 0; i < tries; i++) {
      const stop = new AbortController(), timer = setTimeout(() => stop.abort(), 60000);
      let answer = null;
      try {
        const res = await fetch(GAS, { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: JSON.stringify(body), signal: stop.signal });
        answer = JSON.parse(await res.text());
      } catch (e) { error = e; }
      clearTimeout(timer);
      if (answer) {
        if (answer.status === 'success') { setClock(answer.now); return answer; }
        const e = new Error(answer.message || '返事がありません'); e.server = true; throw e;
      }
      if (navigator.onLine === false) break;
      if (i < tries - 1) await new Promise((r) => setTimeout(r, 1000 * (i + 1)));
    }
    throw error;
  }

  const isLate = () => Date.now() + gap - parse(excel.at) > 180000;
  function showSync() {
    showOthers();
    const box = $('sync'), n = mine().length; box.textContent = '';
    const k = kojis.find((x) => x.no === koji); $('who').textContent = `${k ? k.no + ' ' + k.name : ''}　担当: ${me}`;
    $('save').textContent = saving ? '保存中…' : n ? `データ保存 ${n}件` : 'データ保存';
    $('save').disabled = saving; $('saves').hidden = !info || TRIAL || !$('login').hidden; $('excel').hidden = !isOffice();
    const left = notInExcel().length + undone().length;
    // 3分たっても終わらないのは、社内のPCが閉じているとき。依頼は残っていて、PCで受付が開くと自動で保存される
    const busy = excel && excel.state === '依頼中', late = busy && isLate(); $('excel').textContent = late ? 'Excel保存 受付済' : busy ? 'Excel保存中…' : left ? `Excel保存 ${left}件` : 'Excel保存';
    if (!info) return;
    if (Math.abs(gap) > 600000) box.append(el('div', 'bad', 'この端末の時計がずれています。塗装日は、正しい日付で記録します'));
    box.append(el('div', '', `出荷リスト: ${info.file}　${lastSync ? lastSync + ' 更新' : '確認中…'}`));
    if (offline) box.append(el('div', 'bad', '電波がありません。' + (want.includes(koji) ? `未保存の${n}件は、つながると自動で保存します` : '押した内容はこの端末に残ります')));
    else if (problem) box.append(el('div', 'bad', problem));
    if (n && !offline && !saving) { const w = el('div'); w.append(el('span', 'wait', `未保存が${n}件あります。`), ' ', el('span', 'wait', '「データ保存」を押してください')); box.append(w); }
    if (excel) {
      box.append(el('div', excel.state === '失敗' ? 'bad' : '', `Excel保存: ${late ? '受け付けました' : excel.state} ${excel.at.slice(5, 16)} ${excel.who}` + (excel.result ? `　${excel.result}` : '')
        + (late ? '　社内のPCが動いたときに自動で保存されます。このまま閉じて大丈夫です' : '')));
    }
  }

  function saveCache(no) { store.set('data:' + no, { info, raw, marks }); }
  const markOf = (key) => (key in marks ? marks[key][0] : '');

  // 画面に出ている中身の印。1分ごとの更新で、変わりがなければ作り直しも端末への保存もしない
  let drawn = '';
  const sign = () => JSON.stringify([koji, info, marks, excel, people, offices]);
  async function refresh() {
    const no = koji, started = epoch;
    if (!no) return;
    try {
      const a = await call({ action: 'state', koji: no, version: products.length && info ? info.version : '' });
      if (no !== koji || started !== epoch) return;       // 待つ間に保存や工事の切り替えがあった返事は古いので使わない
      const before = sign();
      info = a.koji; marks = a.marks; excel = a.excel; setNames(a);
      if (a.products) setProducts(a.products);
      offline = false; problem = '';
      lastSync = japan().slice(11, 16);
      // ほかの人が先に保存した製品は、自分の未保存から外す
      const lost = mine().filter((q) => markOf(q.key) !== q.base && marks[q.key] && marks[q.key][1] !== q.name);
      if (lost.length) drop(lost, lost.map((q) => ({ key: q.key, value: marks[q.key][0], name: marks[q.key][1] })));
      if (!a.products && !lost.length && before === sign() && drawn === today()) return showSync();      // 日付が変わると「急ぎ」が変わるので作り直す
      saveCache(no); render();
    } catch (e) { failed(e); }
  }
  function drop(list, conflicts) {
    reload(); const ids = new Set(list.map((q) => q.id)); drafts = drafts.filter((q) => !ids.has(q.id)); keepDrafts();
    if (conflicts.length) {
      alert('ほかの担当者が先に保存していたため、次の製品は保存していません。\n' + conflicts.slice(0, 10)
        .map((c) => `${c.key.split('|')[1]}　${c.value === '未' ? '未塗装に戻した' : dayText(c.value) + ' 塗装'}(${c.name})`).join('\n') + (conflicts.length > 10 ? `\nほか${conflicts.length - 10}件` : ''));
    }
  }
  function failed(e) {
    offline = !e.server; problem = e.server ? e.message : '';
    showSync();
  }

  // データ保存。送れた分だけ未保存から消す
  async function save(no = koji) {
    if (saving) return false;
    reload();
    let list = drafts.filter((d) => d.koji === no);
    if (!list.length) { want = want.filter((w) => w !== no); store.set('want', want); return true; }
    saving = true; epoch++; showSync();
    let count = 0, ok = false;
    try {
      while (list.length) {
        const part = list.slice(0, 300);
        const a = await call({ action: 'record', koji: no, events: part.map(({ id, key, value, name, base }) => ({ id, key, value, name, base })) });
        const bad = new Map(a.conflicts.map((c) => [c.key, c]));
        if (no === koji && info) part.forEach((q) => { const c = bad.get(q.key); marks[q.key] = c ? [c.value, c.name, '', ''] : [q.value, q.name, '', '']; });
        count += part.length - bad.size;
        drop(part, a.conflicts);
        list = drafts.filter((d) => d.koji === no && list.some((q) => q.id === d.id));
      }
      want = want.filter((w) => w !== no); store.set('want', want);
      offline = false; problem = ''; ok = true;
      if (no === koji && info) saveCache(no);
      toast(`${count}件をデータ保存しました`);
    } catch (e) {
      if (!e.server && !want.includes(no)) { want.push(no); store.set('want', want); }
      failed(e);
    } finally { saving = false; epoch++; render(); }
    if (ok && no === koji && info) refresh();
    return ok;
  }
  // Excel保存。先に自分の未保存を保存してから、社内PCに頼む
  async function saveExcel() {
    if (saving || (excel && excel.state === '依頼中' && !mine().length)) return;
    if (!(await save())) return;
    const no = koji;
    try {
      await call({ action: 'excel', koji: no, name: me, id: newId() });
      if (no !== koji) return;
      epoch++; excel = { at: nowText(), who: me, state: '依頼中', result: '' };
      toast('Excel保存を頼みました'); showSync(); refresh();
    } catch (e) { failed(e); if (!e.server) toast('電波がないため、Excel保存を頼めませんでした'); }
  }

  // ---- 状態: '' 未塗装 / '×' 対象外 / '済' 日付なしの塗装済 / 日付 ----
  // 保存した記録があればそれ、無ければ出荷リストの塗装の列。未保存のものは、保存するまで元の一覧に残す
  let waiting = {};
  function state(p) { const v = p.key in marks ? marks[p.key][0] : p.excel; return v === '未' ? '' : v; }
  const whoOf = (p) => (p.key in marks && state(p) ? marks[p.key][1] : '');
  const savedAt = (p) => (p.key in marks && state(p) ? (marks[p.key][2] || '').slice(5, 16) : '');
  const away = (p) => !state(p) && (window.PAINT_HIDE_PLANTS || []).includes(p.plant);        // ほかの工場で塗る未塗装の製品。一覧にも件数にも出さない(2026-12-24 ユーザー指示)
  const group = (p) => { const s = state(p); return away(p) ? 'away' : !s ? 'todo' : s === '×' ? 'out' : 'done'; };

  // 一覧に出すもの: 未塗装と、塗装済でもExcel保存がまだのもの。Excel保存が済んだら出さない
  // 加工先がほかの工場の未塗装も出さない。ただし、この端末に未保存の「完了」が残っていれば、取り消せるように出す
  const listed = (p) => (!away(p) || !!waiting[p.key]) && (p.key in marks ? marks[p.key][0] === '未' || !marks[p.key][3] : !p.excel);

  // Excel保存まで済んだ製品。ふだんの一覧には出さず、製品名・図番で探したときだけ出して、押し間違いを戻せるようにする(2026-12-25 ユーザー了承)
  const filed = (p) => p.key in marks && !!marks[p.key][3] && !!state(p);
  const undone = () => products.filter((p) => p.key in marks && marks[p.key][0] === '未' && !marks[p.key][3]);       // 未塗装に戻して、まだExcelに入れていないもの
  const notInExcel = () => products.filter((p) => group(p) === 'done' && listed(p));      // データ保存済みで、Excelにまだ入っていないもの

  // 未塗装なら「完了」(塗装日は今日)、塗装済なら「戻す」を、未保存として端末に置く。on=false は取り消し
  function press(list, on) {
    const keys = new Set(list.map((p) => p.key));
    reload(); drafts = drafts.filter((d) => d.koji !== koji || !keys.has(d.key));
    if (on) list.forEach((p) => drafts.push({ id: newId(), koji, key: p.key, value: state(p) ? '未' : today(), name: me, base: markOf(p.key) }));
    if (!keepDrafts()) alert('この端末に残せませんでした。\n画面を閉じる前に「データ保存」を押してください。');
    const y = window.scrollY; render(); window.scrollTo(0, y);
  }

  // ---- 塗装の記録 ----
  const byDate = (a, b) => (a.date || '9999').localeCompare(b.date || '9999') || a.block.localeCompare(b.block, 'ja');
  // 先に塗るものを3つに分け、一番上に出す。下の一覧には入れない(2026-12-24 ユーザー指示)
  //  late=建方日が今日以前 / near=明日・明後日 / next=その先の、未塗装が残っている建方日。今日から10日以内のものを3日分まで、10日以内に無ければいちばん近い1日分だけ
  // 全部塗り終わって、Excel保存を待つだけのまとまりは、下の一覧に出す
  // 「10月中旬」のような文字の建方日は、過ぎたかどうかが分からないので急ぎにしない
  const isDay = (s) => /^\d{4}\/\d\d\/\d\d$/.test(s);
  const dayAfter = (n) => japan(n).slice(0, 10).replace(/-/g, '/');
  const zoneKey = (p) => ['急ぎ', p.block, p.part, p.date].join('|');
  let nextDays = [], zoneKeys = new Set();
  function setZones() {
    const todo = products.filter((p) => group(p) === 'todo' && isDay(p.date)), near = dayAfter(2);
    const days = [...new Set(todo.map((p) => p.date))].filter((d) => d > near).sort(), end = dayAfter(10), close = days.filter((d) => d <= end);
    nextDays = close.length ? close.slice(0, 3) : days.slice(0, 1);
    const last = nextDays[nextDays.length - 1] || near;
    zoneKeys = new Set(todo.filter((p) => p.date <= last).map(zoneKey));
  }
  const zone = (p) => (!zoneKeys.has(zoneKey(p)) ? '' : p.date <= today() ? 'late' : p.date <= dayAfter(2) ? 'near' : 'next');
  const ZONES = {
    late: () => ['期限が過ぎているもの', '建方日が今日以前'],
    near: () => ['急ぐもの', `建方日が明日 ${dayText(dayAfter(1))}・明後日 ${dayText(dayAfter(2))}`],
    next: () => ['優先して塗装するもの', `${nextDays.length > 1 ? `その先の建方日 ${nextDays.length}日分` : '次の建方日'} ${nextDays.map(dayText).join('・')}`],
  };
  let groups = new Map();         // 画面に出ているまとまり。「全部完了」が使う
  // anyPart=true は部位を絞らない(部位ごとの件数用)。文字で探すときも、全部の部位から探す
  function shown(anyPart) {
    const word = $('f-text').value.normalize('NFKC').trim().toUpperCase();
    if (pick && !anyPart) return products.filter((p) => listed(p) && inPick(p));
    return products.filter((p) => (listed(p) || !!waiting[p.key] || (!anyPart && word && filed(p))) && (anyPart || word || !part || p.part === part)
      && (!word || (p.mark + ' ' + p.zu).normalize('NFKC').toUpperCase().includes(word)));
  }
  const inPick = (p) => p.block === pick.block && p.date === pick.date;
  const uniq = (f) => [...new Set(products.map((p) => p[f]).filter(Boolean))];

  // 製品の一覧。1製品=1つの tbody(1行目が製品、塗装済・未保存のときは2行目に内容)。携帯では style.css で段に分ける
  // button=false は、進捗確認の製品一覧(見るだけ)
  function goods(ps, button = true) {
    const box = el('div', 'scroll'), t = el('table', 'goods' + (button ? '' : ' plain')), head = el('thead'), tr = el('tr');
    if (button) tr.append(el('th'));
    SHOW.forEach((k) => tr.append(el('th', '', COLUMNS[k][0])));
    head.append(tr); t.append(head); ps.forEach((p) => t.append(itemRow(p, button))); box.append(t); return box;
  }
  function itemRow(p, button) {
    const d = waiting[p.key], painted = state(p), row = el('tbody', 'item' + (button && pick && pick.keys.has(p.key) ? ' hit' : '') + (d ? ' draft' : painted ? ' done' : '')), tr = el('tr');
    const saved = painted && ['塗装済 ' + (painted === '済' ? '' : dayText(painted)), whoOf(p), savedAt(p) && savedAt(p) + ' 保存', filed(p) && 'Excel保存済'].filter(Boolean).join('　');
    const note = d ? (painted ? '未塗装に戻す(未保存)' : '完了(未保存)') : saved;
    if (button) {
      const word = painted ? '戻す' : '完了', b = el('button', 'do' + (painted ? ' back' : ''), (d ? '✓ ' : '') + word), td = el('td', 'act');
      b.type = 'button'; b.dataset.key = p.key; b.setAttribute('aria-pressed', !!d); b.setAttribute('aria-label', `${p.mark} ${b.textContent}`);
      if (note) td.rowSpan = 2;
      td.append(b); tr.append(td);
    }
    SHOW.forEach((k) => {
      const v = valueOf(p, k), s = el('td', [COLUMNS[k][2], k === 'mark' && 'mark', !v && 'empty'].filter(Boolean).join(' ')); s.dataset.label = COLUMNS[k][0];
      let box = s;
      if (PC && p.link && v && (k === 'mark' || k === 'zu')) { box = el('a'); box.href = p.link; box.title = '実寸法師で開く'; s.append(box); }
      else if (!PC && info && info.drawings && !filed(p) && p.link && v && (k === 'mark' || k === 'zu')) { box = el('button', 'zu'); box.type = 'button'; box.dataset.zumen = p.link; box.title = '図面を見る'; s.append(box); }
      box.append(k === 'mark' ? el('i', p.made ? 'made' : '', v) : v); tr.append(s);
    });
    row.append(tr);
    if (note) { const x = el('tr'), td = el('td', 'state', note); td.colSpan = SHOW.length; x.append(td); row.append(x); }
    return row;
  }

  function renderParts() {
    const counts = new Map(uniq('part').map((v) => [v, 0])), all = shown(true);
    all.forEach((p) => counts.set(p.part, counts.get(p.part) + (state(p) ? 0 : 1)));        // 件数は未塗装だけ
    const names = [...counts.keys()].filter((v) => all.some((p) => p.part === v));
    if (part && names.length && !counts.has(part)) part = '';
    if (part && !names.includes(part)) names.push(part);         // 0件になっても、選んでいる部位は残す
    const box = $('parts'), searching = pick || $('f-text').value.trim() !== ''; box.textContent = '';
    [''].concat(names).forEach((v) => {
      const b = el('button', !searching && v === part ? 'on' : '', `${v || '全部'} ${v ? counts.get(v) || 0 : all.filter((p) => !state(p)).length}`);
      b.type = 'button'; b.dataset.part = v; box.append(b);
    });
  }
  function renderPaint() {
    setZones();
    renderParts(); $('reg').hidden = !PC || !regFile;
    const searching = $('f-text').value.trim() !== '', all = shown(), first = searching || pick ? [] : all.filter(zone), rest = first.length ? all.filter((p) => !zone(p)) : all;
    groups = new Map(); showPick();
    // 部位ごとに分ける(部位で担当が違うため)
    Object.keys(ZONES).forEach((z) => {
      const box = $('zone-' + z), ps = first.filter((p) => zone(p) === z), todo = ps.filter((p) => !state(p));
      fill(box, ps, zoneKey, true); if (!ps.length) return;
      const h = el('h2'), [name, days] = ZONES[z]();
      h.append(el('span', '', name), el('span', 'days', days), el('span', '', `未塗装 ${todo.length}件　${ton(todo)}`)); box.prepend(h);
    });
    fill($('list'), rest, (p) => p.block, false);
    if (!rest.length) $('list').append(el('p', '', !products.length ? '読み込み中…' : pick ? 'このブロックに、未塗装の製品はもうありません' : searching ? '当てはまる製品はありません' : first.length ? 'このほかに未塗装の製品はありません' : '未塗装の製品はありません'));
    fit();
  }
  // 固定する行の位置を、実際の高さから決める。一覧が横に入りきらないときだけ .wide にする
  const height = (e) => e.getBoundingClientRect().height;
  function fit() {
    const paint = $('paint'); if (paint.hidden) return;
    paint.style.setProperty('--top', height(paint.querySelector('.tools')) + 'px');
    [...paint.querySelectorAll('.block')].filter((b) => b.querySelector('.scroll'))
      .map((b) => { const s = b.querySelector('.scroll'); return [b, s, height(b.querySelector('.head')), s.firstChild.offsetWidth > s.clientWidth]; })
      .forEach(([b, s, h, wide]) => { b.style.setProperty('--head', h + 'px'); s.classList.toggle('wide', wide); });
    follow();
  }
  function follow() {
    document.querySelectorAll('#paint .wide').forEach((s) => {
      const r = s.getBoundingClientRect(), under = s.previousSibling.getBoundingClientRect().bottom;
      s.style.setProperty('--y', Math.max(0, Math.min(under - 1 - r.top, r.height - height(s.querySelector('thead')))) + 'px');
    });
  }
  function fill(list, items, keyOf, withPart) {
    const mine = new Map(), searching = $('f-text').value.trim() !== '';
    items.forEach((p) => { const k = keyOf(p); if (!mine.has(k)) mine.set(k, []); mine.get(k).push(p); });
    list.textContent = '';
    [...mine].sort((a, b) => byDate(a[1][0], b[1][0])).forEach(([key, ps]) => {
      groups.set(key, ps);
      const open = searching || pick || opened.has(key), chosen = ps.filter((p) => waiting[p.key]).length;
      const box = el('section', 'block'), head = el('div', 'head'), title = el('button', 'open'); title.type = 'button'; title.dataset.block = key;
      title.setAttribute('aria-expanded', !!open);
      const todo = ps.filter((p) => !state(p)), full = todo.length > 0 && todo.every((p) => waiting[p.key]);
      const late = todo.length && isDay(ps[0].date) && ps[0].date <= today();
      title.append(el('span', '', open ? '▼' : '▶'), el('b', '', ps[0].block + (withPart ? '　' + ps[0].part : '')), el('span', late ? 'late' : '', '建方 ' + dayText(ps[0].date) + (late ? ' 過ぎています' : '')),
        el('span', '', `未塗装 ${todo.length}件　${ton(todo)}`));
      if (ps.length > todo.length) title.append(el('span', 'painted', `塗装済 ${ps.length - todo.length}`));
      if (chosen) title.append(el('span', 'made', `未保存 ${chosen}`));
      head.append(title);
      if (open && todo.length) {
        const all = el('button', '', full ? '全部とりけす' : '全部完了'); all.type = 'button'; all.dataset.all = key; head.append(all);
      }
      box.append(head);
      if (open) box.append(goods(ps));
      list.append(box);
    });
  }

  // ---- 製品名撮影 ----
  // 写真の文字を読むのはGAS(Gemini)。どの製品かは、ここで今の工事の出荷リストと照合して決める
  let reading = false;
  const tidy = (s) => String(s).normalize('NFKC').toUpperCase().replace(/\s/g, '').replace(/[‐-―−ー]/g, '-');
  // 読み間違えやすい文字(0とOなど)、記号、末尾の「付」「内」「(1)」の違いを無視した形。候補を出すときだけ使い、勝手には決めない
  const loose = (s) => tidy(s).replace(/\(\d+\)$/, '').replace(/[^A-Z0-9]/g, '').replace(/[OQD]/g, '0').replace(/[IL]/g, '1').replace(/B/g, '8').replace(/S/g, '5').replace(/Z/g, '2').replace(/G/g, '6');
  function showPick() {
    const box = $('picked'); box.textContent = ''; box.hidden = !pick; if (!pick) return;
    const off = el('button', '', '絞り込みを解除'); off.type = 'button'; off.dataset.unpick = '1';
    box.append(el('span', '', '撮影した製品'), el('b', '', pick.names.join('、')), el('span', '', `ブロック ${pick.block || 'なし'}　建方 ${dayText(pick.date)}`), off);
  }
  function shot() {
    if (reading) return;
    if (!products.length) return toast('製品を読み込んでいます。少し待ってください');
    $('shot-file').value = ''; $('shot-file').click();
  }
  // 長い辺を2000pxまでに縮めてJPEGにする(写真の向きはブラウザが直す)
  async function shrink(file) {
    const url = URL.createObjectURL(file), img = new Image();
    try {
      img.src = url; await img.decode();
      const r = Math.min(1, 2000 / Math.max(img.naturalWidth, img.naturalHeight)), c = el('canvas');
      c.width = Math.round(img.naturalWidth * r); c.height = Math.round(img.naturalHeight * r);
      c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
      return c.toDataURL('image/jpeg', 0.85).split(',')[1];
    } catch (e) { throw Object.assign(new Error('この写真は開けませんでした。もう一度撮影してください'), { server: true }); }
    finally { URL.revokeObjectURL(url); }
  }
  async function readShot(file) {
    const no = koji; reading = true; $('shot').disabled = true; $('shot').textContent = '読み取り中…';
    try {
      const a = await call({ action: 'ocr', koji: no, image: await shrink(file) }, 2);
      if (no !== koji || !$('login').hidden) return;
      if (pick) { pick = null; render(); }          // 前の製品の絞り込みを残すと、見つからなかったときに見間違える
      found(a.names, a.others);
    } catch (e) {
      if (no === koji && $('login').hidden) ask(!e.server ? '電波がないため、写真を読み取れませんでした。' : /不明なaction/.test(e.message) ? 'GASが古い版です。Code.gs を貼り替えてください' : e.message);
    } finally { reading = false; $('shot').disabled = false; $('shot').textContent = '製品名撮影'; }
  }
  function found(names, others) {
    const inList = (words) => { const w = new Set(words.map(tidy)); return products.filter((p) => p.mark && w.has(tidy(p.mark))); };
    // 製品名として読んだ文字を先に探す。無ければ、ほかの文字に製品名が混ざっていないかを見る(ブロックと同じ文字は除く)
    const blocks = new Set(products.map((p) => tidy(p.block)));
    let hits = inList(names);
    if (!hits.length) hits = inList(others.filter((s) => !blocks.has(tidy(s))));
    if (hits.length) {
      const live = hits.filter(listed);
      if (!live.length) {
        const p = hits[0], s = state(p);
        if (!s) return ask(`「${p.mark}」は、\n加工先が「${p.plant}」なので、\n一覧には出していません。`);
        return ask(`「${p.mark}」は${s === '×' ? '塗装の対象外' : '塗装済み' + (s === '済' ? '' : `(${dayText(s)})`)}なので、一覧にはありません。` + (filed(p) ? '\n未塗装に戻すときは、製品名で探してください。' : ''));
      }
      let places = spots(live);
      // 同じ製品名が別のブロックにもあるときは、写真に写っているブロックで決める
      if (places.length > 1 && new Set(live.map((p) => tidy(p.mark))).size === 1) {
        const seen = new Set(others.map(tidy)), one = places.filter((x) => seen.has(tidy(x.block)));
        if (one.length === 1) places = one;
      }
      return places.length === 1 ? go(places[0]) : ask('当てはまる製品が複数の場所にあります。どれですか？', places);
    }
    if (!names.length) return ask('製品名を読み取れませんでした。\n製品名が大きく写るように、もう一度撮影してください。');
    const k = kojis.find((x) => x.no === koji), near = new Set(names.map(loose).filter((s) => s.length > 2));
    ask(`${names.slice(0, 3).map((n) => `「${n}」`).join('')}という製品名は「${k ? k.no + ' ' + k.name : koji}」には存在しません。\nもう一度撮影してください。`,
      spots(products.filter((p) => listed(p) && near.has(loose(p.mark)))), '似た製品名があります。合っているものがあれば押してください。');
  }
  // 製品を、ブロックと建方日ごとにまとめる
  function spots(ps) {
    const m = new Map();
    ps.forEach((p) => { const k = p.block + '|' + p.date; if (!m.has(k)) m.set(k, { block: p.block, date: p.date, list: [] }); m.get(k).list.push(p); });
    return [...m.values()].sort((a, b) => byDate(a.list[0], b.list[0]));
  }
  function ask(text, places = [], hint = '') {
    $('shot-title').textContent = text; const box = $('shot-list'); box.textContent = '';
    if (places.length && hint) box.append(el('p', '', hint));
    places.slice(0, 12).forEach((x) => {
      const names = [...new Set(x.list.map((p) => p.mark))], b = el('button', '', `${names.slice(0, 3).join('、')}${names.length > 3 ? ` ほか${names.length - 3}件` : ''}　ブロック ${x.block || 'なし'}　建方 ${dayText(x.date)}`);
      b.type = 'button'; b.addEventListener('click', () => { $('shot-box').close(); go(x); }); box.append(b);
    });
    if (places.length > 12) box.append(el('p', '', `ほか${places.length - 12}か所`));
    if (!$('shot-box').open) $('shot-box').showModal();
  }
  // そのブロック・建方日だけの一覧を開き、撮影した製品が見える所まで動かす
  function go(x) {
    pick = { block: x.block, date: x.date, keys: new Set(x.list.map((p) => p.key)), names: [...new Set(x.list.map((p) => p.mark))] };
    $('f-text').value = ''; view = 'paint'; store.set('view', view); render();
    const row = document.querySelector('#list .hit'); if (!row) return;
    const top = height(document.querySelector('.tools')) + height(row.closest('.block').querySelector('.head')) + 40;
    window.scrollTo(0, Math.max(0, window.scrollY + row.querySelector('.mark').getBoundingClientRect().top - top)); follow();
  }

  // ---- 図面を見る(iPad・携帯) ----
  // 端末の「戻る」(画面の端から指を滑らせるなど)で、アプリごと閉じずに図面だけを閉じるように、履歴を1つ足す。ふつうに閉じたときは、足した分を戻す
  let leaving = false;
  const marked = () => !!(history.state && history.state.zumen);
  function mark() { if (!leaving && !marked()) history.pushState({ zumen: true }, ''); }
  function unmark() { if (!leaving && marked()) { leaving = true; history.back(); } }
  let sheet = null, asking = 0;
  async function openZumen(link) {
    const mine = ++asking, msg = $('zumen-msg'); let name = link;
    try { name = decodeURIComponent(link).split('\\').pop(); } catch (e) { /* そのまま出す */ }
    $('zumen-name').textContent = name.replace(/\.tdf$/i, ''); $('zumen-info').textContent = ''; msg.hidden = false; msg.textContent = '図面を読み込んでいます…';
    if (!$('zumen-box').open) { $('zumen-box').showModal(); mark(); }
    sheet = sheet || window.PaintZumen.viewer($('zumen')); sheet.show(null);
    if (TRIAL) openTools(false);
    try {
      const a = await call({ action: 'drawing', link }, 2);
      if (mine !== asking) return;            // 待つ間に閉じたか、別の図面を開いた
      sheet.show(window.PaintZumen.prepare(window.PaintZumen.read(Uint8Array.from(atob(a.data), (c) => c.charCodeAt(0)))));
      msg.hidden = true;
      if (TRIAL) openTools(true);
      [`図面の更新 ${a.stamp.slice(0, 16)}`, a.checked && `最新か確かめた時刻 ${a.checked.slice(5, 16)}`].filter(Boolean).forEach((t) => $('zumen-info').append(el('span', '', t)));
    } catch (e) {
      if (mine === asking) msg.textContent = e.server ? e.message : e instanceof TypeError || e.name === 'AbortError' || navigator.onLine === false ? '電波がないため、図面を読み込めませんでした' : e.message;
    }
  }

  // ---- 図面で寸法を測る・文字を書く(試作。zumen-tools.js) ----
  // 寸法も文字も保存しない。図面を閉じると消える(2026-12-24 ユーザー指示)
  let tools = null, notes = [], writing = null;
  const HINT = {
    size: '指2本で大きく広げ、測る所に指を少し止めると虫めがねが出ます。合わせて離します。\n赤い字で「図面の数字は」と出たら、図面に書いてある寸法を使ってください',
    note: '書きたい所を押すと、文字を入れられます。\n書いた文字は、押すと直せて、押したまま動かせます。図面を閉じると消えます',
  };
  function openTools(ready) {
    if (!tools) tools = window.PaintZumenTools.tools(sheet, $('zumen-over'), { change: showTools, edit: openNote, short: () => notice('点は、指を少し止めて、虫めがねが出てから合わせてください'), far: () => notice('まだ小さいので、点を選べません。\n指2本か「＋」で、もっと広げてください') });
    clearTimeout(noticing); noticing = 0; closeForms(); $('zumen-tools').hidden = false; $('zumen-tools').inert = !ready;
    notes = []; tools.reset(notes);
  }
  // 図面を開いている間は、いつもの知らせ(toast)が図面の後ろに隠れるので、下の帯に出す
  let toolState = null, noticing;
  function notice(text) { $('zumen-hint').textContent = text; $('zumen-hint').hidden = false; clearTimeout(noticing); noticing = setTimeout(() => { noticing = 0; showTools(toolState); }, 6000); }
  // 文字を入れている間は、図面と道具を止める(書きかけが消えないように)。閉じたあとも少しだけ止め、「決定」の2度押しが下の図面に当たらないようにする
  let freeing;
  function closeForms() {
    if (!writing) return;
    $('note-form').hidden = true; writing = null; $('zumen-tools').inert = false; showTools(toolState);
    clearTimeout(freeing); freeing = setTimeout(() => $('zumen-box').classList.remove('writing'), 400);
  }
  function showTools(s) {
    document.querySelectorAll('#zumen-tools [data-mode]').forEach((b) => { b.classList.toggle('on', b.dataset.mode === s.mode); b.setAttribute('aria-pressed', b.dataset.mode === s.mode); });
    $('size-back').disabled = !s.count && !s.half; $('size-clear').disabled = !s.count && !s.half;
    if (s !== toolState) { clearTimeout(noticing); noticing = 0; }          // 点が決まるなど状態が変わったら、知らせは消す
    toolState = s; if (noticing) return;
    $('zumen-hint').textContent = writing ? '文字を入れて「決定」を押してください。\n書かないときは「やめる」を押してください' : s.mode === 'size' && s.half ? '2か所目に指を少し止めてください。\n指2本で広げたり、動かしたりしてもかまいません' : HINT[s.mode] || ''; $('zumen-hint').hidden = !$('zumen-hint').textContent;
  }
  function pickSize(size) { writing.size = size; document.querySelectorAll('#note-form [data-size]').forEach((b) => { b.classList.toggle('on', b.dataset.size === size); b.setAttribute('aria-pressed', b.dataset.size === size); }); }
  function openNote(n, fresh) {
    writing = { note: n, fresh, size: n.size }; clearTimeout(freeing); $('zumen-box').classList.add('writing'); $('zumen-tools').inert = true; clearTimeout(noticing); noticing = 0; showTools(toolState);
    $('note-text').value = n.text; $('note-del').hidden = fresh;
    pickSize(n.size); $('note-form').hidden = false; $('note-text').focus();
  }
  function saveNote(e) {
    e.preventDefault(); if (!writing) return; const text = $('note-text').value.trim(), { note, fresh, size } = writing;
    if (!text) { notice('文字を入れてください'); return; }
    Object.assign(note, { text, size }); if (fresh) notes.push(note);
    closeForms(); tools.notes(notes);
  }

  // ---- 図面を開く準備(Windowsだけ) ----
  // ブラウザから社内サーバーのファイルは開けないので、登録ファイルの場所をコピーして「ファイル名を指定して実行」に貼ってもらう
  async function copyReg() {
    const box = $('reg-path'), msg = $('reg-msg'); box.value = /\s/.test(regFile) ? `"${regFile}"` : regFile;
    if (!$('reg-box').open) $('reg-box').showModal();
    let ok = false;
    try { await navigator.clipboard.writeText(box.value); ok = true; }
    catch (e) { box.focus(); box.select(); try { ok = document.execCommand('copy'); } catch (x) { /* 下で案内する */ } }
    msg.className = ok ? '' : 'bad';
    msg.textContent = ok ? '✓ 登録ファイルの場所をコピーしました。次の順に操作してください' : 'コピーできませんでした。下の「登録ファイルの場所」を選んで Ctrl+C でコピーしてください';
  }

  // ---- 進捗確認 ----
  let officeDay = '';
  const leftOpen = new Set();      // 「未塗装の残り」で、製品の一覧を開いているブロック
  function table(head, rows, left) {
    const t = el('table'), tr = el('tr'); head.forEach((h, i) => tr.append(el('th', left && left.includes(i) ? 'l' : '', h))); t.append(tr);
    rows.forEach((r) => { const x = el('tr'); r.forEach((c, i) => x.append(el('td', left && left.includes(i) ? 'l' : '', c))); t.append(x); });
    const w = el('div', 'scroll'); w.append(t); return w;
  }
  const cell = (ps) => `${ps.length}件　${ton(ps)}`;
  function renderOffice() {
    const root = $('office'); root.textContent = '';
    const pick = (ps, g) => ps.filter((p) => group(p) === g);

    const wait = notInExcel();
    if (wait.length) root.append(el('div', 'note', `Excel未保存 ${cell(wait)}` + (isOffice() ? '　右上の「Excel保存」を押してください' : '　事務所の担当者がExcel保存をすると、塗装の一覧から消えます')));

    const back = undone();
    if (back.length) root.append(el('div', 'note', `未塗装に戻して、Excelにまだ入れていないもの ${cell(back)}`));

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

    root.append(el('h2', '', '未塗装の残り(建方日 10日分)'));
    // 暦の10日ではなく、今日からあとの、未塗装が残っている建方日を10日分。過ぎたものは数に入れずに全部出す
    const dated = pick(products, 'todo').filter((p) => isDay(p.date)).sort(byDate), last = [...new Set(dated.map((p) => p.date))].filter((d) => d >= today()).slice(0, 10).pop() || today();
    const left = new Map(); dated.filter((p) => p.date <= last).forEach((p) => { if (!left.has(p.block)) left.set(p.block, []); left.get(p.block).push(p); });
    if (!left.size) { root.append(el('p', '', '建方日の入った未塗装の製品はありません')); return; }
    root.append(el('p', 'hint', '行を押すと、製品の一覧が出ます。'));
    const t = el('table', 'left'), tr = el('tr'); ['ブロック', '建方日', '未塗装'].forEach((h) => tr.append(el('th', '', h))); t.append(tr);
    [...left.values()].sort((a, b) => byDate(a[0], b[0])).forEach((ps) => {
      const block = ps[0].block, open = leftOpen.has(block), x = el('tr', 'pick'), first = el('td'), b = el('button', '', `${open ? '▼' : '▶'} ${block}`);
      x.dataset.left = block; b.type = 'button'; b.setAttribute('aria-expanded', open); first.append(b);
      x.append(first, el('td', '', dayText(ps[0].date)), el('td', '', cell(ps))); t.append(x);
      if (!open) return;
      const y = el('tr'), td = el('td', 'products'); td.colSpan = 3; td.append(goods(ps, false)); y.append(td); t.append(y);
    });
    root.append(t);
  }
  function saveCsv() {
    const q = (v) => '"' + String(v).replace(/"/g, '""') + '"';
    const rows = [['塗装日', '節', 'ブロック', '部位', '図番', '製品マーク', '重量', '担当者', '保存日時', '出荷リストの塗装の列']]
      .concat(products.filter((p) => state(p) === officeDay).map((p) => [officeDay, p.setsu, p.block, p.part, p.zu, p.mark, p.weight, whoOf(p), savedAt(p), p.excel]));
    const a = el('a'); a.href = URL.createObjectURL(new Blob(['\ufeff' + rows.map((r) => r.map(q).join(',')).join('\r\n')], { type: 'text/csv' }));
    a.download = `塗装_${koji}_${officeDay.replace(/\//g, '')}.csv`; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  }

  // ---- 塗装工程進捗グラフ・工程表(全部の工事。描くのは chart.js)。最初の画面から開き、「戻る」で最初の画面へ帰る ----
  let chart = store.get('chart', null), chartNote = '';       // chart: 前回の集計。先に出しておき、裏で新しくする
  // 開いている間も最初の画面(#login)は残っていて、見た目だけ隠す(style.css の .charting)
  function showChart(on) { $('chart').hidden = !on; document.body.classList.toggle('charting', on); window.scrollTo(0, 0); }
  function renderChart() {
    const root = $('chart'), back = el('button', 'back', '← 戻る'); back.type = 'button'; back.addEventListener('click', () => history.back());
    if (chart) window.PaintChart.draw(root, chart, renderChart); else root.textContent = '';
    if (chartNote) root.prepend(el('p', 'chart-note', chartNote));
    root.prepend(back);
  }
  async function loadChart() {
    chartNote = chart ? '最新の記録を読んでいます…' : '集計しています…'; renderChart();
    try { const a = await call({ action: 'chart' }); chart = { koji: a.koji, days: a.days, calendar: a.calendar }; store.set('chart', chart); chartNote = ''; }
    catch (e) { chartNote = !e.server ? '電波がないため、新しい集計を読めませんでした' : /不明なaction/.test(e.message) ? 'GASが古い版です。Code.gs を貼り替えてください' : e.message; }
    if (!$('chart').hidden) renderChart();
  }

  // ---- 画面 ----
  function render() {
    drawn = today(); waiting = {}; mine().forEach((q) => { waiting[q.key] = q; });
    if (!$('login').hidden) return;
    $('paint').hidden = view !== 'paint'; $('office').hidden = view !== 'office';
    document.querySelectorAll('nav button').forEach((b) => b.classList.toggle('on', b.dataset.view === view));

    if (view === 'paint') renderPaint(); else renderOffice();
    showSync();
  }
  let toastTimer;
  function toast(text) { const t = $('toast'); t.textContent = text; t.classList.add('show'); clearTimeout(toastTimer); toastTimer = setTimeout(() => t.classList.remove('show'), 2500); }

  // 開いたときの画面。工事名と担当者は、この端末で前に選んだものを最初から選んでおく
  function entry(msg) {
    $('login').hidden = false; $('paint').hidden = $('office').hidden = $('sync').hidden = $('saves').hidden = $('who').hidden = document.querySelector('nav').hidden = true;
    $('login-msg').textContent = msg || '';
    editing(null);
    fillPick(koji, me); reload(); showOthers();
  }
  function fillPick(no, name) {
    const k = $('koji'), n = $('name'); k.textContent = n.textContent = '';
    k.append(new Option('選んでください', '')); n.append(new Option('選んでください', ''));
    kojis.forEach((x) => k.append(new Option(`${x.no} ${x.name}`, x.no)));
    [['塗装班', people], ['事務所', offices.filter((x) => !people.includes(x))]].forEach(([label, names]) => {
      if (!names.length) return;
      const g = document.createElement('optgroup'); g.label = label; names.forEach((x) => g.append(new Option(x, x))); n.append(g);
    });
    k.value = kojis.some((x) => x.no === no) ? no : ''; n.value = people.includes(name) || offices.includes(name) ? name : '';
  }
  // ---- 担当者の編集(「情報」シートの「塗装担当者」「事務所担当者」)。「保存」を押すまでシートは変わらない ----
  let base = null;          // 編集を始めたときの一覧。null=編集していない
  function editing(b) { base = b; $('edit').hidden = !b; $('pick-box').hidden = $('enter').hidden = $('chart-open').hidden = !!b; }
  // 足せるのは、名簿(塗装=工場名簿、事務所=事務名簿)にあって、まだどちらの担当者にもなっていない人だけ(ユーザー指示)
  let roster = null, next = null;
  const bare = (n) => n.normalize('NFKC').replace(/\s/g, '');          // 空白や半角・全角の違いは同じ名前とみる
  function showEdit() {
    const used = new Set(next.people.concat(next.offices).map(bare));
    ['people', 'offices'].forEach((kind) => {
      const box = $('edit-' + kind), sel = $('add-' + kind), rest = roster[kind].filter((n) => !used.has(bare(n))); box.textContent = '';
      next[kind].forEach((name) => {
        const row = el('div', 'row'), del = el('button', '', '削除');
        del.type = 'button'; del.dataset.del = name; del.dataset.kind = kind; del.setAttribute('aria-label', `${name} を削除`);
        row.append(el('span', '', name), del); box.append(row);
      });
      sel.textContent = ''; sel.disabled = !rest.length;
      sel.append(new Option(rest.length ? '＋ 追加する人を選ぶ' : '追加できる人が名簿にいません', '')); rest.forEach((n) => sel.append(new Option(n, n)));
    });
  }
  async function openEdit() {
    const b = $('edit-open'); b.disabled = true; $('login-msg').textContent = '読み込んでいます…';
    try {
      const a = await loadList(true);
      if ($('login').hidden) return;          // 待つ間に「開く」を押した
      fillPick($('koji').value, $('name').value);
      if (!a.roster) throw Object.assign(new Error('GASが古い版です。Code.gs を貼り替えてください'), { server: true });
      roster = a.roster; next = { people: [...people], offices: [...offices] }; showEdit();
      editing({ people, offices }); $('login-msg').textContent = '';
    } catch (e) { $('login-msg').textContent = e.server ? e.message : '電波がないため、担当者を編集できません'; }
    finally { b.disabled = false; }
  }
  async function saveEdit() {
    const empty = !next.people.length ? '塗装担当者' : !next.offices.length ? '事務所担当者' : '';
    if (empty) { $('login-msg').textContent = `${empty}は1人以上入れてください`; return; }
    const b = $('edit-save'); if (b.disabled) return;
    b.disabled = $('edit-cancel').disabled = true; $('login-msg').textContent = '保存しています…';
    try {
      // 返事が届かずに送り直すと「先に変えています」になるので、1回だけ送り、届かなければ今の一覧で確かめる
      const same = (a) => JSON.stringify([a.people, a.offices]) === JSON.stringify([next.people, next.offices]);
      if (!same(base)) {
        try { setNames(await call({ action: 'people', ...next, base }, 1)); }
        catch (e) { if (e.server) throw e; await loadList(); if (!same({ people, offices })) throw e; }
      }
      editing(null); fillPick($('koji').value, $('name').value); $('login-msg').textContent = ''; toast('担当者を保存しました');
    } catch (e) { $('login-msg').textContent = e.server ? e.message : '保存できませんでした。電波を確かめて、もう一度「保存」を押してください'; }
    finally { b.disabled = $('edit-cancel').disabled = false; }
  }
  async function loadList(withRoster) {
    const a = await call({ action: 'list', roster: withRoster });
    kojis = a.koji; store.set('kojis', kojis); setNames(a);
    regFile = a.regFile || ''; store.set('regFile', regFile);
    return a;
  }
  function openKoji(no, name) {
    koji = no; me = name; store.set('koji', koji); store.set('me', me);
    opened.clear(); leftOpen.clear(); lastSync = ''; part = ''; pick = null; excel = null; problem = '';
    const c = store.get('data:' + no, null);
    const kept = c && c.raw;          // 前の形の控えは使わず、取り直す
    info = kept ? c.info : null; setProducts(kept ? c.raw : []); marks = c ? c.marks : {};
    $('login').hidden = true; $('sync').hidden = $('who').hidden = document.querySelector('nav').hidden = false;
    render(); refresh();
    call({ action: 'opened', koji: no }, 1).catch(() => {});      // 利用記録。書けなくても、使うのに支障はない
  }
  async function start() {
    if (!GAS) return entry('GASのURLがまだ設定されていません');
    entry(kojis.length ? '' : '読み込んでいます…');                                   // 覚えている一覧で先に出し、裏で最新にする
    try {
      await loadList();
      $('login-msg').textContent = kojis.length ? '' : '選べる工事がありません。出荷リストを取り込んでください';
      if (!$('login').hidden) fillPick($('koji').value || koji, $('name').value || me);
      for (const no of [...want]) await save(no);
    } catch (e) {
      if (!$('login').hidden && !kojis.length) $('login-msg').textContent = e.server ? e.message : 'つながりません。電波を確かめてください';
    }
  }

  $('login').addEventListener('submit', (e) => {
    e.preventDefault();
    if (base) return saveEdit();
    if (!$('koji').value || !$('name').value) { $('login-msg').textContent = `${$('koji').value ? '担当者' : '工事名'}を選んでください`; return; }
    openKoji($('koji').value, $('name').value);
  });
  // 端末の「戻る」でも最初の画面へ帰れるように、履歴を1つ足す
  $('chart-open').addEventListener('click', () => { history.pushState({ chart: true }, ''); showChart(true); loadChart(); });
  window.addEventListener('popstate', () => {
    if (leaving) { leaving = false; if ($('zumen-box').open) mark(); return; }        // 戻し終わる前に、次の図面を開いていた
    if ($('zumen-box').open) $('zumen-box').close(); else if (!$('chart').hidden) showChart(false);
  });
  $('edit-open').addEventListener('click', openEdit);
  $('edit-cancel').addEventListener('click', () => { editing(null); $('login-msg').textContent = ''; });
  $('edit').addEventListener('click', (e) => {
    const { del, kind } = e.target.dataset; if (!del) return;
    next[kind] = next[kind].filter((n) => n !== del); showEdit();
  });
  $('edit').addEventListener('change', (e) => { const kind = e.target.dataset.add; if (kind && e.target.value) { next[kind].push(e.target.value); showEdit(); } });
  document.querySelector('nav').addEventListener('click', (e) => { const v = e.target.dataset.view; if (v && info) { view = v; store.set('view', v); render(); } });
  const refilter = () => renderPaint();
  $('parts').addEventListener('click', (e) => { const v = e.target.dataset.part; if (v !== undefined) { part = v; pick = null; $('f-text').value = ''; refilter(); } });
  let typing;            // 1文字ごとに一覧を作り直すと重いので、入力が0.2秒止まってから
  $('f-text').addEventListener('input', () => { pick = null; clearTimeout(typing); typing = setTimeout(refilter, 200); });
  $('reg').addEventListener('click', copyReg);
  $('reg-copy').addEventListener('click', copyReg);
  $('reg-close').addEventListener('click', () => $('reg-box').close());
  $('shot').addEventListener('click', shot);
  document.addEventListener('click', (e) => { const b = e.target.closest('[data-zumen]'); if (b) openZumen(b.dataset.zumen); });
  $('zumen-close').addEventListener('click', () => $('zumen-box').close());
  // 図面を開いている間は、長押しでの文字の選択・図面の持ち上げ(ドラッグ)・後ろの画面の動きを止める。文字の入力欄だけは、いつもどおり
  const hold = (e) => { if (e.cancelable && !(e.target.closest && e.target.closest('textarea'))) e.preventDefault(); };
  ['selectstart', 'dragstart', 'contextmenu', 'gesturestart', 'touchmove'].forEach((n) => $('zumen-box').addEventListener(n, hold, { passive: false }));
  $('zumen').addEventListener('touchstart', hold, { passive: false });
  $('zumen-box').addEventListener('close', () => { if ($('zumen-box').open) return; unmark(); asking++; if (tools) openTools(false); sheet.show(null); });        // 知らせは遅れて届く。もう開き直していれば何もしない
  $('zumen-tools').addEventListener('click', (e) => { const m = e.target.dataset.mode; if (m) { closeForms(); tools.mode(m); } });
  $('size-back').addEventListener('click', () => { closeForms(); tools.back(); });
  $('size-clear').addEventListener('click', () => { closeForms(); tools.clear(); });
  $('note-form').addEventListener('submit', saveNote);
  $('note-form').addEventListener('click', (e) => { if (e.target.dataset.size) pickSize(e.target.dataset.size); });
  $('note-cancel').addEventListener('click', closeForms);
  $('note-del').addEventListener('click', () => { notes = notes.filter((n) => n !== writing.note); closeForms(); tools.notes(notes); });
  $('zumen-in').addEventListener('click', () => sheet.zoom(1.6));
  $('zumen-out').addEventListener('click', () => sheet.zoom(1 / 1.6));
  $('zumen-all').addEventListener('click', () => sheet.whole());
  $('shot-file').addEventListener('change', (e) => { if (e.target.files[0]) readShot(e.target.files[0]); });
  $('shot-close').addEventListener('click', () => $('shot-box').close());
  $('shot-again').addEventListener('click', () => { $('shot-box').close(); shot(); });
  $('picked').addEventListener('click', (e) => { if (e.target.dataset.unpick) { pick = null; refilter(); } });
  $('paint').addEventListener('click', (e) => {
    const done = e.target.closest('.do'), open = e.target.closest('[data-block]'), all = e.target.closest('[data-all]');
    if (done) {
      const ps = products.filter((p) => p.key === done.dataset.key), on = !waiting[done.dataset.key], p = ps[0];
      if (on && p && filed(p) && !confirm(`「${p.mark}」を未塗装に戻しますか？\n\n塗装日　${dayText(state(p))}\n担当者　${whoOf(p)}\n\nExcel保存が済んでいます。\n「データ保存」のあと、もう一度Excel保存をすると、\n新しく作るExcelから塗装日が消えます。`)) return;
      return press(ps, on);
    }
    if (all) {
      const ps = groups.get(all.dataset.all).filter((p) => !state(p)), full = ps.every((p) => waiting[p.key]);
      return press(ps, !full);         // 確認は出さない(ユーザー指示)。「全部とりけす」で戻せる
    }
    if (!open) return;
    const b = open.dataset.block; if (!opened.delete(b)) opened.add(b);
    const y = window.scrollY; renderPaint(); window.scrollTo(0, y);
    // 固定した行を押して閉じたときは、そのブロックが見える所まで戻す
    const now = [...document.querySelectorAll('#paint [data-block]')].find((x) => x.dataset.block === b), up = now.closest('.block').getBoundingClientRect().top - height(document.querySelector('.tools'));
    if (up < 0) window.scrollBy(0, up);
  });
  window.addEventListener('resize', fit);
  window.addEventListener('scroll', follow, { passive: true });
  $('office').addEventListener('change', (e) => { if (e.target.id === 'office-day') { officeDay = e.target.value; renderOffice(); } });
  $('office').addEventListener('click', (e) => {
    if (e.target.id === 'csv') return saveCsv();
    const row = e.target.closest('[data-left]'); if (!row) return;
    const b = row.dataset.left; if (!leftOpen.delete(b)) leftOpen.add(b);
    const y = window.scrollY; renderOffice(); window.scrollTo(0, y);
  });
  $('save').addEventListener('click', () => { if (mine().length) save(); else toast('未保存のものはありません'); });
  $('others').addEventListener('click', async (e) => {
    const no = e.target.dataset.save; if (!no || saving) return;
    const ok = await save(no); showOthers();
    if (!ok) toast(problem || '電波がないため、保存できませんでした。つながると自動で保存します');
  });
  // 別のタブで、完了・戻す・データ保存を押したとき
  window.addEventListener('storage', (e) => {
    if (e.key !== 'tottori-paint:drafts' || saving) return;
    const n = mine().length; reload(); const y = window.scrollY; render(); showOthers(); window.scrollTo(0, y);
    if (mine().length < n) again();
  });
  $('excel').addEventListener('click', saveExcel);
  $('who').addEventListener('click', start);

  const again = async () => {
    if (document.hidden || !info || !$('login').hidden) return;
    for (const no of [...want]) await save(no);
    refresh();
  };
  window.addEventListener('online', again);
  document.addEventListener('visibilitychange', again);
  // ほかの担当者の保存を1分ごとに取り込む。Excel保存を待つ間は10秒ごと
  let tick = 0;
  setInterval(() => { tick++; if (tick % 6 === 0 || (excel && excel.state === '依頼中' && !isLate())) again(); }, 10000);
  // 電波が無くても、開き直せるようにする
  if ('serviceWorker' in navigator && location.protocol.startsWith('http')) navigator.serviceWorker.register('sw.js').catch(() => {});
  if (TRIAL) document.querySelector('header h1').textContent += '（試作）';
  start();
})();
