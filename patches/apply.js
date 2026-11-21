// Apply exact-string patches to the minified Qobuz bundles in an app dir.
// Each patch must match exactly `count` times (default 1) or the build fails,
// so a Qobuz update that changes the code is caught instead of silently skipped.
//   node apply.js <app-dir>
const fs = require('fs');
const path = require('path');
const appDir = process.argv[2];

const patches = require('./patches.js');
const files = new Map();

for (const p of patches) {
  const file = path.join(appDir, p.file ?? 'main-win32.js');
  if (!files.has(file)) files.set(file, fs.readFileSync(file, 'utf8'));
  const src = files.get(file);
  const n = src.split(p.find).length - 1;
  const want = p.count ?? 1;
  if (n !== want) {
    console.error(`patch "${p.name}": expected ${want} match(es), found ${n} in ${file}`);
    process.exit(1);
  }
  files.set(file, src.split(p.find).join(p.replace));
  console.log(`patched: ${p.name}`);
}
for (const [file, src] of files) fs.writeFileSync(file, src);
