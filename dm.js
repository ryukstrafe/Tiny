// dm.js — Advanced DM management (templates, embeds, link buttons, variables, safe delivery, stats, config import/export)
// Drop in the repo root next to index.js / greet.js. Loads like greet.js:  { commands, init, handle, api }.
// Own storage (dm_* tables, created additively on load) — no changes to lib/db.js. Does NOT touch any existing table.
// The website calls `require('./dm').api` (every function the dashboard needs is there). See the "API" section at the bottom.
'use strict';
const crypto = require('crypto');
const { SlashCommandBuilder: S, PermissionFlagsBits: P } = require('discord.js');
const db = require('./lib/db'); const { say, eph } = require('./lib/util'); const theme = require('./lib/theme');

const SCHEMA_VERSION = 1;
const KINDS = ['welcome', 'verification', 'rules', 'announcement', 'custom', 'staff_notification', 'support_notification'];
const BUILTIN_VARS = ['user', 'username', 'user_id', 'server', 'server_name', 'server_icon', 'member_count', 'server_invite', 'date', 'time'];
const FAIL = ['failed', 'blocked', 'unavailable', 'ratelimited', 'invalid'], SKIP = ['optedout', 'duplicate', 'forbidden', 'skipped'];
const LIMITS = { content: 2000, title: 256, description: 4096, fieldName: 256, fieldValue: 1024, fields: 25, footer: 2048, author: 256, embedTotal: 6000,
  buttons: 25, perRow: 5, rows: 5, label: 80, buttonUrl: 512, url: 2048, templates: 50, name: 80, variables: 50, history: 25, bulkHard: 5000 };
const log = (...a) => console.log('[dm]', ...a), logErr = (...a) => console.error('[dm]', ...a);
let CLIENT = null;

// ───────────────────────── storage (additive; safe to run on every start) ─────────────────────────
db.raw.exec(`
CREATE TABLE IF NOT EXISTS dm_settings(guild TEXT PRIMARY KEY, data TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS dm_templates(guild TEXT NOT NULL, id TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY(guild,id));
CREATE TABLE IF NOT EXISTS dm_log(id INTEGER PRIMARY KEY AUTOINCREMENT, guild TEXT NOT NULL, user TEXT NOT NULL, template TEXT, key TEXT, status TEXT NOT NULL,
  code INTEGER, error TEXT, by TEXT, source TEXT, test INTEGER NOT NULL DEFAULT 0, at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS idx_dm_log_guild ON dm_log(guild, at DESC);
CREATE INDEX IF NOT EXISTS idx_dm_log_key ON dm_log(key, at);
CREATE TABLE IF NOT EXISTS dm_optout(guild TEXT NOT NULL, user TEXT NOT NULL, reason TEXT NOT NULL DEFAULT 'user', at INTEGER NOT NULL, PRIMARY KEY(guild,user));
CREATE TABLE IF NOT EXISTS dm_history(id INTEGER PRIMARY KEY AUTOINCREMENT, guild TEXT NOT NULL, rev INTEGER, ts INTEGER NOT NULL, user TEXT, label TEXT, data TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS idx_dm_history_guild ON dm_history(guild, id DESC);`);
const q = sql => db.raw.prepare(sql);

// ───────────────────────── small validators ─────────────────────────
const clip = (s, n) => { s = String(s ?? ''); return s.length > n ? s.slice(0, n - 1) + '…' : s; };
const bool = (v, d) => typeof v === 'boolean' ? v : d;
const int = (v, d, lo, hi) => { const n = Math.round(Number(v)); return Number.isFinite(n) && v !== '' && v !== null ? Math.min(hi, Math.max(lo, n)) : d; };
const str = (v, d, n) => typeof v === 'string' ? v.trim().slice(0, n) : d;
const ids = (a, d) => Array.isArray(a) ? [...new Set(a.map(String).filter(x => /^\d{15,22}$/.test(x)))].slice(0, 50) : d;
const isObj = v => v && typeof v === 'object' && !Array.isArray(v);
const URL_RE = /^https?:\/\/[^\s<>"]{3,}$/i;
const validTz = tz => { try { new Intl.DateTimeFormat('en', { timeZone: tz }); return true; } catch { return false; } };
const hex = c => /^#?[0-9a-f]{6}$/i.test(String(c || '')) ? '#' + String(c).replace('#', '').toUpperCase() : null;
const slug = s => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);
const safeText = v => String(v ?? '').replace(/@(everyone|here)/gi, '@\u200b$1'); // values can never ping everyone

// ───────────────────────── settings ─────────────────────────
const DEF_SETTINGS = () => ({
  enabled: false,
  permissions: { allowManageGuild: true, roles: [], users: [] },
  sending: { delayMs: 1500, maxQueue: 200, dedupeMinutes: 60, blockedCooldownHours: 24, requireMember: true, retries: 2, bulkEnabled: false, maxBulk: 100 },
  privacy: { respectOptOut: true, optOutButton: true, optOutLabel: 'Stop DMs from this server' },
  onJoin: { enabled: false, template: 'welcome', delaySec: 0 },
  branding: { serverInvite: '', timezone: 'UTC' },
  variables: {},
  logRetentionDays: 30,
});
// merges a (possibly partial) patch over `base`, clamping every value; returns { s, errors }
function cleanSettings(inp, base = DEF_SETTINGS()) {
  const errors = [], i = isObj(inp) ? inp : {}, b = base, o = DEF_SETTINGS();
  const sub = k => isObj(i[k]) ? i[k] : {};
  o.enabled = bool(i.enabled, b.enabled);
  { const x = sub('permissions'); o.permissions = { allowManageGuild: bool(x.allowManageGuild, b.permissions.allowManageGuild), roles: ids(x.roles, b.permissions.roles), users: ids(x.users, b.permissions.users) }; }
  { const x = sub('sending'), y = b.sending; o.sending = { delayMs: int(x.delayMs, y.delayMs, 500, 60000), maxQueue: int(x.maxQueue, y.maxQueue, 1, 1000), dedupeMinutes: int(x.dedupeMinutes, y.dedupeMinutes, 0, 10080),
    blockedCooldownHours: int(x.blockedCooldownHours, y.blockedCooldownHours, 0, 720), requireMember: bool(x.requireMember, y.requireMember), retries: int(x.retries, y.retries, 0, 3),
    bulkEnabled: bool(x.bulkEnabled, y.bulkEnabled), maxBulk: int(x.maxBulk, y.maxBulk, 1, LIMITS.bulkHard) }; }
  { const x = sub('privacy'), y = b.privacy; o.privacy = { respectOptOut: bool(x.respectOptOut, y.respectOptOut), optOutButton: bool(x.optOutButton, y.optOutButton), optOutLabel: str(x.optOutLabel, y.optOutLabel, 60) || y.optOutLabel }; }
  { const x = sub('onJoin'), y = b.onJoin; o.onJoin = { enabled: bool(x.enabled, y.enabled), template: slug(x.template) || y.template, delaySec: int(x.delaySec, y.delaySec, 0, 600) }; }
  { const x = sub('branding'), y = b.branding; let inv = str(x.serverInvite, y.serverInvite, 300), tz = str(x.timezone, y.timezone, 64) || 'UTC';
    if (inv && !URL_RE.test(inv)) { errors.push('branding.serverInvite must be an http(s) URL'); inv = y.serverInvite; }
    if (!validTz(tz)) { errors.push(`branding.timezone "${tz}" is not a valid IANA time zone`); tz = y.timezone; }
    o.branding = { serverInvite: inv, timezone: tz }; }
  if (isObj(i.variables)) {
    const out = {}; for (const [k, v] of Object.entries(i.variables)) {
      const n = String(k).toLowerCase();
      if (!/^[a-z0-9_]{1,32}$/.test(n)) { errors.push(`variable "${clip(k, 40)}": names use a-z, 0-9 and _ (max 32)`); continue; }
      if (BUILTIN_VARS.includes(n)) { errors.push(`variable "${n}" is built in and cannot be overridden`); continue; }
      if (typeof v !== 'string') { errors.push(`variable "${n}" must be text`); continue; }
      if (Object.keys(out).length >= LIMITS.variables) { errors.push(`max ${LIMITS.variables} custom variables`); break; }
      out[n] = v.slice(0, 500);
    } o.variables = out;
  } else o.variables = { ...b.variables };
  o.logRetentionDays = int(i.logRetentionDays, b.logRetentionDays, 1, 365);
  return { s: o, errors };
}
function readRaw(g) { const r = q('SELECT data FROM dm_settings WHERE guild=?').get(g); if (!r) return null; try { return JSON.parse(r.data); } catch (e) { logErr(`corrupt settings for ${g}, using defaults:`, e.message); return null; } }
function getSettings(g) { const raw = readRaw(g) || {}; const { s } = cleanSettings(raw, DEF_SETTINGS()); s._rev = int(raw._rev, 0, 0, 1e9); s._schema = SCHEMA_VERSION; s._seeded = !!raw._seeded; return s; }
function writeSettings(g, s) { q('INSERT INTO dm_settings(guild,data) VALUES(?,?) ON CONFLICT(guild) DO UPDATE SET data=excluded.data').run(g, JSON.stringify(s)); }
const pub = s => { const { _rev, _schema, _seeded, ...rest } = s; return { ...rest, rev: _rev, schema: _schema }; };

// ───────────────────────── variables (single pass, never recursive, never throws) ─────────────────────────
function fmtDateTime(tz) {
  const d = new Date(); try { return { date: new Intl.DateTimeFormat('en-GB', { timeZone: tz, day: '2-digit', month: 'short', year: 'numeric' }).format(d), time: new Intl.DateTimeFormat('en-GB', { timeZone: tz, hour: '2-digit', minute: '2-digit', timeZoneName: 'short', hour12: false }).format(d) }; }
  catch { return { date: d.toISOString().slice(0, 10), time: d.toISOString().slice(11, 16) + ' UTC' }; }
}
function buildVars(guild, user, s) {
  const dt = fmtDateTime(s.branding.timezone);
  let icon = ''; try { icon = guild?.iconURL?.({ size: 256, extension: 'png' }) || ''; } catch { }
  let invite = s.branding.serverInvite; if (!invite && guild?.vanityURLCode) invite = `https://discord.gg/${guild.vanityURLCode}`;
  const v = { user: user ? `<@${user.id}>` : '@User', username: user?.username ?? 'User', user_id: user?.id ?? '000000000000000000', server: guild?.name ?? 'Your Server', server_name: guild?.name ?? 'Your Server',
    server_icon: icon || (guild ? '' : 'https://cdn.discordapp.com/embed/avatars/0.png'), member_count: String(guild?.memberCount ?? 0), server_invite: invite || (guild ? '' : 'https://discord.gg/example'), date: dt.date, time: dt.time };
  for (const [k, val] of Object.entries(s.variables)) if (!Object.hasOwn(v, k)) v[k] = val;
  for (const k of Object.keys(v)) v[k] = safeText(v[k]).slice(0, 1000);
  return v;
}
// plain=true: for text where mentions do not render (titles, footers, labels) {user} becomes the username
const fill = (t, v, plain = false) => String(t ?? '').replace(/\{([a-z0-9_]{1,32})\}/gi, (m, k) => { k = k.toLowerCase(); if (plain && k === 'user') return v.username; return Object.hasOwn(v, k) ? v[k] : m; });

// ───────────────────────── templates: validation / cleaning ─────────────────────────
const DEF_EMBED = () => ({ enabled: true, title: '', description: '', color: '#5865F2', url: '', author: { name: '', iconUrl: '', url: '' }, footer: { text: '', iconUrl: '' }, thumbnail: '', image: '', timestamp: false, fields: [] });
const DEF_TEMPLATE = () => ({ id: '', name: 'Untitled', kind: 'custom', enabled: true, content: '', embed: DEF_EMBED(), buttons: [], createdAt: 0, updatedAt: 0 });
function cleanTemplate(inp, ctx = {}) {
  const errors = [], warnings = [], i = isObj(inp) ? inp : {}, base = ctx.existing || DEF_TEMPLATE();
  const settings = ctx.settings || DEF_SETTINGS(), sample = buildVars(null, null, settings);
  const err = (p, m) => errors.push(`${p}: ${m}`);
  const text = (v, d, max, path, req = false) => { if (v === undefined || v === null) return d; if (typeof v !== 'string') { err(path, 'must be text'); return d; } if (v.length > max) { err(path, `max ${max} characters (got ${v.length})`); return v.slice(0, max); } if (req && !v.trim()) err(path, 'required'); return v; };
  const url = (v, d, max, path) => { if (v === undefined || v === null) return d; v = String(v).trim(); if (!v) return ''; if (v.length > max + 200) { err(path, 'too long'); return ''; }
    const r = fill(v, sample); if (!URL_RE.test(r) || r.length > max) { err(path, 'must be a valid http(s) URL' + (r.length > max ? ` of at most ${max} characters` : '')); return ''; } return v; };
  const t = DEF_TEMPLATE();
  t.name = text(i.name, base.name, LIMITS.name, 'name', true).trim() || base.name;
  t.kind = KINDS.includes(i.kind) ? i.kind : (i.kind === undefined ? base.kind : (err('kind', `must be one of ${KINDS.join(', ')}`), base.kind));
  t.enabled = bool(i.enabled, base.enabled);
  t.content = text(i.content, base.content, LIMITS.content, 'content');
  const e = isObj(i.embed) ? i.embed : {}, be = base.embed, oe = t.embed;
  oe.enabled = bool(e.enabled, be.enabled);
  oe.title = text(e.title, be.title, LIMITS.title, 'embed.title'); oe.description = text(e.description, be.description, LIMITS.description, 'embed.description');
  if (e.color !== undefined) { const c = hex(e.color); if (!c) err('embed.color', 'must be a hex color like #5865F2'); oe.color = c || be.color; } else oe.color = be.color;
  oe.url = url(e.url, be.url, LIMITS.url, 'embed.url');
  { const a = isObj(e.author) ? e.author : {}; oe.author = { name: text(a.name, be.author.name, LIMITS.author, 'embed.author.name'), iconUrl: url(a.iconUrl, be.author.iconUrl, LIMITS.url, 'embed.author.iconUrl'), url: url(a.url, be.author.url, LIMITS.url, 'embed.author.url') }; }
  { const f = isObj(e.footer) ? e.footer : {}; oe.footer = { text: text(f.text, be.footer.text, LIMITS.footer, 'embed.footer.text'), iconUrl: url(f.iconUrl, be.footer.iconUrl, LIMITS.url, 'embed.footer.iconUrl') }; }
  oe.thumbnail = url(e.thumbnail, be.thumbnail, LIMITS.url, 'embed.thumbnail'); oe.image = url(e.image, be.image, LIMITS.url, 'embed.image'); oe.timestamp = bool(e.timestamp, be.timestamp);
  if (e.fields !== undefined) {
    if (!Array.isArray(e.fields)) err('embed.fields', 'must be a list'); else {
      if (e.fields.length > LIMITS.fields) err('embed.fields', `max ${LIMITS.fields} fields`);
      oe.fields = e.fields.slice(0, LIMITS.fields).map((f, n) => ({ name: text(f?.name, '', LIMITS.fieldName, `embed.fields[${n}].name`), value: text(f?.value, '', LIMITS.fieldValue, `embed.fields[${n}].value`), inline: !!f?.inline }))
        .filter((f, n) => { if (!f.name.trim() && !f.value.trim()) return false; if (!f.name.trim() || !f.value.trim()) { err(`embed.fields[${n}]`, 'needs both a name and a value'); return false; } return true; });
    }
  } else oe.fields = structuredClone(be.fields);
  if (e.fields === undefined && !Array.isArray(be.fields)) oe.fields = [];
  { const len = s => String(s || '').length; const total = len(oe.title) + len(oe.description) + len(oe.author.name) + len(oe.footer.text) + oe.fields.reduce((n, f) => n + len(f.name) + len(f.value), 0);
    if (total > LIMITS.embedTotal) err('embed', `combined text is ${total} characters; Discord allows ${LIMITS.embedTotal}`); }
  // link buttons
  if (i.buttons !== undefined) {
    if (!Array.isArray(i.buttons)) err('buttons', 'must be a list'); else {
      if (i.buttons.length > LIMITS.buttons) err('buttons', `max ${LIMITS.buttons} buttons (${LIMITS.perRow} per row, ${LIMITS.rows} rows)`);
      const seen = new Set();
      t.buttons = i.buttons.slice(0, LIMITS.buttons).map((b, n) => {
        const p = `buttons[${n}]`; let id = slug(b?.id) || `btn-${n + 1}`; while (seen.has(id)) id += '-' + crypto.randomBytes(2).toString('hex'); seen.add(id);
        const label = text(b?.label, '', LIMITS.label, `${p}.label`), emoji = String(b?.emoji ?? '').trim();
        if (emoji && !theme.isValidEmoji(emoji)) err(`${p}.emoji`, 'must be a unicode emoji or <:name:id>');
        if (!label.trim() && !emoji) err(p, 'needs a label or an emoji');
        const u = url(b?.url, '', LIMITS.buttonUrl, `${p}.url`); if (!u && b?.url !== undefined && String(b.url).trim() === '') err(`${p}.url`, 'required');
        return { id, label, emoji: emoji && theme.isValidEmoji(emoji) ? emoji : '', url: u, enabled: bool(b?.enabled, true), order: int(b?.order, n, 0, 1000) };
      });
    }
  } else t.buttons = structuredClone(base.buttons || []);
  const hasContent = t.content.trim() || (oe.enabled && (oe.title.trim() || oe.description.trim() || oe.fields.length || oe.image || oe.thumbnail || oe.author.name.trim() || oe.footer.text.trim()));
  if (!hasContent) err('template', 'needs message content or an embed with some text/image');
  t.createdAt = base.createdAt || 0; t.updatedAt = base.updatedAt || 0; t.id = base.id || '';
  return { t, errors, warnings };
}
// → Discord message JSON, with every variable resolved. Never throws.
function buildPayload(t, vars, s, { guildId = null, optOut = true } = {}) {
  const warnings = [], errors = [], payload = { allowedMentions: { parse: [] } };
  const u = (v, max = LIMITS.url, what = 'url') => { const r = fill(v, vars).trim(); if (!r) return null; if (!URL_RE.test(r) || r.length > max) { warnings.push(`${what} dropped: "${clip(r, 60)}" is not a valid URL`); return null; } return r; };
  const content = clip(fill(t.content, vars), LIMITS.content); if (content.trim()) payload.content = content;
  const e = t.embed;
  if (e.enabled) {
    const o = {}, title = fill(e.title, vars, true).trim(), desc = fill(e.description, vars).trim();
    if (title) o.title = clip(title, LIMITS.title); if (desc) o.description = clip(desc, LIMITS.description);
    const col = hex(e.color); if (col) o.color = parseInt(col.slice(1), 16);
    const eu = u(e.url, LIMITS.url, 'embed url'); if (eu && o.title) o.url = eu;
    const an = fill(e.author.name, vars, true).trim(); if (an) { o.author = { name: clip(an, LIMITS.author) }; const ai = u(e.author.iconUrl, LIMITS.url, 'author icon'), au = u(e.author.url, LIMITS.url, 'author url'); if (ai) o.author.icon_url = ai; if (au) o.author.url = au; }
    const ft = fill(e.footer.text, vars, true).trim(); if (ft) { o.footer = { text: clip(ft, LIMITS.footer) }; const fi = u(e.footer.iconUrl, LIMITS.url, 'footer icon'); if (fi) o.footer.icon_url = fi; }
    const th = u(e.thumbnail, LIMITS.url, 'thumbnail'), im = u(e.image, LIMITS.url, 'image'); if (th) o.thumbnail = { url: th }; if (im) o.image = { url: im };
    if (e.timestamp) o.timestamp = new Date().toISOString();
    const fields = (e.fields || []).map(f => ({ name: clip(fill(f.name, vars, true).trim(), LIMITS.fieldName), value: clip(fill(f.value, vars).trim(), LIMITS.fieldValue), inline: !!f.inline })).filter(f => f.name && f.value).slice(0, LIMITS.fields);
    if (fields.length) o.fields = fields;
    const total = (o.title || '').length + (o.description || '').length + (o.author?.name || '').length + (o.footer?.text || '').length + (o.fields || []).reduce((n, f) => n + f.name.length + f.value.length, 0);
    if (total > LIMITS.embedTotal) errors.push(`Embed is ${total} characters after variables were filled in (limit ${LIMITS.embedTotal})`);
    if (Object.keys(o).some(k => k !== 'color')) payload.embeds = [o];
  }
  const btns = [];
  for (const b of [...(t.buttons || [])].filter(b => b.enabled).sort((a, b) => a.order - b.order)) {
    const url = u(b.url, LIMITS.buttonUrl, `button "${clip(b.label, 30)}"`); if (!url) continue;
    const label = clip(fill(b.label, vars, true).trim(), LIMITS.label); let emoji = null;
    if (b.emoji) { const ce = theme.toComponentEmoji(b.emoji); if (ce.id && CLIENT?.emojis?.cache && !CLIENT.emojis.cache.has(ce.id)) warnings.push(`emoji ${b.emoji} is not usable by the bot, button sent without it`); else emoji = ce; }
    if (!label && !emoji) { warnings.push('a button had no label or emoji after variables were filled in and was skipped'); continue; }
    btns.push({ type: 2, style: 5, url, ...(label ? { label } : {}), ...(emoji ? { emoji } : {}) });
  }
  const rows = []; for (let n = 0; n < btns.length && rows.length < LIMITS.rows; n += LIMITS.perRow) rows.push({ type: 1, components: btns.slice(n, n + LIMITS.perRow) });
  if (optOut && s.privacy.optOutButton && guildId) {
    const ob = { type: 2, style: 2, label: s.privacy.optOutLabel, custom_id: `dm:optout:${guildId}` };
    if (rows.length && rows.at(-1).components.length < LIMITS.perRow) rows.at(-1).components.push(ob); else if (rows.length < LIMITS.rows) rows.push({ type: 1, components: [ob] }); else warnings.push('no room left for the opt-out button');
  }
  if (rows.length) payload.components = rows;
  if (!payload.content && !payload.embeds) errors.push('The message is empty after variables were filled in');
  return { payload, warnings, errors };
}

// ───────────────────────── template storage + versioned config ─────────────────────────
const readTemplate = (g, id) => { const r = q('SELECT data FROM dm_templates WHERE guild=? AND id=?').get(g, id); if (!r) return null; try { return JSON.parse(r.data); } catch { return null; } };
const writeTemplate = (g, t) => q('INSERT INTO dm_templates(guild,id,data) VALUES(?,?,?) ON CONFLICT(guild,id) DO UPDATE SET data=excluded.data').run(g, t.id, JSON.stringify(t));
function seedDefaults(g) {
  const now = Date.now(), mk = (id, name, kind, content, embed, buttons = []) => ({ ...DEF_TEMPLATE(), id, name, kind, content, embed: { ...DEF_EMBED(), ...embed }, buttons, createdAt: now, updatedAt: now });
  const T = [
    mk('welcome', 'Welcome DM', 'welcome', '', { title: 'Welcome to {server}!', description: 'Hey **{username}**, glad to have you in **{server_name}**.\nYou are member **#{member_count}**. Take a look at the rules and say hi!', footer: { text: '{server_name}', iconUrl: '{server_icon}' }, thumbnail: '{server_icon}', timestamp: true },
      [{ id: 'join', label: 'Open the server', emoji: '', url: '{server_invite}', enabled: false, order: 0 }]),
    mk('verification', 'Verification DM', 'verification', '', { title: 'Verify your account', description: 'Hi {username}, to get access to **{server}** please complete verification in the verification channel.', color: '#57F287', footer: { text: 'Sent on {date} at {time}', iconUrl: '' } }),
    mk('rules', 'Rules DM', 'rules', '', { title: 'Rules of {server}', description: '1. Be respectful.\n2. No spam or advertising.\n3. Follow Discord\'s Terms of Service.\n\nBreaking the rules can lead to a mute, kick or ban.', color: '#ED4245', footer: { text: '{server_name}', iconUrl: '' } }),
    mk('announcement', 'Announcement DM', 'announcement', '', { title: 'Announcement', description: 'Hello {username}! Write your announcement here.', color: '#FEE75C', author: { name: '{server_name}', iconUrl: '{server_icon}', url: '' }, timestamp: true }),
    mk('custom', 'Custom DM', 'custom', 'Hi {username}, this is a custom message from **{server_name}**.', { enabled: false }),
    mk('staff-notification', 'Staff notification DM', 'staff_notification', '', { title: 'Staff notice', description: 'Hello {username}, there is something that needs your attention in **{server}**.', color: '#9B59B6', footer: { text: '{server_name} staff', iconUrl: '' }, timestamp: true }),
    mk('support-notification', 'Support notification DM', 'support_notification', '', { title: 'Support update', description: 'Hi {username}, there is an update on your support request in **{server}**.', color: '#3498DB', footer: { text: '{server_name} support', iconUrl: '' }, timestamp: true }),
  ];
  db.raw.transaction(() => { for (const t of T) if (!readTemplate(g, t.id)) writeTemplate(g, t); const s = readRaw(g) || {}; writeSettings(g, { ...s, _seeded: true }); })();
}
function listTemplates(g) {
  if (!getSettings(g)._seeded) seedDefaults(g);
  return q('SELECT data FROM dm_templates WHERE guild=?').all(g).map(r => { try { return JSON.parse(r.data); } catch { return null; } }).filter(Boolean).sort((a, b) => a.createdAt - b.createdAt || a.name.localeCompare(b.name));
}
const getTemplate = (g, id) => { if (!getSettings(g)._seeded) seedDefaults(g); return readTemplate(g, slug(id)); };
function snapshot(g, by, label) {
  const data = JSON.stringify({ settings: pub(getSettings(g)), templates: listTemplates(g) });
  q('INSERT INTO dm_history(guild,rev,ts,user,label,data) VALUES(?,?,?,?,?,?)').run(g, getSettings(g)._rev, Date.now(), by || null, String(label).slice(0, 120), data);
  q('DELETE FROM dm_history WHERE guild=? AND id NOT IN (SELECT id FROM dm_history WHERE guild=? ORDER BY id DESC LIMIT ?)').run(g, g, LIMITS.history);
}
function touch(g) { const raw = readRaw(g) || {}; writeSettings(g, { ...raw, _rev: int(raw._rev, 0, 0, 1e9) + 1 }); }
const audit = (g, by, change) => { try { db.audit(g, by, 'dm', change); } catch { } };

// ───────────────────────── API: settings ─────────────────────────
function updateSettings(g, patch, by = null) {
  const cur = getSettings(g); const { s, errors } = cleanSettings(patch, cur);
  if (errors.length) return { ok: false, errors };
  snapshot(g, by, 'settings update');
  const raw = readRaw(g) || {}; writeSettings(g, { ...s, _rev: cur._rev + 1, _seeded: !!raw._seeded || cur._seeded });
  audit(g, by, `settings updated (rev ${cur._rev + 1})`); return { ok: true, settings: pub(getSettings(g)), errors: [] };
}
function resetSettings(g, by = null) { snapshot(g, by, 'settings reset'); const cur = getSettings(g); writeSettings(g, { ...DEF_SETTINGS(), _rev: cur._rev + 1, _seeded: cur._seeded }); audit(g, by, 'settings reset to defaults'); return { ok: true, settings: pub(getSettings(g)) }; }

// ───────────────────────── API: templates ─────────────────────────
function saveTemplate(g, input, by = null) {
  const list = listTemplates(g), want = slug(input?.id), existing = want ? list.find(t => t.id === want) : null;
  if (!existing && list.length >= LIMITS.templates) return { ok: false, errors: [`max ${LIMITS.templates} templates per server`] };
  const { t, errors, warnings } = cleanTemplate(input, { existing, settings: getSettings(g) });
  if (errors.length) return { ok: false, errors, warnings };
  if (!existing) { let id = want || slug(t.name) || 'template'; while (list.some(x => x.id === id)) id = `${id.slice(0, 34)}-${crypto.randomBytes(2).toString('hex')}`; t.id = id; t.createdAt = Date.now(); }
  t.updatedAt = Date.now(); snapshot(g, by, `template ${existing ? 'edit' : 'create'}: ${t.id}`); writeTemplate(g, t); touch(g); audit(g, by, `template ${existing ? 'edited' : 'created'}: ${t.id}`);
  return { ok: true, template: t, errors: [], warnings };
}
function duplicateTemplate(g, id, by = null) {
  const src = getTemplate(g, id); if (!src) return { ok: false, errors: ['Template not found'] };
  const copy = structuredClone(src); delete copy.id; copy.name = clip(`${src.name} (copy)`, LIMITS.name); return saveTemplate(g, copy, by);
}
function deleteTemplate(g, id, by = null) {
  id = slug(id); if (!getTemplate(g, id)) return { ok: false, errors: ['Template not found'] };
  const S = getSettings(g); if (S.onJoin.enabled && S.onJoin.template === id) return { ok: false, errors: ['This template is used by the join DM. Pick another template first.'] };
  snapshot(g, by, `template delete: ${id}`); q('DELETE FROM dm_templates WHERE guild=? AND id=?').run(g, id); touch(g); audit(g, by, `template deleted: ${id}`); return { ok: true };
}
// preview: nothing is sent. `tpl` is a template id or an unsaved template object from the editor.
function preview(g, tpl, userId = null) {
  const guild = CLIENT?.guilds?.cache?.get(g) || null, user = userId ? (CLIENT?.users?.cache?.get(userId) || null) : null, s = getSettings(g);
  let t; if (typeof tpl === 'string') { t = getTemplate(g, tpl); if (!t) return { ok: false, errors: ['Template not found'] }; }
  else { const c = cleanTemplate(tpl, { settings: s }); if (c.errors.length) return { ok: false, errors: c.errors, warnings: c.warnings }; t = c.t; }
  const vars = buildVars(guild, user, s), r = buildPayload(t, vars, s, { guildId: g });
  return { ok: !r.errors.length, payload: r.payload, variables: vars, warnings: r.warnings, errors: r.errors };
}

// ───────────────────────── delivery: queue, retries, opt-out, dedupe, logging ─────────────────────────
const sleep = ms => new Promise(r => setTimeout(r, ms));
const QUEUE = []; let pumping = false, pausedUntil = 0, lastSend = 0; const INFLIGHT = new Set();
function enqueue(fn, delayMs, maxQueue) {
  return new Promise(resolve => { if (QUEUE.length >= maxQueue) return resolve({ ok: false, status: 'failed', error: 'Send queue is full, try again shortly' }); QUEUE.push({ fn, delayMs, resolve }); pump(); });
}
async function pump() {
  if (pumping) return; pumping = true;
  try {
    while (QUEUE.length) {
      const job = QUEUE.shift(); const wait = Math.max(pausedUntil - Date.now(), job.delayMs - (Date.now() - lastSend), 0); if (wait) await sleep(wait);
      try { job.resolve(await job.fn()); } catch (e) { logErr('queue job crashed:', e); job.resolve({ ok: false, status: 'failed', error: 'Internal error' }); }
      lastSend = Date.now();
    }
  } finally { pumping = false; }
}
// maps Discord errors to a status. Retry ONLY for 5xx server errors where the message was not created; never for 4xx / unknown / timeouts.
function classify(e) {
  const code = typeof e?.code === 'number' ? e.code : null, http = e?.status ?? e?.httpStatus ?? null;
  if (code === 50007) return { status: 'blocked', code, error: 'User has DMs closed or has blocked the bot' };
  if (code === 10013 || code === 10007) return { status: 'unavailable', code, error: 'Unknown user' };
  if (code === 40003) return { status: 'ratelimited', code, error: 'Opening DMs too fast; sending paused for 60s', pause: 60000 };
  if (http === 429) return { status: 'ratelimited', code, error: 'Rate limited by Discord', pause: 30000 };
  if (http >= 500 && http !== 501) return { status: 'failed', code, error: `Discord server error (${http})`, retry: true };
  return { status: 'failed', code, error: clip(e?.message || 'Unknown error', 200) };
}
async function sendWithRetry(user, payload, retries) {
  for (let a = 0; ; a++) {
    try { await user.send(payload); return { ok: true, status: 'sent' }; }
    catch (e) { const c = classify(e); if (c.pause) pausedUntil = Math.max(pausedUntil, Date.now() + c.pause); if (c.retry && a < retries) { await sleep(1000 * 2 ** a + Math.random() * 300); continue; } return { ok: false, ...c }; }
  }
}
function record(g, user, template, key, status, extra = {}) {
  try { q('INSERT INTO dm_log(guild,user,template,key,status,code,error,by,source,test,at) VALUES(?,?,?,?,?,?,?,?,?,?,?)').run(g, user, template || null, key || null, status, extra.code ?? null, extra.error ? clip(extra.error, 300) : null, extra.by || null, extra.source || 'manual', extra.test ? 1 : 0, Date.now()); }
  catch (e) { logErr('could not write delivery log:', e.message); }
}
function optState(g, user, s) {
  const r = q('SELECT reason, at FROM dm_optout WHERE guild=? AND user=?').get(g, user); if (!r) return null;
  if (r.reason === 'user') return 'user';
  if (r.reason === 'blocked') { if (Date.now() - r.at < s.sending.blockedCooldownHours * 3600e3) return 'blocked'; q('DELETE FROM dm_optout WHERE guild=? AND user=? AND reason=?').run(g, user, 'blocked'); }
  return null;
}
function setOptOut(g, user, on, reason = 'user') {
  if (on) q("INSERT INTO dm_optout(guild,user,reason,at) VALUES(?,?,?,?) ON CONFLICT(guild,user) DO UPDATE SET reason=CASE WHEN dm_optout.reason='user' THEN 'user' ELSE excluded.reason END, at=excluded.at").run(g, user, reason, Date.now());
  else q('DELETE FROM dm_optout WHERE guild=? AND user=?').run(g, user);
  return { ok: true };
}
const listOptOuts = (g, limit = 100) => q("SELECT user, reason, at FROM dm_optout WHERE guild=? ORDER BY at DESC LIMIT ?").all(g, int(limit, 100, 1, 1000));
function canSend(g, member) {
  if (!member) return false; const s = getSettings(g), p = member.permissions;
  if (p?.has?.(P.Administrator)) return true; if (s.permissions.allowManageGuild && p?.has?.(P.ManageGuild)) return true;
  return s.permissions.users.includes(member.id) || s.permissions.roles.some(r => member.roles?.cache?.has?.(r));
}
// the one delivery entry point. Resolves { ok, status, error? } and never throws.
async function send(g, userId, tplRef, o = {}) {
  const { by = null, test = false, source = 'manual', member: preMember = null, checkMember = null, delayMs = 0 } = o;
  try {
    const guild = CLIENT?.guilds?.cache?.get(g); if (!guild) return { ok: false, status: 'invalid', error: 'The bot is not in that server' };
    if (!/^\d{15,22}$/.test(String(userId))) return { ok: false, status: 'invalid', error: 'Invalid user ID' };
    const s = getSettings(g); if (!s.enabled && !test) return { ok: false, status: 'disabled', error: 'The DM system is disabled for this server' };
    let t = typeof tplRef === 'string' ? getTemplate(g, tplRef) : null;
    if (isObj(tplRef)) { const c = cleanTemplate(tplRef, { settings: s }); if (c.errors.length) return { ok: false, status: 'invalid', error: c.errors[0] }; t = c.t; t.id ||= 'adhoc'; }
    if (!t) return { ok: false, status: 'invalid', error: 'Template not found' };
    if (!t.enabled && !test) return { ok: false, status: 'disabled', error: 'This template is disabled' };
    const tid = t.id || 'adhoc', ex = { by, source, test };
    if (checkMember && !canSend(g, checkMember)) { record(g, userId, tid, null, 'forbidden', { ...ex, error: 'Sender lacks permission' }); return { ok: false, status: 'forbidden', error: 'You are not allowed to send DMs' }; }
    const member = preMember || guild.members.cache.get(userId) || await guild.members.fetch(userId).catch(() => null);
    if (!member && s.sending.requireMember) { record(g, userId, tid, null, 'unavailable', { ...ex, error: 'User is not a member of this server' }); return { ok: false, status: 'unavailable', error: 'User is not a member of this server' }; }
    const user = member?.user || await CLIENT.users.fetch(userId).catch(() => null);
    if (!user) { record(g, userId, tid, null, 'unavailable', { ...ex, error: 'Unknown user' }); return { ok: false, status: 'unavailable', error: 'Unknown user' }; }
    if (user.bot) { record(g, userId, tid, null, 'skipped', { ...ex, error: 'Bots cannot receive DMs' }); return { ok: false, status: 'skipped', error: 'Bots cannot receive DMs' }; }
    const built = buildPayload(t, buildVars(guild, user, s), s, { guildId: g });
    if (built.errors.length) { record(g, userId, tid, null, 'invalid', { ...ex, error: built.errors[0] }); return { ok: false, status: 'invalid', error: built.errors[0], warnings: built.warnings }; }
    const key = crypto.createHash('sha1').update(`${g}|${userId}|${tid}|${JSON.stringify(built.payload, (k, v) => k === 'timestamp' ? undefined : v)}`).digest('hex');
    if (!test) {
      if (s.privacy.respectOptOut && optState(g, userId, s) === 'user') { record(g, userId, tid, key, 'optedout', { ...ex, error: 'User opted out' }); return { ok: false, status: 'optedout', error: 'User opted out of DMs from this server' }; }
      if (optState(g, userId, s) === 'blocked') { record(g, userId, tid, key, 'skipped', { ...ex, error: 'DMs were blocked recently; not retrying yet' }); return { ok: false, status: 'skipped', error: 'DMs were blocked recently; not retrying yet' }; }
      const dup = s.sending.dedupeMinutes > 0 && (INFLIGHT.has(key) || q("SELECT 1 x FROM dm_log WHERE key=? AND status='sent' AND test=0 AND at>? LIMIT 1").get(key, Date.now() - s.sending.dedupeMinutes * 60000));
      if (dup) { record(g, userId, tid, key, 'duplicate', { ...ex, error: 'Identical message already sent recently' }); return { ok: false, status: 'duplicate', error: 'Identical message already sent recently' }; }
    }
    INFLIGHT.add(key);
    try {
      const r = await enqueue(() => sendWithRetry(user, built.payload, s.sending.retries), Math.max(s.sending.delayMs, delayMs), s.sending.maxQueue);
      if (r.status === 'blocked' && !test) setOptOut(g, userId, true, 'blocked');
      record(g, userId, tid, key, r.status, { ...ex, code: r.code, error: r.error }); return { ...r, warnings: built.warnings };
    } finally { INFLIGHT.delete(key); }
  } catch (e) { logErr('send failed:', e); return { ok: false, status: 'failed', error: 'Internal error' }; }
}
const sendTest = (g, userId, tpl, by = null) => send(g, userId, tpl, { by: by || userId, test: true, source: 'test' });
const BATCHES = new Map();
// bulk sending is OFF unless the server enables it; capped, de-duplicated and paced by the same queue. background:true returns a batch id to poll.
async function sendMany(g, userIds, tplRef, o = {}) {
  const s = getSettings(g); if (!s.sending.bulkEnabled) return { ok: false, errors: ['Bulk sending is disabled in this server\'s DM settings'] };
  const list = [...new Set((userIds || []).map(String))]; if (!list.length) return { ok: false, errors: ['No recipients'] };
  if (list.length > s.sending.maxBulk) return { ok: false, errors: [`Max ${s.sending.maxBulk} recipients per bulk send`] };
  const b = { id: crypto.randomBytes(6).toString('hex'), guild: g, total: list.length, done: 0, counts: {}, finished: false, startedAt: Date.now() }; BATCHES.set(b.id, b);
  const run = (async () => { for (const u of list) { const r = await send(g, u, tplRef, { by: o.by, source: 'bulk', delayMs: o.delayMs }); b.counts[r.status] = (b.counts[r.status] || 0) + 1; b.done++; } b.finished = true; setTimeout(() => BATCHES.delete(b.id), 3600e3).unref?.(); })();
  if (o.background) return { ok: true, batchId: b.id, total: b.total }; await run; return { ok: true, total: b.total, counts: b.counts };
}
const batchStatus = id => BATCHES.get(id) || null;
const latestBatch = g => [...BATCHES.values()].filter(b => b.guild === g).sort((a, b) => b.startedAt - a.startedAt)[0] || null;

// ───────────────────────── statistics / history / error logs ─────────────────────────
function stats(g, days = 30) {
  days = int(days, 30, 1, 365); const since = Date.now() - days * 864e5, by = {};
  for (const r of q('SELECT status, COUNT(*) n FROM dm_log WHERE guild=? AND test=0 AND at>=? GROUP BY status').all(g, since)) by[r.status] = r.n;
  const sent = by.sent || 0, failed = FAIL.reduce((n, k) => n + (by[k] || 0), 0), skipped = SKIP.reduce((n, k) => n + (by[k] || 0), 0);
  const daily = {}; for (const r of q("SELECT strftime('%Y-%m-%d', at/1000, 'unixepoch') d, status, COUNT(*) n FROM dm_log WHERE guild=? AND test=0 AND at>=? GROUP BY d, status").all(g, since)) { const x = daily[r.d] ||= { date: r.d, sent: 0, failed: 0, skipped: 0 }; if (r.status === 'sent') x.sent += r.n; else if (FAIL.includes(r.status)) x.failed += r.n; else x.skipped += r.n; }
  const tpl = q('SELECT template, status, COUNT(*) n FROM dm_log WHERE guild=? AND test=0 AND at>=? GROUP BY template, status').all(g, since), byTemplate = {};
  for (const r of tpl) { const x = byTemplate[r.template || '?'] ||= { template: r.template, sent: 0, failed: 0, skipped: 0 }; if (r.status === 'sent') x.sent += r.n; else if (FAIL.includes(r.status)) x.failed += r.n; else x.skipped += r.n; }
  const topErrors = q(`SELECT code, error, COUNT(*) n FROM dm_log WHERE guild=? AND test=0 AND at>=? AND status IN (${FAIL.map(() => '?').join(',')}) GROUP BY code, error ORDER BY n DESC LIMIT 10`).all(g, since, ...FAIL);
  return { days, sent, failed, skipped, attempted: sent + failed, successRate: sent + failed ? Math.round(sent / (sent + failed) * 1000) / 10 : null, byStatus: by, daily: Object.values(daily).sort((a, b) => a.date.localeCompare(b.date)), byTemplate: Object.values(byTemplate), topErrors, queued: QUEUE.length };
}
function history(g, o = {}) {
  const w = ['guild=?'], a = [g]; if (o.status) { w.push('status=?'); a.push(String(o.status)); } if (o.user) { w.push('user=?'); a.push(String(o.user)); } if (o.template) { w.push('template=?'); a.push(String(o.template)); } if (!o.includeTests) w.push('test=0');
  const rows = q(`SELECT id, user, template, status, code, error, by, source, test, at FROM dm_log WHERE ${w.join(' AND ')} ORDER BY id DESC LIMIT ? OFFSET ?`).all(...a, int(o.limit, 50, 1, 200), int(o.offset, 0, 0, 1e7));
  return { rows, total: q(`SELECT COUNT(*) n FROM dm_log WHERE ${w.join(' AND ')}`).get(...a).n };
}
const errorLog = (g, limit = 50, offset = 0) => { const r = q(`SELECT id, user, template, status, code, error, by, source, test, at FROM dm_log WHERE guild=? AND status IN (${FAIL.map(() => '?').join(',')}) ORDER BY id DESC LIMIT ? OFFSET ?`).all(g, ...FAIL, int(limit, 50, 1, 200), int(offset, 0, 0, 1e7)); return { rows: r }; };
const clearHistory = (g, by = null) => { const n = q('DELETE FROM dm_log WHERE guild=?').run(g).changes; audit(g, by, `delivery history cleared (${n} rows)`); return { ok: true, deleted: n }; };
function purgeOld() { try { for (const r of q('SELECT guild, data FROM dm_settings').all()) { const d = int((() => { try { return JSON.parse(r.data).logRetentionDays; } catch { return 30; } })(), 30, 1, 365); q('DELETE FROM dm_log WHERE guild=? AND at<?').run(r.guild, Date.now() - d * 864e5); } } catch (e) { logErr('purge failed:', e.message); } }

// ───────────────────────── import / export / versions ─────────────────────────
function exportConfig(g) { return { schema: 'dm-config', schemaVersion: SCHEMA_VERSION, rev: getSettings(g)._rev, exportedAt: new Date().toISOString(), settings: pub(getSettings(g)), templates: listTemplates(g) }; }
// atomic: everything is validated first; nothing is written if anything is wrong. mode: 'replace' (default) | 'merge'
function importConfig(g, json, { mode = 'replace', by = null } = {}) {
  let c = json; if (typeof c === 'string') { if (c.length > 1e6) return { ok: false, errors: ['File is too large (max 1 MB)'] }; try { c = JSON.parse(c); } catch (e) { return { ok: false, errors: ['Not valid JSON: ' + e.message] }; } }
  if (!isObj(c) || c.schema !== 'dm-config') return { ok: false, errors: ['This is not a dm.js configuration export'] };
  if (!Number.isInteger(c.schemaVersion) || c.schemaVersion < 1) return { ok: false, errors: ['Missing schemaVersion'] };
  if (c.schemaVersion > SCHEMA_VERSION) return { ok: false, errors: [`Export is schema v${c.schemaVersion}; this bot understands up to v${SCHEMA_VERSION}. Update the bot first.`] };
  // (future: if (c.schemaVersion < SCHEMA_VERSION) c = migrate(c) — add one step per version bump here)
  const cur = getSettings(g), errors = [], settingsIn = isObj(c.settings) ? c.settings : {};
  const base = mode === 'merge' ? cur : DEF_SETTINGS(), { s, errors: se } = cleanSettings(settingsIn, base); errors.push(...se);
  const tin = Array.isArray(c.templates) ? c.templates : []; if (tin.length > LIMITS.templates) errors.push(`max ${LIMITS.templates} templates`);
  const out = [], seen = new Set();
  for (const [n, raw] of tin.slice(0, LIMITS.templates).entries()) {
    const id = slug(raw?.id) || slug(raw?.name); if (!id) { errors.push(`templates[${n}]: missing id/name`); continue; } if (seen.has(id)) { errors.push(`templates[${n}]: duplicate id "${id}"`); continue; } seen.add(id);
    const r = cleanTemplate(raw, { settings: s }); if (r.errors.length) { errors.push(...r.errors.map(e => `template "${id}": ${e}`)); continue; }
    r.t.id = id; r.t.createdAt = int(raw.createdAt, Date.now(), 0, 4e12); r.t.updatedAt = Date.now(); out.push(r.t);
  }
  if (errors.length) return { ok: false, errors };
  snapshot(g, by, `import (${mode})`);
  db.raw.transaction(() => {
    if (mode !== 'merge') q('DELETE FROM dm_templates WHERE guild=?').run(g);
    for (const t of out) writeTemplate(g, t);
    writeSettings(g, { ...s, _rev: cur._rev + 1, _seeded: true });
  })();
  audit(g, by, `configuration imported (${mode}, ${out.length} templates)`); return { ok: true, templates: out.length, settings: pub(getSettings(g)) };
}
const listVersions = g => q('SELECT id, rev, ts, user, label FROM dm_history WHERE guild=? ORDER BY id DESC').all(g);
function restoreVersion(g, id, by = null) {
  const r = q('SELECT data FROM dm_history WHERE guild=? AND id=?').get(g, int(id, 0, 0, 1e12)); if (!r) return { ok: false, errors: ['Version not found'] };
  let d; try { d = JSON.parse(r.data); } catch { return { ok: false, errors: ['Stored version is corrupt'] }; }
  return importConfig(g, { schema: 'dm-config', schemaVersion: SCHEMA_VERSION, settings: d.settings, templates: d.templates }, { mode: 'replace', by });
}

// ───────────────────────── slash / prefix command: /dm ─────────────────────────
const data = new S().setName('dm').setDescription('DM system: templates, sending, stats').setDefaultMemberPermissions(P.ManageGuild)
  .addSubcommand(c => c.setName('status').setDescription('Show the DM system status'))
  .addSubcommand(c => c.setName('toggle').setDescription('Enable or disable the DM system').addBooleanOption(o => o.setName('enabled').setDescription('On or off').setRequired(true)))
  .addSubcommand(c => c.setName('send').setDescription('DM a template to one member, or to everyone if no member is given').addStringOption(o => o.setName('template').setDescription('Template id (see /dm templates)').setRequired(true)).addUserOption(o => o.setName('user').setDescription('One member (leave empty to DM everyone)')).addRoleOption(o => o.setName('role').setDescription('Everyone mode: only members with this role')).addBooleanOption(o => o.setName('confirm').setDescription('Everyone mode: set true to confirm')))
  .addSubcommand(c => c.setName('test').setDescription('Send a template to yourself').addStringOption(o => o.setName('template').setDescription('Template id').setRequired(true)))
  .addSubcommand(c => c.setName('templates').setDescription('List templates'))
  .addSubcommand(c => c.setName('stats').setDescription('Delivery statistics').addIntegerOption(o => o.setName('days').setDescription('Days to include (default 30)')))
  .addSubcommand(c => c.setName('optout').setDescription('Stop DMing a member').addUserOption(o => o.setName('user').setDescription('Member').setRequired(true)))
  .addSubcommand(c => c.setName('optin').setDescription('Allow DMs to a member again').addUserOption(o => o.setName('user').setDescription('Member').setRequired(true)))
  .addSubcommand(c => c.setName('edit').setDescription('Edit a template\'s title and text').addStringOption(o => o.setName('template').setDescription('Template id').setRequired(true)).addStringOption(o => o.setName('title').setDescription('Embed title (use - for none)').setRequired(true)).addStringOption(o => o.setName('description').setDescription('Embed text. Use \\n for a new line; variables like {username} work').setRequired(true)))
  .addSubcommand(c => c.setName('preview').setDescription('Send a template to yourself without counting it in stats').addStringOption(o => o.setName('template').setDescription('Template id').setRequired(true)))
  .addSubcommand(c => c.setName('bulk').setDescription('Allow or block DMing many members at once').addBooleanOption(o => o.setName('enabled').setDescription('On or off').setRequired(true)).addIntegerOption(o => o.setName('max').setDescription('Max recipients per send (default 100, up to 5000)')))
  .addSubcommand(c => c.setName('panel').setDescription('Post the DM control panel (buttons for everything)'))
  .addSubcommand(c => c.setName('register').setDescription('Re-register the /dm slash command in this server and show any error'))
  .addSubcommand(c => c.setName('bulkstatus').setDescription('Progress of the latest bulk send'))
  .addSubcommand(c => c.setName('onjoin').setDescription('Send a template to new members').addBooleanOption(o => o.setName('enabled').setDescription('On or off').setRequired(true)).addStringOption(o => o.setName('template').setDescription('Template id (default: keep current)')));
const STATUS_TEXT = { sent: '✅ Delivered', blocked: '🚫 Recipient has DMs closed or blocked the bot', unavailable: '❓ Recipient unavailable', ratelimited: '⏳ Rate limited, try again in a minute', optedout: '🔕 Recipient opted out', duplicate: '♻️ Identical message was already sent recently', forbidden: '⛔ Not allowed', skipped: '⏭️ Skipped', disabled: '⏸️ DM system or template is disabled', invalid: '❌ Could not build the message', failed: '❌ Failed' };
const command = {
  data, // no `perm`: sending can be delegated to roles/users in the DM settings, so each subcommand checks its own permission
  async run(ctx) {
    const sub = ctx.opts.getSubcommand(), g = ctx.guild.id, me = ctx.member, admin = !!(me.permissions.has(P.Administrator) || me.permissions.has(P.ManageGuild));
    const R = t => ctx.reply(eph(say(t)));
    if (sub === 'send' || sub === 'test') { if (!canSend(g, me)) return R('❌ You are not allowed to send DMs. Ask an admin to add you in the DM settings.'); }
    else if (!admin) return R('❌ You need **Manage Server** to use this.');
    const s = getSettings(g);
    if (sub === 'status') { const st = stats(g, 7); return R(`**DM system:** ${s.enabled ? '🟢 enabled' : '🔴 disabled'}\n**Templates:** ${listTemplates(g).length} · **Queue:** ${st.queued} · **Join DM:** ${s.onJoin.enabled ? `on (\`${s.onJoin.template}\`)` : 'off'}\n**Last 7 days:** ${st.sent} delivered · ${st.failed} failed · ${st.skipped} skipped${st.successRate != null ? ` · ${st.successRate}% success` : ''}`); }
    if (sub === 'toggle') { const on = ctx.opts.getBoolean('enabled'); const r = updateSettings(g, { enabled: on }, ctx.user.id); return R(r.ok ? `✅ DM system ${on ? 'enabled' : 'disabled'}.` : '❌ ' + r.errors.join('\n')); }
    if (sub === 'templates') return R(listTemplates(g).map(t => `${t.enabled ? '🟢' : '🔴'} \`${t.id}\` — ${t.name} *(${t.kind})*`).join('\n') || 'No templates.');
    if (sub === 'stats') { const st = stats(g, ctx.opts.getInteger('days') || 30); return R(`**Last ${st.days} days**\n✅ Delivered: **${st.sent}**\n❌ Failed: **${st.failed}**${st.topErrors.length ? '\n' + st.topErrors.slice(0, 3).map(e => `• ${e.n}× ${e.error || 'error'}${e.code ? ` (${e.code})` : ''}`).join('\n') : ''}\n⏭️ Skipped (opt-out/duplicate/etc.): **${st.skipped}**${st.successRate != null ? `\n📈 Success rate: **${st.successRate}%**` : ''}`); }
    if (sub === 'optout' || sub === 'optin') { const u = ctx.opts.getUser('user'); setOptOut(g, u.id, sub === 'optout'); audit(g, ctx.user.id, `${sub} ${u.id}`); return R(sub === 'optout' ? `🔕 **${u.username}** will no longer receive DMs from this server.` : `🔔 **${u.username}** can receive DMs again.`); }
    if (sub === 'onjoin') { const t = ctx.opts.getString('template'); if (t && !getTemplate(g, t)) return R('❌ Template not found. See `/dm templates`.'); const r = updateSettings(g, { onJoin: { enabled: ctx.opts.getBoolean('enabled'), ...(t ? { template: t } : {}) } }, ctx.user.id); return R(r.ok ? `✅ Join DM ${r.settings.onJoin.enabled ? `enabled with \`${r.settings.onJoin.template}\`` : 'disabled'}.` : '❌ ' + r.errors.join('\n')); }
    if (sub === 'edit') {
      const t = getTemplate(g, ctx.opts.getString('template')); if (!t) return R('❌ Template not found. See `dm templates`.');
      const title = ctx.opts.getString('title'), desc = ctx.opts.getString('description').replace(/\\n/g, '\n');
      const r = saveTemplate(g, { ...t, embed: { ...t.embed, enabled: true, title: title === '-' ? '' : title, description: desc } }, ctx.user.id);
      return R(r.ok ? `✅ Updated \`${t.id}\`. Check it with \`dm test ${t.id}\`.` : '❌ ' + r.errors.join('\n'));
    }
    if (sub === 'preview') { await ctx.defer(true); const r = await sendTest(g, ctx.user.id, ctx.opts.getString('template'), ctx.user.id); return R(`${STATUS_TEXT[r.status] || r.status}${r.ok ? '' : r.error ? `\n${r.error}` : ''}`); }
    if (sub === 'bulk') { const on = ctx.opts.getBoolean('enabled'), mx = ctx.opts.getInteger('max'); const r = updateSettings(g, { sending: { bulkEnabled: on, ...(mx ? { maxBulk: mx } : {}) } }, ctx.user.id); return R(r.ok ? `✅ Bulk sending ${on ? `enabled (max ${r.settings.sending.maxBulk} per send)` : 'disabled'}.` : '❌ ' + r.errors.join('\n')); }
    if (sub === 'bulkstatus') { const b = latestBatch(g); return R(b ? `**Bulk send** ${b.finished ? '✅ finished' : '⏳ running'}: ${b.done}/${b.total}\n${Object.entries(b.counts).map(([k, v]) => `${k}: **${v}**`).join(' · ') || 'no results yet'}` : 'No bulk send has run since the bot started.'); }
    if (sub === 'panel') return ctx.reply(panelView(g));
    if (sub === 'register') {
      try { await ctx.guild.commands.create(data.toJSON()); return R('✅ `/dm` registered in this server. Fully close and reopen Discord (or press Ctrl+R), then type `/dm`.'); }
      catch (e) { return R('❌ Discord refused the command:\n```' + clip(e.rawError ? JSON.stringify(e.rawError.errors || e.rawError) : e.message, 1500) + '```\nIf it says Missing Access, re-invite the bot with the `applications.commands` scope.'); }
    }
    // send / test
    const tpl = ctx.opts.getString('template'), isTest = sub === 'test', one = isTest ? ctx.user : ctx.opts.getUser('user');
    if (sub === 'send' && !one) { // everyone mode
      if (!admin) return R('❌ DMing everyone needs **Manage Server**.');
      if (!ctx.opts.getBoolean('confirm')) return R('⚠️ This DMs **everyone**. Add `confirm:true` (prefix: `' + 'dm send ' + tpl + ' true`) to go ahead, or pick a member to DM one person.');
      await ctx.defer(true); const role = ctx.opts.getRole('role'), r = await bulkAll(ctx.guild, tpl, role?.id, ctx.user.id); return R(r.msg);
    }
    await ctx.defer(true);
    const r = await send(g, one.id, tpl, { by: ctx.user.id, test: isTest, source: isTest ? 'test' : 'command', checkMember: me });
    return R(`${STATUS_TEXT[r.status] || r.status}${r.ok ? '' : r.error && r.status !== 'blocked' ? `\n${r.error}` : ''}${r.warnings?.length ? '\n⚠️ ' + r.warnings.join('\n⚠️ ') : ''}`);
  },
};


// shared by `/dm send` (no member) and the panel's "Send to everyone"
async function bulkAll(guild, tpl, roleId, by) {
  const g = guild.id, s = getSettings(g);
  if (!s.enabled) return { ok: false, msg: '❌ Enable the DM system first (`/dm toggle` or the panel).' };
  if (!s.sending.bulkEnabled) return { ok: false, msg: '❌ Bulk sending is off. Turn on **Bulk** in the panel (`/dm panel`).' };
  if (!getTemplate(g, tpl)) return { ok: false, msg: '❌ Template not found. See `/dm templates`.' };
  const run = latestBatch(g); if (run && !run.finished) return { ok: false, msg: '⏳ A bulk send is already running. Check the panel or `/dm bulkstatus`.' };
  let list; try { list = [...(await guild.members.fetch()).values()].filter(m => !m.user.bot && (!roleId || m.roles.cache.has(roleId))).map(m => m.id); } catch (e) { return { ok: false, msg: '❌ Could not load the member list: ' + clip(e.message, 100) }; }
  const r = await sendMany(g, list, tpl, { by, background: true, delayMs: 2500 }); if (!r.ok) return { ok: false, msg: '❌ ' + r.errors.join('\n') };
  return { ok: true, total: r.total, msg: `📨 Sending \`${tpl}\` to **${r.total}** member${r.total === 1 ? '' : 's'}${roleId ? ` with <@&${roleId}>` : ''}, one every ~2.5s (about ${Math.ceil(r.total * 2.5 / 60)} min). Opted-out users and recent duplicates are skipped. Progress is on the panel.` };
}

// ───────────────────────── control panel (buttons, menus, modals) ─────────────────────────
const onoff = v => v ? '🟢 On' : '🔴 Off', B = (id, label, style = 2) => theme.button({ id, label, style }), ROW = (...c) => theme.row(c);
function panelView(g) {
  const s = getSettings(g), st = stats(g, 7), b = latestBatch(g), n = listTemplates(g);
  const body = `**System:** ${onoff(s.enabled)} · **Bulk:** ${onoff(s.sending.bulkEnabled)} · **Join DM:** ${onoff(s.onJoin.enabled)} · **Opt-out button:** ${onoff(s.privacy.optOutButton)}\n**Templates:** ${n.length} · **Queue:** ${st.queued}\n**Last 7 days:** ✅ ${st.sent} delivered · ❌ ${st.failed} failed · ⏭️ ${st.skipped} skipped${st.successRate != null ? ` · ${st.successRate}%` : ''}${b ? `\n**Latest bulk send:** ${b.finished ? '✅ finished' : '⏳ running'} ${b.done}/${b.total}${Object.keys(b.counts).length ? ' (' + Object.entries(b.counts).map(([k, v]) => `${k} ${v}`).join(', ') + ')' : ''}` : ''}`;
  return theme.card({ title: 'DM Control Panel', body, footer: 'Press Refresh to update these numbers', components: [
    ROW(B('dm:ui:tog:enabled', `System: ${s.enabled ? 'ON' : 'OFF'}`, s.enabled ? 3 : 4), B('dm:ui:tog:bulk', `Bulk: ${s.sending.bulkEnabled ? 'ON' : 'OFF'}`, s.sending.bulkEnabled ? 3 : 4), B('dm:ui:tog:join', `Join DM: ${s.onJoin.enabled ? 'ON' : 'OFF'}`, s.onJoin.enabled ? 3 : 4), B('dm:ui:tog:optbtn', `Opt-out btn: ${s.privacy.optOutButton ? 'ON' : 'OFF'}`, s.privacy.optOutButton ? 3 : 4)),
    ROW(B('dm:ui:stats', '📊 Stats'), B('dm:ui:recent', '🧾 Recent DMs'), B('dm:ui:optouts', '🔕 Opt-outs'), B('dm:ui:home', '↻ Refresh')),
    ROW(theme.select('dm:ui:tpl', 'Choose a template to edit or send…', n.map(t => ({ label: t.name, value: t.id, description: `${t.enabled ? 'on' : 'off'} · ${t.kind}` })))) ] });
}
function tplView(g, id) {
  const t = getTemplate(g, id); if (!t) return panelView(g); const e = t.embed;
  const body = `**Id:** \`${t.id}\` · **Type:** ${t.kind} · **Status:** ${onoff(t.enabled)}\n${t.content ? `**Message:** ${clip(t.content, 200)}\n` : ''}${e.enabled ? `**Title:** ${clip(e.title || '—', 100)}\n**Text:** ${clip(e.description || '—', 400)}\n**Color:** ${e.color} · **Buttons:** ${t.buttons.filter(x => x.enabled).length}` : '*Embed off*'}\n-# Variables: ${BUILTIN_VARS.map(v => `{${v}}`).join(' ')}`;
  return theme.card({ title: t.name, body, components: [
    ROW(B(`dm:ui:edit:${t.id}`, '✏️ Edit', 1), B(`dm:ui:test:${t.id}`, '🧪 Test to me'), B(`dm:ui:one:${t.id}`, '👤 Send to member'), B(`dm:ui:all:${t.id}`, '📣 Send to everyone', 4)),
    ROW(B(`dm:ui:ttog:${t.id}`, t.enabled ? 'Disable template' : 'Enable template'), B('dm:ui:home', '⬅ Back')) ] });
}
const EPHF = 64;
async function handleUI(i) {
  const g = i.guildId; if (!g || !i.guild) return;
  const [, , act, arg] = i.customId.split(':'), member = i.member?.roles?.cache ? i.member : await i.guild.members.fetch(i.user.id).catch(() => null);
  const admin = !!(member?.permissions?.has(P.Administrator) || member?.permissions?.has(P.ManageGuild)), SENDS = ['test', 'one', 'onesel'];
  const ok = SENDS.includes(act) ? canSend(g, member) : admin;
  if (!ok) return i.reply({ content: '❌ You do not have permission to use this panel.', flags: EPHF });
  const rep = (content, extra = {}) => i.reply({ content, flags: EPHF, allowedMentions: { parse: [] }, ...extra });
  switch (act) {
    case 'home': return i.update(panelView(g));
    case 'tpl': return i.update(tplView(g, i.values[0]));
    case 'tog': {
      const s = getSettings(g), patch = { enabled: { enabled: !s.enabled }, join: { onJoin: { enabled: !s.onJoin.enabled } }, optbtn: { privacy: { optOutButton: !s.privacy.optOutButton } },
        bulk: { sending: { bulkEnabled: !s.sending.bulkEnabled, ...(!s.sending.bulkEnabled ? { maxBulk: Math.min(Math.max(s.sending.maxBulk, i.guild.memberCount || 0), LIMITS.bulkHard) } : {}) } } }[arg];
      if (!patch) return; updateSettings(g, patch, i.user.id); return i.update(panelView(g));
    }
    case 'stats': { const a = stats(g, 30); return rep(`**Last 30 days**\n✅ Delivered: **${a.sent}**\n❌ Failed: **${a.failed}**${a.topErrors.slice(0, 3).map(e => `\n• ${e.n}× ${e.error || 'error'}${e.code ? ` (${e.code})` : ''}`).join('')}\n⏭️ Skipped: **${a.skipped}**${a.successRate != null ? `\n📈 Success rate: **${a.successRate}%**` : ''}`); }
    case 'recent': { const r = history(g, { limit: 10 }).rows; return rep(r.length ? r.map(x => `${STATUS_TEXT[x.status]?.split(' ')[0] || '•'} <@${x.user}> · \`${x.template}\` · <t:${Math.floor(x.at / 1000)}:R>${x.error && x.status !== 'sent' ? ` — ${clip(x.error, 60)}` : ''}`).join('\n') : 'No DMs sent yet.'); }
    case 'optouts': { const r = listOptOuts(g, 15); return rep(r.length ? `**${r.length}${r.length === 15 ? '+' : ''} recent opt-outs**\n` + r.map(x => `<@${x.user}> · ${x.reason === 'user' ? 'opted out' : 'DMs blocked'}`).join('\n') : 'Nobody has opted out.'); }
    case 'ttog': { const t = getTemplate(g, arg); if (!t) return rep('❌ Template not found.'); saveTemplate(g, { ...t, enabled: !t.enabled }, i.user.id); return i.update(tplView(g, arg)); }
    case 'test': { await i.deferReply({ flags: EPHF }); const r = await sendTest(g, i.user.id, arg, i.user.id); return i.editReply({ content: `${STATUS_TEXT[r.status] || r.status}${r.ok ? ' — check your DMs.' : r.error ? `\n${r.error}` : ''}` }); }
    case 'one': return rep('Pick the member to DM:', { components: [{ type: 1, components: [{ type: 5, custom_id: `dm:ui:onesel:${arg}`, placeholder: 'Select a member', min_values: 1, max_values: 1 }] }] });
    case 'onesel': { await i.deferUpdate(); const r = await send(g, i.values[0], arg, { by: i.user.id, source: 'panel', checkMember: member }); return i.editReply({ content: `<@${i.values[0]}>: ${STATUS_TEXT[r.status] || r.status}${r.ok || !r.error || r.status === 'blocked' ? '' : `\n${r.error}`}`, components: [] }); }
    case 'all': { const s = getSettings(g); if (!s.enabled) return rep('❌ Turn **System** ON in the panel first.'); if (!s.sending.bulkEnabled) return rep('❌ Turn **Bulk** ON in the panel first.');
      const n = Math.max((i.guild.memberCount || 0) - 1, 0); return rep(`⚠️ This DMs **everyone** in the server with \`${arg}\` (~${n} members, about ${Math.ceil(n * 2.5 / 60)} min). Opted-out members and bots are skipped. Continue?`, { components: [{ type: 1, components: [{ type: 2, style: 4, label: 'Yes, send to everyone', custom_id: `dm:ui:allgo:${arg}` }, { type: 2, style: 2, label: 'Cancel', custom_id: 'dm:ui:cancel' }] }] }); }
    case 'allgo': { await i.deferUpdate(); const r = await bulkAll(i.guild, arg, null, i.user.id); return i.editReply({ content: r.msg, components: [] }); }
    case 'cancel': return i.update({ content: 'Cancelled.', components: [] });
    case 'edit': {
      const t = getTemplate(g, arg); if (!t) return rep('❌ Template not found.'); const e = t.embed, f = (id, label, value, long, max, req = false) => ({ type: 1, components: [{ type: 4, custom_id: id, label, style: long ? 2 : 1, required: req, max_length: max, ...(value ? { value: String(value).slice(0, max) } : {}) }] });
      return i.showModal({ custom_id: `dm:ui:editm:${t.id}`, title: clip(`Edit: ${t.name}`, 45), components: [f('title', 'Embed title', e.title, false, 256), f('description', 'Embed text ({username}, {server_name}…)', e.description, true, 4000), f('content', 'Plain message above the embed (optional)', t.content, true, 2000), f('color', 'Embed color (hex, e.g. #5865F2)', e.color, false, 7, true), f('footer', 'Footer text (optional)', e.footer.text, false, 200)] });
    }
    case 'editm': {
      const t = getTemplate(g, arg); if (!t) return rep('❌ Template not found.'); const v = k => i.fields.getTextInputValue(k) ?? '';
      const r = saveTemplate(g, { ...t, content: v('content'), embed: { ...t.embed, enabled: true, title: v('title'), description: v('description'), color: v('color') || t.embed.color, footer: { ...t.embed.footer, text: v('footer') } } }, i.user.id);
      if (!r.ok) return rep('❌ Not saved:\n' + r.errors.slice(0, 5).map(x => '• ' + x).join('\n'));
      return i.isFromMessage?.() ? i.update(tplView(g, arg)) : rep('✅ Saved.');
    }
  }
}

// ───────────────────────── interactions + lifecycle ─────────────────────────
// opt-out / opt-in buttons inside the DMs themselves. Ignores every other customId, so it cannot interfere with other modules.
async function handle(i) {
  if (typeof i.customId === 'string' && i.customId.startsWith('dm:ui:')) { try { await handleUI(i); } catch (e) { logErr('panel error:', e.message); const o = { content: '❌ Something went wrong. Try the panel again.', flags: EPHF }; (i.deferred || i.replied ? i.followUp(o) : i.reply(o)).catch?.(() => { }); } return true; }
  if (!i.isButton?.()) return false; const m = /^dm:(optout|optin):(\d{15,22})$/.exec(i.customId || ''); if (!m) return false;
  try {
    const [, act, g] = m; setOptOut(g, i.user.id, act === 'optout'); const name = CLIENT?.guilds?.cache?.get(g)?.name || 'this server'; audit(g, i.user.id, `user ${act}`);
    await i.reply(act === 'optout' ? { content: `🔕 You will no longer receive DMs from **${name}**.`, components: [{ type: 1, components: [{ type: 2, style: 2, label: 'Undo', custom_id: `dm:optin:${g}` }] }], allowedMentions: { parse: [] } } : { content: `🔔 You can receive DMs from **${name}** again.`, allowedMentions: { parse: [] } });
  } catch (e) { logErr('opt-out interaction failed:', e.message); i.reply?.({ content: '❌ Something went wrong. Please try again.' }).catch?.(() => { }); }
  return true;
}
function init(client) {
  CLIENT = client; client.dm = api; if (client.__dmInit) return; client.__dmInit = true; // guards against duplicate listeners if init() is called twice
  client.on('interactionCreate', i => { handle(i).catch(e => logErr('interaction error:', e.message)); });
  client.on('guildMemberAdd', m => {
    try {
      if (m.user?.bot) return; const s = getSettings(m.guild.id); if (!s.enabled || !s.onJoin.enabled) return;
      const t = setTimeout(() => send(m.guild.id, m.id, s.onJoin.template, { source: 'join', member: m }).catch(e => logErr('join DM failed:', e.message)), s.onJoin.delaySec * 1000); t.unref?.();
    } catch (e) { logErr('guildMemberAdd handler failed:', e.message); }
  });
  purgeOld(); const iv = setInterval(purgeOld, 6 * 3600e3); iv.unref?.();
  log('ready');
}

// ───────────────────────── API (for website.js) ─────────────────────────
// Every function takes the guild id first. All return plain JSON; the write functions return { ok, errors[] } and never throw on bad input.
const api = {
  SCHEMA_VERSION, LIMITS, KINDS, BUILTIN_VARS,
  getSettings: g => pub(getSettings(g)), updateSettings, resetSettings,
  listTemplates, getTemplate, saveTemplate, duplicateTemplate, deleteTemplate, preview,
  send, sendTest, sendMany, batchStatus, latestBatch, canSend, panelView,
  stats, history, errorLog, clearHistory, setOptOut, listOptOuts,
  exportConfig, importConfig, listVersions, restoreVersion,
};
module.exports = { commands: [command], init, handle, api, ...api, _internal: { buildPayload, buildVars, fill, cleanTemplate, cleanSettings, classify, QUEUE } };
