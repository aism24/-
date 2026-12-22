// 図面1枚の抽出を、画面を止めずに裏で行う
import { extractColumn } from './extract.js';

self.onmessage = ({ data: { id, buffer, name } }) => {
  try { self.postMessage({ id, result: extractColumn(buffer, name) }); }
  catch (e) { self.postMessage({ id, error: e.message }); }
};
