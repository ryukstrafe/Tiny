const { EmbedBuilder, PermissionFlagsBits: P, AuditLogEvent, MessageFlags } = require('discord.js');
const db = require('./db'); const theme = require('./theme');
const EPH = MessageFlags.Ephemeral;
const BRAND = process.env.BRAND || 'DynastySMP';
const BRAND_EMOJI = process.env.PANEL_EMOJI || '<:22:1533158304501596260>';
// Turns '<:name:id>' / '<a:name:id>' / unicode into the object buttons need
function toEmoji(s) { const m = /^<(a?):(\w+):(\d+)>$/.exec(s || ''); return m ? { id: m[3], name: m[2], animated: !!m[1] } : { name: s }; }
const validEmoji = s => /^<a?:\w+:\d+>$/.test(s) || !/[a-z0-9]/i.test(s);
const COLORS = { red: 0xED4245, blue: 0x3498DB, green: 0x57F287, yellow: 0xFEE75C, orange: 0xE67E22, purple: 0x9B59B6, pink: 0xFF73FA, cyan: 0x1ABC9C, black: 0x010101, white: 0xFFFFFF, grey: 0x95A5A6, gray: 0x95A5A6 };
// 'none'/empty -> no color. returns {ok,color}
function parseColor(s) {
  if (!s) return { ok: true, color: null }; s = s.trim().toLowerCase();
  if (s === 'none' || s === 'no') return { ok: true, color: null };
  if (COLORS[s]) return { ok: true, color: COLORS[s] };
  if (/^#?[0-9a-f]{6}$/.test(s)) return { ok: true, color: parseInt(s.replace('#', ''), 16) };
  return { ok: false };
}
const COLOR_HELP = (c => c.length <= 100 ? c : 'none, red, blue, green, yellow, orange, purple, pink, cyan or a hex like #ff0000')('none, ' + Object.keys(COLORS).join(', ') + ' or a hex like #ff0000'); // Discord limits option descriptions to 100 chars
const isAdmin = m => m.permissions.has(P.Administrator) || m.permissions.has(P.ManageGuild);
const isStaff = (m, s) => isAdmin(m) || s.ticket.roles.some(r => m.roles.cache.has(r));
// bar-less card (Components V2). The colour argument is accepted for backward compatibility and ignored.
const say = theme.say;
const eph = p => ({ ...p, flags: (p.flags || 0) | EPH }); // make any payload ephemeral without dropping other flags (e.g. Components V2)
const dur = ms => { if (!ms || ms < 0) return 'n/a'; const m = Math.round(ms / 60000); if (m < 60) return m + 'm'; const h = Math.floor(m / 60); return h < 24 ? `${h}h ${m % 60}m` : `${Math.floor(h / 24)}d ${h % 24}h`; };
const logE = (color, title) => new EmbedBuilder().setColor(color).setTitle(title);
const LOG_TYPES = ['message', 'member', 'mod', 'channel', 'role', 'server', 'voice', 'automod', 'antinuke', 'ticket', 'staff', 'system'];
const guildTheme = g => theme.makeTheme(db.get(g.id).theme, g.client, BRAND);
// Sends a log as a bar-less card. Respects per-category toggles/channels. Never pings anyone unless opts.allowRoles is given.
// Returns true when delivered, false when skipped or failed (callers that must not fail silently, e.g. antinuke, check this).
async function logSend(guild, type, embed, opts = {}) {
  try {
    const l = db.get(guild.id).logs; if (!opts.force && l.off.includes(type)) return false;
    const id = l.channels[type] || l.channel; const ch = id && (guild.channels.cache.get(id) || await guild.channels.fetch(id).catch(() => null)); if (!ch) return false;
    const e = typeof embed.setTimestamp === 'function' ? embed.setTimestamp() : embed;
    const payload = theme.embedToV2(e, guildTheme(guild));
    if (opts.content) payload.components.unshift(theme.text(opts.content));
    payload.allowedMentions = opts.allowRoles ? { parse: [], roles: opts.allowRoles } : { parse: [] };
    await ch.send(payload); return true;
  } catch (e) { console.error(`[logs] ${guild.id} ${type}:`, e.message); return false; }
}
async function audit(guild, type, targetId) {
  try { const r = await guild.fetchAuditLogs({ type, limit: 6 }); const e = r.entries.find(e => e.target?.id === targetId && Date.now() - e.createdTimestamp < 15000); return e ? { by: e.executor, reason: e.reason } : {}; } catch { return {}; }
}
module.exports = { eph, LOG_TYPES, guildTheme, EPH, BRAND, BRAND_EMOJI, toEmoji, validEmoji, COLORS, parseColor, COLOR_HELP, isAdmin, isStaff, say, dur, logE, logSend, audit, AuditLogEvent };
