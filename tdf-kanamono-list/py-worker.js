// 長さを読む Python(Pyodide)を、画面とは別の処理の流れ(Web Worker)で動かす(2026-12-21)。
// 画面側(app.js)が TDF を読み取っている間に、ここで長さを並行して読む。計算中も画面が固まらない。
// やりとり: { type: 'init', url, files, ver } → { type: 'progress', k, n } … { type: 'ready' } か { type: 'error', message }
//           { type: 'run', id, buf, name, column } → { type: 'done', id, out } か { type: 'error', id, message }
let py = null, chain = Promise.resolve();   // 長さは1枚ずつ順に読む(/input.tdf を共有するため)
self.onmessage = (e) => { const m = e.data; chain = chain.then(() => handle(m)); };
async function handle(m) {
  if (m.type === 'init') {
    if (py) { self.postMessage({ type: 'ready' }); return; }
    const n = m.files.length + 3, tick = (k) => self.postMessage({ type: 'progress', k, n });
    try {
      tick(0);
      try { importScripts(m.url + 'pyodide.js'); } catch (err) { throw new Error('Pythonの部品を読み込めませんでした'); }
      tick(1);
      py = await self.loadPyodide({ indexURL: m.url });
      tick(2);
      py.FS.mkdir('/mw');
      let got = 0;   // 5つのファイルは同時に読む(2026-11-25。1つずつだと約0.1秒×5)
      await Promise.all(m.files.map(async (f) => {
        const r = await fetch('py/' + f + '?v=' + m.ver);
        if (!r.ok) throw new Error(f + ' を読み込めませんでした');
        py.FS.writeFile('/mw/' + f, await r.text());
        tick(3 + got++);
      }));
      await py.runPythonAsync("import sys, json\nsys.path.insert(0, '/mw')\nimport tdf_app\nimport tdf_column");
      tick(n);
      self.postMessage({ type: 'ready' });
    } catch (err) { py = null; self.postMessage({ type: 'error', message: err.message || String(err) }); }
    return;
  }
  if (m.type === 'run') {
    try {
      if (!py) throw new Error('Pythonの準備ができていません');
      py.FS.writeFile('/input.tdf', new Uint8Array(m.buf));
      py.globals.set('tdf_filename', m.name);
      const mod = m.column ? 'tdf_column' : 'tdf_app';
      const out = await py.runPythonAsync("json.dumps([[r.get('製品マーク'), r.get('長さ'), r.get('サイズ'), r.get('本数'), r.get('設計符号'), r.get('長さの確認')] for r in " + mod + ".extract_file('/input.tdf', tdf_filename)], ensure_ascii=False)");
      self.postMessage({ type: 'done', id: m.id, out });
    } catch (err) { self.postMessage({ type: 'error', id: m.id, message: err.message || String(err) }); }
  }
}
