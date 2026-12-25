// tdf-core/*.py(図面から 図番・製品名・設計符号・サイズ・長さ・台数・継手 を読む共通の抽出)を、使うアプリへ写す。
// Vercel はアプリのフォルダごとに配信するので、別のフォルダのファイルは読めない。そのため写しを各アプリに置く。
//   node tdf-core/sync.js          写す(中身が同じなら何も変えない)
//   node tdf-core/sync.js --check  写しが正本と同じかを見る。違えば一覧を出して終了コード1(コミットの前に実行する)
const fs = require('fs'), path = require('path'), crypto = require('crypto');
const ROOT = path.join(__dirname, '..'), check = process.argv.includes('--check');
const MODULES = ['tdf_binary', 'tdf_master_extractor', 'tdf_master_extractor_multi', 'tdf_app', 'tdf_column'];
const read = p => fs.readFileSync(path.join(ROOT, p), 'utf8');
const src = Object.fromEntries(MODULES.map(m => [m, read(`tdf-core/${m}.py`)]));
const ver = crypto.createHash('sha256').update(MODULES.map(m => src[m]).join('\0')).digest('hex').slice(0, 10);
const changed = [];

// 1か所だけある所を置き換える。0か所・2か所以上なら、写す先の書き方が変わっているので止める
function replaceOne(text, re, to, where) {
  const n = (text.match(new RegExp(re.source, re.flags + 'g')) || []).length;
  if (n !== 1) throw new Error(`${where}: 置き換える所が ${n} か所です(1か所のはず)`);
  return text.replace(re, to);
}
function put(p, text) {
  if (fs.existsSync(path.join(ROOT, p)) && read(p) === text) return false;
  changed.push(p);
  if (!check) fs.writeFileSync(path.join(ROOT, p), text);
  return true;
}

// 最新図(tdf)で情報抽出: index.html の埋め込みと、scripts/(PC で動かすとき用)
let html = read('tdf-master-web/index.html');
for (const m of MODULES) {
  if (src[m].includes('</script')) throw new Error(`tdf-core/${m}.py に </script があり、index.html に埋め込めません`);
  const id = 'py-' + m.replace(/_/g, '-');
  html = replaceOne(html, new RegExp(`(<script id="${id}" type="text/python-src">\\n)[\\s\\S]*?(</script>)`), (_, a, b) => a + src[m] + b, id);
  put(`tdf-master-web/scripts/${m}.py`, src[m]);
}
put('tdf-master-web/index.html', html);

// 金物リスト・コラム切開明細・短管リスト: py/ と、ブラウザに古い py を使わせないための版(PY_VER・app.js?v=)
// コラム切開明細・短管リストは梁(tdf_app)を使わない。短管リストは専用の py もあるので、版は CORE_VER に書く(PY_VER = 専用の版 + CORE_VER)
for (const dir of ['tdf-kanamono-list', 'column-sekkai', 'jissun-tankan-list']) {
  const tankan = dir === 'jissun-tankan-list', name = tankan ? 'CORE_VER' : 'PY_VER';
  for (const m of MODULES) if (dir === 'tdf-kanamono-list' || m !== 'tdf_app') put(`${dir}/py/${m}.py`, src[m]);
  const app = replaceOne(read(`${dir}/app.js`), new RegExp(`const ${name} = '[^']*';`), `const ${name} = '${ver}';`, `${dir}/app.js`);
  if (put(`${dir}/app.js`, app)) {
    const day = new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10).replace(/-/g, '');
    put(`${dir}/index.html`, replaceOne(read(`${dir}/index.html`), /src="app\.js\?v=[^"]*"/, `src="app.js?v=${day}-${ver}"`, `${dir}/index.html`));
  }
}

if (!changed.length) console.log(`写しは正本と同じです(版 ${ver})`);
else {
  console.log((check ? '正本と違います(node tdf-core/sync.js で写す):\n' : `写しました(版 ${ver}):\n`) + changed.map(p => '  ' + p).join('\n'));
  if (check) process.exit(1);
}
