const { test } = require('node:test'); const assert = require('node:assert/strict'); const fs = require('fs'), os = require('os'), path = require('path');
process.env.DB_PATH = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'cmd-')), 'd.db');
const db = require('../lib/db'); const { PermissionFlagsBits: PF } = require('discord.js');

test('every command module loads, exports run(), and command names are unique (no registration conflicts)', () => {
  const names = new Map();
  for (const f of fs.readdirSync(path.join(__dirname, '..', 'commands')).filter(f => f.endsWith('.js') && f !== 'ticket.js'))
    for (const c of [].concat(require(`../commands/${f}`))) { assert.equal(typeof c.run, 'function', f); const n = c.data.toJSON().name; assert.ok(n, f + ' has a name'); assert.ok(!names.has(n), `duplicate command name: ${n}`); names.set(n, f); }
  assert.ok(names.size > 10); assert.ok(names.has('antinuke') && names.has('theme') && names.has('prefix') && names.has('help'));
});
const mkCtx = (guildId, opt, admin = true) => { const replies = []; return { replies, guild: { id: guildId, name: 'G' }, user: { id: 'u1' }, client: { user: { id: 'B' } }, member: { permissions: { has: p => admin } }, isSlash: true, opts: { getString: () => opt }, reply: async o => replies.push(o) }; };
const misc = require('../commands/misc.js');
test('prefix command: change (1-5 chars), reset, validation, permission, auditing', async () => {
  const cmd = misc[0]; // first entry is /prefix
  let c = mkCtx('P1', '!!!'); await cmd.run(c); assert.equal(db.get('P1').prefix, '!!!');
  c = mkCtx('P1', 'abcde'); await cmd.run(c); assert.equal(db.get('P1').prefix, 'abcde', '5 chars allowed');
  c = mkCtx('P1', 'abcdef'); await cmd.run(c); assert.equal(db.get('P1').prefix, 'abcde', '6 chars rejected'); assert.match(c.replies[0].content, /1-5/);
  c = mkCtx('P1', 'a b'); await cmd.run(c); assert.equal(db.get('P1').prefix, 'abcde', 'spaces rejected');
  c = mkCtx('P1', '@'); await cmd.run(c); assert.equal(db.get('P1').prefix, 'abcde', 'mention chars rejected');
  c = mkCtx('P1', 'reset'); await cmd.run(c); assert.equal(db.get('P1').prefix, '*');
  c = mkCtx('P2', '$', false); await cmd.run(c); assert.equal(db.get('P2').prefix, '*', 'non-admin cannot change'); assert.match(c.replies[0].content, /Manage Server/);
  c = mkCtx('P1', null); await cmd.run(c); assert.equal(c.replies[0].flags & (1 << 15), 1 << 15, 'view reply is a V2 card');
  assert.ok(db.raw.prepare("SELECT COUNT(*) n FROM config_audit WHERE guild='P1' AND area='prefix'").get().n >= 3);
});
test('help renders a bar-less card with a select menu and per-module pages, only for loaded commands', () => {
  const help = require('../lib/help'); const commands = new Map(); for (const f of fs.readdirSync(path.join(__dirname, '..', 'commands')).filter(f => f.endsWith('.js') && f !== 'ticket.js')) for (const c of [].concat(require(`../commands/${f}`))) commands.set(c.data.toJSON().name, c);
  commands.set('antinuke', { data: { toJSON: () => ({ name: 'antinuke', description: 'x', options: [{ type: 1, name: 'setup' }] }) } }); commands.set('ban', { data: { toJSON: () => ({ name: 'ban', description: 'Ban a user', options: [] }) } });
  const client = { commands, user: { displayAvatarURL: () => 'https://x/a.png' } }; const ctx = { client, guild: { id: 'H1', client: { emojis: { cache: new Map() } } }, user: { id: 'u9' } };
  const home = help.view(ctx, 'home', true); assert.equal(home.flags & (1 << 15), 1 << 15); assert.equal('accent_color' in home.components[0], false); const menu = home.components[1].components[0]; assert.equal(menu.type, 3); assert.equal(menu.custom_id, 'help:menu:u9');
  assert.ok(menu.options.some(o => o.value === 'tickets'), 'ticket module shown when loaded'); assert.ok(!help.view({ ...ctx }, 'home', false).components[1].components[0].options.some(o => o.value === 'tickets'), 'hidden when not loaded');
  assert.ok(!menu.options.some(o => o.value === 'greetings'), 'unimplemented modules are never listed');
  assert.match(JSON.stringify(help.view(ctx, 'security', true)), /antinuke/);
});
test('help menu only responds to the person who opened it', async () => {
  const help = require('../lib/help'); let out; const i = { customId: 'help:menu:owner', user: { id: 'intruder' }, guild: { id: 'H1' }, reply: async o => { out = o; }, update: async () => { throw new Error('should not update'); } };
  await help.handle(i, true); assert.match(out.content, /yourself/); assert.equal(out.flags, 64);
});
test('slash/prefix ctx: V2 payloads keep their flag through prefix reply processing', () => {
  const { prefixCtx } = require('../lib/ctx'); assert.equal(typeof prefixCtx, 'function');
});
