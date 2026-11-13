const { test } = require('node:test'); const assert = require('node:assert/strict');
const core = require('../lib/antinuke-core'); const { PermissionFlagsBits: PF } = require('discord.js');
const cfg = (o = {}) => ({ ...core.DEFAULT_CONFIG(), ...o });

test('tracker: triggers at threshold inside window, not outside', () => {
  const t = new core.Tracker(); const w = 10000; let r;
  r = t.record('g', 'a', 'channelDelete', 1000, w, 'e1'); assert.equal(r.count, 1);
  r = t.record('g', 'a', 'channelDelete', 2000, w, 'e2'); assert.equal(r.count, 2);
  r = t.record('g', 'a', 'channelDelete', 3000, w, 'e3'); assert.equal(r.count, 3);
  const t2 = new core.Tracker(); t2.record('g', 'a', 'x', 0, w, '1'); t2.record('g', 'a', 'x', 5000, w, '2');
  assert.equal(t2.record('g', 'a', 'x', 20000, w, '3').count, 1, 'old events fall out of the window');
});
test('tracker: duplicate audit entries are not double counted', () => {
  const t = new core.Tracker(); t.record('g', 'a', 'x', 1000, 10000, 'e1'); const r = t.record('g', 'a', 'x', 1000, 10000, 'e1');
  assert.equal(r.duplicate, true); assert.equal(r.count, 1);
});
test('tracker: per-guild and per-actor isolation', () => {
  const t = new core.Tracker(); t.record('g1', 'a', 'x', 1000, 10000, '1'); t.record('g1', 'a', 'x', 1100, 10000, '2');
  assert.equal(t.record('g2', 'a', 'x', 1200, 10000, '3').count, 1); assert.equal(t.record('g1', 'b', 'x', 1200, 10000, '4').count, 1);
});
test('tracker: cooldown makes a burst one incident; memory stays bounded', () => {
  const t = new core.Tracker({ maxKeys: 50 }); t.markTriggered('g', 'a', 'x', 1000);
  assert.equal(t.inCooldown('g', 'a', 'x', 2000, 60000), true); assert.equal(t.inCooldown('g', 'a', 'x', 62000, 60000), false);
  for (let i = 0; i < 500; i++) t.record('g', 'u' + i, 'x', i, 1000, 'e' + i); assert.ok(t.m.size <= 50);
});
test('trust: owner, self, users, bots, roles, per-action exemptions; lookalikes never trusted', () => {
  const c = cfg({ trustedUsers: ['111111111111111111'], trustedRoles: ['222222222222222222'], trustedBots: ['333333333333333333'], exemptions: { memberBan: ['444444444444444444'] } });
  const ctx = { ownerId: '999999999999999999', selfId: '888888888888888888', memberRoleIds: [] };
  assert.equal(core.trustVerdict(c, 'memberBan', ctx.ownerId, ctx).trusted, true);
  assert.equal(core.trustVerdict(c, 'memberBan', ctx.selfId, ctx).trusted, true);
  assert.equal(core.trustVerdict(c, 'memberBan', '111111111111111111', ctx).reason, 'trusted user');
  assert.equal(core.trustVerdict(c, 'memberBan', '333333333333333333', ctx).reason, 'trusted bot');
  assert.equal(core.trustVerdict(c, 'memberBan', '555555555555555555', { ...ctx, memberRoleIds: ['222222222222222222'] }).reason, 'trusted role');
  assert.equal(core.trustVerdict(c, 'memberBan', '444444444444444444', ctx).trusted, true);
  assert.equal(core.trustVerdict(c, 'channelDelete', '444444444444444444', ctx).trusted, false, 'exemption is per action');
  assert.equal(core.trustVerdict(c, 'memberBan', '666666666666666666', ctx).trusted, false);
  assert.equal(core.trustVerdict(c, 'memberBan', null, ctx).trusted, false);
});
test('attribution: single actor, ambiguous actors, stale, none', () => {
  const now = 100000; const e = (id, ex, tg, ts) => ({ id, executorId: ex, targetId: tg, createdTimestamp: ts });
  assert.deepEqual(core.attribute([e('1', 'a', 't', now - 1000)], 't', now).status, 'attributed');
  assert.equal(core.attribute([e('1', 'a', 't', now - 1000), e('2', 'b', 't', now - 500)], 't', now).status, 'ambiguous');
  assert.equal(core.attribute([e('1', 'a', 't', now - 60000)], 't', now).status, 'unknown');
  assert.equal(core.attribute([], 't', now).status, 'unknown');
  assert.equal(core.attribute([e('1', 'a', 'other', now - 100)], 't', now).status, 'unknown');
});
test('message-delete attribution: fresh entry attributed, stale/self-delete unknown, merged-count growth detected', () => {
  const seen = new Map(); const now = 1_000_000; const msg = { channelId: 'c', authorId: 'u' };
  const ent = (cnt, age) => [{ id: 'x1', executorId: 'mod', targetId: 'u', channelId: 'c', count: cnt, createdTimestamp: now - age }];
  assert.equal(core.attributeMessageDelete(ent(1, 1000), msg, now, seen).status, 'attributed');
  assert.equal(core.attributeMessageDelete(ent(1, 1000), msg, now + 1000, seen).status, 'unknown', 'same entry, same count = not a new deletion');
  assert.equal(core.attributeMessageDelete(ent(2, 1000), msg, now + 2000, seen).status, 'attributed', 'count grew = new deletion by same mod');
  assert.equal(core.attributeMessageDelete([], msg, now, new Map()).status, 'unknown');
  assert.equal(core.attributeMessageDelete(ent(1, 120000), msg, now, new Map()).status, 'unknown', 'old entry never blamed');
  const two = [...ent(1, 500), { id: 'x2', executorId: 'mod2', targetId: 'u', channelId: 'c', count: 1, createdTimestamp: now - 400 }];
  assert.equal(core.attributeMessageDelete(two, msg, now, new Map()).status, 'ambiguous');
});
test('dangerous permission diff', () => {
  assert.deepEqual(core.newDangerousPerms(0n, PF.Administrator | PF.ViewChannel, PF), ['Administrator']);
  assert.deepEqual(core.newDangerousPerms(PF.Administrator, PF.Administrator, PF), []);
  assert.deepEqual(core.newDangerousPerms(PF.BanMembers, PF.BanMembers | PF.ManageRoles, PF), ['ManageRoles']);
});
test('config validation', () => {
  assert.deepEqual(core.validateConfig(cfg()), []);
  assert.ok(core.validateConfig(cfg({ trustedUsers: ['abc'] })).length);
  const c = cfg(); c.response.memberBan = 'ban'; assert.ok(core.validateConfig(c).some(e => /allowKickBan/.test(e)));
  const d = cfg(); d.thresholds.channelDelete = { count: 0, seconds: 10 }; assert.ok(core.validateConfig(d).length);
});
