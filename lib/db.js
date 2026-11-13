const fs = require('fs'), path = require('path');
const Database = require('better-sqlite3');
const { DEFAULT_CONFIG: AN_DEFAULT } = require('./antinuke-core');
const { DEFAULT_THEME } = require('./theme');
const DB_FILE = process.env.DB_PATH || 'data.db';
const raw = new Database(DB_FILE);
raw.pragma('journal_mode = WAL');

// ───────── versioned migrations (additive only: nothing is ever dropped or rewritten) ─────────
// v1 = the original schema. Existing databases are adopted as v1 without touching their data.
const MIGRATIONS = [
  { v: 1, name: 'baseline', up: `
    CREATE TABLE IF NOT EXISTS guilds(id TEXT PRIMARY KEY, data TEXT NOT NULL DEFAULT '{}');
    CREATE TABLE IF NOT EXISTS tickets(id INTEGER PRIMARY KEY AUTOINCREMENT, guild TEXT, channel TEXT UNIQUE, opener TEXT, category TEXT, number INTEGER,
      claimed_by TEXT, status TEXT DEFAULT 'open', opened_at INTEGER, first_response INTEGER, closed_at INTEGER, closed_by TEXT, rating INTEGER);
    CREATE TABLE IF NOT EXISTS warns(id INTEGER PRIMARY KEY AUTOINCREMENT, guild TEXT, user TEXT, mod TEXT, reason TEXT, at INTEGER);` },
  { v: 2, name: 'antinuke incidents + config audit', up: `
    CREATE TABLE IF NOT EXISTS incidents(id TEXT PRIMARY KEY, guild TEXT NOT NULL, ts INTEGER NOT NULL, action TEXT NOT NULL, actor TEXT, attribution TEXT,
      count INTEGER, window_sec INTEGER, mode TEXT, response TEXT, result TEXT, evidence TEXT, remediation TEXT);
    CREATE INDEX IF NOT EXISTS idx_incidents_guild ON incidents(guild, ts DESC);
    CREATE TABLE IF NOT EXISTS config_audit(id INTEGER PRIMARY KEY AUTOINCREMENT, guild TEXT NOT NULL, ts INTEGER NOT NULL, user TEXT, area TEXT, change TEXT);
    CREATE INDEX IF NOT EXISTS idx_cfgaudit_guild ON config_audit(guild, ts DESC);
    CREATE INDEX IF NOT EXISTS idx_warns_guild_user ON warns(guild, user);` },
];
function backupFile(tag) {
  if (DB_FILE === ':memory:' || !fs.existsSync(DB_FILE)) return null;
  try { raw.pragma('wal_checkpoint(TRUNCATE)'); const dir = path.join(path.dirname(path.resolve(DB_FILE)), 'backups'); fs.mkdirSync(dir, { recursive: true });
    const dest = path.join(dir, `${path.basename(DB_FILE)}.${tag}.${new Date().toISOString().replace(/[:.]/g, '-')}.bak`); fs.copyFileSync(DB_FILE, dest); return dest; }
  catch (e) { console.error('⚠️ Could not back up the database before migrating:', e.message); return null; }
}
function migrate() {
  raw.exec('CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY, value TEXT NOT NULL)');
  const row = raw.prepare("SELECT value FROM meta WHERE key='schema_version'").get();
  let cur = row ? parseInt(row.value, 10) : 0;
  const hasData = !!raw.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='guilds'").get();
  if (!row && hasData) cur = 1; // adopt an existing pre-migration database as v1
  const pending = MIGRATIONS.filter(m => m.v > cur); if (!pending.length) return;
  if (hasData) { const b = backupFile(`pre-v${pending.at(-1).v}`); if (b) console.log(`💾 Database backed up to ${b}`); }
  for (const m of pending) raw.transaction(() => { raw.exec(m.up); raw.prepare("INSERT INTO meta(key,value) VALUES('schema_version',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(String(m.v)); })();
  console.log(`🗄️ Database migrated to schema v${pending.at(-1).v}`);
}
migrate();

// ───────── per-guild settings (JSON) ─────────
// q = modal questions [label, 's' short | 'p' paragraph]
const CATS = [
  { id: 'general', name: 'General Support', emoji: '<:emoji_57:1562856319189262416>', style: 'Success', desc: 'Questions about the server, your account or anything else.', q: [['Describe your issue', 'p']] },
  { id: 'report', name: 'Player Reports', emoji: '<:decay_star:1561853138149969982>', style: 'Danger', desc: 'Report cheaters, griefers or rule breakers. Evidence required.', q: [['Player IGN / Discord', 's'], ['What happened?', 'p'], ['Evidence (links)', 'p']] },
  { id: 'bug', name: 'Bug Reports', emoji: '<:warn_yellow:1540692551076548670>', style: 'Primary', desc: 'Found a bug, glitch or exploit? Let us know.', q: [['What is the bug?', 'p'], ['Steps to reproduce', 'p']] },
  { id: 'claim', name: 'Claims & Perks', emoji: '<:box:1565212755399544903>', style: 'Secondary', desc: 'Rewards, ranks and store perks you have not received.', q: [['Your Minecraft IGN', 's'], ['What did you not receive?', 'p']] },
  { id: 'appeal', name: 'Ban Appeal', emoji: '<:punishments_decay:1562856317365002302>', style: 'Secondary', desc: 'Think a punishment was a mistake? Ask for a review.', q: [['Minecraft IGN', 's'], ['Ban reason', 's'], ['Why should it be lifted?', 'p']] },
];
const OLD_EMOJI = { general: ['💬', '<:emoji_57:1562373092175646851>'], report: ['🚨'], bug: ['🛠️'], claim: ['👑', '<:box:1560987102424993812>'], appeal: ['🔓', '<:punishments_decay:1560957250061865032>'] }; // servers that saved older default emojis get migrated
const DEFAULT_PREFIX = (process.env.DEFAULT_PREFIX || '*').trim().slice(0, 5) || '*';
const DEF = () => ({
  prefix: DEFAULT_PREFIX,
  ticket: { panelCh: null, panelMsg: null, logCh: null, roles: [], max: 2, blacklist: [], counter: 0, cats: structuredClone(CATS) },
  logs: { channel: null, channels: {}, off: [] },
  automod: { words: [], links: false, invites: true, spam: true, caps: false, mentions: 5, action: 'delete', minutes: 10, whitelist: [] },
  mediaonly: [],
  theme: DEFAULT_THEME(),
  antinuke: AN_DEFAULT(),
});
const isPlain = v => v && typeof v === 'object' && !Array.isArray(v);
// deep merge so newly added default keys (e.g. new antinuke thresholds) appear for guilds that saved older settings
const deepMerge = (d, s) => { if (!isPlain(d) || !isPlain(s)) return s; const o = { ...d }; for (const k of Object.keys(s)) o[k] = isPlain(d[k]) && isPlain(s[k]) ? deepMerge(d[k], s[k]) : s[k]; return o; };
function get(id) {
  const d = DEF(); const r = raw.prepare('SELECT data FROM guilds WHERE id=?').get(id); if (!r) return d;
  let s; try { s = JSON.parse(r.data); } catch (e) { console.error(`⚠️ Corrupt settings JSON for guild ${id}; using defaults (row left untouched):`, e.message); return d; }
  for (const k of Object.keys(d)) if (s[k] !== undefined) d[k] = isPlain(d[k]) ? deepMerge(d[k], s[k]) : s[k];
  for (const k of Object.keys(s)) if (!(k in d)) d[k] = s[k]; // keep unknown keys written by other modules
  for (const c of d.ticket.cats) { const n = CATS.find(x => x.id === c.id); if (n && OLD_EMOJI[c.id]?.includes(c.emoji)) c.emoji = n.emoji; }
  return d;
}
function set(id, patch) { const s = { ...get(id), ...patch }; raw.prepare('INSERT INTO guilds(id,data) VALUES(?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data').run(id, JSON.stringify(s)); return s; }
function mut(id, key, fn) { const s = get(id); fn(s[key], s); set(id, { [key]: s[key] }); return s[key]; }
// every dashboard/command configuration change is recorded here (who, what, when)
function audit(guild, user, area, change) { try { raw.prepare('INSERT INTO config_audit(guild,ts,user,area,change) VALUES(?,?,?,?,?)').run(guild, Date.now(), user || null, area, String(change).slice(0, 500)); } catch (e) { console.error('config audit failed:', e.message); } }
const schemaVersion = () => parseInt(raw.prepare("SELECT value FROM meta WHERE key='schema_version'").get()?.value || '0', 10);
module.exports = { raw, get, set, mut, audit, deepMerge, schemaVersion, DEFAULT_PREFIX, DB_FILE };
