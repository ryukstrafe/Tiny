'use strict';
// commands/upgrade.js — one drop-in file. Put it in your commands/ folder and restart. No other file is changed.
// Everything is bar-less (Components V2) and uses NO unicode emojis.
//   /punishment  /punishments  /serverinfo (+ /si, *si, ?si)  /role  /rolepanel  /reactionrole  /verify  /giveaway
//   /rank  /leaderboard  /levels  /nick  /unwarn  /softban  /lockdown  /snipe  /say  /afk  /remind  /suggest
// Shortcuts with the "?" prefix (work in every server): ?si ?ui ?av ?rank ?lb ?help
// Loads after misc.js (alphabetical), so its /serverinfo replaces the old one.
const { SlashCommandBuilder: S, PermissionFlagsBits: P, ChannelType: CT, Client, AttachmentBuilder } = require('discord.js');
const fs = require('fs'), path = require('path'), crypto = require('crypto');
const db = require('../lib/db'); const T = require('../lib/theme');
const { parseColor } = require('../lib/util'); const { prefixCtx, tokenize } = require('../lib/ctx');

// ---------- own storage (additive; nothing existing is touched) ----------
db.raw.exec(`
CREATE TABLE IF NOT EXISTS up_settings(guild TEXT PRIMARY KEY, data TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS punishments(id INTEGER PRIMARY KEY AUTOINCREMENT, guild TEXT, user TEXT, type TEXT, reason TEXT, reporter TEXT, duration TEXT, at INTEGER);
CREATE TABLE IF NOT EXISTS rr(guild TEXT, channel TEXT, message TEXT, emoji TEXT, role TEXT, PRIMARY KEY(guild, message, emoji));
CREATE TABLE IF NOT EXISTS giveaways(id INTEGER PRIMARY KEY AUTOINCREMENT, guild TEXT, channel TEXT, message TEXT, prize TEXT, winners INTEGER, ends INTEGER, host TEXT, status TEXT DEFAULT 'open');
CREATE TABLE IF NOT EXISTS giveaway_entries(gid INTEGER, user TEXT, PRIMARY KEY(gid, user));
CREATE TABLE IF NOT EXISTS levels(guild TEXT, user TEXT, xp INTEGER DEFAULT 0, PRIMARY KEY(guild, user));
CREATE TABLE IF NOT EXISTS afk(guild TEXT, user TEXT, reason TEXT, at INTEGER, PRIMARY KEY(guild, user));
CREATE TABLE IF NOT EXISTS reminders(id INTEGER PRIMARY KEY AUTOINCREMENT, user TEXT, channel TEXT, text TEXT, at INTEGER);
CREATE TABLE IF NOT EXISTS suggestions(message TEXT PRIMARY KEY, guild TEXT, author TEXT, text TEXT);
CREATE TABLE IF NOT EXISTS suggestion_votes(message TEXT, user TEXT, vote INTEGER, PRIMARY KEY(message, user));`);
const getS = g => { const r = db.raw.prepare('SELECT data FROM up_settings WHERE guild=?').get(g); try { return r ? JSON.parse(r.data) : {}; } catch { return {}; } };
const setS = (g, p) => { const s = { ...getS(g), ...p }; db.raw.prepare('INSERT INTO up_settings(guild,data) VALUES(?,?) ON CONFLICT(guild) DO UPDATE SET data=excluded.data').run(g, JSON.stringify(s)); return s; };

// ---------- UI helpers (bar-less cards; accent only when you ask for a colour) ----------
const RED = 0xED4245, clip = T.clip;
const mk = (parts, { accent = null, eph = false, mentions = null } = {}) => ({
  components: [T.container(parts.filter(p => p.type !== 1), accent), ...parts.filter(p => p.type === 1)],
  flags: T.V2 | (eph ? T.EPH : 0), allowedMentions: mentions || { parse: [] } });
const card = (title, lines, o = {}) => {
  const parts = [T.text(clip(`## ${title}\n${[].concat(lines).join('\n')}`, 3900))];
  if (o.foot) parts.push(T.sep(true, 1), T.text(`-# ${o.foot}`));
  if (o.rows) parts.push(...o.rows);
  return mk(parts, o);
};
const fail = t => card('Error', t, { eph: true });
const done = (t, o = {}) => card('Done', t, { eph: true, ...o });
const rel = ms => `<t:${Math.floor(ms / 1000)}:R>`, abs = ms => `<t:${Math.floor(ms / 1000)}:D>`;
const btn = (id, label, style = 2, disabled = false) => T.button({ id, label, style, disabled });
const DUR = { s: 1e3, m: 6e4, h: 36e5, d: 864e5, w: 6048e5 };
const parseDur = s => { const m = /^(\d+)\s*([smhdw])$/i.exec(String(s || '').trim()); return m ? Number(m[1]) * DUR[m[2].toLowerCase()] : null; };
const ids = s => String(s || '').match(/\d{15,20}/g) || [];
const shuffle = a => { a = [...a]; for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; };
const sendable = c => c && c.isTextBased?.() && !c.isDMBased?.();

// ---------- /punishment ----------
const TYPE_LABEL = { warn: 'Warning', timeout: 'Timeout', mute: 'Mute', kick: 'Kick', ban: 'Ban', other: 'Other' };
async function applyPunish(ctx, user, type, reason, ms) {
  const g = ctx.guild, need = { timeout: P.ModerateMembers, kick: P.KickMembers, ban: P.BanMembers }[type];
  if (need && !ctx.member.permissions.has(need)) return 'Not applied: you do not have the permission for this action.';
  const why = `${reason} (by ${ctx.user.username})`.slice(0, 500);
  try {
    if (type === 'warn') { db.raw.prepare('INSERT INTO warns(guild,user,mod,reason,at) VALUES(?,?,?,?,?)').run(g.id, user.id, ctx.user.id, reason, Date.now()); return 'Applied: warning saved.'; }
    if (type === 'ban') { await g.members.ban(user.id, { reason: why }); return 'Applied: user banned.'; }
    if (type === 'kick' || type === 'timeout') {
      const m = await g.members.fetch(user.id).catch(() => null); if (!m) return 'Not applied: that user is not in the server.';
      if (g.ownerId !== ctx.user.id && m.roles.highest.position >= ctx.member.roles.highest.position) return 'Not applied: that user is above you.';
      if (type === 'kick') { if (!m.kickable) return 'Not applied: I cannot kick that user.'; await m.kick(why); return 'Applied: user kicked.'; }
      if (!m.moderatable) return 'Not applied: I cannot timeout that user.';
      await m.timeout(Math.min(ms || 6e5, 28 * DUR.d), why); return 'Applied: user timed out.';
    }
  } catch (e) { return `Not applied: ${e.message}`; }
  return 'Recorded only (no automatic action for this type).';
}
// ---------- Proof / Evidence (files are stored privately on the server's disk, never in a public folder) ----------
for (const c of ['channel TEXT', 'message TEXT', 'color INTEGER', 'issuer TEXT']) { try { db.raw.exec(`ALTER TABLE punishments ADD COLUMN ${c}`); } catch { } }
db.raw.exec('CREATE TABLE IF NOT EXISTS evidence(id INTEGER PRIMARY KEY AUTOINCREMENT, case_id INTEGER, kind TEXT, name TEXT, file TEXT, url TEXT, size INTEGER, added_by TEXT, at INTEGER)');
const EVID = path.join(path.dirname(path.resolve(process.env.DB_PATH || 'data.db')), 'evidence');
const OKMIME = { 'image/png': '.png', 'image/jpeg': '.jpg', 'image/gif': '.gif', 'image/webp': '.webp', 'video/mp4': '.mp4', 'video/webm': '.webm', 'video/quicktime': '.mov' };
const MAXF = 24 * 1024 * 1024, evDir = c => path.join(EVID, String(c.guild), String(c.id));
const getCase = (g, id) => db.raw.prepare('SELECT * FROM punishments WHERE id=? AND guild=?').get(id, g);
async function addFile(c, att, uid) {
  const mime = (att.contentType || '').split(';')[0].toLowerCase();
  if (!OKMIME[mime]) throw new Error(`${att.name}: only images (png, jpg, gif, webp) and videos (mp4, webm, mov) are allowed.`);
  if (att.size > MAXF) throw new Error(`${att.name}: too large (max 24 MB).`);
  const res = await fetch(att.url); if (!res.ok) throw new Error(`${att.name}: download failed.`);
  const buf = Buffer.from(await res.arrayBuffer()), file = crypto.randomBytes(12).toString('hex') + OKMIME[mime];
  fs.mkdirSync(evDir(c), { recursive: true, mode: 0o700 }); fs.writeFileSync(path.join(evDir(c), file), buf, { mode: 0o600 });
  db.raw.prepare('INSERT INTO evidence(case_id,kind,name,file,size,added_by,at) VALUES(?,?,?,?,?,?,?)').run(c.id, 'file', String(att.name).replace(/[^\w.\- ]/g, '_').slice(0, 60), file, buf.length, uid, Date.now());
}
function addLink(c, raw, uid) {
  let u; try { u = new URL(String(raw).trim().replace(/^<|>$/g, '')); } catch { throw new Error(`Not a valid link: ${String(raw).slice(0, 60)}`); }
  if (!/^https?:$/.test(u.protocol)) throw new Error('Links must start with http:// or https://');
  db.raw.prepare('INSERT INTO evidence(case_id,kind,name,url,added_by,at) VALUES(?,?,?,?,?,?)').run(c.id, 'link', u.hostname.slice(0, 60), u.href, uid, Date.now());
}
function dropEvidence(c, where, ...a) {
  for (const e of db.raw.prepare(`SELECT * FROM evidence WHERE case_id=? AND ${where}`).all(c.id, ...a)) { if (e.file) fs.rmSync(path.join(evDir(c), e.file), { force: true }); db.raw.prepare('DELETE FROM evidence WHERE id=?').run(e.id); }
}
async function collect(c, o, uid) {
  const errs = [];
  for (const k of ['proof', 'proof2', 'proof3']) { const a = o.getAttachment?.(k); if (a) try { await addFile(c, a, uid); } catch (e) { errs.push(e.message); } }
  for (const l of (o.getString('link') || '').split(/[\s,]+/).filter(Boolean).slice(0, 5)) try { addLink(c, l, uid); } catch (e) { errs.push(e.message); }
  return errs;
}
async function caseCard(c, client) {
  const ev = db.raw.prepare('SELECT * FROM evidence WHERE case_id=? ORDER BY id').all(c.id), files = [], gal = [], lines = []; let total = 0, n = 0;
  for (const e of ev) {
    if (e.kind === 'link') { lines.push(`**E${e.id}** [Link: ${e.name}](${e.url.replace(/\)/g, '%29')})`); continue; }
    const p = path.join(evDir(c), e.file || ''), vid = /\.(mp4|webm|mov)$/.test(e.file || '');
    if (!fs.existsSync(p)) { lines.push(`**E${e.id}** ${e.name} (file missing)`); continue; }
    if (gal.length >= 10 || total + e.size > MAXF) { lines.push(`**E${e.id}** ${e.name} (stored, too big to show here)`); continue; }
    const nm = `e${e.id}${path.extname(e.file)}`; total += e.size; files.push(new AttachmentBuilder(fs.readFileSync(p), { name: nm })); gal.push({ media: { url: `attachment://${nm}` }, description: e.name });
    lines.push(`**E${e.id}** ${vid ? 'Video' : 'Image'}: ${e.name}`);
  }
  const user = await client?.users?.fetch(c.user).catch(() => null), dur = c.duration || 'N/A';
  const body = [`**User:** <@${c.user}> (\`${c.user}\`)`, `**Punishment:** ${TYPE_LABEL[c.type] || c.type}`, `**Reason:** ${c.reason}`, `**Reporter:** <@${c.reporter}>`, `**Duration:** ${/^perm/i.test(dur) ? 'Permanent' : dur}`].join('\n');
  const parts = [T.section([`## Punishment\n-# Case #${c.id}`], user?.displayAvatarURL?.({ extension: 'png', size: 256 })), T.sep(false, 1), T.text(body), T.sep(true, 1), T.text(`**Proof / Evidence**\n${lines.length ? lines.join('\n') : '-# None attached'}`)];
  if (gal.length) parts.push({ type: 12, items: gal });
  parts.push(T.sep(true, 1), T.text(`-# ${rel(c.at)} • Case #${c.id}`));
  return { ...mk(parts, { accent: c.color ?? null }), files };
}
const proofOpts = s => s.addAttachmentOption(o => o.setName('proof').setDescription('Proof / Evidence: photo or video from your device'))
  .addAttachmentOption(o => o.setName('proof2').setDescription('Proof / Evidence: second file')).addAttachmentOption(o => o.setName('proof3').setDescription('Proof / Evidence: third file'))
  .addStringOption(o => o.setName('link').setDescription('Proof / Evidence: link(s), separated by spaces'));
const punishment = {
  perm: P.ModerateMembers,
  data: new S().setName('punishment').setDescription('Record, view and edit punishments with Proof / Evidence').setDefaultMemberPermissions(P.ModerateMembers)
    .addSubcommand(s => proofOpts(s.setName('create').setDescription('Record and announce a punishment as a clean card')
      .addUserOption(o => o.setName('user').setDescription('Punished user').setRequired(true))
      .addStringOption(o => o.setName('punishment').setDescription('Type of punishment').setRequired(true).addChoices(...Object.entries(TYPE_LABEL).map(([value, name]) => ({ name, value }))))
      .addStringOption(o => o.setName('reason').setDescription('Reason').setRequired(true))
      .addStringOption(o => o.setName('duration').setDescription('e.g. 30m, 2h, 7d or permanent'))
      .addUserOption(o => o.setName('reporter').setDescription('Who reported it (default: you)'))
      .addStringOption(o => o.setName('color').setDescription('none = no bar (default), red = red bar').addChoices({ name: 'none (no bar)', value: 'none' }, { name: 'red', value: 'red' }, { name: 'orange', value: 'orange' }, { name: 'yellow', value: 'yellow' }, { name: 'blue', value: 'blue' }))
      .addChannelOption(o => o.setName('channel').setDescription('Post the card in this channel (use a staff-only one)').addChannelTypes(CT.GuildText, CT.GuildAnnouncement))
      .addBooleanOption(o => o.setName('apply').setDescription('Also carry it out (warn / timeout / kick / ban)'))))
    .addSubcommand(s => s.setName('view').setDescription('Open a case with all its Proof / Evidence (only you can see it)').addIntegerOption(o => o.setName('case').setDescription('Case number').setRequired(true)))
    .addSubcommand(s => proofOpts(s.setName('edit').setDescription('Edit a case; add, remove or replace Proof / Evidence')
      .addIntegerOption(o => o.setName('case').setDescription('Case number').setRequired(true))
      .addStringOption(o => o.setName('reason').setDescription('New reason')).addStringOption(o => o.setName('duration').setDescription('New duration'))
      .addIntegerOption(o => o.setName('remove_id').setDescription('Remove one evidence item by its E number'))
      .addStringOption(o => o.setName('clear').setDescription('Remove many at once').addChoices({ name: 'all files', value: 'files' }, { name: 'all links', value: 'links' }, { name: 'everything', value: 'all' })))),
  async run(ctx) {
    const o = ctx.opts, g = ctx.guild, sub = o.getSubcommand();
    if (sub === 'view') {
      const c = getCase(g.id, o.getInteger('case')); if (!c) return ctx.reply(fail('No case with that number in this server.'));
      await ctx.defer?.(true); const out = await caseCard(c, ctx.client); return ctx.reply({ ...out, flags: out.flags | T.EPH });
    }
    if (sub === 'edit') {
      const c0 = getCase(g.id, o.getInteger('case')); if (!c0) return ctx.reply(fail('No case with that number in this server.'));
      if (c0.issuer && c0.issuer !== ctx.user.id && !ctx.member.permissions.has(P.ManageGuild)) return ctx.reply(fail('Only the staff member who issued this case (or Manage Server) can edit it.'));
      const dur = (o.getString('duration') || '').trim(); if (dur && !/^perm/i.test(dur) && parseDur(dur) == null) return ctx.reply(fail('Duration must look like `30m`, `2h`, `7d` or `permanent`.'));
      await ctx.defer?.(true);
      const rid = o.getInteger('remove_id'), clr = o.getString('clear');
      if (rid) dropEvidence(c0, 'id=?', rid);
      if (clr) dropEvidence(c0, clr === 'files' ? "kind='file'" : clr === 'links' ? "kind='link'" : '1=1');
      const errs = await collect(c0, o, ctx.user.id);
      db.raw.prepare('UPDATE punishments SET reason=COALESCE(?,reason), duration=COALESCE(?,duration) WHERE id=?').run(o.getString('reason') ? o.getString('reason').slice(0, 900) : null, dur || null, c0.id);
      const c = getCase(g.id, c0.id), out = await caseCard(c, ctx.client), msg = c.channel && await g.channels.cache.get(c.channel)?.messages?.fetch(c.message).catch(() => null);
      let note = 'The card was updated.';
      if (msg) await msg.edit({ ...out, attachments: [] }).catch(e => { note = `Saved, but I could not edit the card: ${e.message}`; });
      else { const m = await ctx.channel.send(out).catch(() => null); if (m) db.raw.prepare('UPDATE punishments SET channel=?, message=? WHERE id=?').run(m.channelId, m.id, c.id); note = 'The old card was gone, so I posted a fresh one here.'; }
      return ctx.reply(done([`Case #${c.id} saved. ${note}`, ...errs].join('\n')));
    }
    const user = o.getUser('user'), type = o.getString('punishment'), reason = (o.getString('reason') || '').slice(0, 900);
    const c = parseColor(o.getString('color') || 'none'); if (!c.ok) return ctx.reply(fail('Invalid color. Use none (no bar), red, or a hex like #ff0000.'));
    const reporter = o.getUser('reporter') || ctx.user, durRaw = (o.getString('duration') || '').trim(), perm = /^perm/i.test(durRaw), ms = perm ? null : parseDur(durRaw);
    if (durRaw && !perm && ms == null) return ctx.reply(fail('Duration must look like `30m`, `2h`, `7d` or `permanent`.'));
    await ctx.defer?.();
    const applied = o.getBoolean('apply') ? await applyPunish(ctx, user, type, reason, ms) : null;
    const id = Number(db.raw.prepare('INSERT INTO punishments(guild,user,type,reason,reporter,duration,at,color,issuer) VALUES(?,?,?,?,?,?,?,?,?)').run(g.id, user.id, type, reason, reporter.id, durRaw || 'N/A', Date.now(), c.color ?? null, ctx.user.id).lastInsertRowid);
    const row = getCase(g.id, id), errs = await collect(row, o, ctx.user.id), out = await caseCard(row, ctx.client), ch = o.getChannel('channel');
    try {
      let m;
      if (ch && ch.id !== ctx.channel.id && sendable(ch)) { m = await ch.send(out); await ctx.reply(done(`Punishment card posted in ${ch}. Case #${id}.`)); } else m = await ctx.reply(out);
      if (m?.id) db.raw.prepare('UPDATE punishments SET channel=?, message=? WHERE id=?').run(m.channelId || ctx.channel.id, m.id, id);
    } catch (e) { return ctx.reply(fail(`Could not post the card: ${e.message}`)); }
    const notes = [applied, ...errs].filter(Boolean); if (notes.length) ctx.reply(done(notes.join('\n'))).catch(() => { });
  },
};
const punishments = {
  perm: P.ModerateMembers,
  data: new S().setName('punishments').setDescription('Show the punishment history of a user').setDefaultMemberPermissions(P.ModerateMembers)
    .addUserOption(o => o.setName('user').setDescription('User').setRequired(true)),
  async run(ctx) {
    const u = ctx.opts.getUser('user'), rows = db.raw.prepare('SELECT p.*, (SELECT COUNT(*) FROM evidence e WHERE e.case_id=p.id) ev FROM punishments p WHERE guild=? AND user=? ORDER BY id DESC LIMIT 10').all(ctx.guild.id, u.id);
    if (!rows.length) return ctx.reply(card('Punishments', `<@${u.id}> has a clean record.`));
    return ctx.reply(card('Punishments', [`<@${u.id}> — last ${rows.length}`, '', ...rows.map(r => `**#${r.id}** ${TYPE_LABEL[r.type] || r.type} • ${r.duration} • ${r.ev} evidence • ${rel(r.at)}\n-# ${clip(r.reason, 120)}`), '', '-# Open any case with `/punishment view`.']));
  },
};

// ---------- /serverinfo (+ /si and ?si) ----------
const VERIFY = ['None', 'Low', 'Medium', 'High', 'Very high'];
async function serverCard(g) {
  const owner = await g.fetchOwner().catch(() => null), ch = g.channels.cache, n = t => ch.filter(c => c.type === t).size;
  const lines = [`**Owner:** ${owner ? `<@${owner.id}>` : 'unknown'}`, `**Created:** ${abs(g.createdTimestamp)} (${rel(g.createdTimestamp)})`, `**Members:** ${g.memberCount}`,
    `**Channels:** ${n(CT.GuildText)} text • ${n(CT.GuildVoice)} voice • ${n(CT.GuildCategory)} categories`, `**Roles:** ${Math.max(g.roles.cache.size - 1, 0)}`, `**Emojis:** ${g.emojis.cache.size}`,
    `**Boosts:** ${g.premiumSubscriptionCount || 0} (tier ${g.premiumTier})`, `**Verification:** ${VERIFY[g.verificationLevel] ?? 'Unknown'}`];
  const head = `## ${g.name}\n-# ID ${g.id}`, icon = g.iconURL({ extension: 'png', size: 256 }), banner = g.bannerURL({ size: 1024 });
  const parts = [icon ? T.section([head], icon) : T.text(head), T.sep(false, 1), T.text(lines.join('\n'))];
  if (banner) parts.push({ type: 12, items: [{ media: { url: banner } }] });
  return mk(parts);
}
const si = { data: new S().setName('serverinfo').setDescription('Show information about this server'), async run(ctx) { return ctx.reply(await serverCard(ctx.guild)); } };
const siShort = { data: new S().setName('si').setDescription('Shortcut for serverinfo'), run: si.run };

// ---------- roles ----------
const hasRank = (ctx, role) => ctx.guild.ownerId === ctx.user.id || role.position < ctx.member.roles.highest.position;
const role = {
  perm: P.ManageRoles,
  data: new S().setName('role').setDescription('Give, remove or inspect roles').setDefaultMemberPermissions(P.ManageRoles)
    .addSubcommand(s => s.setName('add').setDescription('Give a role to a member').addUserOption(o => o.setName('user').setDescription('Member').setRequired(true)).addRoleOption(o => o.setName('role').setDescription('Role').setRequired(true)))
    .addSubcommand(s => s.setName('remove').setDescription('Take a role from a member').addUserOption(o => o.setName('user').setDescription('Member').setRequired(true)).addRoleOption(o => o.setName('role').setDescription('Role').setRequired(true)))
    .addSubcommand(s => s.setName('info').setDescription('Show information about a role').addRoleOption(o => o.setName('role').setDescription('Role').setRequired(true))),
  async run(ctx) {
    const sub = ctx.opts.getSubcommand(), r = ctx.opts.getRole('role'), g = ctx.guild;
    if (sub === 'info') return ctx.reply(card(r.name, [`**ID:** ${r.id}`, `**Color:** ${r.hexColor}`, `**Members:** ${r.members.size}`, `**Position:** ${r.position}`, `**Mentionable:** ${r.mentionable ? 'yes' : 'no'}`, `**Shown separately:** ${r.hoist ? 'yes' : 'no'}`, `**Created:** ${abs(r.createdTimestamp)}`]));
    if (!hasRank(ctx, r)) return ctx.reply(fail('That role is not below your highest role.'));
    if (!r.editable) return ctx.reply(fail('I cannot manage that role (it is above mine or managed by an integration).'));
    const m = await g.members.fetch(ctx.opts.getUser('user').id).catch(() => null); if (!m) return ctx.reply(fail('That user is not in this server.'));
    try { await (sub === 'add' ? m.roles.add(r, `by ${ctx.user.username}`) : m.roles.remove(r, `by ${ctx.user.username}`)); } catch (e) { return ctx.reply(fail(e.message)); }
    return ctx.reply(done(sub === 'add' ? `Gave <@&${r.id}> to <@${m.id}>.` : `Removed <@&${r.id}> from <@${m.id}>.`));
  },
};
const rolepanel = (() => {
  const d = new S().setName('rolepanel').setDescription('Post a button panel where members pick their own roles').setDefaultMemberPermissions(P.ManageRoles)
    .addStringOption(o => o.setName('title').setDescription('Panel title').setRequired(true))
    .addRoleOption(o => o.setName('role1').setDescription('Role 1').setRequired(true));
  for (let i = 2; i <= 5; i++) d.addRoleOption(o => o.setName(`role${i}`).setDescription(`Role ${i}`));
  d.addStringOption(o => o.setName('text').setDescription('Text under the title')).addChannelOption(o => o.setName('channel').setDescription('Where to post').addChannelTypes(CT.GuildText, CT.GuildAnnouncement));
  return { perm: P.ManageRoles, data: d, async run(ctx) {
    const o = ctx.opts, roles = [1, 2, 3, 4, 5].map(i => o.getRole(`role${i}`)).filter(Boolean);
    const bad = roles.find(r => !r.editable || !hasRank(ctx, r)); if (bad) return ctx.reply(fail(`I cannot hand out **${bad.name}** (managed, or not below both of us).`));
    const ch = o.getChannel('channel') || ctx.channel;
    try { await ch.send(card(o.getString('title'), [o.getString('text') || 'Press a button to get or remove a role.'], { rows: [T.row(roles.map(r => btn(`ur:${r.id}`, r.name)))] })); } catch (e) { return ctx.reply(fail(e.message)); }
    return ctx.reply(done(`Role panel posted in ${ch}.`));
  } };
})();
const reactionrole = {
  perm: P.ManageRoles,
  data: new S().setName('reactionrole').setDescription('Give roles when members react to a message').setDefaultMemberPermissions(P.ManageRoles)
    .addSubcommand(s => s.setName('add').setDescription('Link an emoji on a message to a role').addStringOption(o => o.setName('message').setDescription('Message ID or link').setRequired(true)).addStringOption(o => o.setName('emoji').setDescription('Emoji (custom or unicode)').setRequired(true)).addRoleOption(o => o.setName('role').setDescription('Role').setRequired(true)))
    .addSubcommand(s => s.setName('remove').setDescription('Unlink an emoji').addStringOption(o => o.setName('message').setDescription('Message ID or link').setRequired(true)).addStringOption(o => o.setName('emoji').setDescription('Emoji').setRequired(true)))
    .addSubcommand(s => s.setName('list').setDescription('List reaction roles')),
  async run(ctx) {
    const o = ctx.opts, sub = o.getSubcommand(), g = ctx.guild;
    if (sub === 'list') { const rows = db.raw.prepare('SELECT * FROM rr WHERE guild=?').all(g.id); return ctx.reply(card('Reaction roles', rows.length ? rows.map(r => `<#${r.channel}> • \`${r.message}\` • ${r.emoji.match(/^\d+$/) ? `custom ${r.emoji}` : r.emoji} → <@&${r.role}>`) : 'None yet.')); }
    const found = ids(o.getString('message')); if (!found.length) return ctx.reply(fail('Give a message ID or message link.'));
    const mid = found.at(-1), cid = found.length > 1 ? found.at(-2) : ctx.channel.id, em = o.getString('emoji').trim(), cm = /^<a?:\w+:(\d+)>$/.exec(em), key = cm ? cm[1] : em;
    if (sub === 'remove') { db.raw.prepare('DELETE FROM rr WHERE guild=? AND message=? AND emoji=?').run(g.id, mid, key); return ctx.reply(done('Reaction role removed.')); }
    const r = o.getRole('role'); if (!r.editable || !hasRank(ctx, r)) return ctx.reply(fail('I cannot hand out that role (managed, or not below both of us).'));
    const ch = g.channels.cache.get(cid), msg = await ch?.messages?.fetch(mid).catch(() => null); if (!msg) return ctx.reply(fail('I could not find that message. Use a link, or run this in the same channel.'));
    try { await msg.react(em); } catch { return ctx.reply(fail('I cannot use that emoji (is it from a server I am in?).')); }
    db.raw.prepare('INSERT OR REPLACE INTO rr(guild,channel,message,emoji,role) VALUES(?,?,?,?,?)').run(g.id, cid, mid, key, r.id);
    return ctx.reply(done(`Reacting with ${em} on that message now gives <@&${r.id}>.`));
  },
};

// ---------- verification ----------
const verify = {
  perm: P.ManageGuild,
  data: new S().setName('verify').setDescription('Set up a verify button that gives a role').setDefaultMemberPermissions(P.ManageGuild)
    .addRoleOption(o => o.setName('role').setDescription('Role given when verified').setRequired(true))
    .addChannelOption(o => o.setName('channel').setDescription('Where to post the panel').addChannelTypes(CT.GuildText, CT.GuildAnnouncement))
    .addStringOption(o => o.setName('text').setDescription('Panel text')),
  async run(ctx) {
    const r = ctx.opts.getRole('role'); if (!r.editable || !hasRank(ctx, r)) return ctx.reply(fail('I cannot hand out that role (managed, or not below both of us).'));
    const ch = ctx.opts.getChannel('channel') || ctx.channel; setS(ctx.guild.id, { verify: r.id });
    try { await ch.send(card('Verification', ctx.opts.getString('text') || 'Press the button below to verify and unlock the server.', { rows: [T.row([btn('uv:go', 'Verify', 3)])] })); } catch (e) { return ctx.reply(fail(e.message)); }
    return ctx.reply(done(`Verification panel posted in ${ch}. Members get <@&${r.id}>.`));
  },
};

// ---------- giveaways ----------
const gwCard = (gw, ended, winners = []) => {
  const n = db.raw.prepare('SELECT COUNT(*) c FROM giveaway_entries WHERE gid=?').get(gw.id).c;
  const lines = [`**Prize:** ${gw.prize}`, `**Winners:** ${gw.winners}`, `**Hosted by:** <@${gw.host}>`, `**Entries:** ${n}`, ended ? `**Winner${winners.length === 1 ? '' : 's'}:** ${winners.length ? winners.map(w => `<@${w}>`).join(', ') : 'nobody entered'}` : `**Ends:** ${rel(gw.ends)}`];
  return card(ended ? 'Giveaway ended' : 'Giveaway', lines, { foot: `Giveaway #${gw.id}`, rows: [T.row([btn(`ug:${gw.id}`, ended ? 'Ended' : 'Enter giveaway', 3, ended)])], mentions: { parse: [] } });
};
async function finishGiveaway(client, gw) {
  const ents = db.raw.prepare('SELECT user FROM giveaway_entries WHERE gid=?').all(gw.id).map(r => r.user), win = shuffle(ents).slice(0, gw.winners);
  db.raw.prepare("UPDATE giveaways SET status='ended' WHERE id=?").run(gw.id);
  const ch = await client.channels.fetch(gw.channel).catch(() => null); if (!ch) return win;
  const msg = gw.message && await ch.messages.fetch(gw.message).catch(() => null); if (msg) await msg.edit(gwCard(gw, true, win)).catch(() => { });
  await ch.send({ ...card('Giveaway winners', win.length ? `Congratulations ${win.map(w => `<@${w}>`).join(', ')}! You won **${gw.prize}**.` : `Nobody entered the giveaway for **${gw.prize}**.`), allowedMentions: { users: win } }).catch(() => { });
  return win;
}
const giveaway = {
  perm: P.ManageGuild,
  data: new S().setName('giveaway').setDescription('Run giveaways').setDefaultMemberPermissions(P.ManageGuild)
    .addSubcommand(s => s.setName('start').setDescription('Start a giveaway').addStringOption(o => o.setName('prize').setDescription('Prize').setRequired(true)).addStringOption(o => o.setName('duration').setDescription('e.g. 30m, 2h, 7d').setRequired(true)).addIntegerOption(o => o.setName('winners').setDescription('Number of winners (default 1)').setMinValue(1).setMaxValue(20)).addChannelOption(o => o.setName('channel').setDescription('Where to post').addChannelTypes(CT.GuildText, CT.GuildAnnouncement)))
    .addSubcommand(s => s.setName('end').setDescription('End a giveaway now').addIntegerOption(o => o.setName('id').setDescription('Giveaway ID').setRequired(true)))
    .addSubcommand(s => s.setName('reroll').setDescription('Pick new winners').addIntegerOption(o => o.setName('id').setDescription('Giveaway ID').setRequired(true)))
    .addSubcommand(s => s.setName('list').setDescription('Show running giveaways')),
  async run(ctx) {
    const o = ctx.opts, sub = o.getSubcommand(), g = ctx.guild;
    if (sub === 'list') { const rows = db.raw.prepare("SELECT * FROM giveaways WHERE guild=? AND status='open' ORDER BY ends").all(g.id); return ctx.reply(card('Running giveaways', rows.length ? rows.map(r => `**#${r.id}** ${r.prize} • ends ${rel(r.ends)} • <#${r.channel}>`) : 'None running.')); }
    if (sub === 'start') {
      const ms = parseDur(o.getString('duration')); if (!ms || ms < 1e4 || ms > 60 * DUR.d) return ctx.reply(fail('Duration must be between `10s` and `60d`, like `30m`, `2h` or `7d`.'));
      const ch = o.getChannel('channel') || ctx.channel; if (!sendable(ch)) return ctx.reply(fail('Pick a text channel.'));
      const gw = { guild: g.id, channel: ch.id, prize: o.getString('prize').slice(0, 200), winners: o.getInteger('winners') || 1, ends: Date.now() + ms, host: ctx.user.id };
      gw.id = Number(db.raw.prepare('INSERT INTO giveaways(guild,channel,prize,winners,ends,host) VALUES(?,?,?,?,?,?)').run(gw.guild, gw.channel, gw.prize, gw.winners, gw.ends, gw.host).lastInsertRowid);
      try { const m = await ch.send(gwCard(gw, false)); db.raw.prepare('UPDATE giveaways SET message=? WHERE id=?').run(m.id, gw.id); } catch (e) { db.raw.prepare('DELETE FROM giveaways WHERE id=?').run(gw.id); return ctx.reply(fail(e.message)); }
      return ctx.reply(done(`Giveaway #${gw.id} started in ${ch}.`));
    }
    const gw = db.raw.prepare('SELECT * FROM giveaways WHERE id=? AND guild=?').get(o.getInteger('id'), g.id); if (!gw) return ctx.reply(fail('No giveaway with that ID.'));
    if (sub === 'end') { if (gw.status !== 'open') return ctx.reply(fail('That giveaway already ended.')); await finishGiveaway(ctx.client, gw); return ctx.reply(done(`Giveaway #${gw.id} ended.`)); }
    if (gw.status === 'open') return ctx.reply(fail('End it first, or wait for it to finish.'));
    await finishGiveaway(ctx.client, gw); return ctx.reply(done(`Rerolled giveaway #${gw.id}.`));
  },
};

// ---------- levels ----------
const need = l => 5 * l * l + 50 * l + 100;
const lvl = xp => { let l = 0, r = xp; while (r >= need(l)) { r -= need(l); l++; } return { l, r, n: need(l) }; };
const bar = (a, b, w = 14) => { const f = Math.max(0, Math.min(w, Math.round(a / b * w))); return '█'.repeat(f) + '░'.repeat(w - f); };
const rank = {
  data: new S().setName('rank').setDescription('Show your level and XP').addUserOption(o => o.setName('user').setDescription('User (default: you)')),
  async run(ctx) {
    const u = ctx.opts.getUser('user') || ctx.user, row = db.raw.prepare('SELECT xp FROM levels WHERE guild=? AND user=?').get(ctx.guild.id, u.id), xp = row?.xp || 0, L = lvl(xp);
    const pos = db.raw.prepare('SELECT COUNT(*)+1 p FROM levels WHERE guild=? AND xp>?').get(ctx.guild.id, xp).p;
    return ctx.reply(mk([T.section([`## ${u.username}\n-# Rank #${pos}`], u.displayAvatarURL({ extension: 'png', size: 256 })), T.sep(false, 1), T.text(`**Level:** ${L.l}\n**XP:** ${L.r} / ${L.n}\n\`${bar(L.r, L.n)}\`\n**Total XP:** ${xp}`)]));
  },
};
const leaderboard = {
  data: new S().setName('leaderboard').setDescription('Top members by XP'),
  async run(ctx) {
    const rows = db.raw.prepare('SELECT user,xp FROM levels WHERE guild=? ORDER BY xp DESC LIMIT 10').all(ctx.guild.id);
    return ctx.reply(card('Leaderboard', rows.length ? rows.map((r, i) => `**${i + 1}.** <@${r.user}> • level ${lvl(r.xp).l} • ${r.xp} XP`) : 'Nobody has earned XP yet. Start chatting.'));
  },
};
const levels = {
  perm: P.ManageGuild,
  data: new S().setName('levels').setDescription('Turn level-up messages on or off').setDefaultMemberPermissions(P.ManageGuild)
    .addBooleanOption(o => o.setName('announce').setDescription('Send a message when someone levels up').setRequired(true)),
  async run(ctx) { const on = ctx.opts.getBoolean('announce'); setS(ctx.guild.id, { lvlmsg: on }); return ctx.reply(done(`Level-up messages are now **${on ? 'on' : 'off'}**. XP is still tracked.`)); },
};

// ---------- moderation extras ----------
const memberOf = async (ctx, u) => ctx.guild.members.fetch(u.id).catch(() => null);
const nick = {
  perm: P.ManageNicknames,
  data: new S().setName('nick').setDescription('Change or reset a nickname').setDefaultMemberPermissions(P.ManageNicknames)
    .addUserOption(o => o.setName('user').setDescription('Member').setRequired(true)).addStringOption(o => o.setName('name').setDescription('New nickname (empty = reset)')),
  async run(ctx) {
    const m = await memberOf(ctx, ctx.opts.getUser('user')); if (!m) return ctx.reply(fail('That user is not in this server.'));
    if (!m.manageable) return ctx.reply(fail('I cannot change that member.'));
    const name = (ctx.opts.getString('name') || '').slice(0, 32) || null;
    try { await m.setNickname(name, `by ${ctx.user.username}`); } catch (e) { return ctx.reply(fail(e.message)); }
    return ctx.reply(done(name ? `Nickname of <@${m.id}> is now **${name}**.` : `Nickname of <@${m.id}> was reset.`));
  },
};
const unwarn = {
  perm: P.ModerateMembers,
  data: new S().setName('unwarn').setDescription('Delete one warning by its ID').setDefaultMemberPermissions(P.ModerateMembers)
    .addIntegerOption(o => o.setName('id').setDescription('Warning ID (see /warnings)').setRequired(true)),
  async run(ctx) { const r = db.raw.prepare('DELETE FROM warns WHERE id=? AND guild=?').run(ctx.opts.getInteger('id'), ctx.guild.id); return ctx.reply(r.changes ? done('Warning deleted.') : fail('No warning with that ID in this server.')); },
};
const softban = {
  perm: P.BanMembers,
  data: new S().setName('softban').setDescription('Ban and instantly unban to wipe a user\'s recent messages').setDefaultMemberPermissions(P.BanMembers)
    .addUserOption(o => o.setName('user').setDescription('User').setRequired(true)).addStringOption(o => o.setName('reason').setDescription('Reason')),
  async run(ctx) {
    const u = ctx.opts.getUser('user'), m = await memberOf(ctx, u), why = `Softban by ${ctx.user.username}: ${ctx.opts.getString('reason') || 'no reason'}`.slice(0, 500);
    if (m && (!m.bannable || (ctx.guild.ownerId !== ctx.user.id && m.roles.highest.position >= ctx.member.roles.highest.position))) return ctx.reply(fail('I cannot softban that user.'));
    try { await ctx.guild.members.ban(u.id, { reason: why, deleteMessageSeconds: 7 * 86400 }); await ctx.guild.members.unban(u.id, 'softban'); } catch (e) { return ctx.reply(fail(e.message)); }
    return ctx.reply(done(`Softbanned <@${u.id}>. Their last 7 days of messages were removed and they can rejoin.`));
  },
};
const lockdown = {
  perm: P.ManageChannels,
  data: new S().setName('lockdown').setDescription('Lock or unlock every text channel for @everyone').setDefaultMemberPermissions(P.ManageChannels)
    .addStringOption(o => o.setName('action').setDescription('start or end').setRequired(true).addChoices({ name: 'start', value: 'start' }, { name: 'end', value: 'end' })),
  async run(ctx) {
    const lock = ctx.opts.getString('action') === 'start', g = ctx.guild; let ok = 0, skip = 0;
    for (const c of g.channels.cache.filter(c => c.type === CT.GuildText).values()) {
      try { await c.permissionOverwrites.edit(g.roles.everyone, { SendMessages: lock ? false : null }, { reason: `Lockdown ${lock ? 'start' : 'end'} by ${ctx.user.username}` }); ok++; } catch { skip++; }
    }
    return ctx.reply(card(lock ? 'Server locked down' : 'Lockdown ended', [`**Channels changed:** ${ok}`, skip ? `**Skipped (no access):** ${skip}` : null].filter(Boolean)));
  },
};
const snipes = new Map();
const snipe = {
  perm: P.ManageMessages,
  data: new S().setName('snipe').setDescription('Show the last deleted message in this channel').setDefaultMemberPermissions(P.ManageMessages),
  async run(ctx) { const s = snipes.get(ctx.channel.id); if (!s) return ctx.reply(fail('Nothing deleted here recently.')); return ctx.reply(card('Last deleted message', [`**Author:** <@${s.author}>`, `**Deleted:** ${rel(s.at)}`, '', s.content || '*(no text)*', s.files ? `\n-# ${s.files} attachment(s)` : ''].filter(x => x !== null))); },
};

// ---------- utility ----------
const say = {
  perm: P.ManageMessages,
  data: new S().setName('say').setDescription('Make the bot send a message').setDefaultMemberPermissions(P.ManageMessages)
    .addStringOption(o => o.setName('message').setDescription('Text to send (use \\n for a new line)').setRequired(true)).addChannelOption(o => o.setName('channel').setDescription('Where to send it').addChannelTypes(CT.GuildText, CT.GuildAnnouncement)),
  async run(ctx) {
    const ch = ctx.opts.getChannel('channel') || ctx.channel;
    try { await ch.send({ content: ctx.opts.getString('message').replace(/\\n/g, '\n').slice(0, 2000), allowedMentions: { parse: [] } }); } catch (e) { return ctx.reply(fail(e.message)); }
    return ctx.reply(done(`Sent in ${ch}.`));
  },
};
const afk = {
  data: new S().setName('afk').setDescription('Set yourself as away; I tell people who mention you').addStringOption(o => o.setName('reason').setDescription('Why you are away')),
  async run(ctx) { db.raw.prepare('INSERT OR REPLACE INTO afk(guild,user,reason,at) VALUES(?,?,?,?)').run(ctx.guild.id, ctx.user.id, (ctx.opts.getString('reason') || 'AFK').slice(0, 200), Date.now()); return ctx.reply(done('You are now AFK. I will remove it when you talk again.')); },
};
const remind = {
  data: new S().setName('remind').setDescription('Get reminded later').addStringOption(o => o.setName('time').setDescription('e.g. 30m, 2h, 3d').setRequired(true)).addStringOption(o => o.setName('text').setDescription('What to remind you about').setRequired(true)),
  async run(ctx) {
    const ms = parseDur(ctx.opts.getString('time')); if (!ms || ms < 1e4 || ms > 30 * DUR.d) return ctx.reply(fail('Time must be between `10s` and `30d`, like `30m` or `2h`.'));
    const at = Date.now() + ms; db.raw.prepare('INSERT INTO reminders(user,channel,text,at) VALUES(?,?,?,?)').run(ctx.user.id, ctx.channel.id, ctx.opts.getString('text').slice(0, 500), at);
    return ctx.reply(done(`I will remind you ${rel(at)}.`));
  },
};
const sugCard = row => {
  const v = db.raw.prepare('SELECT vote, COUNT(*) c FROM suggestion_votes WHERE message=? GROUP BY vote').all(row.message), up = v.find(x => x.vote === 1)?.c || 0, dn = v.find(x => x.vote === -1)?.c || 0;
  return card('Suggestion', [row.text, '', `**By:** <@${row.author}>`, `**Votes:** ${up} for • ${dn} against`], { rows: [T.row([btn('us:up', `For (${up})`, 3), btn('us:down', `Against (${dn})`, 4)])] });
};
const suggest = {
  data: new S().setName('suggest').setDescription('Send a suggestion, or set the suggestion channel')
    .addSubcommand(s => s.setName('send').setDescription('Post a suggestion').addStringOption(o => o.setName('text').setDescription('Your suggestion').setRequired(true)))
    .addSubcommand(s => s.setName('channel').setDescription('Set where suggestions are posted (Manage Server)').addChannelOption(o => o.setName('channel').setDescription('Channel').setRequired(true).addChannelTypes(CT.GuildText, CT.GuildAnnouncement))),
  async run(ctx) {
    if (ctx.opts.getSubcommand() === 'channel') {
      if (!ctx.member.permissions.has(P.ManageGuild)) return ctx.reply(fail('You need Manage Server to set the suggestion channel.'));
      const ch = ctx.opts.getChannel('channel'); setS(ctx.guild.id, { suggest: ch.id }); return ctx.reply(done(`Suggestions will be posted in ${ch}.`));
    }
    const chId = getS(ctx.guild.id).suggest, ch = chId && ctx.guild.channels.cache.get(chId); if (!ch) return ctx.reply(fail('No suggestion channel is set. An admin can use `/suggest channel`.'));
    const row = { guild: ctx.guild.id, author: ctx.user.id, text: ctx.opts.getString('text').slice(0, 1500), message: '0' };
    try { const m = await ch.send(sugCard(row)); row.message = m.id; db.raw.prepare('INSERT INTO suggestions(message,guild,author,text) VALUES(?,?,?,?)').run(row.message, row.guild, row.author, row.text); } catch (e) { return ctx.reply(fail(e.message)); }
    return ctx.reply(done(`Suggestion posted in ${ch}.`));
  },
};

// ---------- listeners (hooked on login, so index.js needs no change) ----------
const ALIAS = { si: 'serverinfo', ui: 'userinfo', av: 'avatar', rank: 'rank', lb: 'leaderboard', help: 'help' };
const xpCd = new Map();
async function onButton(i) {
  const [k, arg] = i.customId.split(':');
  if (k === 'ur') {
    const r = i.guild.roles.cache.get(arg); if (!r || !r.editable) return i.reply(fail('That role is no longer available.'));
    const has = i.member.roles.cache.has(arg); await (has ? i.member.roles.remove(arg, 'role panel') : i.member.roles.add(arg, 'role panel'));
    return i.reply(done(has ? `Removed <@&${arg}>.` : `You now have <@&${arg}>.`));
  }
  if (k === 'uv') {
    const rid = getS(i.guildId).verify, r = rid && i.guild.roles.cache.get(rid); if (!r || !r.editable) return i.reply(fail('Verification is not set up correctly. Tell an admin.'));
    if (i.member.roles.cache.has(rid)) return i.reply(done('You are already verified.'));
    await i.member.roles.add(rid, 'verified'); return i.reply(done('You are verified. Welcome.'));
  }
  if (k === 'ug') {
    const gw = db.raw.prepare('SELECT * FROM giveaways WHERE id=?').get(Number(arg)); if (!gw || gw.status !== 'open') return i.reply(fail('This giveaway has ended.'));
    const had = db.raw.prepare('DELETE FROM giveaway_entries WHERE gid=? AND user=?').run(gw.id, i.user.id).changes;
    if (!had) db.raw.prepare('INSERT OR IGNORE INTO giveaway_entries(gid,user) VALUES(?,?)').run(gw.id, i.user.id);
    await i.update(gwCard(gw, false)); return i.followUp(done(had ? 'You left the giveaway.' : 'You are in. Good luck.')).catch(() => { });
  }
  if (k === 'us') {
    const row = db.raw.prepare('SELECT * FROM suggestions WHERE message=?').get(i.message.id); if (!row) return i.reply(fail('That suggestion is no longer tracked.'));
    const v = arg === 'up' ? 1 : -1, cur = db.raw.prepare('SELECT vote FROM suggestion_votes WHERE message=? AND user=?').get(row.message, i.user.id);
    if (cur?.vote === v) db.raw.prepare('DELETE FROM suggestion_votes WHERE message=? AND user=?').run(row.message, i.user.id);
    else db.raw.prepare('INSERT OR REPLACE INTO suggestion_votes(message,user,vote) VALUES(?,?,?)').run(row.message, i.user.id, v);
    return i.update(sugCard(row));
  }
}
async function onMessage(client, m) {
  if (m.author.bot || !m.guild) return;
  const gid = m.guild.id, s = getS(gid);
  // AFK: remove own status, notify when an AFK member is mentioned
  const mine = db.raw.prepare('SELECT at FROM afk WHERE guild=? AND user=?').get(gid, m.author.id);
  if (mine && Date.now() - mine.at > 5000) { db.raw.prepare('DELETE FROM afk WHERE guild=? AND user=?').run(gid, m.author.id); m.reply(done('Welcome back, your AFK was removed.', { eph: false })).catch(() => { }); }
  for (const u of m.mentions.users.values()) {
    if (u.id === m.author.id) continue; const a = db.raw.prepare('SELECT reason,at FROM afk WHERE guild=? AND user=?').get(gid, u.id);
    if (a) { m.reply(card('Away', `<@${u.id}> is AFK: ${a.reason}\n-# since ${rel(a.at)}`)).catch(() => { }); break; }
  }
  // XP (one gain per minute per member)
  const key = `${gid}:${m.author.id}`;
  if (m.content.length >= 3 && !(xpCd.get(key) > Date.now())) {
    xpCd.set(key, Date.now() + 60000);
    const before = db.raw.prepare('SELECT xp FROM levels WHERE guild=? AND user=?').get(gid, m.author.id)?.xp || 0, after = before + 15 + Math.floor(Math.random() * 11);
    db.raw.prepare('INSERT INTO levels(guild,user,xp) VALUES(?,?,?) ON CONFLICT(guild,user) DO UPDATE SET xp=excluded.xp').run(gid, m.author.id, after);
    if (lvl(after).l > lvl(before).l && s.lvlmsg !== false) m.channel.send(card('Level up', `<@${m.author.id}> reached **level ${lvl(after).l}**.`)).catch(() => { });
  }
  // "?" shortcuts: ?si ?ui ?av ?rank ?lb ?help  (skipped when the server's own prefix is "?")
  if (m.content.startsWith('?') && db.get(gid).prefix !== '?') {
    const tk = tokenize(m.content.slice(1)), name = (tk.shift() || '').toLowerCase(), cmd = client.commands.get(ALIAS[name]); if (!cmd) return;
    m.member ??= await m.guild.members.fetch(m.author.id).catch(() => null);
    if (cmd.perm && !m.member?.permissions.has(cmd.perm)) return;
    const ctx = await prefixCtx(m, cmd, tk, '?'); if (ctx.error) return void m.reply(ctx.error).catch(() => { });
    await cmd.run(ctx);
  }
}
async function tick(client) {
  if (!client.isReady()) return;
  for (const gw of db.raw.prepare("SELECT * FROM giveaways WHERE status='open' AND ends<=?").all(Date.now())) await finishGiveaway(client, gw).catch(e => console.error('Giveaway:', e.message));
  for (const r of db.raw.prepare('SELECT * FROM reminders WHERE at<=?').all(Date.now())) {
    db.raw.prepare('DELETE FROM reminders WHERE id=?').run(r.id);
    const ch = await client.channels.fetch(r.channel).catch(() => null);
    if (ch?.isTextBased()) ch.send({ ...card('Reminder', `<@${r.user}> ${r.text}`), allowedMentions: { users: [r.user] } }).catch(() => { });
    else client.users.send(r.user, `Reminder: ${r.text}`).catch(() => { });
  }
}
async function reaction(add, r, u) {
  if (u.bot) return;
  if (r.partial) await r.fetch().catch(() => { }); if (r.message.partial) await r.message.fetch().catch(() => { });
  const g = r.message.guild; if (!g) return;
  const row = db.raw.prepare('SELECT role FROM rr WHERE guild=? AND message=? AND emoji=?').get(g.id, r.message.id, r.emoji.id || r.emoji.name); if (!row) return;
  const m = await g.members.fetch(u.id).catch(() => null); if (!m) return;
  await (add ? m.roles.add(row.role, 'reaction role') : m.roles.remove(row.role, 'reaction role')).catch(e => console.error('Reaction role:', e.message));
}
if (!Client.prototype.__upHook) {
  Client.prototype.__upHook = true; const login = Client.prototype.login;
  Client.prototype.login = function (...a) {
    const err = e => console.error('Upgrade module:', e);
    this.on('interactionCreate', i => { if (i.isButton() && /^u[rvgs]:/.test(i.customId)) onButton(i).catch(e => { err(e); const o = fail('Something went wrong.'); (i.deferred || i.replied ? i.followUp(o) : i.reply(o)).catch(() => { }); }); });
    this.on('messageCreate', m => onMessage(this, m).catch(err));
    this.on('messageReactionAdd', (r, u) => reaction(true, r, u).catch(err));
    this.on('messageReactionRemove', (r, u) => reaction(false, r, u).catch(err));
    this.on('messageDelete', m => { if (m.guild && m.author && !m.author.bot) snipes.set(m.channel.id, { author: m.author.id, content: (m.content || '').slice(0, 1500), files: m.attachments?.size || 0, at: Date.now() }); });
    setInterval(() => tick(this).catch(err), 20000).unref?.();
    return login.apply(this, a);
  };
}

module.exports = [punishment, punishments, si, siShort, role, rolepanel, reactionrole, verify, giveaway, rank, leaderboard, levels, nick, unwarn, softban, lockdown, snipe, say, afk, remind, suggest];
