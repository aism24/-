// 図面の読み取り(Pyodide で py/tankan_core.py)を画面とは別の処理(Web Worker)で動かす。
// 画面の処理で動かすと、読み取りの間は画面を描き直せず、進み具合のバーが 25% のまま止まって見えた(2026-12-09 ユーザー指摘)。
// 受け取る: {type:'init', id, url, ver, files} / {type:'run', id, url, ver, files, tdf:[[名前, ArrayBuffer]…], orders}
// 返す:     {type:'tick', id, r} / {type:'progress', id, stage, i, n, name} / {type:'done', id, out} / {type:'error', id, message}
let pyP = null;
function ensure(m) {
  if (!pyP) {
    pyP = (async () => {
      const tick = k => postMessage({ type: 'tick', id: m.id, r: k / (m.files.length + 3) });
      tick(0);
      const src = m.files.map(n => fetch('py/' + n + '?v=' + m.ver).then(r => { if (!r.ok) throw new Error(n + ' を読み込めませんでした'); return r.text(); }));
      src.forEach(p => p.catch(() => {}));
      importScripts(m.url);
      tick(1);
      const py = await loadPyodide();
      tick(2);
      py.FS.mkdir('/tk'); py.FS.mkdir('/tdf');
      for (const [k, n] of m.files.entries()) {
        py.FS.writeFile('/tk/' + n, await src[k]);
        tick(3 + k);
      }
      await py.runPythonAsync("import sys, json\nsys.path.insert(0, '/tk')\nimport tankan_core");
      return py;
    })();
    pyP.catch(() => { pyP = null; });
  }
  return pyP;
}
onmessage = async e => {
  const m = e.data;
  try {
    const py = await ensure(m);
    if (m.type === 'init') { postMessage({ type: 'done', id: m.id }); return; }
    const files = {};
    for (const [name, buf] of m.tdf) { py.FS.writeFile('/tdf/' + name, new Uint8Array(buf)); files[name] = '/tdf/' + name; }
    py.globals.set('tk_files', JSON.stringify(files));
    py.globals.set('tk_orders', m.orders || '');
    py.globals.set('tk_progress', (stage, i, n, name) => postMessage({ type: 'progress', id: m.id, stage, i, n, name: String(name) }));
    let out;
    try {
      out = py.runPython('tankan_core.run_json(tk_files, tk_orders, "", tk_progress)');
    } finally {
      for (const name of Object.keys(files)) { try { py.FS.unlink('/tdf/' + name); } catch (err) { /* なし */ } }
    }
    postMessage({ type: 'done', id: m.id, out });
  } catch (err) {
    postMessage({ type: 'error', id: m.id, message: String(err && err.message || err) });
  }
};
