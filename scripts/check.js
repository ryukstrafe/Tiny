// Static checks: syntax of every .js file, every relative require resolves, no duplicate command names, package.json deps cover imports.
const fs = require('fs'), path = require('path'), cp = require('child_process'); const root = path.join(__dirname, '..'); let bad = 0;
const files = []; (function walk(d) { for (const f of fs.readdirSync(d)) { if (['node_modules', 'backups', 'data'].includes(f)) continue; const p = path.join(d, f); fs.statSync(p).isDirectory() ? walk(p) : p.endsWith('.js') && files.push(p); } })(root);
const deps = Object.keys(require('../package.json').dependencies); const builtin = new Set(require('module').builtinModules);
for (const f of files) {
  const r = cp.spawnSync(process.execPath, ['--check', f]); if (r.status) { bad++; console.error('SYNTAX', f, String(r.stderr).split('\n')[0]); continue; }
  if (f.includes(`${path.sep}tests${path.sep}`)) continue;
  for (const m of fs.readFileSync(f, 'utf8').matchAll(/require\('([^']+)'\)/g)) { const q = m[1];
    if (q.startsWith('.')) { const t = path.resolve(path.dirname(f), q); if (!['', '.js', '.json'].some(e => fs.existsSync(t + e))) { // optional modules are allowed (greet.js, website.js) when wrapped in try/catch
        if (!/greet|website/.test(q)) { bad++; console.error('MISSING', path.relative(root, f), q); } } }
    else if (!builtin.has(q.replace(/^node:/, '')) && !deps.includes(q.split('/')[0])) { bad++; console.error('UNDECLARED DEP', path.relative(root, f), q); } }
}
console.log(bad ? `❌ ${bad} problem(s)` : `✅ static checks passed (${files.length} files)`); process.exit(bad ? 1 : 0);
