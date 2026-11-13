// Test-only shim: exposes the subset of better-sqlite3's API this project uses on top of Node's built-in node:sqlite.
const { DatabaseSync } = require('node:sqlite');
module.exports = class Database {
  constructor(file) { this.db = new DatabaseSync(file); this.file = file; }
  pragma(s) { const r = this.db.prepare('PRAGMA ' + s).all(); return r; }
  exec(sql) { return this.db.exec(sql); }
  prepare(sql) { const st = this.db.prepare(sql); return { run: (...a) => st.run(...a), get: (...a) => st.get(...a), all: (...a) => st.all(...a) }; }
  transaction(fn) { return (...a) => { this.db.exec('BEGIN'); try { const r = fn(...a); this.db.exec('COMMIT'); return r; } catch (e) { this.db.exec('ROLLBACK'); throw e; } }; }
  close() { this.db.close(); }
};
