const { test } = require('node:test'); const assert = require('node:assert/strict'); const fs = require('fs'), os = require('os'), path = require('path');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dyn-')); const file = path.join(dir, 'data.db'); process.env.DB_PATH = file;
// build a PRE-UPGRADE database (original schema, real-looking data) before the new code ever opens it
const Old = require('better-sqlite3'); const o = new Old(file);
o.exec(`CREATE TABLE guilds(id TEXT PRIMARY KEY, data TEXT NOT NULL DEFAULT '{}');
CREATE TABLE tickets(id INTEGER PRIMARY KEY AUTOINCREMENT, guild TEXT, channel TEXT UNIQUE, opener TEXT, category TEXT, number INTEGER, claimed_by TEXT, status TEXT DEFAULT 'open', opened_at INTEGER, first_response INTEGER, closed_at INTEGER, closed_by TEXT, rating INTEGER);
CREATE TABLE warns(id INTEGER PRIMARY KEY AUTOINCREMENT, guild TEXT, user TEXT, mod TEXT, reason TEXT, at INTEGER);`);
o.prepare('INSERT INTO guilds(id,data) VALUES(?,?)').run('G1', JSON.stringify({ prefix: '$', logs: { channel: '123', channels: { mod: '456' }, off: ['voice'] }, automod: { words: ['bad'], links: true }, ticket: { max: 5, roles: ['r1'], cats: [{ id: 'general', name: 'Custom Name', emoji: '🎫', style: 'Primary', desc: 'd', q: [] }] } }));
o.prepare('INSERT INTO guilds(id,data) VALUES(?,?)').run('G2', '{not json');
o.prepare("INSERT INTO tickets(guild,channel,opener,category,number,status,opened_at) VALUES('G1','c1','u1','bug',7,'open',1)").run();
o.prepare("INSERT INTO warns(guild,user,mod,reason,at) VALUES('G1','u','m','spam',5)").run(); o.close();

const db = require('../lib/db');
test('migration adopts the old DB, preserves every row, records schema version, and backs up first', () => {
  assert.equal(db.schemaVersion(), 2);
  assert.equal(db.raw.prepare('SELECT COUNT(*) n FROM tickets').get().n, 1); assert.equal(db.raw.prepare('SELECT number FROM tickets').get().number, 7);
  assert.equal(db.raw.prepare('SELECT reason FROM warns').get().reason, 'spam');
  const b = fs.readdirSync(path.join(dir, 'backups')); assert.equal(b.length, 1); assert.match(b[0], /pre-v2/);
  const bk = new Old(path.join(dir, 'backups', b[0])); assert.equal(bk.prepare('SELECT COUNT(*) n FROM tickets').get().n, 1); bk.close();
  for (const t of ['incidents', 'config_audit', 'meta']) assert.ok(db.raw.prepare("SELECT name FROM sqlite_master WHERE name=?").get(t), t + ' table exists');
});
test('existing guild settings are untouched; new defaults are deep-merged in', () => {
  const s = db.get('G1'); assert.equal(s.prefix, '$'); assert.equal(s.logs.channels.mod, '456'); assert.deepEqual(s.logs.off, ['voice']);
  assert.deepEqual(s.automod.words, ['bad']); assert.equal(s.automod.spam, true, 'old default key preserved'); assert.equal(s.ticket.max, 5); assert.equal(s.ticket.cats[0].name, 'Custom Name');
  assert.equal(s.antinuke.enabled, false); assert.equal(s.antinuke.dryRun, true); assert.equal(s.antinuke.thresholds.channelDelete.count, 3); assert.equal(s.theme.bar, false);
});
test('new guilds get the default prefix; saving partial antinuke config keeps other defaults', () => {
  assert.equal(db.get('NEW').prefix, '*');
  db.mut('G1', 'antinuke', c => { c.thresholds.channelDelete = { count: 9, seconds: 20 }; });
  const a = db.get('G1').antinuke; assert.equal(a.thresholds.channelDelete.count, 9); assert.equal(a.thresholds.roleDelete.count, 3);
});
test('corrupt settings JSON falls back to defaults without being overwritten', () => {
  assert.equal(db.get('G2').prefix, '*'); assert.equal(db.raw.prepare("SELECT data FROM guilds WHERE id='G2'").get().data, '{not json');
});
test('prefix is customizable per guild and isolated between guilds', () => {
  db.set('A', { prefix: '!!' }); db.set('B', { prefix: '?' }); assert.equal(db.get('A').prefix, '!!'); assert.equal(db.get('B').prefix, '?'); assert.equal(db.get('C').prefix, '*');
});
test('config audit records who changed what', () => {
  db.audit('G1', 'u1', 'antinuke', 'threshold x'); const r = db.raw.prepare("SELECT * FROM config_audit WHERE guild='G1'").get(); assert.equal(r.user, 'u1'); assert.equal(r.area, 'antinuke');
});
