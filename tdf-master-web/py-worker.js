// 図面1枚の抽出(Python=Pyodide)を、画面とは別の処理(Web Worker)で動かす。extractor.js が2〜3本使う。
//   { type: 'init', url, sources: [[ファイル名, 中身]…] } → { type: 'ready' } か { type: 'failed', message }
//   { type: 'run', column, name, bytes }                    → { type: 'done', rows } か { type: 'error', message }(読めない図面)か { type: 'crashed', message }(この処理はもう使えない)
let py = null;

async function init({ url, sources }) {
  importScripts(url + 'pyodide.js');
  py = await self.loadPyodide({ indexURL: url });
  py.FS.mkdir('/scripts');
  for (const [name, text] of sources) py.FS.writeFile('/scripts/' + name, text);
  py.runPython("import sys\nsys.path.insert(0, '/scripts')\nimport tdf_app\nimport tdf_column");
}

function run({ column, name, bytes }) {
  py.FS.writeFile('/input.tdf', bytes);
  py.globals.set('tdf_filename', name);
  const out = py.runPython(`${column ? 'tdf_column' : 'tdf_app'}.extract_file('/input.tdf', tdf_filename)`);
  const rows = out.toJs({ dict_converter: Object.fromEntries });
  out.destroy();
  return rows;
}

self.onmessage = async ({ data }) => {
  if (data.type === 'init') {
    try { await init(data); self.postMessage({ type: 'ready' }); }
    catch (e) { self.postMessage({ type: 'failed', message: e.message || String(e) }); }
    return;
  }
  try { self.postMessage({ type: 'done', rows: run(data) }); }
  catch (e) {
    // 図面を読めないだけなら PythonError。それ以外は Python ごと止まっているので、入れ替えてもらう
    self.postMessage({ type: e.name === 'PythonError' ? 'error' : 'crashed', message: e.message || String(e) });
  }
};
