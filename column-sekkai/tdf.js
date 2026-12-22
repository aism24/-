// 実寸法師の図面ファイル(.tdf)から、線・文字・折れ線を取り出す。
// ファイルを読むだけで、書き込みはしない。ブラウザでも Node でも動く。

const sjis = new TextDecoder('shift_jis');

const KIND_LINE = 1;
const KIND_CIRCLE = 2;
const KIND_TEXT = 8;
const KIND_POLY = 16;
const LIVE = 0x80;          // 図形として生きている記録の印
const BASE = 4;             // ファイル内の位置は、先頭から4バイト後ろを0として書かれている

// 画像などを貼った図面は、TDFの中身が別の入れ物(複合ファイル)の「Contents」に入っている。取り出して返す
function unwrap(bytes) {
  if (bytes.length < 512 || bytes[0] !== 0xd0 || bytes[1] !== 0xcf || bytes[2] !== 0x11 || bytes[3] !== 0xe0) return bytes;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const u32 = at => view.getUint32(at, true);
  const size = 1 << view.getUint16(30, true);
  const END = 0xfffffffa;                                  // これ以上は番号ではなく終わりなどの印
  const start = sector => (sector + 1) * size;
  const tables = [];
  for (let i = 0; i < 109; i++) tables.push(u32(76 + i * 4));
  for (let next = u32(68), left = u32(72); next < END && left > 0; left--) {
    for (let i = 0; i < size / 4 - 1; i++) tables.push(u32(start(next) + i * 4));
    next = u32(start(next) + size - 4);
  }
  const after = sector => u32(start(tables[Math.floor(sector / (size / 4))]) + (sector % (size / 4)) * 4);
  const read = (first, length) => {
    const parts = [];
    for (let s = first, n = 0; s < END && n * size < Math.min(length, bytes.length); s = after(s), n++) parts.push(bytes.subarray(start(s), start(s) + size));
    const out = new Uint8Array(parts.length * size);
    parts.forEach((p, i) => out.set(p, i * size));
    return out.subarray(0, Math.min(length, out.length));
  };
  const folder = read(u32(48), Infinity);
  const entry = new DataView(folder.buffer, folder.byteOffset, folder.byteLength);
  for (let at = 0; at + 128 <= folder.length; at += 128) {
    const name = new TextDecoder('utf-16le').decode(folder.subarray(at, at + Math.max(0, entry.getUint16(at + 64, true) - 2)));
    if (name !== 'Contents' || folder[at + 66] !== 2) continue;
    const found = read(entry.getUint32(at + 116, true), entry.getUint32(at + 120, true));
    if (found[0] === 0x54 && found[1] === 0x44 && found[2] === 0x46) return found;
  }
  return bytes;
}

// 文字の実際の位置。実寸法師は文字の基準の位置を9つ(左上・上中央…右下)から選べ、記録の座標はその基準の位置。
// 基準の種類 anchor: 横 = (値>>4)&3 で 0左・1中央・2右、縦 = 値>>6 で 0下・1中・2上(それ以外の値は左下)。
// 文字の幅 = 2 × 文字幅の値 × 文字数(値がおかしいときだけ 高さ × 0.7 × 文字数)。
//   x, y = 文字の左下(書き始め)、width・height = 文字の幅と高さ、cx, cy = 文字の中央、left・right・bottom・top = 回転も入れた範囲
function textBox(px, py, height, half, angle, anchor, text) {
  const known = (anchor & 15) === 0 && ((anchor >> 4) & 3) < 3 && anchor >> 6 < 3;
  const across = known ? (anchor >> 4) & 3 : 0;
  const up = known ? anchor >> 6 : 0;
  const count = [...text].length;
  const width = half > 0 && half < 2 * height ? 2 * half * count : height * 0.7 * count;
  const cos = Math.cos(angle), sin = Math.sin(angle);
  const u = -across * width / 2, v = -up * height / 2;
  const at = (a, b) => [px + a * cos - b * sin, py + a * sin + b * cos];
  const corners = [at(u, v), at(u + width, v), at(u, v + height), at(u + width, v + height)];
  const xs = corners.map(c => c[0]), ys = corners.map(c => c[1]);
  const left = Math.min(...xs), right = Math.max(...xs), bottom = Math.min(...ys), top = Math.max(...ys);
  return { x: corners[0][0], y: corners[0][1], angle, width, height, left, right, bottom, top, cx: (left + right) / 2, cy: (bottom + top) / 2 };
}

export function readTdf(buffer) {
  const bytes = unwrap(new Uint8Array(buffer));
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const size = bytes.length;
  if (size < 0x28 || bytes[0] !== 0x54 || bytes[1] !== 0x44 || bytes[2] !== 0x46 || bytes[3] !== 0) {
    throw new Error('この形式のTDFはまだ読めません');
  }
  const u32 = at => view.getUint32(at, true);
  const f64 = at => view.getFloat64(at, true);

  const decoded = new Map();
  const string = ptr => {
    if (ptr <= 0 || ptr + BASE >= size) return '';
    let s = decoded.get(ptr);
    if (s === undefined) {
      const from = ptr + BASE;
      const to = bytes.indexOf(0, from);
      s = sjis.decode(bytes.subarray(from, to < 0 ? size : to)).trim();
      decoded.set(ptr, s);
    }
    return s;
  };

  // レイヤ名。使われていない番号があっても詰めない(図形はこの番号で指している)
  const layers = [];
  const table = u32(0x20) + BASE;
  const slots = ((u32(table) & 0xffffff) - 8) >> 2;
  for (let i = 0; i < slots; i++) layers.push(string(u32(table + 8 + i * 4)));

  const lines = [];
  const texts = [];
  const polys = [];
  const circles = [];
  for (let at = u32(0x10) + BASE; at < size - 8;) {
    const head = u32(at);
    const len = head & 0xffffff;
    if (len === 0 || at + len > size) break;
    if (head >>> 24 === LIVE) {
      const kind = u32(at + 4);
      const layer = layers[(u32(at + 8) >> 16) & 0xff] ?? '';
      if (kind === KIND_LINE && len >= 0x38) {
        lines.push({ layer, x1: f64(at + 24), y1: f64(at + 32), x2: f64(at + 40), y2: f64(at + 48) });
      } else if (kind === KIND_CIRCLE && len >= 0x30) {
        circles.push({ layer, x: f64(at + 24), y: f64(at + 32), r: f64(at + 40) });
      } else if (kind === KIND_TEXT && len >= 0x4c) {
        const text = string(u32(at + 68));
        // 基準の位置の1バイトは、その前の1バイトが 1(文字)か 5(寸法の文字)のときだけ使う
        const anchor = bytes[at + 8] === 1 || bytes[at + 8] === 5 ? bytes[at + 9] : 0;
        if (text) texts.push({ layer, text, ...textBox(f64(at + 24), f64(at + 32), f64(at + 40), f64(at + 48), f64(at + 56), anchor, text) });
      } else if (kind === KIND_POLY && len >= 0x3c) {
        let x1 = Infinity, y1 = Infinity, x2 = -Infinity, y2 = -Infinity;
        for (let p = at + 28; p + 16 <= at + len; p += 16) {
          const x = f64(p), y = f64(p + 8);
          if (x < x1) x1 = x; if (x > x2) x2 = x;
          if (y < y1) y1 = y; if (y > y2) y2 = y;
        }
        polys.push({ layer, x1, y1, x2, y2 });   // 外側の四角だけ使う
      }
    }
    at += len;
  }
  return { lines, texts, polys, circles };
}
