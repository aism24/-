// 図番と製品名を、共通の抽出(py/ = tdf-core/ の写し)で読む。Python(Pyodide)を画面の裏で動かす。
//   { type: 'init', url, files, ver } → { type: 'ready' } か { type: 'failed', message }
//   { type: 'run', id, buffer, name }  → { type: 'done', id, rows } か { type: 'error', id, message }
let py = null;

async function init({ url, files, ver }) {
  importScripts(`${url}pyodide.js`);
  const loaded = await self.loadPyodide({ indexURL: url });
  loaded.FS.mkdir('/core');
  await Promise.all(files.map(async file => {
    const res = await fetch(`py/${file}?v=${ver}`);
    if (!res.ok) throw new Error(`${file} を読み込めません`);
    loaded.FS.writeFile(`/core/${file}`, await res.text());
  }));
  loaded.runPython("import sys, json\nsys.path.insert(0, '/core')\nimport tdf_column");
  py = loaded;
}

function run({ buffer, name }) {
  py.FS.writeFile('/input.tdf', new Uint8Array(buffer));
  py.globals.set('tdf_name', name);
  return JSON.parse(py.runPython("json.dumps(tdf_column.extract_file('/input.tdf', tdf_name, names_only=True), ensure_ascii=False)"));
}

self.onmessage = async ({ data }) => {
  if (data.type === 'init') {
    try { await init(data); self.postMessage({ type: 'ready' }); }
    catch (e) { self.postMessage({ type: 'failed', message: e.message }); }
    return;
  }
  try { self.postMessage({ type: 'done', id: data.id, rows: run(data) }); }
  catch (e) { self.postMessage({ type: 'error', id: data.id, message: e.message }); }
};
