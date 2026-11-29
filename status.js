'use strict';
// ════════════════════════════════════════════════════════════════════════════════════════════════
//  status.js — Advanced Minecraft Server Status System (standalone module)
//
//  INSTALL (one line in index.js, before client.login):
//      try { require('./status').attach(client); } catch (e) { console.error('⚠️ status.js failed to load:', e); }
//
//  Adds:  /status setup  (public, read-only for everyone, editable by authorized admins)
//         /status variables  (variable browser + custom variable manager)
//  Everything is stored in your existing SQLite database (lib/db.js). No new dependencies.
//  Needs: Node 20+, discord.js 14.24+ (modal file uploads), better-sqlite3 (already used by the bot).
//
//  Data sources (nothing is faked — a metric that cannot be retrieved is simply hidden):
//    • Java:    Server List Ping (TCP) — online/max/version/MOTD/ping + player sample, optional UDP Query for the FULL player list
//    • Bedrock: RakNet unofficial ping (UDP) — online/max/version/MOTD/ping (Bedrock does not expose player names)
//    • TPS / MSPT / CPU / RAM / server uptime: only when an optional "metrics URL" (JSON) is configured on the profile
//    • Peak / average / uptime % / graph: measured by this bot's own polling of the profile (last 24 h)
// ════════════════════════════════════════════════════════════════════════════════════════════════
const net = require('net'), dgram = require('dgram'), dns = require('dns'), crypto = require('crypto');
const DJS = require('discord.js');
const {
  SlashCommandBuilder, EmbedBuilder, ActionRowBuilder: Row, ButtonBuilder, ButtonStyle: BS, StringSelectMenuBuilder, RoleSelectMenuBuilder,
  UserSelectMenuBuilder, ChannelSelectMenuBuilder, ModalBuilder, TextInputBuilder, TextInputStyle: TS, ChannelType, PermissionFlagsBits: P,
  MessageFlags, AttachmentBuilder, Events, LabelBuilder, FileUploadBuilder,
} = DJS;
const db = require('./lib/db');
const EPH = MessageFlags.Ephemeral;
const HAS_UPLOAD = !!(LabelBuilder && FileUploadBuilder);

// ───────────────────────────────────────────── 0. SMALL HELPERS ─────────────────────────────────────────────
const NA = '\uE000NA\uE001';                 // sentinel: "this metric cannot be retrieved" (line/segment is hidden when rendered)
const NA_RE = /\uE000NA\uE001/;
const clip = (s, n) => { s = String(s ?? ''); return s.length > n ? s.slice(0, Math.max(0, n - 1)) + '…' : s; };
const uid = (n = 6) => crypto.randomBytes(8).toString('hex').slice(0, n);
const sleep = ms => new Promise(r => setTimeout(r, ms));
const isUrl = s => /^https?:\/\/[^\s/$.?#].[^\s]*$/i.test(String(s || '')) && String(s).length <= 512;
const clamp = (n, a, b) => Math.min(b, Math.max(a, n));
const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
const fmtDur = s => { s = Math.max(0, Math.round(s)); const d = Math.floor(s / 86400), h = Math.floor(s % 86400 / 3600), m = Math.floor(s % 3600 / 60); if (d) return `${d}d ${h}h`; if (h) return `${h}h ${m}m`; if (m) return `${m}m ${s % 60}s`; return `${s}s`; };
const stripMc = s => String(s ?? '').replace(/§[0-9a-fk-orx]/gi, '').replace(/\u00a0/g, ' ');
const COLOR_RED = 0xED4245;
const hexToInt = h => { const m = /^#?([0-9a-f]{6})$/i.exec(String(h || '').trim()); return m ? parseInt(m[1], 16) : null; };
const intToHex = n => '#' + n.toString(16).padStart(6, '0').toUpperCase();
const logE = (...a) => console.error('[status]', ...a);

// ───────────────────────────────────────────── 1. PERSISTENCE (reuses the bot's SQLite database) ─────────────────────────────────────────────
db.raw.exec(`
  CREATE TABLE IF NOT EXISTS status_guild(guild TEXT PRIMARY KEY, data TEXT NOT NULL DEFAULT '{}');
  CREATE TABLE IF NOT EXISTS status_profiles(id TEXT PRIMARY KEY, guild TEXT NOT NULL, data TEXT NOT NULL, updated INTEGER NOT NULL);
  CREATE INDEX IF NOT EXISTS idx_status_profiles_guild ON status_profiles(guild);
  CREATE TABLE IF NOT EXISTS status_history(profile TEXT NOT NULL, ts INTEGER NOT NULL, ok INTEGER NOT NULL, players INTEGER, max INTEGER, ping INTEGER);
  CREATE INDEX IF NOT EXISTS idx_status_history ON status_history(profile, ts);
  CREATE TABLE IF NOT EXISTS status_images(id TEXT PRIMARY KEY, guild TEXT NOT NULL, name TEXT NOT NULL, mime TEXT NOT NULL, data BLOB NOT NULL, ts INTEGER NOT NULL);
`);

const MAX_PROFILES = 10, MAX_FIELDS = 25, MAX_BUTTONS = 10, MAX_CUSTOM_VARS = 50, MAX_IMAGE_BYTES = 5 * 1024 * 1024;

// ───────────────────────────────────────────── 2. DEFAULT CONFIGURATION (everything below is editable from Discord) ─────────────────────────────────────────────
const LABELS = {                              // key → [default text, description]   (each is also a variable of the same name)
  ONLINE_TEXT: ['Online', 'Status text while the server is online'],
  OFFLINE_TEXT: ['Offline', 'Status text while the server is offline'],
  LABEL_LIVE: ['LIVE', 'Live badge'],
  LABEL_REFRESHED: ['refreshed', 'Word before the last-updated time'],
  LABEL_PLAYERS: ['Players Online', 'Heading of the player block'],
  LABEL_PLAYING: ['playing', 'Word after "0 / 200"'],
  LABEL_JOIN: ['Join', 'Heading of the connect block'],
  LABEL_IP: ['Server IP', 'Server address label'],
  LABEL_VERSION: ['Version', 'Version label'],
  LABEL_PING: ['Ping', 'Ping label'],
  LABEL_PERFORMANCE: ['Server Performance', 'Heading of the performance block'],
  LABEL_PLAYERLIST: ['Player List', 'Title of the player list'],
  LABEL_LAST24H: ['last 24 h', 'Statistics window label'],
  LABEL_PEAK: ['peak', 'Peak label'],
  LABEL_AVG: ['avg', 'Average label'],
  LABEL_UPTIME: ['uptime', 'Uptime label'],
  LABEL_WHO: ["Who's Online", 'Default label of the player-list button'],
  EMPTY_TEXT: ['Nobody is online right now. Be the first to join!', 'Player-list text when the server is empty'],
  ERROR_TEXT: ['⚠️ Unable to reach the server right now.', 'Text shown when the server cannot be reached'],
};
const EMOJI_SLOTS = {                          // slot → [label, default emoji, variable]
  online: ['Online indicator', '🟢', 'ONLINE_EMOJI'], offline: ['Offline indicator', '🔴', 'OFFLINE_EMOJI'], players: ['Player count', '👥', 'PLAYERS_EMOJI'],
  tps: ['TPS', '⚡', 'TPS_EMOJI'], ping: ['Ping', '📶', 'PING_EMOJI'], ip: ['Server IP', '🌐', 'IP_EMOJI'], version: ['Version', '🏷️', 'VERSION_EMOJI'], playerlist: ['Player list', '📜', 'PLAYERLIST_EMOJI'],
};
const IMG_SLOTS = {                            // slot → [label, where it is shown]
  top_online: ['Top image · online', 'Embed main image (big picture)'], bottom_online: ['Bottom image · online', 'Embed thumbnail'],
  top_offline: ['Top image · offline', 'Embed main image while offline (falls back to online image)'], bottom_offline: ['Bottom image · offline', 'Embed thumbnail while offline (falls back to online image)'],
  author: ['Author icon', 'Small icon next to the author name'], footer: ['Footer icon', 'Small icon next to the footer text'],
};
const mkField = (name, value, o = {}) => ({ id: uid(), name, value, inline: false, enabled: true, when: 'online', emoji: '', ...o });
const mkButton = (label, action, o = {}) => ({ id: uid(4), label, emoji: '', style: 'Secondary', action, value: '', enabled: true, ...o });

const DEFAULT_PROFILE = (guild, name = 'Main Server') => ({
  id: uid(6), guild, name, serverName: name, network: '', timezone: 'UTC',
  server: { host: '', port: 25565, edition: 'java', timeoutMs: 5000, query: { enabled: false, port: 0 }, metricsUrl: '' },
  embed: {
    title: '{SERVER_NAME}', titleUrl: '',
    description: '{STATUS_INDICATOR} **{STATUS_TEXT}** · {EDITION} · {LABEL_REFRESHED} {LAST_UPDATED}\n-# {MOTD}',
    author: { name: '', url: '' }, footer: { text: 'Live status · updates every {UPDATE_INTERVAL}' }, timestamp: false, separator: '───────────────',
    show: { title: true, description: true, author: true, footer: true, thumbnail: true, image: true, timestamp: true, fields: true, buttons: true },
    fields: [
      mkField('{PLAYERS_EMOJI} {LABEL_PLAYERS}', '## {PLAYERS_ONLINE} / {PLAYERS_MAX} {LABEL_PLAYING}\n{ONLINE_BAR}\n-# {LABEL_LAST24H} · {LABEL_PEAK} **{PLAYER_PEAK}** · {LABEL_AVG} **{PLAYER_AVERAGE}** · {LABEL_UPTIME} **{UPTIME}**'),
      mkField('{TPS_EMOJI} {LABEL_PERFORMANCE}', 'TPS **{TPS}**\nMSPT **{MSPT}**\nCPU **{CPU_USAGE}**\nRAM **{RAM_USAGE}**', { inline: true }),
      mkField('{IP_EMOJI} {LABEL_JOIN}', '`{SERVER_ADDRESS}`\n{VERSION_EMOJI} `{VERSION}` · {PING_EMOJI} `{PING}`', { when: 'always' }),
    ],
  },
  appearance: {
    online: { color: { mode: 'hex', hex: '#2ECC71' } },
    offline: { color: { mode: 'red', hex: '#ED4245' }, title: '', description: '{STATUS_INDICATOR} **{STATUS_TEXT}** · {LABEL_REFRESHED} {LAST_UPDATED}\n{ERROR_TEXT}', footer: '' },
  },
  labels: Object.fromEntries(Object.entries(LABELS).map(([k, v]) => [k, v[0]])),
  emojis: Object.fromEntries(Object.entries(EMOJI_SLOTS).map(([k, v]) => [k, v[1]])),
  images: { top_online: null, bottom_online: null, top_offline: null, bottom_offline: null, author: null, footer: null },
  buttons: [
    mkButton('Copy IP', 'copyip', { emoji: '📋', style: 'Success' }),
    mkButton('Website', 'link', { emoji: '🌐', enabled: false }),
    mkButton('{LABEL_WHO}', 'players', { emoji: '👥' }),
    mkButton('Discord', 'link', { emoji: '💬', enabled: false }),
  ],
  players: { perPage: 10, sort: 'alpha', numbered: false, title: '{PLAYERS_EMOJI} {LABEL_PLAYERLIST} · {SERVER_NAME}', rowFormat: '• {NAME}', embedLimit: 15, overflow: '…and {N} more', separator: ', ' },
  auto: { enabled: true, intervalSec: 60, retries: 2, retryDelaySec: 5, refresh: { mode: 'always', onFail: 'offline' }, recreateIfDeleted: false },
  publish: { channelId: null, publishedChannelId: null, messageId: null, publishedAt: null, lastEditAt: null, lastError: null, imgSig: null },
  createdBy: null, createdAt: Date.now(),
});
const DEFAULT_GUILD = () => ({ access: { roles: [], users: [] }, vars: {} });

const isPlain = v => v && typeof v === 'object' && !Array.isArray(v);
const merge = (d, s) => { if (!isPlain(d) || !isPlain(s)) return s; const o = { ...d }; for (const k of Object.keys(s)) o[k] = isPlain(d[k]) && isPlain(s[k]) ? merge(d[k], s[k]) : s[k]; return o; };

// guild-wide config (access list + reusable custom variables)
function getGuildConf(guild) {
  const r = db.raw.prepare('SELECT data FROM status_guild WHERE guild=?').get(guild); let s = {};
  try { s = r ? JSON.parse(r.data) : {}; } catch (e) { logE('corrupt guild config', guild, e.message); }
  return merge(DEFAULT_GUILD(), s);
}
const saveGuildConf = (guild, c) => db.raw.prepare('INSERT INTO status_guild(guild,data) VALUES(?,?) ON CONFLICT(guild) DO UPDATE SET data=excluded.data').run(guild, JSON.stringify(c));
// profiles (one profile = one Minecraft server + one complete status design + one published message)
function parseProfile(r) {
  if (!r) return null; let s = {};
  try { s = JSON.parse(r.data); } catch (e) { logE('corrupt profile', r.id, e.message); return null; }
  const p = merge(DEFAULT_PROFILE(r.guild), s); p.id = r.id; p.guild = r.guild;
  if (Array.isArray(s.embed?.fields)) p.embed.fields = s.embed.fields;       // arrays are replaced, never merged
  if (Array.isArray(s.buttons)) p.buttons = s.buttons;
  return p;
}
const getProfile = id => parseProfile(db.raw.prepare('SELECT id,guild,data FROM status_profiles WHERE id=?').get(String(id || '')));
const listProfiles = guild => db.raw.prepare('SELECT id,guild,data FROM status_profiles WHERE guild=? ORDER BY rowid ASC').all(guild).map(parseProfile).filter(Boolean);
const allPublished = () => db.raw.prepare('SELECT id,guild,data FROM status_profiles').all().map(parseProfile).filter(p => p && p.publish.messageId);
function saveProfile(p) {
  p.id = String(p.id); const { id, guild, ...rest } = p;
  db.raw.prepare('INSERT INTO status_profiles(id,guild,data,updated) VALUES(?,?,?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data, updated=excluded.updated').run(id, guild, JSON.stringify(rest), Date.now());
  return p;
}
// read-modify-write helper so concurrent handlers never clobber each other with a stale copy
const mutate = (id, fn) => { const p = getProfile(id); if (!p) return null; const r = fn(p); saveProfile(p); return r === undefined ? p : r; };
const deleteProfile = id => { db.raw.prepare('DELETE FROM status_profiles WHERE id=?').run(id); db.raw.prepare('DELETE FROM status_history WHERE profile=?').run(id); };

// ───────────────────────────────────────────── 3. MINECRAFT QUERY LAYER (no dependencies) ─────────────────────────────────────────────
class McError extends Error { constructor(code, msg) { super(msg); this.code = code; } }
const ALLOW_PRIVATE = /^(1|true|yes)$/i.test(process.env.STATUS_ALLOW_PRIVATE || '');
const HOST_RE = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/i;
const isValidHost = h => { h = String(h || '').trim(); return !!h && (net.isIP(h) > 0 || (HOST_RE.test(h) && !/^\d+$/.test(h))); };

function isPrivateIp(ip) {                    // blocks loopback / LAN / link-local / metadata ranges (SSRF protection)
  if (net.isIPv4(ip)) { const [a, b] = ip.split('.').map(Number); return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224; }
  if (net.isIPv6(ip)) { const l = ip.toLowerCase(); if (l === '::1' || l === '::') return true; const m = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(l); if (m) return isPrivateIp(m[1]); return /^f[cd]/.test(l) || /^fe[89ab]/.test(l); }
  return true;
}
async function resolvePublic(host) {          // → { ip, family }
  host = String(host).trim();
  let list;
  if (net.isIP(host)) list = [{ address: host, family: net.isIP(host) }];
  else { try { list = await dns.promises.lookup(host, { all: true }); } catch (e) { throw new McError('ENOTFOUND', `Could not resolve "${host}" (DNS lookup failed)`); } }
  if (!list.length) throw new McError('ENOTFOUND', `Could not resolve "${host}"`);
  const ok = ALLOW_PRIVATE ? list : list.filter(a => !isPrivateIp(a.address));
  if (!ok.length) throw new McError('PRIVATE', 'That address points to a private/internal network, which is not allowed');
  return { ip: ok[0].address, family: ok[0].family };
}
async function resolveSrv(host) {              // Java SRV record: _minecraft._tcp.<host>
  try { const r = await dns.promises.resolveSrv(`_minecraft._tcp.${host}`); if (r?.length) { r.sort((a, b) => a.priority - b.priority || b.weight - a.weight); return { host: r[0].name.replace(/\.$/, ''), port: r[0].port }; } } catch { /* no SRV */ }
  return null;
}

const writeVarInt = n => { n = n >>> 0; const b = []; do { let t = n & 0x7f; n >>>= 7; if (n) t |= 0x80; b.push(t); } while (n); return Buffer.from(b); };
function readVarInt(buf, off = 0) {            // → { value, size } | null (incomplete)
  let v = 0, s = 0;
  for (let i = 0; i < 5; i++) { if (off + i >= buf.length) return null; const b = buf[off + i]; v |= (b & 0x7f) << (7 * i); s++; if (!(b & 0x80)) return { value: v, size: s }; }
  throw new McError('BADRESP', 'Invalid response (malformed VarInt)');
}
const mcString = s => { const b = Buffer.from(s, 'utf8'); return Buffer.concat([writeVarInt(b.length), b]); };
const framed = payload => Buffer.concat([writeVarInt(payload.length), payload]);

function flattenChat(c) {                      // Minecraft JSON chat component / legacy string → plain text
  if (c == null) return '';
  if (typeof c === 'string') return stripMc(c);
  if (Array.isArray(c)) return c.map(flattenChat).join('');
  if (typeof c === 'object') return stripMc((c.text ?? '') + (c.translate && !c.text ? c.translate : '')) + flattenChat(c.extra);
  return String(c);
}
const SOFTWARE_RE = /(NeoForge|Forge|Fabric|Quilt|Paper|Purpur|Pufferfish|Leaf|Folia|Spigot|CraftBukkit|Bukkit|Velocity|BungeeCord|Waterfall|Travertine|FlameCord|Sponge|Mohist|Arclight|Magma|Geyser|ViaProxy|Cuberite|Minestom|Nukkit|PocketMine|Cloudburst)/i;
function detectSoftware(versionName, plugins) {
  const q = /^\s*([^:\s][^:]*?)\s+on\s+\S/.exec(plugins || ''); if (q && SOFTWARE_RE.test(q[1])) return q[1].trim();
  const m = SOFTWARE_RE.exec(versionName || ''); if (!m) return ''; const n = m[1];
  return { craftbukkit: 'CraftBukkit', bungeecord: 'BungeeCord', neoforge: 'NeoForge', flamecord: 'FlameCord', viaproxy: 'ViaProxy', pocketmine: 'PocketMine' }[n.toLowerCase()] || n[0].toUpperCase() + n.slice(1);
}

// ── Java: Server List Ping over TCP
function javaPing({ ip, port, host, timeout }) {
  return new Promise((resolve, reject) => {
    const t0 = Date.now(); let buf = Buffer.alloc(0), stage = 0, statusAt = 0, json = null, pingSent = 0, done = false;
    const sock = net.connect({ host: ip, port });
    const fin = (err, val) => { if (done) return; done = true; clearTimeout(timer); sock.destroy(); err ? reject(err) : resolve(val); };
    const timer = setTimeout(() => fin(json ? null : new McError('ETIMEDOUT', 'Query timed out'), json && { json, latency: statusAt - t0, ping: statusAt - t0 }), timeout);
    sock.setNoDelay(true);
    sock.on('connect', () => {
      sock.write(framed(Buffer.concat([writeVarInt(0x00), writeVarInt(767), mcString(host), Buffer.from([port >> 8, port & 255]), writeVarInt(1)])));
      sock.write(framed(writeVarInt(0x00)));
    });
    sock.on('data', d => {
      try {
        buf = Buffer.concat([buf, d]); if (buf.length > 2 * 1024 * 1024) throw new McError('BADRESP', 'Response too large');
        for (;;) {
          const len = readVarInt(buf, 0); if (!len || buf.length < len.size + len.value) return;
          const pkt = buf.subarray(len.size, len.size + len.value); buf = buf.subarray(len.size + len.value);
          const id = readVarInt(pkt, 0); if (!id) throw new McError('BADRESP', 'Invalid response');
          if (stage === 0) {
            if (id.value !== 0) throw new McError('BADRESP', 'Invalid response (not a Minecraft server?)');
            const sl = readVarInt(pkt, id.size); if (!sl) throw new McError('BADRESP', 'Invalid response');
            const start = id.size + sl.size; if (pkt.length < start + sl.value) throw new McError('BADRESP', 'Invalid response (truncated)');
            try { json = JSON.parse(pkt.subarray(start, start + sl.value).toString('utf8')); } catch { throw new McError('BADRESP', 'Invalid response (bad JSON)'); }
            statusAt = Date.now(); stage = 1; pingSent = Date.now();
            sock.write(framed(Buffer.concat([writeVarInt(0x01), Buffer.from([0, 0, 0, 0, 0x13, 0x37, 0xca, 0xfe])])));
          } else if (id.value === 0x01) { return fin(null, { json, latency: statusAt - t0, ping: Date.now() - pingSent }); }
        }
      } catch (e) { fin(e); }
    });
    sock.on('error', e => fin(e.code === 'ECONNREFUSED' ? new McError('ECONNREFUSED', 'Connection refused (server is down or the port is wrong)') : e.code === 'ECONNRESET' ? new McError('ECONNRESET', 'Connection reset by the server') : new McError(e.code || 'ERR', e.message)));
    sock.on('close', () => fin(json ? null : new McError('CLOSED', 'Connection closed before a response was received'), json && { json, latency: statusAt - t0, ping: statusAt - t0 }));
  });
}
// ── Java: UDP Query (needs enable-query=true on the server) → full player list + plugins
function javaQuery({ ip, family, port, timeout }) {
  return new Promise((resolve, reject) => {
    const sock = dgram.createSocket(family === 6 ? 'udp6' : 'udp4'); const sid = crypto.randomBytes(4); for (let i = 0; i < 4; i++) sid[i] &= 0x0f;
    let step = 0, done = false;
    const fin = (e, v) => { if (done) return; done = true; clearTimeout(timer); try { sock.close(); } catch { /* closed */ } e ? reject(e) : resolve(v); };
    const timer = setTimeout(() => fin(new McError('ETIMEDOUT', 'Query (UDP) timed out — is enable-query=true set?')), timeout);
    sock.on('error', e => fin(new McError(e.code || 'ERR', e.message)));
    sock.on('message', m => {
      try {
        if (step === 0) {
          if (m[0] !== 9 || m.length < 6) return; const token = parseInt(m.subarray(5, m.indexOf(0, 5)).toString('latin1'), 10); if (Number.isNaN(token)) return;
          const t = Buffer.alloc(4); t.writeInt32BE(token | 0); step = 1;
          sock.send(Buffer.concat([Buffer.from([0xfe, 0xfd, 0x00]), sid, t, Buffer.alloc(4)]), port, ip);
        } else if (step === 1) {
          if (m[0] !== 0) return; let b = m.subarray(5 + 11); const kv = {}, cstr = () => { const e = b.indexOf(0); if (e < 0) { const s = b.toString('utf8'); b = Buffer.alloc(0); return s; } const s = b.subarray(0, e).toString('utf8'); b = b.subarray(e + 1); return s; };
          for (let g = 0; g < 100 && b.length; g++) { const k = cstr(); if (!k) break; kv[k] = cstr(); }
          b = b.subarray(10); const names = []; for (let g = 0; g < 2000 && b.length; g++) { const n = cstr(); if (!n) break; names.push(n); }
          fin(null, { kv, names });
        }
      } catch (e) { fin(new McError('BADRESP', 'Invalid query response')); }
    });
    sock.send(Buffer.concat([Buffer.from([0xfe, 0xfd, 0x09]), sid]), port, ip, e => e && fin(new McError(e.code || 'ERR', e.message)));
  });
}
// ── Bedrock: RakNet unconnected ping
const RAK_MAGIC = Buffer.from('00ffff00fefefefefdfdfdfd12345678', 'hex');
function bedrockPing({ ip, family, port, timeout }) {
  return new Promise((resolve, reject) => {
    const sock = dgram.createSocket(family === 6 ? 'udp6' : 'udp4'); const t0 = Date.now(); let done = false;
    const fin = (e, v) => { if (done) return; done = true; clearTimeout(timer); try { sock.close(); } catch { /* closed */ } e ? reject(e) : resolve(v); };
    const timer = setTimeout(() => fin(new McError('ETIMEDOUT', 'Query timed out')), timeout);
    sock.on('error', e => fin(new McError(e.code || 'ERR', e.message)));
    sock.on('message', m => {
      try {
        if (m[0] !== 0x1c || m.length < 35) return; const len = m.readUInt16BE(33); const str = m.subarray(35, 35 + len).toString('utf8'); const p = str.split(';');
        if (p.length < 6) return fin(new McError('BADRESP', 'Invalid Bedrock response'));
        fin(null, { ping: Date.now() - t0, edition: p[0], motd: stripMc(p[1]), protocol: parseInt(p[2], 10) || null, version: p[3], online: parseInt(p[4], 10) || 0, max: parseInt(p[5], 10) || 0, sub: stripMc(p[7] || ''), gamemode: p[8] || '' });
      } catch { fin(new McError('BADRESP', 'Invalid Bedrock response')); }
    });
    const t = Buffer.alloc(8); t.writeBigUInt64BE(BigInt(Date.now()));
    sock.send(Buffer.concat([Buffer.from([0x01]), t, RAK_MAGIC, crypto.randomBytes(8)]), port, ip, e => e && fin(new McError(e.code || 'ERR', e.message)));
  });
}
// ── optional metrics endpoint (TPS/MSPT/CPU/RAM/uptime). Documented keys: tps, mspt, cpu (0-100), ram_used_mb, ram_max_mb | ram_percent, uptime_seconds
async function fetchMetrics(url, timeout) {
  const u = new URL(url); if (!/^https?:$/.test(u.protocol)) throw new McError('METRICS', 'Metrics URL must be http(s)');
  await resolvePublic(u.hostname);
  const ac = new AbortController(), t = setTimeout(() => ac.abort(), Math.min(timeout, 8000));
  try {
    const r = await fetch(url, { signal: ac.signal, headers: { accept: 'application/json' }, redirect: 'error' }); if (!r.ok) throw new McError('METRICS', `Metrics endpoint returned HTTP ${r.status}`);
    const txt = await r.text(); if (txt.length > 200000) throw new McError('METRICS', 'Metrics response too large'); let j; try { j = JSON.parse(txt); } catch { throw new McError('METRICS', 'Metrics endpoint did not return JSON'); }
    const num = v => { v = Array.isArray(v) ? v[0] : v; v = typeof v === 'string' ? parseFloat(v) : v; return Number.isFinite(v) ? v : null; };
    const m = { tps: num(j.tps), mspt: num(j.mspt), cpu: num(j.cpu), ramUsed: num(j.ram_used_mb), ramMax: num(j.ram_max_mb), ramPct: num(j.ram_percent), uptime: num(j.uptime_seconds) };
    if (m.ramPct == null && m.ramUsed != null && m.ramMax) m.ramPct = m.ramUsed / m.ramMax * 100;
    return m;
  } catch (e) { throw e instanceof McError ? e : new McError('METRICS', e.name === 'AbortError' ? 'Metrics endpoint timed out' : `Metrics error: ${e.message}`); } finally { clearTimeout(t); }
}

function describeError(e) {
  const c = e?.code || '';
  if (e instanceof McError) return e.message;
  if (c === 'ENOTFOUND' || c === 'EAI_AGAIN') return 'Could not resolve the address (DNS lookup failed)';
  if (c === 'ECONNREFUSED') return 'Connection refused';
  if (c === 'ETIMEDOUT' || c === 'EHOSTUNREACH' || c === 'ENETUNREACH') return 'Query timed out';
  return clip(e?.message || 'Unknown error', 120);
}

/** One complete status query against a profile's server. Never throws: failures come back as { online:false, error }. */
async function queryServer(srv) {
  const base = { ts: Date.now(), host: srv.host, port: srv.port, edition: srv.edition, online: false, error: null, errorCode: null, players: { online: 0, max: 0, names: [], complete: false }, version: '', protocol: null, motd: '', software: '', ping: null, latency: null, queryUsed: false, metrics: null, metricsError: null };
  try {
    if (!String(srv.host || '').trim()) throw new McError('NOHOST', 'No server address set');
    if (!isValidHost(srv.host)) throw new McError('BADHOST', 'Invalid server address');
    const timeout = clamp(srv.timeoutMs || 5000, 1000, 15000);
    let host = srv.host.trim(), port = srv.port;
    if (srv.edition === 'bedrock') {
      const { ip, family } = await resolvePublic(host); const r = await bedrockPing({ ip, family, port, timeout });
      Object.assign(base, { online: true, ping: r.ping, latency: r.ping, version: r.version, protocol: r.protocol, motd: [r.motd, r.sub].filter(Boolean).join(' — '), players: { online: r.online, max: r.max, names: [], complete: false, namesUnavailable: true } });
    } else {
      let target = host, tport = port; if (!net.isIP(host) && port === 25565) { const s = await resolveSrv(host); if (s) { target = s.host; tport = s.port; } }
      const { ip, family } = await resolvePublic(target);
      const wantQuery = srv.query?.enabled; const qPort = srv.query?.port || tport;
      const [pr, qr] = await Promise.allSettled([javaPing({ ip, port: tport, host, timeout }), wantQuery ? javaQuery({ ip, family, port: qPort, timeout: Math.min(timeout, 4000) }) : Promise.reject(null)]);
      if (pr.status === 'rejected') throw pr.reason;
      const j = pr.value.json, pl = j.players || {};
      const sample = (Array.isArray(pl.sample) ? pl.sample : []).map(p => stripMc(p?.name)).filter(n => n && !/\s{2,}|^§|^\s*$/.test(n));
      const online = Number.isFinite(pl.online) ? pl.online : sample.length;
      Object.assign(base, { online: true, ping: pr.value.ping, latency: pr.value.latency, version: stripMc(j.version?.name), protocol: j.version?.protocol ?? null, motd: flattenChat(j.description).replace(/\s+\n/g, '\n').trim(),
        players: { online, max: Number.isFinite(pl.max) ? pl.max : 0, names: sample, complete: sample.length >= online } });
      let plugins = '';
      if (qr.status === 'fulfilled') { base.queryUsed = true; plugins = qr.value.kv.plugins || ''; base.players.names = qr.value.names.map(stripMc); base.players.complete = true; if (Number.isFinite(+qr.value.kv.numplayers)) base.players.online = +qr.value.kv.numplayers; }
      else if (qr.reason) base.queryError = describeError(qr.reason);
      base.software = detectSoftware(base.version, plugins);
    }
    if (srv.metricsUrl) { try { base.metrics = await fetchMetrics(srv.metricsUrl, timeout); } catch (e) { base.metricsError = describeError(e); } }
  } catch (e) { base.online = false; base.error = describeError(e); base.errorCode = e?.code || 'ERR'; }
  return base;
}

// ── polling with cache + in-flight de-duplication (several profiles / buttons / previews never trigger duplicate queries)
const statusCache = new Map(), inflight = new Map(), lastGood = new Map();
const srvKey = s => [s.edition, s.host.toLowerCase(), s.port, s.query?.enabled ? s.query.port || 'q' : '-', s.metricsUrl || ''].join('|');
async function getStatus(profile, { maxAge = 15000, force = false, retries = 0 } = {}) {
  const srv = profile.server, key = srvKey(srv), c = statusCache.get(key);
  if (!force && c && Date.now() - c.ts < maxAge) return c;
  if (inflight.has(key)) return inflight.get(key);
  const run = (async () => {
    let st; for (let a = 0; a <= retries; a++) { st = await queryServer(srv); if (st.online || ['BADHOST', 'PRIVATE', 'ENOTFOUND'].includes(st.errorCode)) break; if (a < retries) await sleep(clamp(profile.auto.retryDelaySec, 1, 60) * 1000); }
    statusCache.set(key, st); if (st.online) lastGood.set(profile.id, st); return st;
  })().finally(() => inflight.delete(key));
  inflight.set(key, run); return run;
}
setInterval(() => { const cut = Date.now() - 10 * 60 * 1000; for (const [k, v] of statusCache) if (v.ts < cut) statusCache.delete(k); }, 5 * 60 * 1000).unref();

// ── monitoring history (peak / average / uptime / graph over the last 24 h, measured by this bot)
const H24 = 24 * 3600 * 1000;
function recordHistory(id, st) {
  db.raw.prepare('INSERT INTO status_history(profile,ts,ok,players,max,ping) VALUES(?,?,?,?,?,?)').run(id, st.ts, st.online ? 1 : 0, st.online ? st.players.online : null, st.online ? st.players.max : null, st.online ? st.ping : null);
  if (Math.random() < 0.05) db.raw.prepare('DELETE FROM status_history WHERE profile=? AND ts<?').run(id, Date.now() - H24 - 3600000);
}
function historyStats(id) {
  const rows = db.raw.prepare('SELECT ts,ok,players FROM status_history WHERE profile=? AND ts>? ORDER BY ts ASC').all(id, Date.now() - H24);
  if (!rows.length) return null;
  const ok = rows.filter(r => r.ok), pl = ok.map(r => r.players);
  const buckets = new Array(24).fill(null), now = Date.now();
  for (const r of ok) { const b = clamp(Math.floor((r.ts - (now - H24)) / (H24 / 24)), 0, 23); buckets[b] = Math.max(buckets[b] ?? 0, r.players); }
  return { samples: rows.length, uptime: rows.length ? ok.length / rows.length * 100 : null, peak: pl.length ? Math.max(...pl) : null, avg: pl.length ? pl.reduce((a, b) => a + b, 0) / pl.length : null, graph: buckets };
}

// ───────────────────────────────────────────── 4. VARIABLE ENGINE ─────────────────────────────────────────────
// A getter returns null when the metric cannot be retrieved → the line/segment using it is hidden (never faked).
const VAR_CATS = { server: ['🖥️', 'Server'], players: ['👥', 'Players'], performance: ['📈', 'Performance'], status: ['🚦', 'Status'], time: ['🕒', 'Date & Time'], extra: ['🧩', 'Additional'], labels: ['🏷️', 'Labels & Texts'], emoji: ['😀', 'Emojis'], custom: ['✨', 'Custom'] };
const num1 = n => (Math.round(n * 10) / 10).toString();
const defaultPort = e => (e === 'bedrock' ? 19132 : 25565);
const BUILTIN = new Map();
const defVar = (name, cat, desc, example, get) => BUILTIN.set(name, { name, cat, desc, example, get });
const onl = c => c.online;                                                    // server answered AND the preview state is "online"
const addr = c => { const s = c.profile.server; return s.host ? (s.port === defaultPort(s.edition) ? s.host : `${s.host}:${s.port}`) : null; };
// server
defVar('IP', 'server', 'Server host / IP exactly as configured', 'play.example.com', c => c.profile.server.host || null);
defVar('PORT', 'server', 'Server port', '25565', c => String(c.profile.server.port));
defVar('VERSION', 'server', 'Version string reported by the server', 'Paper 1.21.1', c => (onl(c) && c.status.version) || null);
defVar('SOFTWARE', 'server', 'Server software (only when it can be detected)', 'Paper', c => (onl(c) && c.status.software) || null);
defVar('MOTD', 'server', 'Server MOTD (colour codes removed)', 'Welcome to the server!', c => (onl(c) && c.status.motd) || null);
defVar('EDITION', 'server', 'Java or Bedrock', 'Java', c => (c.profile.server.edition === 'bedrock' ? 'Bedrock' : 'Java'));
defVar('SERVER_STATUS', 'server', 'Plain status word: Online / Offline', 'Online', c => (c.state === 'online' ? 'Online' : 'Offline'));
defVar('SERVER_NAME', 'server', 'Server name from General Settings', 'My Server', c => c.profile.serverName || c.profile.name);
// players
defVar('PLAYERS_ONLINE', 'players', 'Players online right now', '12', c => (onl(c) ? String(c.status.players.online) : null));
defVar('PLAYERS_MAX', 'players', 'Maximum player slots', '200', c => (onl(c) ? String(c.status.players.max) : null));
defVar('PLAYER_COUNT', 'players', 'Same as {PLAYERS_ONLINE}', '12', c => (onl(c) ? String(c.status.players.online) : null));
defVar('PLAYER_CAPACITY', 'players', 'Online / max as one value', '12/200', c => (onl(c) ? `${c.status.players.online}/${c.status.players.max}` : null));
defVar('PLAYER_PERCENTAGE', 'players', 'How full the server is', '6%', c => (onl(c) && c.status.players.max > 0 ? `${num1(c.status.players.online / c.status.players.max * 100)}%` : null));
defVar('ONLINE_BAR', 'players', 'Progress bar of online / max', '▰▰▱▱▱▱▱▱▱▱', c => { if (!onl(c) || !(c.status.players.max > 0)) return null; const n = clamp(Math.round(c.status.players.online / c.status.players.max * 20), 0, 20); return '▰'.repeat(n) + '▱'.repeat(20 - n); });
const names = c => c.status.players.names || [];
const playerList = c => {
  if (!onl(c)) return null; const pl = c.status.players, p = c.profile.players, all = names(c).map(n => escMd(n));
  if (pl.online === 0) return c.profile.labels.EMPTY_TEXT;
  if (!all.length) return null;
  const sorted = p.sort === 'alpha' ? all.sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' })) : all, shown = sorted.slice(0, p.embedLimit), more = pl.online - shown.length;
  return { shown, more };
};
defVar('PLAYERLIST', 'players', 'Formatted list of online players (one per line)', '• Steve\n• Alex', c => {
  const r = playerList(c); if (r == null || typeof r === 'string') return r; const p = c.profile.players;
  return r.shown.map((n, i) => p.rowFormat.replaceAll('{NAME}', n).replaceAll('{N}', String(i + 1))).join('\n') + (r.more > 0 ? '\n' + p.overflow.replaceAll('{N}', String(r.more)) : '');
});
defVar('PLAYER_NAMES', 'players', 'Online players separated by commas', 'Steve, Alex, Notch', c => {
  const r = playerList(c); if (r == null || typeof r === 'string') return r; const p = c.profile.players;
  return r.shown.join(p.separator) + (r.more > 0 ? ' ' + p.overflow.replaceAll('{N}', String(r.more)) : '');
});
defVar('PLAYER_AVERAGE', 'players', 'Average players, last 24 h (measured by this bot)', '8', c => (c.stats?.avg != null ? num1(c.stats.avg) : null));
defVar('PLAYER_PEAK', 'players', 'Peak players, last 24 h (measured by this bot)', '31', c => (c.stats?.peak != null ? String(c.stats.peak) : null));
defVar('PLAYER_GRAPH', 'players', 'Sparkline of the last 24 h (measured by this bot)', '▁▂▃▅▇█▆▃', c => { const g = c.stats?.graph; if (!g || g.every(x => x == null)) return null; const mx = Math.max(...g.map(x => x ?? 0), 1); return g.map(x => (x == null ? '·' : '▁▂▃▄▅▆▇█'[clamp(Math.round(x / mx * 7), 0, 7)])).join(''); });
// performance
defVar('TPS', 'performance', 'Server TPS (needs a metrics URL)', '19.98', c => (onl(c) && c.status.metrics?.tps != null ? c.status.metrics.tps.toFixed(2) : null));
defVar('MSPT', 'performance', 'Milliseconds per tick (needs a metrics URL)', '12.4 ms', c => (onl(c) && c.status.metrics?.mspt != null ? `${num1(c.status.metrics.mspt)} ms` : null));
defVar('PING', 'performance', 'Ping from the bot to the server (ping/pong round trip)', '48 ms', c => (onl(c) && c.status.ping != null ? `${c.status.ping} ms` : null));
defVar('LATENCY', 'performance', 'Time the server took to answer a full status request', '95 ms', c => (onl(c) && c.status.latency != null ? `${c.status.latency} ms` : null));
defVar('UPTIME', 'performance', 'Monitored availability, last 24 h (measured by this bot)', '99.8%', c => (c.stats?.uptime != null ? `${c.stats.uptime >= 99.95 ? '100' : num1(c.stats.uptime)}%` : null));
defVar('SERVER_UPTIME', 'performance', 'How long the server process has been up (needs a metrics URL)', '3d 4h', c => (onl(c) && c.status.metrics?.uptime != null ? fmtDur(c.status.metrics.uptime) : null));
defVar('CPU_USAGE', 'performance', 'Server CPU usage (needs a metrics URL)', '23.5%', c => (onl(c) && c.status.metrics?.cpu != null ? `${num1(c.status.metrics.cpu)}%` : null));
defVar('RAM_USAGE', 'performance', 'Server RAM usage (needs a metrics URL)', '2.1 / 8.0 GB', c => {
  const m = onl(c) && c.status.metrics; if (!m) return null; const f = mb => (mb >= 1024 ? `${(mb / 1024).toFixed(1)} GB` : `${Math.round(mb)} MB`);
  if (m.ramUsed != null && m.ramMax != null) return m.ramMax >= 1024 ? `${(m.ramUsed / 1024).toFixed(1)} / ${(m.ramMax / 1024).toFixed(1)} GB` : `${Math.round(m.ramUsed)} / ${Math.round(m.ramMax)} MB`;
  if (m.ramUsed != null) return f(m.ramUsed); return m.ramPct != null ? `${num1(m.ramPct)}%` : null;
});
// status
defVar('ONLINE_EMOJI', 'status', 'Emoji chosen for "online"', '🟢', c => c.profile.emojis.online || '🟢');
defVar('OFFLINE_EMOJI', 'status', 'Emoji chosen for "offline"', '🔴', c => c.profile.emojis.offline || '🔴');
defVar('STATUS_INDICATOR', 'status', 'Online or offline emoji, matching the current state', '🟢', c => (c.state === 'online' ? c.profile.emojis.online : c.profile.emojis.offline) || (c.state === 'online' ? '🟢' : '🔴'));
defVar('STATUS_TEXT', 'status', 'Your custom online/offline text for the current state', 'Online', c => (c.state === 'online' ? c.profile.labels.ONLINE_TEXT : c.profile.labels.OFFLINE_TEXT));
defVar('LAST_UPDATED', 'status', 'Auto-updating "x minutes ago" of the last refresh', '2 minutes ago', c => `<t:${Math.floor(c.now / 1000)}:R>`);
defVar('ERROR', 'status', 'Technical reason when the server cannot be reached', 'Connection refused', c => (c.status.error && c.state === 'offline' ? c.status.error : null));
// date & time
defVar('DATE', 'time', 'Current date (shown in each viewer\'s own locale)', 'November 29, 2026', c => `<t:${Math.floor(c.now / 1000)}:D>`);
defVar('TIME', 'time', 'Current time (shown in each viewer\'s own timezone)', '8:50 AM', c => `<t:${Math.floor(c.now / 1000)}:t>`);
defVar('DAY', 'time', 'Weekday name in the profile timezone', 'Sunday', c => { try { return new Intl.DateTimeFormat('en-US', { weekday: 'long', timeZone: c.profile.timezone || 'UTC' }).format(new Date(c.now)); } catch { return new Intl.DateTimeFormat('en-US', { weekday: 'long', timeZone: 'UTC' }).format(new Date(c.now)); } });
// additional
defVar('NETWORK', 'extra', 'Network name from General Settings', 'My Network', c => c.profile.network || c.profile.serverName || null);
defVar('SERVER_ADDRESS', 'extra', 'IP, with :port only if it is not the default', 'play.example.com', addr);
defVar('SEP', 'extra', 'Your separator line (Embed Designer)', '───────────────', c => c.profile.embed.separator || null);
defVar('UPDATE_INTERVAL', 'extra', 'How often the status refreshes', '1m', c => fmtDur(c.profile.auto.intervalSec));
// labels / texts / emojis (editable in their own sections)
for (const [k, [d, desc]] of Object.entries(LABELS)) if (!BUILTIN.has(k)) defVar(k, k === 'ONLINE_TEXT' || k === 'OFFLINE_TEXT' ? 'status' : 'labels', desc, d, c => c.profile.labels[k] ?? d);
for (const [slot, [label, d, v]] of Object.entries(EMOJI_SLOTS)) if (!BUILTIN.has(v)) defVar(v, 'emoji', `Emoji chosen for: ${label}`, d, c => c.profile.emojis[slot] || d);

const VAR_RE = /\{([A-Za-z][A-Za-z0-9_]{0,31})\}/g;
const customVars = c => c.gconf?.vars || {};
function resolve(tpl, ctx, stack = []) {
  if (tpl == null || tpl === '') return '';
  return String(tpl).replace(VAR_RE, (m, n) => {
    const N = n.toUpperCase(), b = BUILTIN.get(N);
    if (b) { const v = b.get(ctx); return v == null ? NA : String(v); }
    const cv = customVars(ctx)[N];
    if (cv) { if (stack.includes(N) || stack.length >= 5) return NA; return resolve(cv.value, ctx, [...stack, N]); }
    return m;                                   // unknown variable: left as typed (the validator reports it)
  });
}
/** Hide whatever depends on an unavailable metric: whole line, or just the " · "-separated segment that uses it. */
function pruneNA(text) {
  if (!NA_RE.test(text)) return text;
  const out = [];
  for (const line of text.split('\n')) {
    if (!NA_RE.test(line)) { out.push(line); continue; }
    const parts = line.split(/(\s[·|•]\s)/); const segs = [], dl = [];
    for (let i = 0; i < parts.length; i += 2) { segs.push(parts[i]); if (parts[i + 1]) dl.push(parts[i + 1]); }
    const kept = []; segs.forEach((s, i) => { if (!NA_RE.test(s)) kept.push([s, dl[i] || dl[i - 1] || ' · ']); });
    if (!kept.length) continue;
    out.push(kept.map(([s], i) => (i ? kept[i - 1][1] : '') + s).join(''));
  }
  return out.join('\n').replace(/^\s+|\s+$/g, '');
}
const render = (tpl, ctx) => pruneNA(resolve(tpl, ctx)).replace(/\uE000|\uE001/g, '');
const unknownVars = (tpl, gconf) => [...new Set([...String(tpl || '').matchAll(VAR_RE)].map(m => m[1].toUpperCase()).filter(n => !BUILTIN.has(n) && !gconf.vars[n]))];
const allVarDefs = gconf => [...BUILTIN.values(), ...Object.entries(gconf.vars).map(([name, v]) => ({ name, cat: 'custom', desc: v.desc || 'Custom variable', example: clip(v.value, 40), custom: true }))];

function mkCtx(profile, status, { state, now = Date.now(), gconf } = {}) {
  const st = status || { online: false, players: { online: 0, max: 0, names: [] }, error: null };
  const s = state || (st.online ? 'online' : 'offline');
  return { profile, status: st, state: s, online: s === 'online' && !!st.online, now, stats: profile.id ? historyStats(profile.id) : null, gconf: gconf || getGuildConf(profile.guild) };
}

// ───────────────────────────────────────────── 5. EMBED + BUTTON BUILDER ─────────────────────────────────────────────
const EMOJI_CUSTOM = /^<(a?):([A-Za-z0-9_]{2,32}):(\d{15,25})>$/;
const EMOJI_UNI = /^(?:\p{Extended_Pictographic}|\p{Regional_Indicator}|[0-9#*]\uFE0F?\u20E3)/u;
const isEmoji = s => { s = String(s || '').trim(); return !!s && (EMOJI_CUSTOM.test(s) || (EMOJI_UNI.test(s) && [...s].length <= 12)); };
const toBtnEmoji = s => { s = String(s || '').trim(); const m = EMOJI_CUSTOM.exec(s); if (m) return { id: m[3], name: m[2], animated: !!m[1] }; return EMOJI_UNI.test(s) ? s : null; };
const MIME_EXT = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp' };
const BTN_STYLES = { Primary: BS.Primary, Secondary: BS.Secondary, Success: BS.Success, Danger: BS.Danger };
const imgRow = id => db.raw.prepare('SELECT id,name,mime,data FROM status_images WHERE id=?').get(id);
const imgInfo = ref => { if (!ref || ref.kind !== 'upload') return null; const r = db.raw.prepare('SELECT id,mime,length(data) AS size FROM status_images WHERE id=?').get(ref.id); return r ? { ...r, name: `st-${r.id}.${MIME_EXT[r.mime] || 'png'}` } : null; };

/** Builds the status embed (+ attachment files) for a given state. Used for previews, publishing and the live updater. */
function buildStatusEmbed(profile, ctx, { withFiles = true } = {}) {
  const E = profile.embed, S = E.show, A = profile.appearance[ctx.state] || profile.appearance.online, files = [], used = [];
  const e = new EmbedBuilder(), R = t => render(t, ctx);
  const imageUrl = ref => {
    if (!ref) return null;
    if (ref.kind === 'url') return isUrl(ref.url) ? ref.url : null;
    const info = imgInfo(ref); if (!info) return null; used.push(info.id);
    if (withFiles && !files.some(f => f.name === info.name)) { const row = imgRow(info.id); if (row) files.push(new AttachmentBuilder(Buffer.from(row.data), { name: info.name })); }
    return `attachment://${info.name}`;
  };
  const slot = k => { const own = profile.images[`${k}_${ctx.state}`]; return ctx.state === 'offline' && !own ? profile.images[`${k}_online`] : own; };
  const col = A.color || { mode: 'none' };
  if (col.mode === 'hex' && hexToInt(col.hex) != null) e.setColor(hexToInt(col.hex)); else if (col.mode === 'red') e.setColor(COLOR_RED);
  const title = S.title ? R(A.title || E.title) : ''; if (title) { e.setTitle(clip(title, 256)); if (isUrl(E.titleUrl)) e.setURL(E.titleUrl); }
  const desc = S.description ? R(A.description || E.description) : ''; if (desc) e.setDescription(clip(desc, 4096));
  const an = S.author ? R(E.author.name) : ''; if (an) { const o = { name: clip(an, 256) }; const ic = imageUrl(profile.images.author); if (ic) o.iconURL = ic; if (isUrl(E.author.url)) o.url = E.author.url; e.setAuthor(o); }
  const ft = S.footer ? R(A.footer || E.footer.text) : ''; if (ft) { const o = { text: clip(ft, 2048) }; const ic = imageUrl(profile.images.footer); if (ic) o.iconURL = ic; e.setFooter(o); }
  if (S.timestamp && E.timestamp) e.setTimestamp(new Date(ctx.now));
  if (S.image) { const u = imageUrl(slot('top')); if (u) e.setImage(u); }
  if (S.thumbnail) { const u = imageUrl(slot('bottom')); if (u) e.setThumbnail(u); }
  const fields = [];
  if (S.fields) for (const f of E.fields) {
    if (!f.enabled || !(f.when === 'always' || f.when === ctx.state)) continue;
    const nm = R(`${f.emoji ? f.emoji + ' ' : ''}${f.name}`).trim(), val = R(f.value).trim(); if (!nm || !val) continue;
    fields.push({ name: clip(nm, 256), value: clip(val, 1024), inline: !!f.inline });
  }
  const size = () => (e.data.title?.length || 0) + (e.data.description?.length || 0) + (e.data.footer?.text.length || 0) + (e.data.author?.name.length || 0) + fields.reduce((n, f) => n + f.name.length + f.value.length, 0);
  while (fields.length > 25) fields.pop(); while (fields.length && size() > 6000) fields.pop();
  if (fields.length) e.addFields(fields);
  if (!e.data.title && !e.data.description && !fields.length && !e.data.image && !e.data.thumbnail && !e.data.author && !e.data.footer) e.setDescription('\u200b');   // Discord rejects empty embeds
  return { embed: e, files, used };
}
function buildButtons(profile, ctx) {
  const btns = [];
  for (const b of profile.buttons) {
    if (!b.enabled) continue; const label = clip(render(b.label, ctx), 80), emoji = toBtnEmoji(b.emoji); if (!label && !emoji) continue;
    const x = new ButtonBuilder(); if (label) x.setLabel(label); if (emoji) x.setEmoji(emoji);
    if (b.action === 'link') { if (!isUrl(b.value)) continue; x.setStyle(BS.Link).setURL(b.value); } else x.setStyle(BTN_STYLES[b.style] || BS.Secondary).setCustomId(`st:b:${profile.id}:${b.id}`);
    btns.push(x);
  }
  const rows = []; for (let i = 0; i < btns.length && rows.length < 5; i += 5) rows.push(new Row().addComponents(...btns.slice(i, i + 5)));
  return rows;
}
const filesSig = files => files.map(f => f.name).sort().join(',');

// ───────────────────────────────────────────── 6. VALIDATION ─────────────────────────────────────────────
function validateProfile(profile, gconf, status) {
  const errors = [], warnings = [], sv = profile.server, E = profile.embed;
  if (!sv.host) errors.push('No server address set (Server Connection).'); else if (!isValidHost(sv.host)) errors.push(`Invalid server address "${clip(sv.host, 60)}".`);
  if (!(sv.port >= 1 && sv.port <= 65535)) errors.push('Port must be between 1 and 65535.');
  if (profile.auto.intervalSec < 30 || profile.auto.intervalSec > 3600) errors.push('Update interval must be 30–3600 seconds.');
  const texts = [E.title, E.description, E.author.name, E.footer.text, ...['online', 'offline'].flatMap(s => [profile.appearance[s].title, profile.appearance[s].description, profile.appearance[s].footer]), ...E.fields.flatMap(f => [f.name, f.value]), ...profile.buttons.map(b => b.label), profile.players.title, ...Object.values(profile.labels)];
  for (const v of Object.values(gconf.vars)) texts.push(v.value);
  const unk = [...new Set(texts.flatMap(t => unknownVars(t, gconf)))]; if (unk.length) errors.push(`Unknown variable${unk.length > 1 ? 's' : ''}: ${unk.slice(0, 8).map(v => `{${v}}`).join(', ')}.`);
  for (const [k, v] of Object.entries(gconf.vars)) { const loop = [...String(v.value).matchAll(VAR_RE)].some(m => m[1].toUpperCase() === k); if (loop) errors.push(`Custom variable {${k}} refers to itself.`); }
  for (const f of E.fields) if (f.enabled && (!f.name.trim() || !f.value.trim())) errors.push('A field has an empty name or value.');
  if (E.fields.length > MAX_FIELDS) errors.push('More than 25 fields.');
  for (const [k, ref] of Object.entries(profile.images)) { if (!ref) continue; if (ref.kind === 'upload' && !imgInfo(ref)) errors.push(`Image "${IMG_SLOTS[k][0]}" is missing — upload it again.`); if (ref.kind === 'url' && !isUrl(ref.url)) errors.push(`Image "${IMG_SLOTS[k][0]}" has an invalid URL.`); }
  for (const [k, v] of Object.entries(profile.emojis)) if (v && !isEmoji(v)) errors.push(`Emoji "${EMOJI_SLOTS[k]?.[0] || k}" is invalid.`);
  const act = profile.buttons.filter(b => b.enabled);
  for (const b of act) { if (b.action === 'link' && !isUrl(b.value)) errors.push(`Button "${clip(b.label, 30)}" needs a valid http(s) URL.`); if (b.emoji && !isEmoji(b.emoji)) errors.push(`Button "${clip(b.label, 30)}" has an invalid emoji.`); if (!b.label.trim() && !b.emoji) errors.push('A button has neither label nor emoji.'); }
  if (act.length > 25) errors.push('More than 25 enabled buttons.');
  for (const state of ['online', 'offline']) {
    const ctx = mkCtx(profile, status, { state, gconf }); const { embed, used } = buildStatusEmbed(profile, ctx, { withFiles: false }), d = embed.data;
    const total = (d.title?.length || 0) + (d.description?.length || 0) + (d.footer?.text.length || 0) + (d.author?.name.length || 0) + (d.fields || []).reduce((n, f) => n + f.name.length + f.value.length, 0);
    if (total > 5900) errors.push(`The ${state} embed is too long (${total}/6000 characters).`);
    const bytes = used.reduce((n, id) => n + (imgInfo({ kind: 'upload', id })?.size || 0), 0); if (bytes > 9 * 1024 * 1024) errors.push(`Uploaded images for the ${state} look total ${(bytes / 1048576).toFixed(1)} MB — Discord allows ~10 MB per message. Use smaller images.`);
    if (d.description === '\u200b' && !d.fields?.length) warnings.push(`The ${state} embed is empty (everything hidden).`);
  }
  if (!act.length) warnings.push('No buttons are enabled.');
  if (!sv.metricsUrl && E.fields.some(f => f.enabled && /\{(TPS|MSPT|CPU_USAGE|RAM_USAGE|SERVER_UPTIME)\}/i.test(f.value))) warnings.push('TPS/MSPT/CPU/RAM are used but no Metrics URL is set — those lines stay hidden.');
  if (profile.players.embedLimit > 30) warnings.push('{PLAYERLIST} limit is above 30.');
  const ch = profile.publish.channelId; if (!ch) warnings.push('No channel selected yet (Publish Settings).');
  return { errors, warnings };
}

// ───────────────────────────────────────────── 7. SESSIONS, PERMISSIONS, UI HELPERS ─────────────────────────────────────────────
// A session = view state of ONE dashboard message (section, page, selection…). Real configuration lives in the database,
// so after a restart an old dashboard message keeps working (its view state simply falls back to defaults).
const sessions = new Map();
const newSess = (pid, section = 'general') => ({ pid, section, sub: 'main', preview: 'live', edState: 'online', sel: null, imgSlot: 'top_online', emojiTarget: 'online', emojiPage: 0, emojiQuery: '', emojiOverlay: null, varCat: 'all', varQuery: '', varPage: 0, filesSig: null, standalone: false, note: null, ts: Date.now() });
setInterval(() => { const cut = Date.now() - 3 * 3600 * 1000; for (const [k, s] of sessions) if (s.ts < cut) sessions.delete(k); }, 10 * 60 * 1000).unref();

const SECTIONS = [
  ['general', '⚙️', 'General Settings', 'Profiles, names and who may edit'], ['embed', '🎨', 'Embed Designer', 'Title, text, colour, fields, visibility'],
  ['text', '📝', 'Text & Custom Labels', 'Every label and status text'], ['vars', '🔣', 'Variables Manager', 'Browse, search and create variables'],
  ['emoji', '😀', 'Emoji Selector', 'Pick server emojis for indicators'], ['image', '🖼️', 'Image Manager', 'Upload / replace / remove images'],
  ['button', '🔘', 'Button Designer', 'Buttons under the published embed'], ['players', '👥', 'Player List Settings', 'The "Who\'s Online" list'],
  ['server', '🌐', 'Server Connection', 'Address, edition, query, metrics'], ['auto', '⏱️', 'Auto Update Settings', 'Interval, retries, appearances'],
  ['publish', '🚀', 'Publish Settings', 'Validate, choose channel and publish'],
];
const secName = k => SECTIONS.find(s => s[0] === k) || SECTIONS[0];
const cid = (act, pid, ...a) => ['st', act, pid, ...a].join(':').slice(0, 100);

function authOf(i, gconf) {                      // manager = owner / Administrator / Manage Server;  authorized = manager or on the access list
  const g = i.guild, perms = i.memberPermissions, manager = !!(g && (g.ownerId === i.user.id || perms?.has(P.Administrator) || perms?.has(P.ManageGuild)));
  let roles = []; try { roles = Array.isArray(i.member?.roles) ? i.member.roles : [...(i.member?.roles?.cache?.keys() || [])]; } catch { /* no roles */ }
  return { manager, authorized: manager || gconf.access.users.includes(i.user.id) || roles.some(r => gconf.access.roles.includes(r)) };
}
// component builders
const btn = (id, label, style = BS.Secondary, o = {}) => { const b = new ButtonBuilder().setCustomId(id).setStyle(style); if (label) b.setLabel(clip(label, 80)); if (o.emoji) b.setEmoji(o.emoji); if (o.disabled) b.setDisabled(true); return b; };
const row = (...c) => new Row().addComponents(...c.filter(Boolean));
const opt = (label, value, o = {}) => { const x = { label: clip(label, 100) || '\u200b', value: String(value).slice(0, 100) }; if (o.desc) x.description = clip(o.desc, 100); if (o.emoji) x.emoji = o.emoji; if (o.def) x.default = true; return x; };
const sel = (id, ph, options, o = {}) => { const s = new StringSelectMenuBuilder().setCustomId(id).setPlaceholder(clip(ph, 150)).addOptions(options.slice(0, 25)); if (o.min != null) s.setMinValues(o.min); if (o.max != null) s.setMaxValues(Math.min(o.max, options.length)); if (o.disabled) s.setDisabled(true); return s; };
const inp = (id, label, style, { req = false, max = 100, ph, val, min } = {}) => { const t = new TextInputBuilder().setCustomId(id).setLabel(clip(label, 45)).setStyle(style).setRequired(req).setMaxLength(max); if (min) t.setMinLength(min); if (ph) t.setPlaceholder(clip(ph, 100)); if (val != null && String(val) !== '') t.setValue(String(val).slice(0, max)); return new Row().addComponents(t); };
const modal = (id, title, ...rows) => new ModalBuilder().setCustomId(id.slice(0, 100)).setTitle(clip(title, 45)).addComponents(...rows);
const onOff = v => (v ? '🟢 On' : '⚫ Off');
const code = s => '`' + String(s).replace(/`/g, "'") + '`';
const escMd = s => String(s).replace(/([\\*_`~|>])/g, '\\$1');
const emojiOpt = s => { const e = toBtnEmoji(s); return e || undefined; };

// ───────────────────────────────────────────── 8. DASHBOARD VIEWS (one per section) ─────────────────────────────────────────────
const IMG_STATE = { top_online: 'online', bottom_online: 'online', top_offline: 'offline', bottom_offline: 'offline' };
const colorLabel = c => (c.mode === 'hex' ? `HEX ${String(c.hex).toUpperCase()}` : c.mode === 'red' ? 'Red' : 'No color');
const imgLabel = r => (!r ? '*empty*' : r.kind === 'url' ? `link · ${clip(r.url, 40)}` : (() => { const i = imgInfo(r); return i ? `upload · ${(i.size / 1024).toFixed(0)} KB` : '⚠️ missing upload'; })());
const roleList = (g, ids) => ids.filter(id => g.roles.cache.has(id)).map(id => `<@&${id}>`).join(' ') || '*none*';

function guildEmojiList(guild, q) {
  const all = [...guild.emojis.cache.values()].sort((a, b) => a.name.localeCompare(b.name));
  return q ? all.filter(e => e.name.toLowerCase().includes(q.toLowerCase())) : all;
}
function emojiTargetInfo(p, t) {
  if (t.startsWith('field:')) { const f = p.embed.fields.find(x => x.id === t.slice(6)); return f ? { label: `Field “${clip(f.name, 30)}”`, cur: f.emoji } : null; }
  if (t.startsWith('button:')) { const b = p.buttons.find(x => x.id === t.slice(7)); return b ? { label: `Button “${clip(b.label, 30)}”`, cur: b.emoji } : null; }
  return EMOJI_SLOTS[t] ? { label: EMOJI_SLOTS[t][0], cur: p.emojis[t] } : null;
}

const VIEWS = {
  general(x, S, p, gc) {
    const g = x.guild, profiles = listProfiles(g.id), au = x.au, rows = [];
    rows.push(row(sel(cid('prof', p.id), 'Switch status profile…', profiles.map(q => opt(q.name, q.id, { desc: `${q.server.host || 'no address'} · ${q.publish.messageId ? 'published' : 'not published'}`, def: q.id === p.id })))));
    if (au.authorized) rows.push(row(btn(cid('gid', p.id), 'Names & Timezone', BS.Primary, { emoji: '✏️' }), btn(cid('gnew', p.id), 'New profile', BS.Success, { emoji: '➕', disabled: profiles.length >= MAX_PROFILES }), btn(cid('gdup', p.id), 'Duplicate', BS.Secondary, { emoji: '📄', disabled: profiles.length >= MAX_PROFILES }), btn(cid('gdel', p.id), 'Delete', BS.Danger, { emoji: '🗑️' })));
    if (au.manager) {
      rows.push(row(new RoleSelectMenuBuilder().setCustomId(cid('grole', p.id)).setPlaceholder('Roles allowed to edit (Manage Server/Admins always can)').setMinValues(0).setMaxValues(10).setDefaultRoles(gc.access.roles.filter(r => g.roles.cache.has(r)).slice(0, 10))));
      rows.push(row(new UserSelectMenuBuilder().setCustomId(cid('guser', p.id)).setPlaceholder('Individual users allowed to edit').setMinValues(0).setMaxValues(10).setDefaultUsers(gc.access.users.slice(0, 10))));
    }
    return {
      desc: `Everyone can **view** this dashboard. Only administrators and the people below can **edit, save and publish**.`,
      fields: [
        { name: 'Profile', value: `**${clip(p.name, 60)}** · ID ${code(p.id)}\nServer name: **${clip(p.serverName, 60)}**\nNetwork: ${p.network ? clip(p.network, 60) : '*not set*'}\nTimezone (for {DAY}): ${code(p.timezone)}`, inline: true },
        { name: 'Connection', value: `${p.server.host ? code(`${p.server.host}:${p.server.port}`) : '*no address yet*'}\n${p.server.edition === 'bedrock' ? '🪨 Bedrock' : '☕ Java'}\nPublished: ${p.publish.messageId ? `<#${p.publish.publishedChannelId}>` : 'no'}`, inline: true },
        { name: 'Who can edit', value: `Roles: ${roleList(g, gc.access.roles)}\nUsers: ${gc.access.users.map(u => `<@${u}>`).join(' ') || '*none*'}\n-# Owner, Administrators and Manage Server members can always edit.`, inline: false },
      ], rows,
    };
  },
  embed(x, S, p) {
    const E = p.embed, au = x.au, rows = [], st = edOf(S);
    if (S.sub === 'fields') {
      const f = E.fields.find(q => q.id === S.sel) || null;
      rows.push(row(sel(cid('fsel', p.id), E.fields.length ? 'Choose a field…' : 'No fields yet — press Add', E.fields.length ? E.fields.map((q, n) => opt(`${n + 1}. ${q.enabled ? '' : '⛔ '}${q.name || '(empty)'}`, q.id, { desc: `${q.inline ? 'inline' : 'full width'} · shown ${q.when}${q.emoji ? ' · ' + q.emoji : ''}`, def: q.id === S.sel })) : [opt('—', 'none')], { disabled: !E.fields.length })));
      if (au.authorized) {
        rows.push(row(btn(cid('f', p.id, 'add'), 'Add', BS.Success, { emoji: '➕', disabled: E.fields.length >= MAX_FIELDS }), btn(cid('f', p.id, 'edit'), 'Edit', BS.Primary, { emoji: '✏️', disabled: !f }), btn(cid('f', p.id, 'up'), null, BS.Secondary, { emoji: '⬆️', disabled: !f }), btn(cid('f', p.id, 'down'), null, BS.Secondary, { emoji: '⬇️', disabled: !f }), btn(cid('f', p.id, 'del'), 'Delete', BS.Danger, { emoji: '🗑️', disabled: !f })));
        rows.push(row(btn(cid('f', p.id, 'inline'), f ? (f.inline ? 'Inline: on' : 'Inline: off') : 'Inline', BS.Secondary, { disabled: !f }), btn(cid('f', p.id, 'en'), f ? (f.enabled ? 'Enabled' : 'Disabled') : 'Enabled', f && !f.enabled ? BS.Danger : BS.Success, { disabled: !f }), btn(cid('f', p.id, 'when'), f ? `Shown: ${f.when}` : 'Shown when', BS.Secondary, { disabled: !f }), btn(cid('f', p.id, 'emoji'), 'Emoji', BS.Secondary, { emoji: '😀', disabled: !f }), btn(cid('f', p.id, 'back'), 'Back', BS.Secondary, { emoji: '↩️' })));
      } else rows.push(row(btn(cid('f', p.id, 'back'), 'Back', BS.Secondary, { emoji: '↩️' })));
      return { desc: `**Fields** (${E.fields.length}/${MAX_FIELDS}) — each has a name, a value, inline on/off, an optional emoji and a state it is shown in. Names and values accept variables like {PLAYERS_ONLINE}. Lines using a metric that can't be retrieved are hidden automatically.`, fields: f ? [{ name: `Selected: ${clip(f.name, 80)}`, value: clip(f.value, 900) || '*empty*' }] : [], rows };
    }
    rows.push(row(sel(cid('eel', p.id), `Edit an element… (${st} look)`, [opt('Title & link', 'title', { emoji: '🏷️' }), opt('Description', 'desc', { emoji: '📄' }), opt('Author name & link', 'author', { emoji: '👤' }), opt('Footer text', 'footer', { emoji: '🔻' }), opt('Separator line ({SEP})', 'sep', { emoji: '➖' }), opt(`Timestamp: ${E.timestamp ? 'turn off' : 'turn on'}`, 'ts', { emoji: '🕒' })])));
    rows.push(row(btn(cid('ecol', p.id, 'hex'), 'HEX…', BS.Primary, { emoji: '🎨' }), btn(cid('ecol', p.id, 'red'), 'Red', BS.Danger), btn(cid('ecol', p.id, 'none'), 'No color', BS.Secondary), btn(cid('ecol', p.id, 'state'), `Editing: ${st === 'online' ? '🟢 Online' : '🔴 Offline'}`, BS.Secondary)));
    rows.push(row(sel(cid('evis', p.id), 'Visible sections', [['title', 'Title'], ['description', 'Description'], ['author', 'Author'], ['footer', 'Footer'], ['thumbnail', 'Bottom image (thumbnail)'], ['image', 'Top image (main image)'], ['timestamp', 'Timestamp'], ['fields', 'Fields'], ['buttons', 'Buttons']].map(([k, l]) => opt(l, k, { def: E.show[k] })), { min: 0, max: 9 })));
    rows.push(row(btn(cid('esub', p.id, 'fields'), `Fields (${E.fields.length})`, BS.Primary, { emoji: '📋' }), btn(cid('epv', p.id), `Preview: ${{ live: 'Live', online: 'Online', offline: 'Offline' }[S.preview]}`, BS.Secondary, { emoji: '👁️' }), btn(cid('ereset', p.id), 'Reset design', BS.Danger, { emoji: '♻️' })));
    const a = p.appearance;
    return { desc: `Everything below is editable. You are editing the **${st}** look (text edits for *offline* are overrides — leave them empty to inherit the online text).\nDiscord embeds are always left-aligned; use markdown (\`#\` headers, \`-#\` small text) in templates for emphasis.`, fields: [{ name: 'Colors', value: `🟢 ${colorLabel(a.online.color)}\n🔴 ${colorLabel(a.offline.color)}`, inline: true }, { name: 'Elements', value: `Title: ${code(clip(E.title, 40) || '—')}\nAuthor: ${code(clip(E.author.name, 30) || '—')}\nFooter: ${code(clip(E.footer.text, 40) || '—')}\nSeparator: ${E.separator ? code(E.separator) : '—'}`, inline: true }], rows: au.authorized ? rows : [rows[3] ? row(btn(cid('esub', p.id, 'fields'), `View fields (${E.fields.length})`, BS.Primary, { emoji: '📋' })) : null].filter(Boolean) };
  },
  text(x, S, p) {
    const au = x.au, keys = Object.keys(LABELS), rows = [];
    rows.push(row(sel(cid('lsel', p.id), au.authorized ? 'Choose a label to edit…' : 'Labels (read-only)', keys.map(k => opt(`{${k}}`, k, { desc: p.labels[k], def: k === S.sel })), { disabled: !au.authorized })));
    if (au.authorized) rows.push(row(btn(cid('l', p.id, 'edit'), 'Edit selected', BS.Primary, { emoji: '✏️', disabled: !S.sel }), btn(cid('l', p.id, 'reset'), 'Reset selected', BS.Secondary, { emoji: '↩️', disabled: !S.sel }), btn(cid('l', p.id, 'resetall'), 'Reset all labels', BS.Danger, { emoji: '♻️' })));
    return { desc: `Every label is a variable (for example {LABEL_PLAYERS}). Change the text here and every place that uses it updates. You can also type your own wording with text before/after variables, such as ${code('{PLAYERS_ONLINE} / {PLAYERS_MAX} Playing')}, directly in the Embed Designer.`, fields: [{ name: 'Labels', value: clip(keys.map(k => `${code('{' + k + '}')} → ${clip(p.labels[k], 50)}${p.labels[k] !== LABELS[k][0] ? ' ✏️' : ''}`).join('\n'), 1020) }], rows };
  },
  vars(x, S, p, gc, st) {
    const au = x.au, defs = allVarDefs(gc).filter(d => (S.varCat === 'all' || d.cat === S.varCat) && (!S.varQuery || (d.name + ' ' + d.desc).toLowerCase().includes(S.varQuery.toLowerCase())));
    const order = Object.keys(VAR_CATS); defs.sort((a, b) => order.indexOf(a.cat) - order.indexOf(b.cat) || a.name.localeCompare(b.name));
    const per = 10, pages = Math.max(1, Math.ceil(defs.length / per)); S.varPage = clamp(S.varPage, 0, pages - 1); const pg = defs.slice(S.varPage * per, S.varPage * per + per);
    const cur = defs.find(d => d.name === S.sel) || pg[0] || null; if (cur) S.sel = cur.name;
    const ctx = mkCtx(p, st, { gconf: gc }), show = n => { const v = render(`{${n}}`, ctx); return v ? clip(v.replace(/\n/g, ' ⏎ '), 50) : '*unavailable (hidden)*'; };
    const rows = [];
    rows.push(row(sel(cid('vsel', p.id), pg.length ? 'Select a variable for details / copy…' : 'No variables match', pg.length ? pg.map(d => opt(`{${d.name}}`, d.name, { desc: d.desc, def: cur && d.name === cur.name })) : [opt('—', 'none')], { disabled: !pg.length })));
    rows.push(row(sel(cid('vcat', p.id), 'Category', [opt('All variables', 'all', { emoji: '📚', def: S.varCat === 'all' }), ...Object.entries(VAR_CATS).map(([k, [e, n]]) => opt(`${n} (${allVarDefs(gc).filter(d => d.cat === k).length})`, k, { emoji: e, def: S.varCat === k }))])));
    rows.push(row(btn(cid('v', p.id, 'prev'), null, BS.Secondary, { emoji: '◀️', disabled: S.varPage <= 0 }), btn(cid('v', p.id, 'next'), null, BS.Secondary, { emoji: '▶️', disabled: S.varPage >= pages - 1 }), btn(cid('v', p.id, 'search'), S.varQuery ? `Search: ${clip(S.varQuery, 14)}` : 'Search', BS.Secondary, { emoji: '🔍' }), btn(cid('v', p.id, 'copy'), 'Copy syntax', BS.Primary, { emoji: '📋', disabled: !cur }), btn(cid('v', p.id, 'clear'), 'Clear', BS.Secondary, { disabled: !S.varQuery && S.varCat === 'all' })));
    if (au.authorized) rows.push(row(btn(cid('v2', p.id, 'create'), 'Create custom', BS.Success, { emoji: '➕', disabled: Object.keys(gc.vars).length >= MAX_CUSTOM_VARS }), btn(cid('v2', p.id, 'edit'), 'Edit', BS.Primary, { emoji: '✏️', disabled: !cur?.custom }), btn(cid('v2', p.id, 'del'), 'Delete', BS.Danger, { emoji: '🗑️', disabled: !cur?.custom })));
    const list = pg.map(d => `${d.custom ? '✨' : VAR_CATS[d.cat][0]} ${code('{' + d.name + '}')} — ${clip(d.desc, 55)}\n-# ↳ ${show(d.name)}`).join('\n');
    const f = [{ name: `Variables ${defs.length ? S.varPage * per + 1 : 0}–${Math.min(defs.length, S.varPage * per + per)} of ${defs.length} · page ${S.varPage + 1}/${pages}`, value: clip(list, 1020) || '*Nothing matches your search.*' }];
    if (cur) f.push({ name: `Details: {${cur.name}}`, value: clip(`Category: **${VAR_CATS[cur.cat][1]}**\n${cur.desc}\nExample: ${code(clip(String(cur.example).replace(/\n/g, ' ⏎ '), 60))}\nLive output: ${show(cur.name)}${cur.custom ? `\nRaw value: ${code(clip(gc.vars[cur.name].value, 200))}` : ''}`, 1020) });
    return { desc: `Use variables in titles, descriptions, fields, footers and button labels. A variable whose metric can't be retrieved hides its line. Create your own reusable variables with **Create custom** — custom values may contain other variables.${S.varQuery ? `\n🔍 Filter: **${clip(S.varQuery, 40)}**` : ''}`, fields: f, rows };
  },
  emoji(x, S, p) {
    const g = x.guild, au = x.au, rows = [], ov = S.emojiOverlay, tgt = emojiTargetInfo(p, S.emojiTarget) || emojiTargetInfo(p, 'online'); if (!emojiTargetInfo(p, S.emojiTarget)) S.emojiTarget = 'online';
    const list = guildEmojiList(g, S.emojiQuery), pages = Math.max(1, Math.ceil(list.length / 25)); S.emojiPage = clamp(S.emojiPage, 0, pages - 1); const pg = list.slice(S.emojiPage * 25, S.emojiPage * 25 + 25);
    if (!ov) rows.push(row(sel(cid('xslot', p.id), 'Choose what to set an emoji for…', Object.entries(EMOJI_SLOTS).map(([k, [l]]) => opt(l, k, { desc: `Now: ${p.emojis[k] || '(default)'} · {${EMOJI_SLOTS[k][2]}}`, emoji: emojiOpt(p.emojis[k]), def: k === S.emojiTarget })))));
    rows.push(row(sel(cid('xpick', p.id), au.authorized ? (pg.length ? `Pick a server emoji (${list.length} found)…` : 'No server emojis found — use Manual') : 'Server emojis (read-only)', pg.length ? pg.map(e => opt(e.name, e.id, { desc: e.animated ? 'animated' : 'static', emoji: { id: e.id, name: e.name, animated: !!e.animated } })) : [opt('—', 'none')], { disabled: !au.authorized || !pg.length })));
    rows.push(row(btn(cid('x', p.id, 'prev'), null, BS.Secondary, { emoji: '◀️', disabled: S.emojiPage <= 0 }), btn(cid('x', p.id, 'next'), null, BS.Secondary, { emoji: '▶️', disabled: S.emojiPage >= pages - 1 }), btn(cid('x', p.id, 'search'), S.emojiQuery ? `Search: ${clip(S.emojiQuery, 12)}` : 'Search', BS.Secondary, { emoji: '🔍' }), btn(cid('x', p.id, 'manual'), 'Manual', BS.Primary, { emoji: '⌨️', disabled: !au.authorized }), btn(cid('x', p.id, 'reset'), ov ? 'Remove' : 'Default', BS.Secondary, { emoji: '🧹', disabled: !au.authorized })));
    if (ov) rows.push(row(btn(cid('x', p.id, 'done'), 'Done', BS.Success, { emoji: '✅' })));
    return { desc: `Setting the emoji for **${tgt.label}** — current: ${tgt.cur || '*default*'}.\nServer emojis (incl. animated) can be picked from the list; **Manual** accepts a Unicode emoji, ${code(':name:')} of a server emoji, or a full ${code('<:name:id>')} / ${code('<a:name:id>')}.${g.emojis.cache.size ? '' : '\n⚠️ This server has no custom emojis.'}`, fields: [{ name: 'Current emoji set', value: Object.entries(EMOJI_SLOTS).map(([k, [l, , v]]) => `${p.emojis[k] || '▫️'} ${l} · ${code('{' + v + '}')}`).join('\n') }], rows };
  },
  image(x, S, p) {
    const au = x.au, rows = [], slot = S.imgSlot, ref = p.images[slot], sw = /^(top|bottom)_/.test(slot);
    rows.push(row(sel(cid('islot', p.id), 'Choose an image slot…', Object.entries(IMG_SLOTS).map(([k, [l, w]]) => opt(l, k, { desc: `${p.images[k] ? '✅ ' + (p.images[k].kind === 'url' ? 'link' : 'upload') : '▫️ empty'} · ${w}`, def: k === slot })))));
    if (au.authorized) rows.push(row(btn(cid('i', p.id, 'upload'), 'Upload from device', BS.Primary, { emoji: '📤', disabled: !HAS_UPLOAD }), btn(cid('i', p.id, 'url'), 'Use image URL', BS.Secondary, { emoji: '🔗' }), btn(cid('i', p.id, 'remove'), 'Remove', BS.Danger, { emoji: '🗑️', disabled: !ref }), btn(cid('i', p.id, 'swap'), 'Swap top ↔ bottom', BS.Secondary, { emoji: '🔁', disabled: !sw })));
    const info = ref?.kind === 'upload' ? imgInfo(ref) : null;
    return { desc: `**Top image** is the large embed image; **Bottom image** is the embed thumbnail. Offline slots fall back to the online image when empty. Uploads are stored in the bot's database — no links needed.${HAS_UPLOAD ? '' : '\n⚠️ Device upload needs discord.js 14.24+. Use an image URL until you update.'}`, fields: [{ name: `Selected: ${IMG_SLOTS[slot][0]}`, value: `${imgLabel(ref)}${info ? `\nType ${code(info.mime)} · file ${code(info.name)}` : ''}\nShown as: ${IMG_SLOTS[slot][1]}\n-# Preview below shows the ${IMG_STATE[slot] ? IMG_STATE[slot] : 'current'} look.` }, { name: 'All slots', value: Object.entries(IMG_SLOTS).map(([k, [l]]) => `${k === slot ? '▶️' : '▫️'} ${l}: ${imgLabel(p.images[k])}`).join('\n') }], rows };
  },
  button(x, S, p, gc, st) {
    const au = x.au, rows = [], b = p.buttons.find(q => q.id === S.sel) || null, ctx = mkCtx(p, st, { gconf: gc });
    rows.push(row(sel(cid('bsel', p.id), p.buttons.length ? 'Choose a button…' : 'No buttons — press Add', p.buttons.length ? p.buttons.map((q, n) => opt(`${n + 1}. ${q.enabled ? '' : '⛔ '}${clip(render(q.label, ctx) || q.label, 60)}`, q.id, { desc: `${q.action}${q.action === 'link' ? ' · ' + clip(q.value || 'no URL', 50) : ''}`, emoji: emojiOpt(q.emoji), def: q.id === S.sel })) : [opt('—', 'none')], { disabled: !p.buttons.length })));
    if (au.authorized) {
      rows.push(row(sel(cid('bact', p.id), b ? `Action: ${b.action}` : 'Action of the selected button…', [opt('Link — open a URL', 'link', { emoji: '🔗', def: b?.action === 'link' }), opt('Copy IP — show the address to copy', 'copyip', { emoji: '📋', def: b?.action === 'copyip' }), opt("Who's Online — player list", 'players', { emoji: '👥', def: b?.action === 'players' }), opt('Refresh — update the status now', 'refresh', { emoji: '🔄', def: b?.action === 'refresh' }), opt('Message — private custom text', 'message', { emoji: '💬', def: b?.action === 'message' })], { disabled: !b })));
      rows.push(row(btn(cid('bb', p.id, 'label'), 'Label', BS.Primary, { emoji: '✏️', disabled: !b }), btn(cid('bb', p.id, 'emoji'), 'Emoji', BS.Secondary, { emoji: '😀', disabled: !b }), btn(cid('bb', p.id, 'style'), b ? `Style: ${b.style}` : 'Style', BS.Secondary, { emoji: '🎨', disabled: !b || b.action === 'link' }), btn(cid('bb', p.id, 'value'), b?.action === 'message' ? 'Text' : 'URL', BS.Secondary, { emoji: '🔗', disabled: !b || !['link', 'message'].includes(b.action) }), btn(cid('bb', p.id, 'toggle'), b ? (b.enabled ? 'Enabled' : 'Disabled') : 'Enabled', b && !b.enabled ? BS.Danger : BS.Success, { disabled: !b })));
      rows.push(row(btn(cid('bb', p.id, 'add'), 'Add button', BS.Success, { emoji: '➕', disabled: p.buttons.length >= MAX_BUTTONS }), btn(cid('bb', p.id, 'up'), null, BS.Secondary, { emoji: '⬆️', disabled: !b }), btn(cid('bb', p.id, 'down'), null, BS.Secondary, { emoji: '⬇️', disabled: !b }), btn(cid('bb', p.id, 'del'), 'Delete', BS.Danger, { emoji: '🗑️', disabled: !b })));
    }
    const line = q => `${q.enabled ? '🟢' : '⚫'} ${q.emoji || ''} **${clip(render(q.label, ctx) || '—', 40)}** — ${q.action}${q.action === 'link' ? ` → ${q.value ? clip(q.value, 40) : '⚠️ no URL'}` : q.action === 'message' ? ` → ${clip(q.value || '⚠️ no text', 40)}` : ''}`;
    return { desc: `Buttons appear in this order under the published embed (${p.buttons.filter(q => q.enabled).length} enabled, max 25). Every button type has a working interaction. Labels accept variables. Link buttons need an http(s) URL before they can be enabled.`, fields: [{ name: 'Buttons', value: clip(p.buttons.map((q, n) => `${n + 1}. ${line(q)}`).join('\n') || '*none*', 1020) }], rows };
  },
  players(x, S, p) {
    const au = x.au, pl = p.players;
    return {
      desc: 'Controls the **Who\'s Online** list (opened by the Who\'s Online button) and the {PLAYERLIST} / {PLAYER_NAMES} variables. The empty-state text is the label {EMPTY_TEXT} (Text & Custom Labels).',
      fields: [{ name: 'List', value: `Title: ${code(clip(pl.title, 60))}\nRow format: ${code(pl.rowFormat)}\nNames per page: **${pl.perPage}**\nSort: **${pl.sort === 'alpha' ? 'A → Z' : 'as reported'}** · Numbered: ${onOff(pl.numbered)}`, inline: true }, { name: 'In the embed', value: `{PLAYERLIST} shows up to **${pl.embedLimit}** names\nOverflow: ${code(pl.overflow)}\n{PLAYER_NAMES} separator: ${code(pl.separator)}`, inline: true }, { name: 'Empty state', value: clip(p.labels.EMPTY_TEXT, 300) }],
      rows: [row(btn(cid('pls', p.id, 'edit'), 'Edit format', BS.Primary, { emoji: '✏️', disabled: !au.authorized }), btn(cid('pls', p.id, 'sort'), `Sort: ${pl.sort === 'alpha' ? 'A–Z' : 'as reported'}`, BS.Secondary, { disabled: !au.authorized }), btn(cid('pls', p.id, 'num'), `Numbered: ${pl.numbered ? 'on' : 'off'}`, BS.Secondary, { disabled: !au.authorized }), btn(cid('pls', p.id, 'empty'), 'Empty text', BS.Secondary, { emoji: '💤', disabled: !au.authorized }), btn(cid('pls', p.id, 'prev'), 'Preview list', BS.Success, { emoji: '👁️' }))],
    };
  },
  server(x, S, p, gc, st) {
    const s = p.server, au = x.au;
    return {
      desc: 'Where the data comes from. **Java** uses Server List Ping (+ optional UDP Query for the full player list). **Bedrock** uses the RakNet ping. Private/internal addresses are blocked.',
      fields: [{ name: 'Server', value: `${s.host ? code(`${s.host}:${s.port}`) : '⚠️ *no address*'} · ${s.edition === 'bedrock' ? '🪨 Bedrock' : '☕ Java'}\nTimeout: **${s.timeoutMs} ms**`, inline: true }, { name: 'Optional data', value: `UDP Query: ${s.edition === 'bedrock' ? 'n/a' : s.query.enabled ? `🟢 port ${s.query.port || s.port}` : '⚫ off'}\nMetrics URL: ${s.metricsUrl ? code(clip(s.metricsUrl, 50)) : '⚫ not set'}`, inline: true },
        { name: 'Last query', value: st.online ? `🟢 online · ${st.players.online}/${st.players.max} · ping ${st.ping ?? '?'} ms${st.queryUsed ? ' · query ✅' : ''}${st.queryError ? `\n-# Query: ${clip(st.queryError, 120)}` : ''}${st.metricsError ? `\n-# Metrics: ${clip(st.metricsError, 120)}` : ''}` : `🔴 ${clip(st.error || 'offline', 200)}` },
        { name: 'About metrics', value: 'TPS/MSPT/CPU/RAM/server uptime cannot be read from the Minecraft protocol. Point **Metrics URL** at a JSON endpoint with any of: `tps`, `mspt`, `cpu` (0-100), `ram_used_mb`, `ram_max_mb` (or `ram_percent`), `uptime_seconds`. Without it these variables stay hidden.' }],
      rows: au.authorized ? [row(btn(cid('sv', p.id, 'addr'), 'Address & port', BS.Primary, { emoji: '🌐' }), btn(cid('sv', p.id, 'edition'), s.edition === 'bedrock' ? 'Edition: Bedrock' : 'Edition: Java', BS.Secondary), btn(cid('sv', p.id, 'query'), 'UDP Query', BS.Secondary, { emoji: '🔎', disabled: s.edition === 'bedrock' }), btn(cid('sv', p.id, 'metrics'), 'Metrics URL', BS.Secondary, { emoji: '📊' }), btn(cid('sv', p.id, 'test'), 'Test connection', BS.Success, { emoji: '🧪' }))] : [row(btn(cid('sv', p.id, 'test'), 'Test connection', BS.Success, { emoji: '🧪' }))],
    };
  },
  auto(x, S, p) {
    const a = p.auto, au = x.au; const rows = [];
    rows.push(row(btn(cid('au', p.id, 'toggle'), `Auto-update: ${a.enabled ? 'On' : 'Off'}`, a.enabled ? BS.Success : BS.Secondary, { disabled: !au.authorized }), btn(cid('au', p.id, 'interval'), 'Interval & retries', BS.Primary, { emoji: '⏱️', disabled: !au.authorized }), btn(cid('au', p.id, 'online'), 'Online look', BS.Secondary, { emoji: '🟢', disabled: !au.authorized }), btn(cid('au', p.id, 'offline'), 'Offline look', BS.Secondary, { emoji: '🔴', disabled: !au.authorized }), btn(cid('au', p.id, 'error'), 'Error text', BS.Secondary, { emoji: '⚠️', disabled: !au.authorized })));
    if (au.authorized) {
      rows.push(row(sel(cid('aurm', p.id), 'Refresh behavior…', [opt('Always edit the message every interval', 'always', { desc: 'Keeps “refreshed x ago” accurate', def: a.refresh.mode === 'always' }), opt('Only edit when something changed', 'changed', { desc: 'Fewer Discord API calls (still refreshes every 10 min)', def: a.refresh.mode === 'changed' })])));
      rows.push(row(sel(cid('auof', p.id), 'When the server cannot be reached…', [opt('Show the offline look immediately', 'offline', { def: a.refresh.onFail === 'offline' }), opt('Keep the last message for 3 failed checks', 'keep', { desc: 'Avoids flicker on single dropped packets', def: a.refresh.onFail === 'keep' })])));
    }
    return { desc: 'The published message is **edited in place** on a timer — never re-posted. Timers are restored automatically after a restart.', fields: [{ name: 'Schedule', value: `Auto-update: ${onOff(a.enabled)}\nEvery **${fmtDur(a.intervalSec)}** (min 30 s)\nRetries: **${a.retries}** × ${a.retryDelaySec}s apart`, inline: true }, { name: 'Looks', value: `🟢 **${clip(p.labels.ONLINE_TEXT, 30)}** · ${colorLabel(p.appearance.online.color)}\n🔴 **${clip(p.labels.OFFLINE_TEXT, 30)}** · ${colorLabel(p.appearance.offline.color)}\nError: ${clip(p.labels.ERROR_TEXT, 60)}`, inline: true }, { name: 'Status', value: p.publish.messageId ? `Published${p.publish.lastEditAt ? ` · last edit <t:${Math.floor(p.publish.lastEditAt / 1000)}:R>` : ''}${p.publish.lastError ? `\n⚠️ ${clip(p.publish.lastError, 200)}` : ''}` : 'Not published yet' }], rows };
  },
  publish(x, S, p, gc, st) {
    const au = x.au, pb = p.publish, v = validateProfile(p, gc, st), url = pb.messageId && pb.publishedChannelId ? `https://discord.com/channels/${p.guild}/${pb.publishedChannelId}/${pb.messageId}` : null, rows = [];
    rows.push(row(new ChannelSelectMenuBuilder().setCustomId(cid('pch', p.id)).setPlaceholder('Choose the channel to publish in…').setChannelTypes([ChannelType.GuildText, ChannelType.GuildAnnouncement, ChannelType.PublicThread, ChannelType.PrivateThread, ChannelType.AnnouncementThread]).setMinValues(1).setMaxValues(1).setDisabled(!au.authorized).setDefaultChannels(pb.channelId && x.guild.channels.cache.has(pb.channelId) ? [pb.channelId] : [])));
    rows.push(row(btn(cid('pb', p.id, 'publish'), pb.messageId ? 'Update published message' : 'Publish', BS.Success, { emoji: '🚀', disabled: !au.authorized }), btn(cid('pb', p.id, 'republish'), 'Post as new message', BS.Secondary, { emoji: '🔁', disabled: !au.authorized || !pb.messageId }), btn(cid('pb', p.id, 'unpublish'), 'Unpublish', BS.Danger, { emoji: '🗑️', disabled: !au.authorized || !pb.messageId }), btn(cid('pb', p.id, 'check'), 'Validate', BS.Secondary, { emoji: '🔎' })));
    rows.push(row(btn(cid('pb', p.id, 'now'), 'Update now', BS.Primary, { emoji: '▶️', disabled: !au.authorized || !pb.messageId }), btn(cid('pb', p.id, 'recreate'), `Recreate if deleted: ${p.auto.recreateIfDeleted ? 'On' : 'Off'}`, BS.Secondary, { emoji: '♻️', disabled: !au.authorized }), url ? new ButtonBuilder().setStyle(BS.Link).setURL(url).setLabel('Open message') : null));
    const lines = [...v.errors.map(e => `❌ ${e}`), ...v.warnings.map(w => `⚠️ ${w}`)];
    return { desc: 'Publishing validates everything, shows a full preview, then posts (or **edits the existing message — no duplicates**) and starts the auto-updater.', fields: [{ name: v.errors.length ? '❌ Not ready to publish' : '✅ Ready to publish', value: clip(lines.join('\n') || 'All checks passed.', 1020) }, { name: 'Published message', value: pb.messageId ? `In <#${pb.publishedChannelId}> · [jump](${url})${pb.publishedAt ? `\nSince <t:${Math.floor(pb.publishedAt / 1000)}:R>` : ''}${pb.lastError ? `\n⚠️ ${clip(pb.lastError, 200)}` : ''}` : `Not published${pb.lastError ? `\n⚠️ ${clip(pb.lastError, 200)}` : ''}\nTarget: ${pb.channelId ? `<#${pb.channelId}>` : '*no channel selected*'}` }], rows };
  },
};

// ───────────────────────────────────────────── 9. DASHBOARD RENDERING ─────────────────────────────────────────────
const edOf = S => (S.preview === 'offline' ? 'offline' : 'online');
const embedChars = e => { const d = e.data || e; return (d.title?.length || 0) + (d.description?.length || 0) + (d.footer?.text?.length || 0) + (d.author?.name?.length || 0) + (d.fields || []).reduce((n, f) => n + f.name.length + f.value.length, 0); };
const INFO_COLOR = 0x5865F2;

async function renderDash(x, S) {
  S.ts = Date.now();
  const p = getProfile(S.pid);
  if (!p) return { embeds: [new EmbedBuilder().setColor(COLOR_RED).setDescription('❌ This status profile no longer exists. Run `/status setup` again.')], components: [], attachments: [] };
  const gc = x.gc, [, icon, name] = secName(S.section);
  const st = await getStatus(p, { maxAge: 20000 });
  let state = S.preview === 'live' ? (st.online ? 'online' : 'offline') : S.preview, pst = st, warn = '';
  if (S.preview === 'online' && !st.online) { const lg = lastGood.get(p.id); if (lg) { pst = lg; warn = '\n-# 🔎 Server is offline right now — preview uses the last known online data.'; } else warn = '\n-# 🔎 Server is offline right now and there is no earlier data — metric lines are hidden in this preview.'; }
  const v = VIEWS[S.section](x, S, p, gc, st);
  const info = new EmbedBuilder().setColor(INFO_COLOR).setTitle(`${icon} ${name} — ${clip(p.name, 40)}`).setDescription(clip(`${S.note ? S.note + '\n\n' : ''}${v.desc}${warn}`, 1800));
  if (v.fields?.length) info.addFields(v.fields.map(f => ({ name: clip(f.name, 250), value: clip(f.value, 1020), inline: !!f.inline })));
  info.setFooter({ text: x.au.authorized ? `Editing enabled · profile ${p.id}` : `🔒 Read-only — editing needs Manage Server or an authorized role · profile ${p.id}` });
  S.note = null;
  const embeds = [info], out = { content: '' };
  if (!S.standalone) {
    const built = buildStatusEmbed(p, mkCtx(p, pst, { state, gconf: gc })); const btns = p.embed.show.buttons ? p.buttons.filter(b => b.enabled && (b.action !== 'link' || isUrl(b.value))).map(b => `${b.emoji ? b.emoji + ' ' : ''}${clip(render(b.label, mkCtx(p, pst, { state, gconf: gc })), 24)}`) : [];
    embeds.push(built.embed);
    if (embedChars(info) + embedChars(built.embed) > 5600) { info.setFields([]); info.setDescription(clip(info.data.description, 300)); }
    if (btns.length) info.setFooter({ text: clip(`${info.data.footer.text}  ·  Buttons: ${btns.join(' | ')}`, 2000) });
    const sig = filesSig(built.files); if (sig !== S.filesSig) { out.files = built.files; out.attachments = []; S.filesSig = sig; }
    out.content = `**Live preview** · ${state === 'online' ? '🟢 online' : '🔴 offline'} look${S.preview === 'live' ? ' (current server state)' : ' (forced)'}`;
  } else if (S.filesSig !== '') { out.attachments = []; S.filesSig = ''; }
  const rows = S.standalone ? v.rows : [row(sel(cid('nav', p.id), `Section: ${name}`, SECTIONS.map(([k, e, n, d]) => opt(n, k, { desc: d, emoji: e, def: k === S.section })))), ...v.rows];
  return { ...out, embeds, components: rows.slice(0, 5) };
}

// ───────────────────────────────────────────── 10. DASHBOARD ACTIONS ─────────────────────────────────────────────
// Handler shape:  { sec, view, manager, modal(c) → ModalBuilder|null (sync, before acknowledging), run(c) → undefined | {error} | {note} | {followUp} }
const err = t => ({ error: t });
const varNote = (txt, gc) => { const u = unknownVars(txt, gc); return u.length ? `⚠️ Unknown variable${u.length > 1 ? 's' : ''}: ${u.map(n => `{${n}}`).join(', ')} — they will show as typed (check **Variables**).` : null; };
const mut = mutate;
const cycle = (arr, v) => arr[(arr.indexOf(v) + 1) % arr.length];
const defaultFor = t => EMOJI_SLOTS[t]?.[1] || '';
function applyEmoji(pid, target, val) {
  return mut(pid, p => {
    if (target.startsWith('field:')) { const f = p.embed.fields.find(q => q.id === target.slice(6)); if (f) f.emoji = val; }
    else if (target.startsWith('button:')) { const b = p.buttons.find(q => q.id === target.slice(7)); if (b) b.emoji = val; }
    else if (EMOJI_SLOTS[target]) p.emojis[target] = val;
  });
}
function parseEmojiInput(s, guild) {
  s = String(s || '').trim(); if (!s) return { ok: false, msg: 'Enter an emoji.' };
  let m = EMOJI_CUSTOM.exec(s); if (m) { return { ok: true, val: s, known: !!guild.client.emojis.cache.get(m[3]) }; }
  m = /^:?([A-Za-z0-9_]{2,32}):?$/.exec(s); if (m) { const e = guild.emojis.cache.find(q => q.name.toLowerCase() === m[1].toLowerCase()); if (e) return { ok: true, val: e.toString(), known: true }; return { ok: false, msg: `No server emoji named “${m[1]}”.` }; }
  if (/^\d{15,25}$/.test(s)) { const e = guild.client.emojis.cache.get(s); if (e) return { ok: true, val: e.toString(), known: true }; return { ok: false, msg: 'No emoji with that ID is visible to the bot.' }; }
  return isEmoji(s) ? { ok: true, val: s, known: true } : { ok: false, msg: 'That is not a valid emoji.' };
}
const gcImages = guild => {                      // delete uploaded images nothing references any more
  const used = new Set(listProfiles(guild).flatMap(p => Object.values(p.images)).filter(r => r?.kind === 'upload').map(r => r.id));
  for (const r of db.raw.prepare('SELECT id FROM status_images WHERE guild=? AND ts<?').all(guild, Date.now() - 3600000)) if (!used.has(r.id)) db.raw.prepare('DELETE FROM status_images WHERE id=?').run(r.id);
};
const confirmPayload = (text, okId, okLabel = 'Confirm') => ({ content: text, flags: EPH, components: [row(btn(okId, okLabel, BS.Danger), btn('st:cancel:x', 'Cancel', BS.Secondary))] });
const stateText = (p, ed) => (ed === 'offline' ? { title: p.appearance.offline.title, description: p.appearance.offline.description, footer: p.appearance.offline.footer } : { title: p.embed.title, description: p.embed.description, footer: p.embed.footer.text });

const ACTS = {
  nav: { view: true, run(c) { const v = c.i.values[0]; if (!SECTIONS.some(s => s[0] === v)) return; Object.assign(c.S, { section: v, sub: 'main', sel: null, emojiOverlay: null }); } },
  prof: { view: true, run(c) { const id = c.i.values[0], q = getProfile(id); if (q && q.guild === c.i.guildId) Object.assign(c.S, { pid: id, sel: null, sub: 'main', filesSig: null }); } },
  // ── General
  gid: { sec: 'general', modal: c => modal(`st:m:gid:${c.p.id}`, 'Names & timezone', inp('name', 'Profile name (dashboard only)', TS.Short, { req: true, max: 40, val: c.p.name }), inp('server', 'Server name  → {SERVER_NAME}', TS.Short, { req: true, max: 60, val: c.p.serverName }), inp('network', 'Network name  → {NETWORK}', TS.Short, { max: 60, val: c.p.network }), inp('tz', 'Timezone for {DAY} (e.g. UTC, Asia/Dhaka)', TS.Short, { max: 40, val: c.p.timezone })) },
  gnew: { sec: 'general', modal: c => modal(`st:m:gnew:${c.p.id}`, 'New status profile', inp('name', 'Profile name', TS.Short, { req: true, max: 40, ph: 'Survival, Lobby, Bedrock…' })) },
  gdup: { sec: 'general', run(c) { if (listProfiles(c.i.guildId).length >= MAX_PROFILES) return err(`Max ${MAX_PROFILES} profiles.`); const q = structuredClone(c.p); q.id = uid(6); q.name = clip(`${q.name} (copy)`, 40); q.publish = DEFAULT_PROFILE(q.guild).publish; q.createdBy = c.i.user.id; q.createdAt = Date.now(); saveProfile(q); Object.assign(c.S, { pid: q.id, filesSig: null }); c.S.note = `✅ Duplicated into **${q.name}** (not published; pick a channel and publish).`; } },
  gdel: { sec: 'general', run(c) { return { followUp: confirmPayload(`🗑️ Delete profile **${c.p.name}**?${c.p.publish.messageId ? ' Its published message will be removed and updates stop.' : ''} This cannot be undone.`, `st:pdelok:${c.p.id}`, 'Delete profile') }; } },
  grole: { sec: 'general', manager: true, run(c) { const g = getGuildConf(c.i.guildId); g.access.roles = c.i.values.slice(0, 10); saveGuildConf(c.i.guildId, g); c.gc.access = g.access; c.S.note = '✅ Authorized roles saved.'; } },
  guser: { sec: 'general', manager: true, run(c) { const g = getGuildConf(c.i.guildId); g.access.users = c.i.values.slice(0, 10); saveGuildConf(c.i.guildId, g); c.gc.access = g.access; c.S.note = '✅ Authorized users saved.'; } },
  // ── Embed designer
  eel: {
    sec: 'embed',
    modal(c) {
      const v = c.i.values[0], p = c.p, ed = edOf(c.S), t = stateText(p, ed);
      if (v === 'title') return modal(`st:m:etext:${p.id}:title:${ed}`, `Title (${ed})`, inp('text', 'Title', TS.Short, { max: 256, val: t.title, ph: '{SERVER_NAME}' }), ...(ed === 'online' ? [inp('url', 'Title link (optional, https://…)', TS.Short, { max: 512, val: p.embed.titleUrl })] : []));
      if (v === 'desc') return modal(`st:m:etext:${p.id}:description:${ed}`, `Description (${ed})`, inp('text', ed === 'offline' ? 'Offline description (empty = same as online)' : 'Description', TS.Paragraph, { max: 4000, val: t.description }));
      if (v === 'footer') return modal(`st:m:etext:${p.id}:footer:${ed}`, `Footer (${ed})`, inp('text', 'Footer text', TS.Short, { max: 2048, val: t.footer }));
      if (v === 'author') return modal(`st:m:eauthor:${p.id}`, 'Author', inp('name', 'Author name', TS.Short, { max: 256, val: p.embed.author.name }), inp('url', 'Author link (optional)', TS.Short, { max: 512, val: p.embed.author.url }));
      if (v === 'sep') return modal(`st:m:esep:${p.id}`, 'Separator line', inp('sep', 'Separator text → {SEP}', TS.Short, { max: 60, val: p.embed.separator, ph: '───────────────' }));
      return null;
    },
    run(c) { if (c.i.values[0] === 'ts') mut(c.p.id, p => { p.embed.timestamp = !p.embed.timestamp; }); },
  },
  ecol: {
    sec: 'embed', modal: c => (c.args[0] === 'hex' ? modal(`st:m:ecolor:${c.p.id}:${edOf(c.S)}`, `HEX color (${edOf(c.S)})`, inp('hex', 'HEX color', TS.Short, { req: true, max: 9, ph: '#5865F2', val: c.p.appearance[edOf(c.S)].color.mode === 'hex' ? c.p.appearance[edOf(c.S)].color.hex : '' })) : null),
    run(c) { const a = c.args[0], ed = edOf(c.S); if (a === 'state') { c.S.preview = ed === 'online' ? 'offline' : 'online'; return; } if (a === 'red' || a === 'none') mut(c.p.id, p => { p.appearance[ed].color = { ...p.appearance[ed].color, mode: a }; }); },
  },
  evis: { sec: 'embed', run(c) { mut(c.p.id, p => { for (const k of Object.keys(p.embed.show)) p.embed.show[k] = c.i.values.includes(k); }); } },
  esub: { sec: 'embed', view: true, run(c) { c.S.sub = 'fields'; c.S.sel = c.S.sel && c.p.embed.fields.some(f => f.id === c.S.sel) ? c.S.sel : c.p.embed.fields[0]?.id || null; } },
  epv: { sec: 'embed', view: true, run(c) { c.S.preview = cycle(['live', 'online', 'offline'], c.S.preview); } },
  ereset: { sec: 'embed', run(c) { return { followUp: confirmPayload('♻️ Reset the whole embed design (title, text, fields, colors, visibility) of this profile to the default? Labels, emojis, images, buttons and server settings are kept.', `st:rstok:${c.p.id}`, 'Reset design') }; } },
  fsel: { sec: 'embed', view: true, run(c) { c.S.sel = c.i.values[0]; } },
  f: {
    sec: 'embed',
    view: c => c.args[0] === 'back',
    modal(c) {
      const a = c.args[0];
      if (a === 'add') return modal(`st:m:fnew:${c.p.id}`, 'Add field', inp('name', 'Field name', TS.Short, { req: true, max: 256, ph: '{PLAYERS_EMOJI} {LABEL_PLAYERS}' }), inp('value', 'Field value', TS.Paragraph, { req: true, max: 1024, ph: '{PLAYERS_ONLINE} / {PLAYERS_MAX} {LABEL_PLAYING}' }));
      if (a === 'edit') { const f = c.p.embed.fields.find(q => q.id === c.S.sel); if (!f) return null; return modal(`st:m:fedit:${c.p.id}:${f.id}`, 'Edit field', inp('name', 'Field name', TS.Short, { req: true, max: 256, val: f.name }), inp('value', 'Field value', TS.Paragraph, { req: true, max: 1024, val: f.value }), inp('emoji', 'Emoji before the name (optional)', TS.Short, { max: 60, val: f.emoji, ph: '🌐  or  <:name:id>' })); }
      return null;
    },
    run(c) {
      const a = c.args[0], id = c.S.sel; if (a === 'back') { c.S.sub = 'main'; return; }
      if (!id) return err('Select a field first.');
      if (a === 'emoji') { Object.assign(c.S, { emojiTarget: `field:${id}`, emojiOverlay: { section: 'embed', sub: 'fields' }, section: 'emoji', emojiPage: 0, emojiQuery: '' }); return; }
      let next = id;
      mut(c.p.id, p => {
        const arr = p.embed.fields, n = arr.findIndex(q => q.id === id); if (n < 0) return;
        if (a === 'up' && n > 0) [arr[n - 1], arr[n]] = [arr[n], arr[n - 1]];
        if (a === 'down' && n < arr.length - 1) [arr[n + 1], arr[n]] = [arr[n], arr[n + 1]];
        if (a === 'inline') arr[n].inline = !arr[n].inline; if (a === 'en') arr[n].enabled = !arr[n].enabled; if (a === 'when') arr[n].when = cycle(['online', 'offline', 'always'], arr[n].when);
        if (a === 'del') { arr.splice(n, 1); next = arr[Math.min(n, arr.length - 1)]?.id || null; }
      });
      c.S.sel = next;
    },
  },
  // ── Labels
  lsel: { sec: 'text', modal(c) { const k = c.i.values[0]; if (!LABELS[k]) return null; c.S.sel = k; return modal(`st:m:label:${c.p.id}:${k}`, `Edit {${k}}`, inp('text', LABELS[k][1], TS.Paragraph, { req: true, max: 500, val: c.p.labels[k] })); } },
  l: {
    sec: 'text', modal: c => (c.args[0] === 'edit' && LABELS[c.S.sel] ? modal(`st:m:label:${c.p.id}:${c.S.sel}`, `Edit {${c.S.sel}}`, inp('text', LABELS[c.S.sel][1], TS.Paragraph, { req: true, max: 500, val: c.p.labels[c.S.sel] })) : null),
    run(c) { const a = c.args[0]; if (a === 'reset' && LABELS[c.S.sel]) mut(c.p.id, p => { p.labels[c.S.sel] = LABELS[c.S.sel][0]; }); if (a === 'resetall') mut(c.p.id, p => { p.labels = Object.fromEntries(Object.entries(LABELS).map(([k, v]) => [k, v[0]])); }); },
  },
  // ── Variables (browsing is open to everyone; custom variables need authorization)
  vsel: { sec: 'vars', view: true, run(c) { c.S.sel = c.i.values[0]; } },
  vcat: { sec: 'vars', view: true, run(c) { c.S.varCat = c.i.values[0]; c.S.varPage = 0; } },
  v: {
    sec: 'vars', view: true,
    modal: c => (c.args[0] === 'search' ? modal(`st:m:vsearch:${c.p.id}`, 'Search variables', inp('q', 'Name or description (empty = clear)', TS.Short, { max: 60, val: c.S.varQuery })) : null),
    run(c) {
      const a = c.args[0];
      if (a === 'prev') c.S.varPage = Math.max(0, c.S.varPage - 1); if (a === 'next') c.S.varPage++; if (a === 'clear') Object.assign(c.S, { varQuery: '', varCat: 'all', varPage: 0 });
      if (a === 'copy') {
        const d = allVarDefs(c.gc).find(q => q.name === c.S.sel); if (!d) return err('Select a variable first.');
        const out = render(`{${d.name}}`, mkCtx(c.p, c.st, { gconf: c.gc }));
        return { followUp: { content: `**Copy this syntax** (tap & hold on mobile):\n\`\`\`\n{${d.name}}\n\`\`\`\n${d.desc}\nExample: \`${clip(String(d.example).replace(/\n/g, ' ⏎ '), 80)}\`\nLive output: ${out ? clip(out, 300) : '*unavailable — lines using it are hidden*'}` } };
      }
    },
  },
  v2: {
    sec: 'vars',
    modal(c) {
      const a = c.args[0];
      if (a === 'create') return modal(`st:m:vnew:${c.p.id}`, 'Create custom variable', inp('name', 'Name (letters, digits, _ ) → {NAME}', TS.Short, { req: true, max: 32, ph: 'WEBSITE' }), inp('value', 'Value (may contain other variables)', TS.Paragraph, { req: true, max: 1000, ph: 'https://example.com' }), inp('desc', 'Description (optional)', TS.Short, { max: 100 }));
      if (a === 'edit') { const v = c.gc.vars[c.S.sel]; if (!v) return null; return modal(`st:m:vedit:${c.p.id}:${c.S.sel}`, `Edit {${c.S.sel}}`, inp('value', 'Value', TS.Paragraph, { req: true, max: 1000, val: v.value }), inp('desc', 'Description', TS.Short, { max: 100, val: v.desc })); }
      return null;
    },
    run(c) { if (c.args[0] === 'del') { if (!c.gc.vars[c.S.sel]) return err('Select a custom variable first.'); return { followUp: confirmPayload(`🗑️ Delete custom variable **{${c.S.sel}}**? Any text still using it will show it unreplaced.`, `st:vdelok:${c.S.sel}`, 'Delete variable') }; } },
  },
  // ── Emoji
  xslot: { sec: 'emoji', view: true, run(c) { c.S.emojiTarget = c.i.values[0]; c.S.emojiPage = 0; } },
  xpick: { sec: 'emoji', run(c) { const e = c.x.guild.emojis.cache.get(c.i.values[0]); if (!e) return err('That emoji no longer exists in this server.'); applyEmoji(c.p.id, c.S.emojiTarget, e.toString()); c.S.note = `✅ Emoji set to ${e.toString()}`; } },
  x: {
    sec: 'emoji', view: c => ['prev', 'next', 'search', 'done'].includes(c.args[0]),
    modal(c) { const a = c.args[0]; if (a === 'search') return modal(`st:m:xsearch:${c.p.id}`, 'Search server emojis', inp('q', 'Emoji name contains (empty = clear)', TS.Short, { max: 32, val: c.S.emojiQuery })); if (a === 'manual') return modal(`st:m:emanual:${c.p.id}`, 'Enter an emoji manually', inp('emoji', 'Emoji', TS.Short, { req: true, max: 80, ph: '😀   :name:   <:name:id>   <a:name:id>' })); return null; },
    run(c) {
      const a = c.args[0];
      if (a === 'prev') c.S.emojiPage = Math.max(0, c.S.emojiPage - 1); if (a === 'next') c.S.emojiPage++;
      if (a === 'done') { const r = c.S.emojiOverlay; if (r) Object.assign(c.S, { section: r.section, sub: r.sub, emojiOverlay: null }); }
      if (a === 'reset') { applyEmoji(c.p.id, c.S.emojiTarget, defaultFor(c.S.emojiTarget)); c.S.note = '✅ Emoji reset.'; }
    },
  },
  // ── Images
  islot: { sec: 'image', view: true, run(c) { const k = c.i.values[0]; if (!IMG_SLOTS[k]) return; c.S.imgSlot = k; if (IMG_STATE[k]) c.S.preview = IMG_STATE[k]; } },
  i: {
    sec: 'image',
    modal(c) {
      const a = c.args[0], slot = c.S.imgSlot; if (!IMG_SLOTS[slot]) return null;
      if (a === 'url') return modal(`st:m:iurl:${c.p.id}:${slot}`, `Image URL — ${IMG_SLOTS[slot][0]}`, inp('url', 'Direct image link (https://…)', TS.Short, { req: true, max: 512, val: c.p.images[slot]?.kind === 'url' ? c.p.images[slot].url : '' }));
      if (a === 'upload' && HAS_UPLOAD) { const fu = new FileUploadBuilder().setCustomId('file').setRequired(true); if (typeof fu.setMinValues === 'function') fu.setMinValues(1); if (typeof fu.setMaxValues === 'function') fu.setMaxValues(1); return new ModalBuilder().setCustomId(`st:m:iup:${c.p.id}:${slot}`).setTitle('Upload an image').addLabelComponents(new LabelBuilder().setLabel(clip(IMG_SLOTS[slot][0], 45)).setDescription('PNG, JPG, GIF or WebP · max 5 MB').setFileUploadComponent(fu)); }
      return null;
    },
    run(c) {
      const a = c.args[0], slot = c.S.imgSlot;
      if (a === 'remove') { mut(c.p.id, p => { p.images[slot] = null; }); gcImages(c.p.guild); c.S.note = `✅ Removed ${IMG_SLOTS[slot][0]}.`; }
      if (a === 'swap') { const m = /^(top|bottom)_(online|offline)$/.exec(slot); if (!m) return err('Only top/bottom images can be swapped.'); const o = `${m[1] === 'top' ? 'bottom' : 'top'}_${m[2]}`; mut(c.p.id, p => { [p.images[slot], p.images[o]] = [p.images[o], p.images[slot]]; }); c.S.note = '✅ Top and bottom images swapped.'; }
    },
  },
  // ── Buttons
  bsel: { sec: 'button', view: true, run(c) { c.S.sel = c.i.values[0]; } },
  bact: { sec: 'button', run(c) { const a = c.i.values[0], id = c.S.sel; mut(c.p.id, p => { const b = p.buttons.find(q => q.id === id); if (!b) return; b.action = a; if (a === 'link' && !isUrl(b.value)) b.enabled = false; if (a === 'message' && !b.value) b.value = 'Hello from {SERVER_NAME}! Join at {SERVER_ADDRESS}'; }); } },
  bb: {
    sec: 'button',
    modal(c) {
      const a = c.args[0], b = c.p.buttons.find(q => q.id === c.S.sel);
      if (a === 'add') return modal(`st:m:badd:${c.p.id}`, 'Add button', inp('label', 'Label (variables allowed)', TS.Short, { req: true, max: 80, ph: 'Store' }), inp('url', 'URL (leave empty for an action button)', TS.Short, { max: 512, ph: 'https://…' }));
      if (!b) return null;
      if (a === 'label') return modal(`st:m:blabel:${c.p.id}:${b.id}`, 'Button label', inp('label', 'Label (variables allowed)', TS.Short, { max: 80, val: b.label }));
      if (a === 'value' && b.action === 'link') return modal(`st:m:bvalue:${c.p.id}:${b.id}`, 'Button URL', inp('value', 'URL (https://…)', TS.Short, { req: true, max: 512, val: b.value }));
      if (a === 'value' && b.action === 'message') return modal(`st:m:bvalue:${c.p.id}:${b.id}`, 'Button message', inp('value', 'Private reply (variables allowed)', TS.Paragraph, { req: true, max: 1800, val: b.value }));
      return null;
    },
    run(c) {
      const a = c.args[0], id = c.S.sel; if (!id) return err('Select a button first.');
      if (a === 'emoji') { Object.assign(c.S, { emojiTarget: `button:${id}`, emojiOverlay: { section: 'button', sub: 'main' }, section: 'emoji', emojiPage: 0, emojiQuery: '' }); return; }
      let res, next = id;
      mut(c.p.id, p => {
        const arr = p.buttons, n = arr.findIndex(q => q.id === id); if (n < 0) return; const b = arr[n];
        if (a === 'style') b.style = cycle(['Primary', 'Secondary', 'Success', 'Danger'], b.style);
        if (a === 'toggle') { if (!b.enabled && b.action === 'link' && !isUrl(b.value)) { res = err('Set a valid URL first (the URL button).'); return; } if (!b.enabled && b.action === 'message' && !b.value.trim()) { res = err('Set the message text first.'); return; } b.enabled = !b.enabled; }
        if (a === 'up' && n > 0) [arr[n - 1], arr[n]] = [arr[n], arr[n - 1]]; if (a === 'down' && n < arr.length - 1) [arr[n + 1], arr[n]] = [arr[n], arr[n + 1]];
        if (a === 'del') { arr.splice(n, 1); next = arr[Math.min(n, arr.length - 1)]?.id || null; }
      });
      c.S.sel = next; return res;
    },
  },
  // ── Player list settings
  pls: {
    sec: 'players', view: c => c.args[0] === 'prev',
    modal(c) {
      const a = c.args[0], pl = c.p.players;
      if (a === 'edit') return modal(`st:m:pfmt:${c.p.id}`, 'Player list format', inp('title', 'List title (variables allowed)', TS.Short, { req: true, max: 120, val: pl.title }), inp('row', 'Row format ({NAME}, {N} = number)', TS.Short, { req: true, max: 80, val: pl.rowFormat }), inp('per', 'Names per page (5–25)', TS.Short, { req: true, max: 2, val: pl.perPage }), inp('limit', 'Names in {PLAYERLIST} (1–40)', TS.Short, { req: true, max: 2, val: pl.embedLimit }), inp('over', 'Overflow text ({N} = hidden players)', TS.Short, { req: true, max: 60, val: pl.overflow }));
      if (a === 'empty') return modal(`st:m:label:${c.p.id}:EMPTY_TEXT`, 'Empty-state message', inp('text', LABELS.EMPTY_TEXT[1], TS.Paragraph, { req: true, max: 500, val: c.p.labels.EMPTY_TEXT }));
      return null;
    },
    async run(c) {
      const a = c.args[0];
      if (a === 'sort') mut(c.p.id, p => { p.players.sort = p.players.sort === 'alpha' ? 'reported' : 'alpha'; }); if (a === 'num') mut(c.p.id, p => { p.players.numbered = !p.players.numbered; });
      if (a === 'prev') return { followUp: playerListPayload(c.p, c.st, 0, c.gc) };
    },
  },
  // ── Server connection
  sv: {
    sec: 'server', view: c => c.args[0] === 'test',
    modal(c) {
      const a = c.args[0], s = c.p.server;
      if (a === 'addr') return modal(`st:m:svaddr:${c.p.id}`, 'Address & port', inp('host', 'IP or domain', TS.Short, { req: true, max: 253, val: s.host, ph: 'play.example.com' }), inp('port', 'Port', TS.Short, { req: true, max: 5, val: s.port }), inp('timeout', 'Query timeout in ms (1000–15000)', TS.Short, { req: true, max: 5, val: s.timeoutMs }));
      if (a === 'query') return modal(`st:m:svquery:${c.p.id}`, 'UDP Query (Java)', inp('q', 'off · on · or a query port number', TS.Short, { req: true, max: 5, val: s.query.enabled ? (s.query.port || 'on') : 'off', ph: 'enable-query=true in server.properties' }));
      if (a === 'metrics') return modal(`st:m:svmetrics:${c.p.id}`, 'Metrics URL (optional)', inp('url', 'https:// JSON endpoint (empty = none)', TS.Short, { max: 512, val: s.metricsUrl, ph: '{"tps":19.9,"mspt":12,"cpu":20,"ram_used_mb":2048,"ram_max_mb":8192}' }));
      return null;
    },
    async run(c) {
      const a = c.args[0];
      if (a === 'edition') mut(c.p.id, p => { p.server.edition = p.server.edition === 'java' ? 'bedrock' : 'java'; p.server.port = defaultPort(p.server.edition); p.server.query.enabled = false; });
      if (a === 'test') {
        if (!c.p.server.host) return err('Set the server address first.');
        const r = await getStatus(c.p, { force: true });
        const E = new EmbedBuilder().setColor(r.online ? 0x57F287 : COLOR_RED).setTitle(r.online ? '🧪 Connection OK' : '🧪 Connection failed').setDescription(r.online ? `**${clip(c.p.server.host, 80)}:${c.p.server.port}** (${c.p.server.edition})` : `❌ ${clip(r.error || 'Unknown error', 300)}`);
        if (r.online) E.addFields({ name: 'Players', value: `${r.players.online}/${r.players.max}${r.players.names.length ? `\n${clip(r.players.names.map(escMd).join(', '), 200)}` : ''}`, inline: true }, { name: 'Version', value: clip(r.version || '?', 100), inline: true }, { name: 'Ping', value: `${r.ping ?? '?'} ms (status ${r.latency ?? '?'} ms)`, inline: true }, { name: 'MOTD', value: clip(r.motd || '—', 300) }, { name: 'Extras', value: [r.software && `Software: ${r.software}`, c.p.server.query.enabled ? (r.queryUsed ? 'UDP Query: ✅ working (full player list)' : `UDP Query: ❌ ${clip(r.queryError || 'no answer', 100)}`) : null, c.p.server.metricsUrl ? (r.metrics ? 'Metrics: ✅ working' : `Metrics: ❌ ${clip(r.metricsError || 'failed', 100)}`) : null, r.players.namesUnavailable ? 'Bedrock does not expose player names.' : (!r.players.complete && r.players.online ? 'Only a player sample is available — enable UDP Query for the full list.' : null)].filter(Boolean).join('\n') || '—' });
        return { followUp: { embeds: [E] } };
      }
    },
  },
  // ── Auto update
  au: {
    sec: 'auto',
    modal(c) {
      const a = c.args[0], p = c.p, A = p.auto;
      if (a === 'interval') return modal(`st:m:auint:${p.id}`, 'Interval & retries', inp('interval', 'Update every N seconds (30–3600)', TS.Short, { req: true, max: 4, val: A.intervalSec }), inp('retries', 'Retries when the server does not answer (0–5)', TS.Short, { req: true, max: 1, val: A.retries }), inp('delay', 'Seconds between retries (1–30)', TS.Short, { req: true, max: 2, val: A.retryDelaySec }));
      if (a === 'online') return modal(`st:m:aulook:${p.id}:online`, 'Online look', inp('text', 'Online status text → {ONLINE_TEXT}', TS.Short, { req: true, max: 60, val: p.labels.ONLINE_TEXT }), inp('title', 'Title', TS.Short, { max: 256, val: p.embed.title }), inp('desc', 'Description', TS.Paragraph, { max: 4000, val: p.embed.description }), inp('footer', 'Footer', TS.Short, { max: 2048, val: p.embed.footer.text }));
      if (a === 'offline') return modal(`st:m:aulook:${p.id}:offline`, 'Offline look', inp('text', 'Offline status text → {OFFLINE_TEXT}', TS.Short, { req: true, max: 60, val: p.labels.OFFLINE_TEXT }), inp('title', 'Title (empty = same as online)', TS.Short, { max: 256, val: p.appearance.offline.title }), inp('desc', 'Description (empty = same as online)', TS.Paragraph, { max: 4000, val: p.appearance.offline.description }), inp('footer', 'Footer (empty = same as online)', TS.Short, { max: 2048, val: p.appearance.offline.footer }));
      if (a === 'error') return modal(`st:m:label:${p.id}:ERROR_TEXT`, 'Error message', inp('text', LABELS.ERROR_TEXT[1] + ' → {ERROR_TEXT}', TS.Paragraph, { req: true, max: 500, val: p.labels.ERROR_TEXT }));
      return null;
    },
    run(c) { if (c.args[0] === 'toggle') { const on = !c.p.auto.enabled; mut(c.p.id, p => { p.auto.enabled = on; }); on ? schedule(c.p.id, 1000) : stopTimer(c.p.id); c.S.note = on ? '✅ Auto-update enabled.' : '⏸️ Auto-update paused (the message stays as it is).'; } },
  },
  aurm: { sec: 'auto', run(c) { const v = c.i.values[0]; if (['always', 'changed'].includes(v)) mut(c.p.id, p => { p.auto.refresh.mode = v; }); } },
  auof: { sec: 'auto', run(c) { const v = c.i.values[0]; if (['offline', 'keep'].includes(v)) mut(c.p.id, p => { p.auto.refresh.onFail = v; }); } },
  // ── Publish
  pch: { sec: 'publish', run(c) { const id = c.i.values[0]; const ch = c.x.guild.channels.cache.get(id); if (!ch) return err('I cannot see that channel.'); const miss = channelProblems(ch, c.p); mut(c.p.id, p => { p.publish.channelId = id; }); c.S.note = miss.length ? `⚠️ Channel set to <#${id}>, but I am missing: **${miss.join(', ')}**.` : `✅ Channel set to <#${id}>.`; } },
  pb: {
    sec: 'publish', view: c => c.args[0] === 'check',
    async run(c) {
      const a = c.args[0], p = c.p;
      if (a === 'recreate') { mut(p.id, q => { q.auto.recreateIfDeleted = !q.auto.recreateIfDeleted; }); return; }
      if (a === 'check') { const v = validateProfile(p, c.gc, c.st); return { followUp: { content: v.errors.length ? `❌ **Not ready**\n${v.errors.map(e => '• ' + e).join('\n')}${v.warnings.length ? '\n\n⚠️ Warnings\n' + v.warnings.map(e => '• ' + e).join('\n') : ''}` : `✅ **All checks passed.**${v.warnings.length ? '\n\n⚠️ Warnings\n' + v.warnings.map(e => '• ' + e).join('\n') : ''}` } }; }
      if (a === 'now') { const r = await updateNow(c.i.client, p.id, { force: true }); c.S.note = r.ok ? '✅ Status message updated.' : `❌ ${r.error}`; return; }
      if (a === 'unpublish') return { followUp: confirmPayload('🗑️ Delete the published status message and stop auto-updates? Your configuration is kept.', `st:unpubok:${p.id}`, 'Unpublish') };
      if (a === 'publish' || a === 'republish') {
        const v = validateProfile(p, c.gc, c.st); if (v.errors.length) return err(`Fix these first:\n${v.errors.map(e => '• ' + e).join('\n')}`);
        const ch = p.publish.channelId && c.x.guild.channels.cache.get(p.publish.channelId); if (!ch) return err('Choose a channel first (the channel menu above).');
        const miss = channelProblems(ch, p); if (miss.length) return err(`I'm missing permissions in <#${ch.id}>: **${miss.join(', ')}**.`);
        const m = messagePayload(p, c.st, c.gc), again = a === 'republish' || (p.publish.messageId && p.publish.publishedChannelId !== ch.id);
        return { followUp: { content: `**Final preview** — ${p.publish.messageId && !again ? `this will **edit the existing message** in <#${p.publish.publishedChannelId}>` : `this will be **posted in <#${ch.id}>**${p.publish.messageId ? ' and the old message deleted' : ''}`}. Auto-updates ${p.auto.enabled ? `run every ${fmtDur(p.auto.intervalSec)}` : 'are OFF'}.`, embeds: m.embeds, files: m.files, components: [row(btn(`st:pubok:${p.id}:${again ? 1 : 0}`, p.publish.messageId && !again ? 'Update message' : 'Publish now', BS.Success, { emoji: '🚀' }), btn('st:cancel:x', 'Cancel', BS.Secondary))] } };
      }
    },
  },
};

// ───────────────────────────────────────────── 11. MODAL SUBMIT HANDLERS ─────────────────────────────────────────────
const MODALS = {
  gid: { run(c) { const tz = c.f('tz') || 'UTC'; try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); } catch { return err(`Unknown timezone “${clip(tz, 30)}”. Use names like UTC, Europe/Paris, Asia/Dhaka.`); } mut(c.pid, p => { Object.assign(p, { name: c.f('name'), serverName: c.f('server'), network: c.f('network'), timezone: tz }); }); } },
  gnew: { run(c) { if (listProfiles(c.i.guildId).length >= MAX_PROFILES) return err(`Max ${MAX_PROFILES} profiles per server.`); const q = DEFAULT_PROFILE(c.i.guildId, c.f('name')); q.createdBy = c.i.user.id; saveProfile(q); Object.assign(c.S, { pid: q.id, filesSig: null, sel: null }); c.S.note = `✅ Profile **${q.name}** created — set its server address in **Server Connection**.`; } },
  etext: { run(c) {
    const [field, ed] = c.args, text = c.f('text'), url = c.f('url');
    if (url && !isUrl(url)) return err('Title link must start with http:// or https://');
    mut(c.pid, p => { if (ed === 'offline') p.appearance.offline[field] = text; else if (field === 'footer') p.embed.footer.text = text; else p.embed[field] = text; if (field === 'title' && ed === 'online') p.embed.titleUrl = url; });
    const w = varNote(text, c.gc); return w ? { note: w } : undefined;
  } },
  eauthor: { run(c) { const u = c.f('url'); if (u && !isUrl(u)) return err('Author link must start with http:// or https://'); mut(c.pid, p => { p.embed.author = { name: c.f('name'), url: u }; }); const w = varNote(c.f('name'), c.gc); return w ? { note: w } : undefined; } },
  esep: { run(c) { mut(c.pid, p => { p.embed.separator = c.f('sep'); }); } },
  ecolor: { run(c) { const n = hexToInt(c.f('hex')); if (n == null) return err('Enter a 6-digit HEX color like #5865F2.'); mut(c.pid, p => { p.appearance[c.args[0] === 'offline' ? 'offline' : 'online'].color = { mode: 'hex', hex: intToHex(n) }; }); } },
  fnew: { run(c) { let id; const r = mut(c.pid, p => { if (p.embed.fields.length >= MAX_FIELDS) return err(`Max ${MAX_FIELDS} fields.`); const f = mkField(c.f('name'), c.f('value')); p.embed.fields.push(f); id = f.id; }); if (r?.error) return r; c.S.sel = id; const w = varNote(`${c.f('name')} ${c.f('value')}`, c.gc); return w ? { note: w } : undefined; } },
  fedit: { run(c) {
    const em = c.f('emoji'); let val = ''; if (em) { const r = parseEmojiInput(em, c.i.guild); if (!r.ok) return err(r.msg); val = r.val; }
    mut(c.pid, p => { const f = p.embed.fields.find(q => q.id === c.args[0]); if (f) Object.assign(f, { name: c.f('name'), value: c.f('value'), emoji: val }); });
    const w = varNote(`${c.f('name')} ${c.f('value')}`, c.gc); return w ? { note: w } : undefined;
  } },
  label: { run(c) { const k = c.args[0]; if (!LABELS[k]) return err('Unknown label.'); mut(c.pid, p => { p.labels[k] = c.f('text'); }); const w = varNote(c.f('text'), c.gc); return w ? { note: w } : undefined; } },
  vsearch: { view: true, run(c) { c.S.varQuery = c.f('q'); c.S.varPage = 0; } },
  vnew: { run(c) {
    const name = c.f('name').toUpperCase().replace(/^\{|\}$/g, ''), value = c.f('value');
    if (!/^[A-Z][A-Z0-9_]{0,31}$/.test(name)) return err('Name must start with a letter and use only letters, digits and underscores (max 32).');
    if (BUILTIN.has(name)) return err(`{${name}} is a built-in variable — choose another name.`);
    const g = getGuildConf(c.i.guildId); if (g.vars[name]) return err(`{${name}} already exists — select it and press Edit.`); if (Object.keys(g.vars).length >= MAX_CUSTOM_VARS) return err(`Max ${MAX_CUSTOM_VARS} custom variables.`);
    if (unknownVars(value, { vars: { ...g.vars } }).length) return err(`Value uses unknown variable(s): ${unknownVars(value, g).map(n => `{${n}}`).join(', ')}`);
    if ([...value.matchAll(VAR_RE)].some(m => m[1].toUpperCase() === name)) return err('A variable cannot contain itself.');
    g.vars[name] = { value, desc: c.f('desc'), by: c.i.user.id, ts: Date.now() }; saveGuildConf(c.i.guildId, g); c.gc.vars = g.vars; Object.assign(c.S, { sel: name, varCat: 'custom', varQuery: '', varPage: 0 }); c.S.note = `✅ Created {${name}}.`;
  } },
  vedit: { run(c) {
    const name = c.args[0], g = getGuildConf(c.i.guildId), v = g.vars[name]; if (!v) return err('That variable no longer exists.'); const value = c.f('value');
    if (unknownVars(value, g).length) return err(`Value uses unknown variable(s): ${unknownVars(value, g).map(n => `{${n}}`).join(', ')}`);
    if ([...value.matchAll(VAR_RE)].some(m => m[1].toUpperCase() === name)) return err('A variable cannot contain itself.');
    g.vars[name] = { ...v, value, desc: c.f('desc') }; saveGuildConf(c.i.guildId, g); c.gc.vars = g.vars; c.S.note = `✅ Updated {${name}}.`;
  } },
  xsearch: { view: true, run(c) { c.S.emojiQuery = c.f('q'); c.S.emojiPage = 0; } },
  emanual: { run(c) { const r = parseEmojiInput(c.f('emoji'), c.i.guild); if (!r.ok) return err(r.msg); applyEmoji(c.pid, c.S.emojiTarget, r.val); c.S.note = `✅ Emoji set to ${r.val}${r.known ? '' : '\n⚠️ I cannot see this emoji (not from a server I am in) — it may not display.'}`; } },
  iurl: { run(c) { const slot = c.args[0], u = c.f('url'); if (!IMG_SLOTS[slot]) return err('Unknown image slot.'); if (!isUrl(u)) return err('That is not a valid http(s) link.'); mut(c.pid, p => { p.images[slot] = { kind: 'url', url: u }; }); gcImages(c.i.guildId); c.S.note = `✅ ${IMG_SLOTS[slot][0]} set to a link.`; } },
  iup: { async run(c) {
    const slot = c.args[0]; if (!IMG_SLOTS[slot]) return err('Unknown image slot.');
    let files = null; try { files = c.i.fields.getUploadedFiles('file'); } catch { /* none */ } const a = files && [...files.values()][0]; if (!a) return err('No file received — pick an image and submit again.');
    const r = await downloadImage(a); if (r.error) return err(r.error);
    const id = uid(12); db.raw.prepare('INSERT INTO status_images(id,guild,name,mime,data,ts) VALUES(?,?,?,?,?,?)').run(id, c.i.guildId, clip(a.name || 'image', 80), r.mime, r.buf, Date.now());
    mut(c.pid, p => { p.images[slot] = { kind: 'upload', id }; }); gcImages(c.i.guildId); c.S.note = `✅ ${IMG_SLOTS[slot][0]} uploaded (${(r.buf.length / 1024).toFixed(0)} KB, ${r.mime}).`;
  } },
  badd: { run(c) { const u = c.f('url'); if (u && !isUrl(u)) return err('URL must start with http:// or https://'); let id; const r = mut(c.pid, p => { if (p.buttons.length >= MAX_BUTTONS) return err(`Max ${MAX_BUTTONS} buttons.`); const b = u ? mkButton(c.f('label'), 'link', { value: u }) : mkButton(c.f('label'), 'message', { value: 'Hello from {SERVER_NAME}!' }); p.buttons.push(b); id = b.id; }); if (r?.error) return r; c.S.sel = id; c.S.note = u ? '✅ Link button added.' : '✅ Button added (action: private message — change it with the Action menu).'; } },
  blabel: { run(c) { mut(c.pid, p => { const b = p.buttons.find(q => q.id === c.args[0]); if (b) b.label = c.f('label'); }); } },
  bvalue: { run(c) { const v = c.f('value'); let bad; mut(c.pid, p => { const b = p.buttons.find(q => q.id === c.args[0]); if (!b) return; if (b.action === 'link' && !isUrl(v)) { bad = err('URL must start with http:// or https://'); return; } b.value = v; }); return bad; } },
  pfmt: { run(c) {
    const per = parseInt(c.f('per'), 10), lim = parseInt(c.f('limit'), 10); if (!(per >= 5 && per <= 25)) return err('Names per page must be 5–25.'); if (!(lim >= 1 && lim <= 40)) return err('{PLAYERLIST} limit must be 1–40.');
    if (!c.f('row').includes('{NAME}')) return err('Row format must contain {NAME}.');
    mut(c.pid, p => { Object.assign(p.players, { title: c.f('title'), rowFormat: c.f('row'), perPage: per, embedLimit: lim, overflow: c.f('over') }); });
  } },
  svaddr: { run(c) {
    const host = c.f('host').replace(/^[a-z]+:\/\//i, '').replace(/\/.*$/, ''), hp = /^(.+):(\d{1,5})$/.exec(host); let h = host, port = parseInt(c.f('port'), 10); if (hp && !net.isIPv6(host)) { h = hp[1]; port = parseInt(hp[2], 10); }
    if (!isValidHost(h)) return err('That is not a valid hostname or IP address.'); if (!(port >= 1 && port <= 65535)) return err('Port must be 1–65535.');
    const to = parseInt(c.f('timeout'), 10); if (!(to >= 1000 && to <= 15000)) return err('Timeout must be 1000–15000 ms.');
    mut(c.pid, p => { Object.assign(p.server, { host: h, port, timeoutMs: to }); }); statusCache.clear();
  } },
  svquery: { run(c) { const q = c.f('q').toLowerCase(); let en = false, port = 0; if (q === 'on') en = true; else if (/^\d+$/.test(q)) { port = parseInt(q, 10); if (!(port >= 1 && port <= 65535)) return err('Query port must be 1–65535.'); en = true; } else if (q !== 'off') return err('Enter off, on, or a port number.'); mut(c.pid, p => { p.server.query = { enabled: en, port }; }); statusCache.clear(); } },
  svmetrics: { async run(c) { const u = c.f('url'); if (u) { if (!isUrl(u) || !/^https?:/i.test(u)) return err('Metrics URL must be a valid http(s) link.'); try { await resolvePublic(new URL(u).hostname); } catch (e) { return err(describeError(e)); } } mut(c.pid, p => { p.server.metricsUrl = u; }); statusCache.clear(); } },
  auint: { run(c) {
    const iv = parseInt(c.f('interval'), 10), rt = parseInt(c.f('retries'), 10), dl = parseInt(c.f('delay'), 10);
    if (!(iv >= 30 && iv <= 3600)) return err('Interval must be 30–3600 seconds.'); if (!(rt >= 0 && rt <= 5)) return err('Retries must be 0–5.'); if (!(dl >= 1 && dl <= 30)) return err('Retry delay must be 1–30 seconds.');
    mut(c.pid, p => { Object.assign(p.auto, { intervalSec: iv, retries: rt, retryDelaySec: dl }); }); schedule(c.pid, iv * 1000);
  } },
  aulook: { run(c) {
    const ed = c.args[0]; mut(c.pid, p => {
      if (ed === 'online') { p.labels.ONLINE_TEXT = c.f('text'); p.embed.title = c.f('title'); p.embed.description = c.f('desc'); p.embed.footer.text = c.f('footer'); }
      else { p.labels.OFFLINE_TEXT = c.f('text'); Object.assign(p.appearance.offline, { title: c.f('title'), description: c.f('desc'), footer: c.f('footer') }); }
    });
    const w = varNote(`${c.f('title')} ${c.f('desc')} ${c.f('footer')}`, c.gc); return w ? { note: w } : undefined;
  } },
};

async function downloadImage(a) {
  if (a.size > MAX_IMAGE_BYTES) return { error: `Image is too large (${(a.size / 1048576).toFixed(1)} MB). Max ${MAX_IMAGE_BYTES / 1048576} MB.` };
  const ac = new AbortController(), t = setTimeout(() => ac.abort(), 15000);
  try {
    const r = await fetch(a.url, { signal: ac.signal }); if (!r.ok) return { error: `Could not download the attachment (HTTP ${r.status}). Upload it again.` };
    const buf = Buffer.from(await r.arrayBuffer()); if (buf.length > MAX_IMAGE_BYTES) return { error: 'Image is too large.' }; if (buf.length < 16) return { error: 'That file is empty or not an image.' };
    let mime = null; if (buf.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) mime = 'image/png'; else if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) mime = 'image/jpeg'; else if (buf.subarray(0, 4).toString('latin1') === 'GIF8') mime = 'image/gif'; else if (buf.subarray(0, 4).toString('latin1') === 'RIFF' && buf.subarray(8, 12).toString('latin1') === 'WEBP') mime = 'image/webp';
    if (!mime) return { error: 'Invalid image — only PNG, JPG, GIF and WebP files are supported.' };
    return { buf, mime };
  } catch (e) { return { error: e.name === 'AbortError' ? 'Downloading the attachment timed out. Try again.' : `Could not download the attachment: ${clip(e.message, 100)}` }; } finally { clearTimeout(t); }
}

// ───────────────────────────────────────────── 12. PUBLISHED MESSAGE: PLAYER LIST + BUTTON INTERACTIONS ─────────────────────────────────────────────
function messagePayload(p, st, gc, now = Date.now()) {
  const ctx = mkCtx(p, st, { gconf: gc || getGuildConf(p.guild), now });
  const { embed, files, used } = buildStatusEmbed(p, ctx);
  return { embeds: [embed], components: p.embed.show.buttons ? buildButtons(p, ctx) : [], files, used };
}
function playerListPayload(p, st, page, gc) {
  const ctx = mkCtx(p, st, { gconf: gc || getGuildConf(p.guild), state: st.online ? 'online' : 'offline' }), R = t => render(t, ctx), pl = p.players;
  const col = p.appearance[ctx.state].color, e = new EmbedBuilder().setTitle(clip(R(pl.title) || 'Players', 256)).setTimestamp(st.ts);
  if (col.mode === 'hex' && hexToInt(col.hex) != null) e.setColor(hexToInt(col.hex)); else if (col.mode === 'red') e.setColor(COLOR_RED);
  let pages = 1; page = Math.max(0, page);
  if (!st.online) { e.setDescription(clip(`${R('{STATUS_INDICATOR} **{STATUS_TEXT}**')}\n${R(p.labels.ERROR_TEXT)}${st.error ? `\n-# ${st.error}` : ''}`, 1000)); }
  else {
    const n = st.players, names = [...(n.names || [])]; if (pl.sort === 'alpha') names.sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' }));
    pages = Math.max(1, Math.ceil(names.length / pl.perPage)); page = Math.min(page, pages - 1);
    e.addFields({ name: 'Online', value: `**${n.online}**`, inline: true }, { name: 'Max slots', value: `**${n.max}**`, inline: true }, { name: 'Full', value: n.max > 0 ? `**${num1(n.online / n.max * 100)}%**` : '—', inline: true });
    if (n.online === 0) e.setDescription(clip(R(p.labels.EMPTY_TEXT), 1000));
    else if (!names.length) e.setDescription(n.namesUnavailable ? 'Bedrock servers do not share player names.' : 'This server does not share player names. Admins can enable **UDP Query** in Server Connection to get the full list.');
    else {
      const start = page * pl.perPage; e.setDescription(clip(names.slice(start, start + pl.perPage).map((nm, k) => (pl.numbered ? `${start + k + 1}. ${escMd(nm)}` : pl.rowFormat.replaceAll('{NAME}', escMd(nm)).replaceAll('{N}', String(start + k + 1)))).join('\n'), 4000));
      if (!n.complete) e.setFooter({ text: `Showing ${names.length} of ${n.online} players — the server only reports a sample.` });
    }
  }
  const refresh = btn(cid('plr', p.id, page), 'Refresh', BS.Secondary, { emoji: '🔄' });
  return { embeds: [e], components: [row(btn(cid('plg', p.id, page - 1), null, BS.Secondary, { emoji: '◀️', disabled: page <= 0 }), btn(cid('noop', p.id), `${page + 1}/${pages}`, BS.Secondary, { disabled: true }), btn(cid('plg', p.id, page + 1), null, BS.Secondary, { emoji: '▶️', disabled: page >= pages - 1 }), refresh)] };
}
const btnCooldown = new Map();
async function handlePublic(i, act, pid, args) {
  const p = getProfile(pid);
  if (act === 'noop') return i.deferUpdate();
  if (!p) return i.reply({ content: '❌ This status message is no longer configured.', flags: EPH });
  const gc = getGuildConf(p.guild);
  if (act === 'plg' || act === 'plr') {
    await i.deferUpdate(); const st = await getStatus(p, { maxAge: act === 'plr' ? 5000 : 10000 });
    return i.editReply(playerListPayload(p, st, parseInt(args[0], 10) || 0, gc));
  }
  const b = p.buttons.find(q => q.id === args[0]);
  if (!b || !b.enabled) return i.reply({ content: '❌ This button is no longer available.', flags: EPH });
  if (b.action === 'players') { await i.deferReply({ flags: EPH }); const st = await getStatus(p, { maxAge: 10000 }); return i.editReply(playerListPayload(p, st, 0, gc)); }
  if (b.action === 'copyip') {
    const s = p.server; if (!s.host) return i.reply({ content: '❌ No server address is configured.', flags: EPH });
    const ctx = mkCtx(p, null, { gconf: gc }), nd = s.port !== defaultPort(s.edition);
    return i.reply({ content: `**${render('{LABEL_IP}', ctx)}**\n\`\`\`\n${s.edition === 'bedrock' ? `${s.host}\nPort: ${s.port}` : nd ? `${s.host}:${s.port}` : s.host}\n\`\`\`\n-# Tap and hold the text to copy it.`, flags: EPH });
  }
  if (b.action === 'refresh') {
    const k = `${pid}:${i.user.id}`, last = btnCooldown.get(k) || 0, wait = 15000 - (Date.now() - last);
    if (wait > 0) return i.reply({ content: `⏳ Please wait ${Math.ceil(wait / 1000)}s before refreshing again.`, flags: EPH });
    btnCooldown.set(k, Date.now()); if (btnCooldown.size > 2000) { const cut = Date.now() - 60000; for (const [x, t] of btnCooldown) if (t < cut) btnCooldown.delete(x); }
    await i.deferReply({ flags: EPH }); const r = await updateNow(i.client, pid, { force: true });
    return i.editReply({ content: r.ok ? '🔄 Status refreshed.' : `⚠️ Couldn't refresh: ${clip(r.error || 'unknown error', 200)}` });
  }
  if (b.action === 'message') {
    await i.deferReply({ flags: EPH }); const st = await getStatus(p, { maxAge: 15000 });
    return i.editReply({ content: clip(render(b.value, mkCtx(p, st, { gconf: gc })) || '—', 2000), allowedMentions: { parse: [] } });
  }
  return i.reply({ content: '❌ This button has no action.', flags: EPH });
}

// ───────────────────────────────────────────── 13. PUBLISHING + AUTO-UPDATER ─────────────────────────────────────────────
let CLIENT = null;
const timers = new Map(), running = new Set(), publishing = new Set(), failCount = new Map(), errCount = new Map(), lastHash = new Map(), lastRec = new Map();
const apiCode = e => e?.code ?? e?.rawError?.code;
const apiMsg = e => {
  const c = apiCode(e);
  if (c === 50013 || c === 50001) return "I'm missing permissions in that channel (needs View Channel, Send Messages, Embed Links, Attach Files).";
  if (c === 10003) return 'That channel no longer exists.'; if (c === 10008) return 'The published message was deleted.';
  if (c === 50035) return `Discord rejected the message: ${clip(e.message, 160)}`; if (e?.status === 429) return 'Discord rate limit hit — try again shortly.';
  if (c === 40005) return 'The uploaded images are too large for this server\'s upload limit.';
  return clip(e?.message || 'Unexpected error', 200);
};
function channelProblems(ch, p) {
  const me = ch.guild?.members?.me; if (!me) return []; const perms = ch.permissionsFor(me); if (!perms) return ['View Channel'];
  const thread = typeof ch.isThread === 'function' && ch.isThread(), need = [[P.ViewChannel, 'View Channel'], [thread ? P.SendMessagesInThreads : P.SendMessages, thread ? 'Send Messages in Threads' : 'Send Messages'], [P.EmbedLinks, 'Embed Links']];
  if (Object.values(p.images).some(r => r?.kind === 'upload')) need.push([P.AttachFiles, 'Attach Files']);
  return need.filter(([f]) => !perms.has(f)).map(([, n]) => n);
}
async function fetchChannel(client, id) { const ch = client.channels.cache.get(id) || await client.channels.fetch(id); if (!ch?.isTextBased?.()) throw Object.assign(new Error('Not a text channel'), { code: 10003 }); return ch; }
const stopTimer = pid => { const t = timers.get(pid); if (t) { clearTimeout(t); timers.delete(pid); } };
function schedule(pid, delay) {                  // exactly one timer per profile: scheduling again replaces the old one
  stopTimer(pid); const p = getProfile(pid); if (!p || !p.publish.messageId || !p.auto.enabled || !CLIENT) return;
  timers.set(pid, setTimeout(() => tick(pid), Math.max(500, delay)));
}
async function tick(pid) {
  timers.delete(pid); if (running.has(pid)) return; running.add(pid); let delay = null;
  try {
    const r = await updateNow(CLIENT, pid, { scheduled: true }), p = getProfile(pid); if (!p) return;
    if (r.ok || !r.transient) errCount.delete(pid); else errCount.set(pid, (errCount.get(pid) || 0) + 1);
    const n = errCount.get(pid) || 0; delay = Math.min(p.auto.intervalSec * 1000 * 2 ** n, 30 * 60 * 1000);   // back off while Discord/permissions keep failing
  } catch (e) { logE('tick', pid, e); } finally { running.delete(pid); const p = getProfile(pid); if (p && p.publish.messageId && p.auto.enabled && !timers.has(pid)) schedule(pid, delay ?? p.auto.intervalSec * 1000); }
}
const setPubError = (pid, msg) => mut(pid, p => { p.publish.lastError = clip(msg, 300); });
async function handleGone(client, pid, reason) {
  const p = getProfile(pid); if (!p) return;
  if (p.auto.recreateIfDeleted && p.publish.channelId) { try { await publishProfile(client, pid, { forceNew: true }); return; } catch (e) { reason = `${reason} (re-create failed: ${apiMsg(e)})`; } }
  stopTimer(pid); mut(pid, q => { q.publish.messageId = null; q.publish.lastError = clip(reason, 300); });
}
/** Re-query the server and edit the published message in place. Never creates a new message. */
async function updateNow(client, pid, { scheduled = false, force = false } = {}) {
  const p = getProfile(pid); if (!p || !p.publish.messageId) return { ok: false, error: 'This status is not published.' };
  if (!client.guilds.cache.has(p.guild)) return { ok: false, error: 'Server unavailable', transient: true };
  const gc = getGuildConf(p.guild), st = await getStatus(p, { maxAge: scheduled ? Math.min(p.auto.intervalSec * 500, 20000) : 5000, force: !scheduled && force, retries: p.auto.retries });
  if (lastRec.get(pid) !== st.ts) { lastRec.set(pid, st.ts); try { recordHistory(pid, st); } catch (e) { logE('history', e.message); } }
  if (st.online) failCount.delete(pid);
  else if (scheduled && p.auto.refresh.onFail === 'keep') { const n = (failCount.get(pid) || 0) + 1; failCount.set(pid, n); if (n < 3) return { ok: true, skipped: 'keep' }; }
  const hash = JSON.stringify([st.online, st.players, st.version, st.motd, st.error, st.metrics && Object.values(st.metrics), Math.round((st.ping || 0) / 25)]);
  if (scheduled && p.auto.refresh.mode === 'changed' && lastHash.get(pid) === hash && Date.now() - (p.publish.lastEditAt || 0) < 600000) return { ok: true, skipped: 'unchanged' };
  const m = messagePayload(p, st, gc), sig = filesSig(m.files), edit = { embeds: m.embeds, components: m.components };
  if (sig !== (p.publish.imgSig || '')) { edit.files = m.files; edit.attachments = []; }
  try {
    const ch = await fetchChannel(client, p.publish.publishedChannelId); await ch.messages.edit(p.publish.messageId, edit);
    lastHash.set(pid, hash); mut(pid, q => { q.publish.lastEditAt = Date.now(); q.publish.lastError = null; q.publish.imgSig = sig; });
    return { ok: true };
  } catch (e) {
    const c = apiCode(e);
    if (c === 10008) { await handleGone(client, pid, 'The published message was deleted.'); return { ok: false, error: apiMsg(e) }; }
    if (c === 10003) { await handleGone(client, pid, 'The channel of the published message was deleted.'); return { ok: false, error: apiMsg(e) }; }
    setPubError(pid, apiMsg(e)); logE('edit failed', pid, c || '', e.message);
    return { ok: false, error: apiMsg(e), transient: true };
  }
}
/** Post (or edit) the profile's status message. Reuses the existing message unless the channel changed or forceNew is set. */
async function publishProfile(client, pid, { forceNew = false } = {}) {
  if (publishing.has(pid)) throw new Error('A publish is already in progress for this profile.'); publishing.add(pid);
  try {
    const p = getProfile(pid); if (!p) throw new Error('Profile not found.'); const gc = getGuildConf(p.guild);
    const ch = await fetchChannel(client, p.publish.channelId); if (ch.guildId !== p.guild) throw new Error('Choose a channel in this server.');
    const miss = channelProblems(ch, p); if (miss.length) throw new Error(`I'm missing permissions in <#${ch.id}>: ${miss.join(', ')}.`);
    const st = await getStatus(p, { force: true, retries: 1 }); try { recordHistory(pid, st); lastRec.set(pid, st.ts); } catch { /* history is optional */ }
    const m = messagePayload(p, st, gc), sig = filesSig(m.files), old = p.publish;
    let msg = null, created = false;
    if (old.messageId && !forceNew && old.publishedChannelId === ch.id) {
      try { msg = await ch.messages.edit(old.messageId, { embeds: m.embeds, components: m.components, files: m.files, attachments: [] }); }
      catch (e) { if (![10008].includes(apiCode(e))) throw e; }
    }
    if (!msg) { msg = await ch.send({ embeds: m.embeds, components: m.components, files: m.files, allowedMentions: { parse: [] } }); created = true; }
    if (created && old.messageId) { try { const oc = await fetchChannel(client, old.publishedChannelId); await oc.messages.delete(old.messageId); } catch { /* old message already gone */ } }
    mut(pid, q => { Object.assign(q.publish, { publishedChannelId: ch.id, messageId: msg.id, publishedAt: created || !old.publishedAt ? Date.now() : old.publishedAt, lastEditAt: Date.now(), lastError: null, imgSig: sig }); });
    errCount.delete(pid); failCount.delete(pid); lastHash.delete(pid); schedule(pid, p.auto.intervalSec * 1000);
    return { message: msg, created, url: `https://discord.com/channels/${p.guild}/${ch.id}/${msg.id}` };
  } finally { publishing.delete(pid); }
}
async function unpublishProfile(client, pid) {
  const p = getProfile(pid); if (!p) return; stopTimer(pid);
  if (p.publish.messageId) { try { const ch = await fetchChannel(client, p.publish.publishedChannelId); await ch.messages.delete(p.publish.messageId); } catch { /* already gone */ } }
  mut(pid, q => { Object.assign(q.publish, { messageId: null, publishedChannelId: null, publishedAt: null, lastEditAt: null, imgSig: null, lastError: null }); });
}
function restoreAll(client) {                    // after a restart: re-arm one timer per published profile (staggered), never re-posting anything
  let n = 0; for (const p of allPublished()) { if (!p.auto.enabled) continue; schedule(p.id, 3000 + n * 700 + Math.random() * 2000); n++; }
  if (n) console.log(`[status] restored ${n} auto-update task(s)`);
}

// ───────────────────────────────────────────── 14. INTERACTION ROUTER ─────────────────────────────────────────────
const ignorable = e => [10062, 10015, 40060].includes(apiCode(e));       // expired / already acknowledged interactions: nothing more we can do
async function fail(i, msg) {
  const o = { content: `❌ ${clip(msg, 1800)}`, flags: EPH };
  try { if (i.deferred || i.replied) await i.followUp(o); else await i.reply(o); } catch (e) { if (!ignorable(e)) logE('could not report error', e.message); }
}
const deny = i => i.reply({ content: '🔒 You need **Manage Server**, Administrator, or an authorized role to change status settings. You can still view everything.', flags: EPH });
const pubId = x => (typeof x === 'string' ? x : '');

async function handleDash(i) {
  const [, act, pidRaw, ...args] = i.customId.split(':'); const A = ACTS[act];
  if (!A) return i.reply({ content: '❌ This control is outdated. Run `/status setup` again.', flags: EPH });
  if (!i.guild) return i.reply({ content: 'Servers only.', flags: EPH });
  const gc = getGuildConf(i.guildId), au = authOf(i, gc), x = { guild: i.guild, client: i.client, au, gc };
  const c0 = { i, args, values: i.values };
  const isView = typeof A.view === 'function' ? A.view(c0) : !!A.view;
  if (!au.authorized && !isView) return deny(i);
  if (A.manager && !au.manager) return i.reply({ content: '🔒 Only Administrators / Manage Server can change who may edit.', flags: EPH });
  const eph = !!i.message?.flags?.has?.(EPH), base = sessions.get(i.message.id) || newSess(pidRaw, secName(A.sec || 'general')[0]);
  const detached = !au.authorized && !eph;       // read-only viewer clicking a public dashboard gets their own private copy
  const S = detached ? { ...base, filesSig: null } : base; S.ts = Date.now();
  if (act !== 'prof') S.pid = pidRaw; if (!sessions.has(i.message.id) && !detached) sessions.set(i.message.id, S);
  let p = getProfile(S.pid);
  if (!p) { p = listProfiles(i.guildId)[0] || null; if (p) { S.pid = p.id; S.note = '⚠️ That profile no longer exists — showing another one.'; } else return i.reply({ content: '❌ No status profiles exist. Run `/status setup`.', flags: EPH }); }
  if (p.guild !== i.guildId) return fail(i, 'That profile belongs to another server.');
  const c = { ...c0, S, p, gc, au, x, st: null };
  if (A.modal) { const m = A.modal(c); if (m) return i.showModal(m); }
  if (detached) await i.deferReply({ flags: EPH }); else await i.deferUpdate();
  c.st = await getStatus(p, { maxAge: 20000 });
  const r = await A.run?.(c); p = getProfile(S.pid); if (p) c.p = p;
  if (r?.error) S.note = `❌ ${r.error}`; if (r?.note) S.note = r.note;
  if (r?.error && !detached) await i.followUp({ content: `❌ ${clip(r.error, 1800)}`, flags: EPH }).catch(() => { });
  const payload = await renderDash(x, S), m = await i.editReply(payload);
  if (detached) sessions.set(m.id, S);
  if (r?.followUp) await i.followUp({ ...r.followUp, flags: EPH });
  if (act === 'gdel' || A.sec === 'publish') { /* views refresh on next interaction */ }
}
async function handleModal(i) {
  const [, , kind, pidRaw, ...args] = i.customId.split(':'); const M = MODALS[kind];
  if (!M) return i.reply({ content: '❌ This form is outdated. Run `/status setup` again.', flags: EPH });
  const gc = getGuildConf(i.guildId), au = authOf(i, gc), x = { guild: i.guild, client: i.client, au, gc };
  if (!au.authorized && !M.view) return deny(i);
  if (!i.isFromMessage()) { await i.deferReply({ flags: EPH }); return i.editReply('✅ Done.'); }
  const eph = !!i.message?.flags?.has?.(EPH), detached = !au.authorized && !eph, base = sessions.get(i.message.id) || newSess(pidRaw);
  const S = detached ? { ...base, filesSig: null } : base; S.ts = Date.now(); S.pid = pidRaw; if (!sessions.has(i.message.id) && !detached) sessions.set(i.message.id, S);
  if (detached) await i.deferReply({ flags: EPH }); else await i.deferUpdate();
  if (!getProfile(S.pid)) return fail(i, 'That status profile no longer exists.');
  const f = id => { try { return i.fields.getTextInputValue(id).trim(); } catch { return ''; } };
  const r = await M.run({ i, S, gc, au, x, args, pid: S.pid, f });
  if (r?.error) { S.note = `❌ ${r.error}`; if (!detached) await i.followUp({ content: `❌ ${clip(r.error, 1800)}`, flags: EPH }).catch(() => { }); }
  if (r?.note) S.note = r.note;
  const m = await i.editReply(await renderDash(x, S)); if (detached) sessions.set(m.id, S);
}
// confirmations (ephemeral follow-ups): delete variable / profile, reset design, unpublish, publish
async function handleConfirm(i, act, a1, a2) {
  if (act === 'cancel') return i.update({ content: 'Cancelled.', embeds: [], components: [], attachments: [] });
  const gc = getGuildConf(i.guildId), au = authOf(i, gc); if (!au.authorized) return deny(i);
  if (act === 'vdelok') { const g = getGuildConf(i.guildId); delete g.vars[a1]; saveGuildConf(i.guildId, g); return i.update({ content: `✅ Deleted {${a1}}.`, components: [] }); }
  const p = getProfile(a1); if (!p || p.guild !== i.guildId) return i.update({ content: '❌ That profile no longer exists.', embeds: [], components: [], attachments: [] });
  if (act === 'rstok') { const d = DEFAULT_PROFILE(p.guild); mut(p.id, q => { q.embed = d.embed; q.appearance = d.appearance; }); return i.update({ content: '✅ Embed design reset. Use the dashboard to continue.', components: [] }); }
  if (act === 'pdelok') { await i.deferUpdate(); await unpublishProfile(i.client, p.id); deleteProfile(p.id); stopTimer(p.id); gcImages(p.guild); return i.editReply({ content: `✅ Deleted profile **${p.name}**.`, components: [] }); }
  if (act === 'unpubok') { await i.deferUpdate(); await unpublishProfile(i.client, p.id); return i.editReply({ content: '✅ Unpublished. Auto-updates stopped; your configuration is kept.', components: [] }); }
  if (act === 'pubok') {
    await i.update({ content: '⏳ Publishing…', embeds: [], components: [], attachments: [] });
    try { const r = await publishProfile(i.client, p.id, { forceNew: a2 === '1' }); return i.editReply({ content: `✅ ${r.created ? 'Published' : 'Updated'} in <#${r.message.channelId}> — [open message](${r.url}). ${p.auto.enabled ? `Auto-updates every ${fmtDur(p.auto.intervalSec)}.` : 'Auto-update is off.'}` }); }
    catch (e) { setPubError(p.id, apiMsg(e)); return i.editReply({ content: `❌ ${clip(apiMsg(e), 1500)}` }); }
  }
}
async function onInteraction(i) {
  try {
    if (!(i.isMessageComponent?.() || i.isModalSubmit?.()) || !String(i.customId).startsWith('st:')) return;
    const [, act, a1, ...rest] = i.customId.split(':');
    if (i.isModalSubmit()) return await handleModal(i);
    if (['b', 'plg', 'plr', 'noop'].includes(act)) return await handlePublic(i, act, a1, rest);
    if (['cancel', 'vdelok', 'rstok', 'pdelok', 'unpubok', 'pubok'].includes(act)) return await handleConfirm(i, act, a1, rest[0]);
    return await handleDash(i);
  } catch (e) {
    if (ignorable(e)) { logE('expired interaction ignored'); return; }
    logE('interaction error', i.customId, e);
    await fail(i, apiMsg(e));
  }
}

// ───────────────────────────────────────────── 15. SLASH COMMAND + ATTACH ─────────────────────────────────────────────
const data = new SlashCommandBuilder().setName('status').setDescription('Minecraft server status system')
  .addSubcommand(s => s.setName('setup').setDescription('Open the status configuration dashboard (everyone can view, admins can edit)'))
  .addSubcommand(s => s.setName('variables').setDescription('Browse status variables and manage custom variables'));
async function run(ctx) {
  const i = ctx.src;
  if (!ctx.isSlash) return ctx.reply('Use the slash command: `/status setup` or `/status variables`.');
  try {
    const sub = ctx.opts.getSubcommand(), gc = getGuildConf(i.guildId), au = authOf(i, gc);
    await i.deferReply(sub === 'setup' && au.authorized ? {} : { flags: EPH });          // dashboard is public for editors; viewers get a private read-only copy
    let profiles = listProfiles(i.guildId);
    if (!profiles.length) { if (!au.authorized) return i.editReply('ℹ️ The status system has not been set up yet. An administrator can run `/status setup`.'); const q = DEFAULT_PROFILE(i.guildId); q.createdBy = i.user.id; saveProfile(q); profiles = [q]; }
    const S = newSess(profiles[0].id, sub === 'setup' ? 'general' : 'vars'); S.standalone = sub === 'variables'; S.filesSig = S.standalone ? '' : null;
    const m = await i.editReply(await renderDash({ guild: i.guild, client: i.client, au, gc }, S)); sessions.set(m.id, S);
  } catch (e) { logE('command error', e); await fail(i, apiMsg(e)); }
}
const attached = new WeakSet();
function attach(client) {
  if (attached.has(client)) return; attached.add(client); CLIENT = client;
  client.commands?.set('status', { data, run });         // index.js registers every command in client.commands (nothing else to edit)
  client.on(Events.InteractionCreate, i => { onInteraction(i); });
  client.on(Events.MessageDelete, m => { try { const r = db.raw.prepare("SELECT id FROM status_profiles WHERE data LIKE ?").get(`%"messageId":"${String(m.id).replace(/\D/g, '')}"%`); if (r) handleGone(client, r.id, 'The published message was deleted.').catch(e => logE(e.message)); } catch (e) { logE('messageDelete', e.message); } });
  client.on(Events.ChannelDelete, ch => { try { for (const p of listProfiles(ch.guildId || '')) if (p.publish.publishedChannelId === ch.id) handleGone(client, p.id, 'The channel of the published message was deleted.').catch(e => logE(e.message)); } catch (e) { logE('channelDelete', e.message); } });
  const start = () => restoreAll(client);
  if (client.isReady?.()) start(); else client.once(Events.ClientReady, start);
}
module.exports = { attach, data, run, commands: [{ data, run }], toJSON: () => data.toJSON(),
  _t: { queryServer, javaPing, javaQuery, bedrockPing, readVarInt, writeVarInt, resolve, render, pruneNA, BUILTIN, mkCtx, buildStatusEmbed, validateProfile, DEFAULT_PROFILE, DEFAULT_GUILD, historyStats, recordHistory, getProfile, saveProfile, getGuildConf, saveGuildConf, listProfiles, isValidHost, isPrivateIp, parseEmojiInput, playerListPayload, messagePayload, flattenChat, detectSoftware, unknownVars, VIEWS, ACTS, MODALS, renderDash, newSess, publishProfile, updateNow, schedule, timers, authOf, isEmoji } };
