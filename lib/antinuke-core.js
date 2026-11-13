'use strict';
// Pure antinuke logic (no discord.js, no I/O) so it can be unit tested. The Discord-facing part lives in lib/antinuke.js.
const ACTIONS = ['channelCreate', 'channelDelete', 'channelUpdate', 'roleCreate', 'roleDelete', 'roleUpdate', 'memberBan', 'memberKick',
  'webhook', 'botAdd', 'emojiChange', 'permEscalation', 'adminGrant', 'guildUpdate'];
const LABELS = { channelCreate: 'Channel creation', channelDelete: 'Channel deletion', channelUpdate: 'Channel / overwrite updates', roleCreate: 'Role creation',
  roleDelete: 'Role deletion', roleUpdate: 'Role updates', memberBan: 'Member bans', memberKick: 'Member kicks / prunes', webhook: 'Webhook changes',
  botAdd: 'Bot added', emojiChange: 'Emoji / sticker changes', permEscalation: 'Dangerous permission added to a role', adminGrant: 'Dangerous role given to a member', guildUpdate: 'Server settings changed' };
const RESPONSES = ['log', 'alert', 'strip', 'timeout', 'kick', 'ban'];
const SEVERE = new Set(['kick', 'ban']); // only used when the owner enabled allowKickBan
const DEFAULT_THRESHOLDS = {
  channelCreate: { count: 5, seconds: 10 }, channelDelete: { count: 3, seconds: 10 }, channelUpdate: { count: 6, seconds: 10 },
  roleCreate: { count: 5, seconds: 10 }, roleDelete: { count: 3, seconds: 10 }, roleUpdate: { count: 5, seconds: 10 },
  memberBan: { count: 3, seconds: 10 }, memberKick: { count: 3, seconds: 10 }, webhook: { count: 3, seconds: 10 },
  botAdd: { count: 1, seconds: 60 }, emojiChange: { count: 6, seconds: 10 }, permEscalation: { count: 1, seconds: 60 },
  adminGrant: { count: 1, seconds: 60 }, guildUpdate: { count: 3, seconds: 60 },
};
// conservative defaults: disabled, dry-run, alert only. Nothing punishes until the owner turns it on.
const DEFAULT_CONFIG = () => ({
  enabled: false, dryRun: true, allowKickBan: false, logChannelId: null, categoryId: null, alertRoleId: null, timeoutMinutes: 60, cooldownSeconds: 60,
  thresholds: JSON.parse(JSON.stringify(DEFAULT_THRESHOLDS)),
  response: Object.fromEntries(ACTIONS.map(a => [a, 'alert'])),
  trustedUsers: [], trustedRoles: [], trustedBots: [], protectedRoles: [], protectedChannels: [], exemptions: {},
  lockdown: { active: false, since: null, by: null, channels: [] },
});
// permission bit names treated as dangerous (discord.js PermissionFlagsBits names)
const DANGEROUS_PERMS = ['Administrator', 'ManageGuild', 'ManageRoles', 'ManageChannels', 'ManageWebhooks', 'BanMembers', 'KickMembers', 'ManageGuildExpressions', 'ViewAuditLog', 'ModerateMembers', 'MentionEveryone'];

// sliding-window counter, bounded memory. record() returns the current count inside the window.
class Tracker {
  constructor({ maxKeys = 5000, maxPerKey = 200 } = {}) { this.m = new Map(); this.maxKeys = maxKeys; this.maxPerKey = maxPerKey; this.cool = new Map(); }
  record(guildId, actorId, action, ts, windowMs, targetId = null) {
    const k = `${guildId}:${actorId}:${action}`; let a = this.m.get(k);
    if (!a) { if (this.m.size >= this.maxKeys) this.m.delete(this.m.keys().next().value); a = []; this.m.set(k, a); }
    // dedupe: the same audit entry can be delivered twice (gateway + fetch); ignore identical target+timestamp
    if (targetId && a.some(x => x.t === ts && x.id === targetId)) return { count: this.countIn(a, ts, windowMs), duplicate: true, evidence: a.slice(-10) };
    a.push({ t: ts, id: targetId }); if (a.length > this.maxPerKey) a.splice(0, a.length - this.maxPerKey);
    const keep = a.filter(x => ts - x.t <= windowMs); a.length = 0; a.push(...keep);
    return { count: a.length, duplicate: false, evidence: a.slice(-10) };
  }
  countIn(a, now, windowMs) { return a.filter(x => now - x.t <= windowMs).length; }
  // per guild+actor+action cooldown so one burst creates exactly one incident
  inCooldown(guildId, actorId, action, now, cooldownMs) { const k = `${guildId}:${actorId}:${action}`, last = this.cool.get(k); return last != null && now - last < cooldownMs; }
  markTriggered(guildId, actorId, action, now) { if (this.cool.size > 5000) this.cool.delete(this.cool.keys().next().value); this.cool.set(`${guildId}:${actorId}:${action}`, now); const k = `${guildId}:${actorId}:${action}`; this.m.delete(k); }
  clearGuild(guildId) { for (const k of [...this.m.keys()]) if (k.startsWith(guildId + ':')) this.m.delete(k); for (const k of [...this.cool.keys()]) if (k.startsWith(guildId + ':')) this.cool.delete(k); }
}

// is this actor exempt? Uses real IDs + role membership only (never names). ctx: {ownerId, selfId, memberRoleIds:[]}
function trustVerdict(cfg, action, actorId, ctx) {
  if (!actorId) return { trusted: false, reason: null };
  if (actorId === ctx.ownerId) return { trusted: true, reason: 'server owner' };
  if (actorId === ctx.selfId) return { trusted: true, reason: 'this bot' };
  if (cfg.trustedUsers.includes(actorId)) return { trusted: true, reason: 'trusted user' };
  if (cfg.trustedBots.includes(actorId)) return { trusted: true, reason: 'trusted bot' };
  const roles = ctx.memberRoleIds || [];
  if (roles.some(r => cfg.trustedRoles.includes(r))) return { trusted: true, reason: 'trusted role' };
  const ex = cfg.exemptions?.[action];
  if (Array.isArray(ex) && (ex.includes(actorId) || roles.some(r => ex.includes(r)))) return { trusted: true, reason: `exempt from ${action}` };
  return { trusted: false, reason: null };
}

// audit-log attribution: from candidate entries decide who did it. Never guesses when ambiguous.
// entries: [{id, executorId, targetId, createdTimestamp}]
function attribute(entries, targetId, now, maxAgeMs = 15000) {
  const c = (entries || []).filter(e => (targetId == null || e.targetId === targetId) && now - e.createdTimestamp <= maxAgeMs && e.createdTimestamp - now < 5000);
  if (!c.length) return { status: 'unknown', actorId: null, confidence: 'none' };
  const actors = [...new Set(c.map(e => e.executorId).filter(Boolean))];
  if (actors.length === 1) return { status: 'attributed', actorId: actors[0], confidence: c.length === 1 ? 'high' : 'medium', entryId: c[0].id };
  return { status: 'ambiguous', actorId: null, confidence: 'low', candidates: actors };
}

// message-delete attribution. Discord only writes MESSAGE_DELETE audit entries when someone other than the author (or a bot) deletes,
// and merges repeats in the same channel into one entry whose extra.count grows. seen: Map key->lastCount
function attributeMessageDelete(entries, msg, now, seen) {
  const key = e => `${e.executorId}:${msg.channelId}:${msg.authorId}:${e.id}`;
  const c = (entries || []).filter(e => e.targetId === msg.authorId && e.channelId === msg.channelId && now - e.createdTimestamp <= 5 * 60000);
  const fresh = c.filter(e => { const last = seen.get(key(e)); return last == null ? now - e.createdTimestamp <= 6000 : (e.count || 1) > last; });
  for (const e of c) seen.set(key(e), e.count || 1);
  if (seen.size > 2000) seen.delete(seen.keys().next().value);
  const actors = [...new Set(fresh.map(e => e.executorId))];
  if (actors.length === 1) return { status: 'attributed', actorId: actors[0] };
  if (actors.length > 1) return { status: 'ambiguous', actorId: null };
  return { status: 'unknown', actorId: null };
}

// compare permission BigInt bitfields; returns names of dangerous bits newly present
function newDangerousPerms(oldBits, newBits, flags) {
  const out = []; for (const n of DANGEROUS_PERMS) { const b = flags[n]; if (b === undefined) continue; if ((newBits & b) === b && (oldBits & b) !== b) out.push(n); } return out;
}

function validateConfig(c) {
  const errs = [];
  const idList = (k) => { if (!Array.isArray(c[k]) || c[k].some(x => !/^\d{15,25}$/.test(String(x)))) errs.push(`${k} must be a list of Discord IDs`); };
  for (const k of ['trustedUsers', 'trustedRoles', 'trustedBots', 'protectedRoles', 'protectedChannels']) idList(k);
  for (const a of ACTIONS) { const t = c.thresholds?.[a]; if (!t || !Number.isInteger(t.count) || t.count < 1 || t.count > 100 || !Number.isInteger(t.seconds) || t.seconds < 1 || t.seconds > 3600) errs.push(`threshold ${a} invalid`); if (!RESPONSES.includes(c.response?.[a])) errs.push(`response ${a} invalid`); }
  if (!Number.isInteger(c.timeoutMinutes) || c.timeoutMinutes < 1 || c.timeoutMinutes > 40320) errs.push('timeoutMinutes invalid');
  if (!c.allowKickBan) for (const a of ACTIONS) if (SEVERE.has(c.response?.[a])) errs.push(`response ${a} is ${c.response[a]} but allowKickBan is off`);
  return errs;
}

module.exports = { ACTIONS, LABELS, RESPONSES, SEVERE, DEFAULT_THRESHOLDS, DEFAULT_CONFIG, DANGEROUS_PERMS, Tracker, trustVerdict, attribute, attributeMessageDelete, newDangerousPerms, validateConfig };
