// 柱詳細図フォルダの中から、読むTDFを選ぶ。画面にもNodeにも頼らない。

const nfkc = s => s.normalize('NFKC');
const isTdf = name => /\.tdf$/i.test(name);
const isCover = name => /表紙/.test(name);
// 中の図面を読まないフォルダ。発行歴は、これまでに出した版の控え
const folderSkip = name => (/旧/.test(name) ? '旧フォルダの図面' : /発行歴/.test(name) ? '発行歴の図面' : isCover(name) ? '表紙' : '');

// フォルダを下の階層までたどる。戻り値は { segs(フォルダの道), row(表で載せる行のフォルダ), name, handle, skip(読まない理由) } の配列。
// 旧フォルダなどの中の図面は、その上のフォルダの行に載せる
export async function scanFolder(dir, segs, skip = '', row = segs) {
  const files = [], folders = [];
  for await (const e of dir.values()) {
    if (e.kind === 'directory') folders.push(e);
    else if (isTdf(e.name)) files.push({ segs, row, name: e.name, handle: e, skip: skip || (isCover(e.name) ? '表紙' : '') });
  }
  const below = await Promise.all(folders.map(f => {
    const why = skip || folderSkip(f.name), inner = [...segs, f.name];
    return scanFolder(f, inner, why, why ? row : inner);
  }));
  return files.concat(...below);
}

// 同じ図面かどうかを見る名前。ファイル名から、後ろの日付(6桁)と空白を除く
export function drawingKey(name) {
  return nfkc(name).replace(/\.tdf$/i, '').replace(/\s+\d{6}$/, '').replace(/\s+/g, '').toUpperCase();
}
const nameDate = name => nfkc(name).match(/\s(\d{6})\.tdf$/i)?.[1] ?? '';

// 新しい順。両方のファイル名に日付があればその日付、無いか同じなら更新日時で比べる
export function newerFirst(a, b) {
  const [da, db] = [nameDate(a.name), nameDate(b.name)];
  return (da && db ? db.localeCompare(da) : 0) || b.modified - a.modified;
}

// 同じ図面が2つ以上あれば、いちばん新しい1つを選ぶ。戻り値は選ばれなかったもの
export function olderCopies(entries) {
  const groups = new Map();
  for (const e of entries) {
    const key = drawingKey(e.name);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(e);
  }
  return new Set([...groups.values()].flatMap(g => g.sort(newerFirst).slice(1)));
}
