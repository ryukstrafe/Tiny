// Redirect discord.js / better-sqlite3 to test doubles. Loaded with `node --require ./tests/_setup.js --test`.
const Module = require('module'), path = require('path'); const orig = Module._resolveFilename;
Module._resolveFilename = function (req, ...r) {
  if (req === 'discord.js') return path.join(__dirname, 'stubs', 'discord.js');
  if (req === 'better-sqlite3' && !process.env.REAL_SQLITE) return path.join(__dirname, 'shims', 'better-sqlite3.js');
  return orig.call(this, req, ...r);
};
