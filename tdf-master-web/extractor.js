// 図面の抽出(Python=Pyodide)を動かす部品。画面の裏の処理(py-worker.js)を2〜3本使って同時に読む(2026-12-25)。
// 裏の処理を使えないときだけ、以前と同じく画面の処理で1枚ずつ動かす。どちらも結果は同じ。
//   const ex = await createExtractor();
//   const rows = await ex.run(column, name, bytes);   column: 柱モードか  name: 元のファイル名(図番を決めるのに使う)
const PYODIDE_URL = 'https://cdn.jsdelivr.net/pyodide/v0.26.4/full/';
const PY_WORKER = 'py-worker.js?v=20261225a';
const PY_SOURCES = {   // ファイル名 → index.html に埋め込んだ Python の id
  'tdf_binary.py': 'py-tdf-binary',
  'tdf_master_extractor.py': 'py-tdf-master-extractor',
  'tdf_master_extractor_multi.py': 'py-tdf-master-extractor-multi',
  'tdf_app.py': 'py-tdf-app',
  'tdf_column.py': 'py-tdf-column',
};
const EXTRACT_AHEAD = 6;   // 順番を待つ間に、先に読んでおく図面の数

function pySources() {
  return Object.entries(PY_SOURCES).map(([name, id]) => [name, document.getElementById(id).textContent]);
}

// 同時に動かす数。CPU とメモリに余裕がないPCでは1本(1本でも、計算中に画面が止まらない)
function workerCount() {
  if ((navigator.deviceMemory || 8) < 4) return 1;
  return Math.max(1, Math.min(3, (navigator.hardwareConcurrency || 2) - 1));
}

async function createExtractor() {
  let first;
  try { first = await startWorker(); }
  catch (e) { console.warn('裏の処理を使えないので、画面の処理で動かします: ' + e.message); return createMainExtractor(); }
  return createPool(first, workerCount());
}

function startWorker() {
  return new Promise((resolve, reject) => {
    const w = new Worker(PY_WORKER);
    const stop = message => { w.terminate(); reject(new Error(message)); };
    w.onerror = () => stop('裏の処理を動かせません');
    w.onmessage = ({ data }) => { if (data.type === 'ready') resolve(w); else stop(data.message); };
    w.postMessage({ type: 'init', url: PYODIDE_URL, sources: pySources() });
  });
}

function createPool(first, count) {
  const idle = [], queue = [];
  let alive = 0, broken = null;   // broken: 動いている処理が無く、代わりも用意できなかったときの理由
  function add(w) {
    let job = null;
    const give = j => { job = j; w.postMessage({ type: 'run', column: j.column, name: j.name, bytes: j.bytes }, [j.bytes.buffer]); };
    const next = () => { const j = queue.shift(); if (j) give(j); else idle.push(give); };
    const replace = message => {   // Python ごと止まったら、その図面だけエラーにして、新しい処理に入れ替える
      w.onmessage = w.onerror = null;
      w.terminate();
      alive--;
      const at = idle.indexOf(give);
      if (at >= 0) idle.splice(at, 1);
      if (job) job.reject(new Error(message));
      startWorker().then(add, giveUp);
    };
    w.onmessage = ({ data }) => {
      if (data.type === 'crashed') { replace(data.message); return; }
      const j = job;
      job = null;
      if (data.type === 'done') j.resolve(data.rows); else j.reject(new Error(data.message));
      next();
    };
    w.onerror = () => replace('抽出の処理が止まりました');
    alive++;
    broken = null;
    next();
  }
  function giveUp(e) {
    if (alive) return;
    broken = e;
    queue.splice(0).forEach(j => j.reject(e));
  }
  add(first);
  for (let i = 1; i < count; i++) startWorker().then(add, () => {});   // 2本目からは、1本目で使える状態になってから用意する
  return {
    run(column, name, bytes) {
      return new Promise((resolve, reject) => {
        if (broken) { reject(broken); return; }
        const j = { column, name, bytes, resolve, reject };
        const give = idle.shift();
        if (give) give(j); else queue.push(j);
      });
    },
  };
}

async function createMainExtractor() {
  if (!window.loadPyodide) {
    await new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = PYODIDE_URL + 'pyodide.js';
      s.onload = resolve;
      s.onerror = () => reject(new Error('Pythonの部品を読み込めませんでした'));
      document.head.appendChild(s);
    });
  }
  const py = await window.loadPyodide({ indexURL: PYODIDE_URL });
  py.FS.mkdir('/scripts');
  for (const [name, text] of pySources()) py.FS.writeFile('/scripts/' + name, text);
  await py.runPythonAsync("import sys\nsys.path.insert(0, '/scripts')\nimport tdf_app\nimport tdf_column");
  let last = Promise.resolve();   // /input.tdf を共有するので、1枚ずつ順に読む
  const one = async (column, name, bytes) => {
    await new Promise(r => setTimeout(r));   // 進み具合を描く間をあける
    py.FS.writeFile('/input.tdf', bytes);
    py.globals.set('tdf_filename', name);
    const out = await py.runPythonAsync(`${column ? 'tdf_column' : 'tdf_app'}.extract_file('/input.tdf', tdf_filename)`);
    const rows = out.toJs({ dict_converter: Object.fromEntries });
    out.destroy();
    return rows;
  };
  return { run: (...a) => { const p = last.then(() => one(...a)); last = p.catch(() => {}); return p; } };
}

// items を先に読み進めながら、i 番目の結果を順番どおりに受け取る: const take = readAhead(items, run); await take(0); await take(1); …
function readAhead(items, run) {
  const started = [];
  return i => {
    while (started.length <= Math.min(i + EXTRACT_AHEAD, items.length - 1)) {
      const p = run(items[started.length]);
      p.catch(() => {});   // 失敗は、その順番が来たときに take で受け取る
      started.push(p);
    }
    const p = started[i];
    started[i] = null;   // 読んだ中身を早めに手放す
    return p;
  };
}
