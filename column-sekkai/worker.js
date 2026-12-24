// 図面1枚の抽出を、画面を止めずに裏で行う
import { extractColumn } from './extract.js';

self.onmessage = ({ data: { id, buffer, name, core } }) => {
  try { self.postMessage({ id, result: extractColumn(buffer, name, core) }); }
  catch (e) { self.postMessage({ id, error: e.message }); }
};
