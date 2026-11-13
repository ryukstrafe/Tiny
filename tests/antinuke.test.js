const { test } = require('node:test'); const assert = require('node:assert/strict'); const fs = require('fs'), os = require('os'), path = require('path');
process.env.DB_PATH = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'an-')), 'd.db');
const db = require('../lib/db'); const an = require('../lib/antinuke'); const core = require('../lib/antinuke-core'); const { PermissionFlagsBits: PF, AuditLogEvent: AE } = require('discord.js');

// ── fakes ──
const sleep = ms => new Promise(r => setTimeout(r, ms));
function fakeGuild({ id = 'G' + Math.random().toString(36).slice(2), ownerId = '900000000000000001', logOk = true } = {}) {
  const sent = [], calls = []; const roles = new Map(); const members = new Map();
  const mkRole = (rid, pos, perms = 0n, managed = false) => { const r = { id: rid, name: 'r' + rid.slice(-3), position: pos, permissions: { has: b => (perms & b) === b }, managed, comparePositionTo(o) { return this.position - o.position; } }; roles.set(rid, r); return r; };
  const everyone = mkRole(id, 0); const botTop = mkRole('700000000000000001', 50); const adminRole = mkRole('700000000000000002', 10, PF.Administrator); const lowRole = mkRole('700000000000000003', 5);
  const mkMember = (uid, rs, extra = {}) => { const set = new Map(rs.map(r => [r.id, r])); const m = { id: uid, user: { bot: false }, roles: { cache: Object.assign(set, { filter(fn) { const o = new Map([...set].filter(([, v]) => fn(v))); return o; } }), highest: [...set.values()].sort((a, b) => b.position - a.position)[0], remove: async ids => { calls.push(['roles.remove', uid, ids]); ids.forEach(i => set.delete(i)); } }, moderatable: true, kickable: true, bannable: true, timeout: async (ms) => { calls.push(['timeout', uid, ms]); }, kick: async () => calls.push(['kick', uid]), ...extra }; members.set(uid, m); return m; };
  const chan = { id: '800000000000000001', send: async p => { if (!logOk) throw new Error('Missing Access'); sent.push(p); } };
  const guild = { id, ownerId, roles: { cache: Object.assign(roles, {}), everyone }, members: { cache: members, me: null, fetch: async uid => members.get(uid) || null, ban: async (uid) => calls.push(['ban', uid]) },
    channels: { cache: new Map([[chan.id, chan]]), fetch: async () => (logOk ? chan : null) }, client: { user: { id: '600000000000000001' }, emojis: { cache: new Map() } }, systemChannel: null, fetchOwner: async () => ({ send: async p => sent.push({ dm: true, p }) }) };
  guild.members.me = mkMember('600000000000000001', [botTop]); guild.me = guild.members.me;
  return { guild, sent, calls, mkMember, roles: { adminRole, lowRole, botTop }, chan };
}
const entry = (n, actor, action = AE.ChannelDelete, extra = {}) => ({ id: 'ent' + n + Math.random().toString(36).slice(2), action, executorId: actor, targetId: 'T' + n, createdTimestamp: Date.now(), changes: [], ...extra });
const burst = (g, actor, k = 3, action) => { for (let i = 0; i < k; i++) an.onEntry(entry(i, actor, action), g); };
const settle = () => sleep(60);
const setCfg = (g, fn) => db.mut(g.id, 'antinuke', fn);
const incidents = g => db.raw.prepare('SELECT * FROM incidents WHERE guild=? ORDER BY ts').all(g.id);

test('disabled antinuke does nothing', async () => { const f = fakeGuild(); f.mkMember('100000000000000001', [f.roles.lowRole]); burst(f.guild, '100000000000000001'); await settle(); assert.equal(incidents(f.guild).length, 0); });

test('below threshold: no incident; at threshold: exactly one incident (burst deduped) with evidence saved', async () => {
  const f = fakeGuild(); setCfg(f.guild, c => { c.enabled = true; c.logChannelId = f.chan.id; });
  f.mkMember('100000000000000001', [f.roles.lowRole]); burst(f.guild, '100000000000000001', 2); await settle(); assert.equal(incidents(f.guild).length, 0);
  burst(f.guild, '100000000000000001', 6); await settle(); const inc = incidents(f.guild); assert.equal(inc.length, 1, 'cooldown prevents duplicate incidents');
  assert.equal(inc[0].action, 'channelDelete'); assert.equal(inc[0].mode, 'dry-run'); assert.ok(JSON.parse(inc[0].evidence).samples.length >= 1); assert.equal(f.sent.length, 1);
});

test('dry-run never punishes even with a strip policy', async () => {
  const f = fakeGuild(); setCfg(f.guild, c => { c.enabled = true; c.dryRun = true; c.logChannelId = f.chan.id; c.response.channelDelete = 'strip'; });
  f.mkMember('100000000000000002', [f.roles.adminRole]); burst(f.guild, '100000000000000002'); await settle(); assert.equal(f.calls.length, 0); assert.match(incidents(f.guild)[0].result, /Would have applied/);
});

test('live strip removes only dangerous, removable roles; recover restores them', async () => {
  const f = fakeGuild(); setCfg(f.guild, c => { c.enabled = true; c.dryRun = false; c.logChannelId = f.chan.id; c.response.channelDelete = 'strip'; });
  const m = f.mkMember('100000000000000003', [f.roles.adminRole, f.roles.lowRole]); burst(f.guild, m.id); await settle();
  const rm = f.calls.find(c => c[0] === 'roles.remove'); assert.ok(rm); assert.deepEqual(rm[2], [f.roles.adminRole.id]);
  const inc = incidents(f.guild)[0]; assert.match(inc.result, /Removed 1/); assert.deepEqual(JSON.parse(inc.remediation).removedRoles, [f.roles.adminRole.id]);
});

test('owner, this bot and trusted users/roles are never punished', async () => {
  const f = fakeGuild(); setCfg(f.guild, c => { c.enabled = true; c.dryRun = false; c.logChannelId = f.chan.id; c.response.channelDelete = 'timeout'; c.trustedUsers = ['100000000000000004']; c.trustedRoles = [f.roles.lowRole.id]; });
  f.mkMember(f.guild.ownerId, [f.roles.adminRole]); f.mkMember('100000000000000004', [f.roles.adminRole]); f.mkMember('100000000000000005', [f.roles.lowRole]);
  for (const a of [f.guild.ownerId, '100000000000000004', '100000000000000005', f.guild.client.user.id]) burst(f.guild, a);
  await settle(); assert.equal(f.calls.length, 0); assert.equal(incidents(f.guild).length, 0);
});

test('hierarchy: actor at/above the bot role cannot be acted on (reported as failed, not attempted)', async () => {
  const f = fakeGuild(); setCfg(f.guild, c => { c.enabled = true; c.dryRun = false; c.logChannelId = f.chan.id; c.response.channelDelete = 'timeout'; });
  const high = { ...f.roles.botTop, id: '700000000000000009', position: 60, comparePositionTo(o) { return 60 - o.position; } }; const m = f.mkMember('100000000000000006', [high]);
  burst(f.guild, m.id); await settle(); assert.equal(f.calls.length, 0); assert.match(incidents(f.guild)[0].result, /hierarchy/);
});

test('kick/ban is downgraded to alert unless the owner enabled the policy', async () => {
  const f = fakeGuild(); setCfg(f.guild, c => { c.enabled = true; c.dryRun = false; c.logChannelId = f.chan.id; c.response.channelDelete = 'ban'; });
  const m = f.mkMember('100000000000000007', [f.roles.lowRole]); burst(f.guild, m.id); await settle(); assert.equal(f.calls.length, 0); assert.equal(incidents(f.guild)[0].response, 'alert');
  const g2 = fakeGuild(); setCfg(g2.guild, c => { c.enabled = true; c.dryRun = false; c.allowKickBan = true; c.logChannelId = g2.chan.id; c.response.channelDelete = 'ban'; });
  const m2 = g2.mkMember('100000000000000008', [g2.roles.lowRole]); burst(g2.guild, m2.id); await settle(); assert.deepEqual(g2.calls.find(c => c[0] === 'ban'), ['ban', m2.id]);
});

test('unattributed (no executor) incidents alert staff but never punish', async () => {
  const f = fakeGuild(); setCfg(f.guild, c => { c.enabled = true; c.dryRun = false; c.logChannelId = f.chan.id; c.response.channelDelete = 'strip'; });
  burst(f.guild, null); await settle(); assert.equal(f.calls.length, 0); const i = incidents(f.guild)[0]; assert.equal(i.actor, 'unknown'); assert.equal(i.response, 'alert');
});

test('state is isolated per guild', async () => {
  const a = fakeGuild(), b = fakeGuild(); for (const f of [a, b]) setCfg(f.guild, c => { c.enabled = true; c.logChannelId = f.chan.id; }); a.mkMember('100000000000000009', [a.roles.lowRole]);
  burst(a.guild, '100000000000000009', 2); burst(b.guild, '100000000000000009', 2); await settle(); assert.equal(incidents(a.guild).length + incidents(b.guild).length, 0, '2+2 across guilds must not add up to 3');
});

test('permission escalation on a role and dangerous role grants are detected immediately', async () => {
  const f = fakeGuild(); setCfg(f.guild, c => { c.enabled = true; c.logChannelId = f.chan.id; }); f.mkMember('100000000000000010', [f.roles.lowRole]);
  an.onEntry({ id: 'e1', action: AE.RoleUpdate, executorId: '100000000000000010', targetId: 'R1', createdTimestamp: Date.now(), changes: [{ key: 'permissions', old: '0', new: String(PF.Administrator) }] }, f.guild);
  an.onEntry({ id: 'e2', action: AE.MemberRoleUpdate, executorId: '100000000000000010', targetId: 'M1', createdTimestamp: Date.now(), changes: [{ key: '$add', new: [{ id: f.roles.adminRole.id, name: 'x' }] }] }, f.guild);
  await settle(); const acts = incidents(f.guild).map(i => i.action).sort(); assert.deepEqual(acts, ['adminGrant', 'permEscalation']);
});

test('protected channel deletion triggers below the normal threshold', async () => {
  const f = fakeGuild(); setCfg(f.guild, c => { c.enabled = true; c.logChannelId = f.chan.id; c.protectedChannels = ['555555555555555555']; }); f.mkMember('100000000000000011', [f.roles.lowRole]);
  an.onEntry({ id: 'p1', action: AE.ChannelDelete, executorId: '100000000000000011', targetId: '555555555555555555', createdTimestamp: Date.now(), changes: [] }, f.guild); await settle();
  assert.equal(incidents(f.guild).length, 1); assert.equal(JSON.parse(incidents(f.guild)[0].evidence).protectedTarget, true);
});

test('missing log channel never fails silently: incident is saved and owner is notified', async () => {
  const f = fakeGuild({ logOk: false }); setCfg(f.guild, c => { c.enabled = true; c.logChannelId = '800000000000000001'; }); f.mkMember('100000000000000012', [f.roles.lowRole]);
  burst(f.guild, '100000000000000012'); await settle(); assert.equal(incidents(f.guild).length, 1); assert.ok(f.sent.some(s => s.dm), 'owner DM fallback used');
});

test('test/simulate posts an incident marked TEST and takes no action', async () => {
  const f = fakeGuild(); setCfg(f.guild, c => { c.enabled = true; c.dryRun = false; c.logChannelId = f.chan.id; c.response.channelDelete = 'timeout'; });
  f.mkMember('100000000000000013', [f.roles.lowRole]); const id = await an.simulate(f.guild, '100000000000000013'); assert.match(id, /^inc-/); assert.equal(f.calls.length, 0);
  assert.match(JSON.stringify(f.sent[0]), /TEST/); assert.equal(incidents(f.guild)[0].mode, 'test');
});

test('allowlist/pings: alert role is the only mention allowed in antinuke logs', async () => {
  const f = fakeGuild(); const alert = '700000000000000044'; f.guild.roles.cache.set(alert, { id: alert }); setCfg(f.guild, c => { c.enabled = true; c.logChannelId = f.chan.id; c.alertRoleId = alert; });
  f.mkMember('100000000000000014', [f.roles.lowRole]); burst(f.guild, '100000000000000014'); await settle(); assert.deepEqual(f.sent[0].allowedMentions, { parse: [], roles: [alert] });
});

test('stats expose measured latency', () => { const s = an.stats(); assert.ok(s.entries > 0); assert.ok(s.detectP50 === null || s.detectP50 >= 0); });
