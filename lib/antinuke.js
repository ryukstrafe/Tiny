'use strict';
// Discord-facing antinuke: event wiring, incident handling, remediation, lockdown, setup. Detection maths live in antinuke-core.js.
// Primary signal = the Gateway "guildAuditLogEntryCreate" event (real-time, already carries the executor), so no polling and no fixed sleeps.
const crypto = require('crypto');
const { AuditLogEvent: AE, PermissionFlagsBits: PF, ChannelType, Events } = require('discord.js');
const db = require('./db'); const core = require('./antinuke-core'); const theme = require('./theme');
const { logE, guildTheme } = require('./util');

const tracker = new core.Tracker();
const metrics = { entries: 0, incidents: 0, detectMs: [], actionMs: [], dropped: 0 };
const pushM = (arr, v) => { arr.push(v); if (arr.length > 100) arr.shift(); };
const pct = (arr, p) => { if (!arr.length) return null; const a = [...arr].sort((x, y) => x - y); return a[Math.min(a.length - 1, Math.floor(a.length * p))]; };

// bounded background queue: slow follow-up API work never blocks event handlers
class Queue {
  constructor(max = 200, conc = 2) { this.q = []; this.run = 0; this.max = max; this.conc = conc; }
  push(fn) { if (this.q.length >= this.max) { metrics.dropped++; return false; } this.q.push(fn); this.pump(); return true; }
  pump() { while (this.run < this.conc && this.q.length) { const fn = this.q.shift(); this.run++; Promise.resolve().then(fn).catch(e => console.error('[antinuke] task failed:', e)).finally(() => { this.run--; this.pump(); }); } }
}
const queue = new Queue();
const chains = new Map(); // per guild+actor serialisation: incidents for one actor run one after another (never concurrently, never dropped), so no double punishment and evidence is always kept
const serial = (key, fn) => { const prev = chains.get(key) || Promise.resolve(); const next = prev.catch(() => { }).then(fn); chains.set(key, next); next.finally(() => { if (chains.get(key) === next) chains.delete(key); }).catch(() => { }); return next; };
const cfgOf = g => db.get(g.id).antinuke;
const saveCfg = (g, fn) => db.mut(g.id, 'antinuke', fn);

// ───── entry -> action mapping ─────
const MAP = new Map([
  [AE.ChannelCreate, 'channelCreate'], [AE.ChannelDelete, 'channelDelete'], [AE.ChannelUpdate, 'channelUpdate'],
  [AE.ChannelOverwriteCreate, 'channelUpdate'], [AE.ChannelOverwriteUpdate, 'channelUpdate'], [AE.ChannelOverwriteDelete, 'channelUpdate'],
  [AE.RoleCreate, 'roleCreate'], [AE.RoleDelete, 'roleDelete'], [AE.RoleUpdate, 'roleUpdate'],
  [AE.MemberBanAdd, 'memberBan'], [AE.MemberKick, 'memberKick'], [AE.MemberPrune, 'memberKick'],
  [AE.WebhookCreate, 'webhook'], [AE.WebhookDelete, 'webhook'], [AE.WebhookUpdate, 'webhook'], [AE.BotAdd, 'botAdd'],
  [AE.EmojiCreate, 'emojiChange'], [AE.EmojiDelete, 'emojiChange'], [AE.EmojiUpdate, 'emojiChange'],
  [AE.StickerCreate, 'emojiChange'], [AE.StickerDelete, 'emojiChange'], [AE.StickerUpdate, 'emojiChange'], [AE.GuildUpdate, 'guildUpdate'],
]);
const toBits = v => { try { if (v == null) return 0n; if (typeof v === 'bigint') return v; if (typeof v === 'object' && 'bitfield' in v) return BigInt(v.bitfield); return BigInt(v); } catch { return 0n; } };

// returns the list of {action, extra} this audit entry represents (one entry can be both e.g. roleUpdate and permEscalation)
function classify(entry, guild) {
  const out = []; const base = MAP.get(entry.action); if (base) out.push({ action: base });
  try {
    if (entry.action === AE.RoleUpdate) {
      const ch = (entry.changes || []).find(c => c.key === 'permissions');
      if (ch) { const added = core.newDangerousPerms(toBits(ch.old), toBits(ch.new), PF); if (added.length) out.push({ action: 'permEscalation', extra: `Added: ${added.join(', ')}` }); }
    }
    if (entry.action === AE.MemberRoleUpdate) {
      const add = (entry.changes || []).find(c => c.key === '$add'); const ids = (add?.new || []).map(r => r.id);
      const bad = ids.map(id => guild.roles.cache.get(id)).filter(r => r && core.DANGEROUS_PERMS.some(n => r.permissions.has(PF[n])));
      if (bad.length) out.push({ action: 'adminGrant', extra: `Roles: ${bad.map(r => r.name).join(', ')}` });
    }
  } catch (e) { console.error('[antinuke] classify failed:', e.message); }
  return out;
}

function protectedHit(cfg, entry, action) {
  if (['channelDelete', 'channelUpdate'].includes(action)) return cfg.protectedChannels.includes(entry.targetId);
  if (['roleDelete', 'roleUpdate'].includes(action)) return cfg.protectedRoles.includes(entry.targetId);
  return false;
}

function onEntry(entry, guild) {
  try {
    const cfg = cfgOf(guild); if (!cfg.enabled) return;
    metrics.entries++;
    const actorId = entry.executorId || 'unknown';
    for (const { action, extra } of classify(entry, guild)) {
      const t = cfg.thresholds[action]; if (!t) continue;
      const now = entry.createdTimestamp || Date.now();
      let r = tracker.record(guild.id, actorId, action, now, t.seconds * 1000, `${entry.id}`);
      if (r.duplicate) continue;
      const prot = protectedHit(cfg, entry, action);
      if (r.count < t.count && !prot) continue;
      if (tracker.inCooldown(guild.id, actorId, action, now, cfg.cooldownSeconds * 1000)) continue;
      tracker.markTriggered(guild.id, actorId, action, now);
      const detectMs = Date.now() - (entry.createdTimestamp || Date.now()); pushM(metrics.detectMs, detectMs);
      const ev = { action, actorId, count: Math.max(r.count, prot ? t.count : r.count), windowSec: t.seconds, targetId: entry.targetId, entryId: entry.id, extra: extra || null, protectedTarget: prot, evidence: r.evidence, detectMs, startedAt: Date.now() };
      queue.push(() => handleTrigger(guild, ev));
    }
  } catch (e) { console.error('[antinuke] onEntry failed:', e); }
}

const newId = () => `inc-${Date.now().toString(36)}-${crypto.randomBytes(2).toString('hex')}`;
const mention = id => (id && id !== 'unknown') ? `<@${id}> (\`${id}\`)` : '`Unknown`';
const ts = ms => `<t:${Math.floor(ms / 1000)}:F>`;

async function handleTrigger(guild, ev, opts = {}) {
  return serial(`${guild.id}:${ev.actorId}`, () => processIncident(guild, ev, opts));
}
async function processIncident(guild, ev, opts) {
  const cfg = cfgOf(guild);
  {
    const me = guild.members.me; let member = null;
    if (ev.actorId !== 'unknown') member = guild.members.cache.get(ev.actorId) || await guild.members.fetch(ev.actorId).catch(() => null);
    const trust = core.trustVerdict(cfg, ev.action, ev.actorId, { ownerId: guild.ownerId, selfId: guild.client.user.id, memberRoleIds: member ? [...member.roles.cache.keys()] : [] });
    if (trust.trusted && !opts.test) return;
    const ambiguous = ev.actorId === 'unknown';
    let response = cfg.response[ev.action] || 'alert'; const notes = [];
    if (ambiguous && response !== 'log') { response = 'alert'; notes.push('Attribution unavailable: no punishment attempted, staff alerted instead.'); }
    if (core.SEVERE.has(response) && !cfg.allowKickBan) { response = 'alert'; notes.push('Kick/ban policy is not enabled by the owner: downgraded to alert.'); }
    const mode = opts.test ? 'test' : cfg.dryRun ? 'dry-run' : 'live';
    const id = newId();
    // 1) preserve evidence BEFORE any remediation
    db.raw.prepare('INSERT INTO incidents(id,guild,ts,action,actor,attribution,count,window_sec,mode,response,result,evidence,remediation) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)')
      .run(id, guild.id, Date.now(), ev.action, ev.actorId, ambiguous ? 'unknown' : 'attributed:audit-log-entry', ev.count, ev.windowSec, mode, response, 'pending', JSON.stringify({ target: ev.targetId, entry: ev.entryId, extra: ev.extra, protectedTarget: ev.protectedTarget, samples: ev.evidence }), '{}');
    metrics.incidents++;
    // 2) remediation (skipped in dry-run/test)
    let result = 'No action (log only)'; const rem = {};
    if (mode !== 'live') result = `Would have applied: **${response}** (${mode})`;
    else if (response === 'log') result = 'Logged only';
    else if (response === 'alert') result = 'Staff alerted';
    else if (!member) result = '⚠️ Skipped: actor is no longer in the server';
    else if (member.id === guild.ownerId) result = '⚠️ Skipped: server owner is never punished';
    else {
      const higher = me && member.roles.highest.comparePositionTo(me.roles.highest) >= 0;
      if (higher) result = '❌ Failed: actor\'s top role is equal to/above mine (hierarchy)';
      else try {
        if (response === 'strip') { const rm = member.roles.cache.filter(r => r.id !== guild.id && !r.managed && r.position < me.roles.highest.position && core.DANGEROUS_PERMS.some(n => r.permissions.has(PF[n]))); if (!rm.size) result = '⚠️ No removable dangerous roles'; else { await member.roles.remove([...rm.keys()], `Antinuke ${id}: ${ev.action}`); rem.removedRoles = [...rm.keys()]; result = `✅ Removed ${rm.size} dangerous role(s)`; } }
        else if (response === 'timeout') { if (!member.moderatable) result = '❌ Failed: member not moderatable'; else { await member.timeout(cfg.timeoutMinutes * 60000, `Antinuke ${id}: ${ev.action}`); rem.timedOut = true; result = `✅ Timed out for ${cfg.timeoutMinutes}m`; } }
        else if (response === 'kick') { if (!member.kickable) result = '❌ Failed: not kickable'; else { await member.kick(`Antinuke ${id}: ${ev.action}`); result = '✅ Kicked'; } }
        else if (response === 'ban') { if (!member.bannable) result = '❌ Failed: not bannable'; else { await guild.members.ban(member.id, { reason: `Antinuke ${id}: ${ev.action}` }); result = '✅ Banned'; } }
      } catch (e) { result = `❌ Failed: ${String(e.message).slice(0, 120)}`; }
    }
    const actionMs = Date.now() - ev.startedAt + (ev.detectMs || 0); pushM(metrics.actionMs, actionMs);
    db.raw.prepare('UPDATE incidents SET result=?, remediation=? WHERE id=?').run(result.replace(/\*/g, ''), JSON.stringify(rem), id);
    // 3) report
    const e = logE(0xED4245, `${theme.DEFAULT_EMOJIS.alert} Antinuke • ${opts.test ? 'TEST ' : ''}${core.LABELS[ev.action]}`).setDescription([
      `**Incident:** \`${id}\` • **Mode:** \`${mode}\``, `**Suspect:** ${mention(ev.actorId)}${member ? ` • roles: ${member.roles.cache.size - 1}` : ''}`,
      `**Attribution:** ${ambiguous ? '`Unknown / ambiguous` — not punished' : '`High` — Gateway audit-log entry'}${trust.trusted ? ` • *trusted (${trust.reason}), test only*` : ''}`,
      `**Trigger:** ${ev.count}/${cfg.thresholds[ev.action].count} in ${ev.windowSec}s${ev.protectedTarget ? ' • **protected target**' : ''}`,
      ev.targetId ? `**Target ID:** \`${ev.targetId}\`` : null, ev.extra ? `**Detail:** ${ev.extra}` : null,
      `**Response policy:** \`${response}\``, `**Result:** ${result}`, notes.length ? `**Notes:** ${notes.join(' ')}` : null,
      `**Detected:** ${ts(Date.now())} • event→detect ${ev.detectMs}ms • event→action ${actionMs}ms`,
      `**Evidence samples:** ${ev.evidence.map(x => `\`${x.id || '?'}\``).join(' ') || '—'}`].filter(Boolean).join('\n'));
    await sendAN(guild, e, { alert: response !== 'log' && !opts.test });
    return id;
  }
}

// ───── log channel delivery (never fails silently) ─────
const warned = new Map();
async function sendAN(guild, embed, { alert = false } = {}) {
  const cfg = cfgOf(guild), l = db.get(guild.id).logs;
  const chId = cfg.logChannelId || l.channels.antinuke || l.channel;
  const ch = chId && (guild.channels.cache.get(chId) || await guild.channels.fetch(chId).catch(() => null));
  const payload = theme.embedToV2(embed.setTimestamp(), guildTheme(guild));
  const roleOk = alert && cfg.alertRoleId && guild.roles.cache.has(cfg.alertRoleId);
  if (roleOk) payload.components.unshift(theme.text(`<@&${cfg.alertRoleId}>`));
  payload.allowedMentions = { parse: [], roles: roleOk ? [cfg.alertRoleId] : [] };
  if (ch) { try { await ch.send(payload); return true; } catch (e) { console.error(`[antinuke] ${guild.id} log send failed:`, e.message); } }
  await reportMissingLogChannel(guild, payload); return false;
}
async function reportMissingLogChannel(guild, original) {
  if (Date.now() - (warned.get(guild.id) || 0) < 10 * 60000) return; warned.set(guild.id, Date.now());
  const note = theme.message([theme.text('## 🚨 Antinuke log channel unavailable\nI could not post a security log: the configured channel was deleted, hidden or I lack permission.\nRun `/antinuke setup` to repair it. The incident is still saved (`/antinuke incidents`).')]);
  const sys = guild.systemChannel; if (sys?.permissionsFor(guild.members.me)?.has(PF.SendMessages)) { if (await sys.send(note).then(() => true).catch(() => false)) return; }
  const owner = await guild.fetchOwner().catch(() => null); await owner?.send(note).catch(() => { });
}

// ───── setup: dedicated private category + log channel ─────
async function setup(guild, byId, { categoryName = 'SECURITY・LOGS', channelName = 'antinuke-logs' } = {}) {
  const me = guild.members.me; if (!me.permissions.has(PF.ManageChannels)) throw new Error('I need the Manage Channels permission.');
  const cfg = cfgOf(guild); const out = { createdCategory: false, createdChannel: false };
  const allow = [PF.ViewChannel, PF.SendMessages, PF.EmbedLinks, PF.ReadMessageHistory];
  const ow = [{ id: guild.id, deny: [PF.ViewChannel] }, { id: me.id, allow }, { id: guild.ownerId, allow: [PF.ViewChannel, PF.ReadMessageHistory] }];
  if (cfg.alertRoleId && guild.roles.cache.has(cfg.alertRoleId)) ow.push({ id: cfg.alertRoleId, allow: [PF.ViewChannel, PF.ReadMessageHistory] });
  let cat = (cfg.categoryId && guild.channels.cache.get(cfg.categoryId)) || guild.channels.cache.find(c => c.type === ChannelType.GuildCategory && c.name === categoryName);
  if (!cat) { cat = await guild.channels.create({ name: categoryName, type: ChannelType.GuildCategory, permissionOverwrites: ow, reason: 'Antinuke setup' }); out.createdCategory = true; }
  let ch = (cfg.logChannelId && guild.channels.cache.get(cfg.logChannelId)) || guild.channels.cache.find(c => c.type === ChannelType.GuildText && c.name === channelName && c.parentId === cat.id);
  if (!ch) { ch = await guild.channels.create({ name: channelName, type: ChannelType.GuildText, parent: cat.id, permissionOverwrites: ow, reason: 'Antinuke setup' }); out.createdChannel = true; }
  saveCfg(guild, c => { c.categoryId = cat.id; c.logChannelId = ch.id; });
  db.audit(guild.id, byId, 'antinuke', `setup: category ${cat.id}${out.createdCategory ? ' (created)' : ''}, channel ${ch.id}${out.createdChannel ? ' (created)' : ''}`);
  return { ...out, category: cat, channel: ch };
}

// ───── lockdown with safeguards: only touches channels it changes, records them, can always be undone ─────
async function lockdown(guild, on, byId, ctxLog = true) {
  const me = guild.members.me; if (!me.permissions.has(PF.ManageChannels)) throw new Error('I need Manage Channels.');
  const cfg = cfgOf(guild); const ev = guild.roles.everyone;
  if (on) {
    if (cfg.lockdown.active) throw new Error('Lockdown is already active.');
    const targets = guild.channels.cache.filter(c => [ChannelType.GuildText, ChannelType.GuildAnnouncement].includes(c.type) && c.id !== cfg.logChannelId && c.manageable
      && !c.permissionOverwrites.cache.get(ev.id)?.deny.has(PF.SendMessages)).first(250);
    saveCfg(guild, c => { c.lockdown = { active: true, since: Date.now(), by: byId, channels: [] }; });
    let done = 0, failed = 0; const changed = [];
    for (const ch of targets) { try { await ch.permissionOverwrites.edit(ev, { SendMessages: false }, { reason: `Antinuke lockdown by ${byId}` }); changed.push(ch.id); done++; } catch { failed++; } }
    saveCfg(guild, c => { c.lockdown.channels = changed; });
    db.audit(guild.id, byId, 'antinuke', `lockdown ON (${done} channels, ${failed} failed)`);
    if (ctxLog) await sendAN(guild, logE(0xED4245, '🔒 Lockdown enabled').setDescription(`**By:** ${mention(byId)}\n**Channels locked:** ${done}${failed ? ` • failed: ${failed}` : ''}\nOnly channels I changed will be restored by \`/antinuke lockdown state:off\`.`));
    return { done, failed };
  }
  if (!cfg.lockdown.active) throw new Error('Lockdown is not active.');
  let done = 0, failed = 0;
  for (const id of cfg.lockdown.channels) { const ch = guild.channels.cache.get(id); if (!ch) continue; try { await ch.permissionOverwrites.edit(ev, { SendMessages: null }, { reason: `Antinuke lockdown lifted by ${byId}` }); done++; } catch { failed++; } }
  saveCfg(guild, c => { c.lockdown = { active: false, since: null, by: null, channels: [] }; });
  db.audit(guild.id, byId, 'antinuke', `lockdown OFF (${done} restored, ${failed} failed)`);
  if (ctxLog) await sendAN(guild, logE(0x57F287, '🔓 Lockdown disabled').setDescription(`**By:** ${mention(byId)}\n**Channels restored:** ${done}${failed ? ` • failed: ${failed}` : ''}`));
  return { done, failed };
}

// undo a stored remediation (owner-only at the command layer)
async function recover(guild, incidentId, byId) {
  const row = db.raw.prepare('SELECT * FROM incidents WHERE id=? AND guild=?').get(incidentId, guild.id); if (!row) throw new Error('Incident not found.');
  const rem = JSON.parse(row.remediation || '{}'); const member = await guild.members.fetch(row.actor).catch(() => null); const lines = [];
  if (!member) return ['Actor is no longer in the server — nothing to restore.'];
  if (rem.removedRoles?.length) { const ok = rem.removedRoles.filter(id => { const r = guild.roles.cache.get(id); return r && r.position < guild.members.me.roles.highest.position; }); if (ok.length) { await member.roles.add(ok, `Antinuke recover ${incidentId}`); lines.push(`Restored ${ok.length} role(s).`); } }
  if (rem.timedOut) { await member.timeout(null, `Antinuke recover ${incidentId}`).catch(() => { }); lines.push('Timeout removed.'); }
  if (!lines.length) lines.push('This incident had no reversible action. Deleted channels/roles cannot be restored by bots; see the setup guide.');
  db.audit(guild.id, byId, 'antinuke', `recover ${incidentId}: ${lines.join(' ')}`); return lines;
}

async function simulate(guild, byId) {
  const ev = { action: 'channelDelete', actorId: byId, count: 3, windowSec: 10, targetId: null, entryId: 'test', extra: 'Simulated incident (no action is taken)', protectedTarget: false, evidence: [{ id: 'test-1' }, { id: 'test-2' }, { id: 'test-3' }], detectMs: 0, startedAt: Date.now() };
  return handleTrigger(guild, ev, { test: true });
}

function init(client) { client.on(Events.GuildAuditLogEntryCreate || 'guildAuditLogEntryCreate', (entry, guild) => onEntry(entry, guild)); client.on('guildDelete', g => tracker.clearGuild(g.id)); }
const stats = () => ({ entries: metrics.entries, incidents: metrics.incidents, dropped: metrics.dropped, detectP50: pct(metrics.detectMs, 0.5), detectP95: pct(metrics.detectMs, 0.95), actionP50: pct(metrics.actionMs, 0.5), actionP95: pct(metrics.actionMs, 0.95) });
module.exports = { init, setup, lockdown, recover, simulate, sendAN, stats, handleTrigger, classify, onEntry, tracker };
