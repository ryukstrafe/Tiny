'use strict';
// commands/center.js — /center : a live staff command center in ONE bar-less card.
// Switch views from a menu (Overview, Tickets, Punishments, Staff, Security), press Refresh for fresh numbers.
// Reads your existing data (tickets.db, warns, punishments, incidents, giveaways). Changes nothing. No emojis.
const path = require('path');
const { SlashCommandBuilder: S, PermissionFlagsBits: P, Client } = require('discord.js');
const db = require('../lib/db'); const T = require('../lib/theme');

const VIEWS = [['overview', 'Overview', 'Everything at a glance'], ['tickets', 'Tickets', 'Open tickets right now'], ['punishments', 'Punishments', 'Latest cases'], ['staff', 'Staff', 'Who did what in 30 days'], ['security', 'Security', 'Incidents and setting changes']];
const DAY = 864e5, rel = ms => `<t:${Math.floor(ms / 1000)}:R>`;
const q = (sql, ...a) => { try { return db.raw.prepare(sql).all(...a); } catch { return []; } };
const one = (sql, ...a) => q(sql, ...a)[0] || {};
function tdb() { // tickets live in their own database; opened read-only, per refresh
  try { const D = require('better-sqlite3'); return new D(path.join(process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : path.join(process.cwd(), 'data', 'tickets'), 'tickets.db'), { readonly: true, fileMustExist: true }); } catch { return null; }
}
const tq = (t, sql, ...a) => { try { return t ? t.prepare(sql).all(...a) : []; } catch { return []; } };
const dur = ms => { const m = Math.round(ms / 6e4); return m < 60 ? `${m}m` : m < 1440 ? `${Math.floor(m / 60)}h ${m % 60}m` : `${Math.floor(m / 1440)}d ${Math.floor(m % 1440 / 60)}h`; };

function body(g, view) {
  const now = Date.now(), t = tdb(); try {
    if (view === 'tickets') {
      const rows = tq(t, "SELECT number,channel_id,user_id,category_name,claimed_by,created_at FROM tickets WHERE status='open' ORDER BY created_at LIMIT 10");
      if (!t) return 'The ticket database was not found yet. It appears after the first ticket is created.';
      return rows.length ? [`**${rows.length} open** (oldest first)`, '', ...rows.map(r => `**#${r.number}** <#${r.channel_id}> • ${r.category_name || 'ticket'} • <@${r.user_id}>\n-# opened ${rel(r.created_at)} • ${r.claimed_by ? `claimed by <@${r.claimed_by}>` : 'unclaimed'}`)].join('\n') : 'No open tickets. Nice and quiet.';
    }
    if (view === 'punishments') {
      const rows = q('SELECT * FROM punishments WHERE guild=? ORDER BY id DESC LIMIT 8', g.id);
      return rows.length ? rows.map(r => `**#${r.id}** ${r.type} • <@${r.user}> • ${r.duration}\n-# ${String(r.reason).slice(0, 90)} • reported by <@${r.reporter}> • ${rel(r.at)}`).join('\n') : 'No punishment cases yet. Use `/punishment` to create one.';
    }
    if (view === 'staff') {
      const since = now - 30 * DAY, m = new Map(), bump = (u, k, n) => { if (!u) return; const o = m.get(u) || { warns: 0, claimed: 0, closed: 0 }; o[k] += n; m.set(u, o); };
      for (const r of q('SELECT mod u, COUNT(*) c FROM warns WHERE guild=? AND at>? GROUP BY mod', g.id, since)) bump(r.u, 'warns', r.c);
      for (const r of tq(t, 'SELECT claimed_by u, COUNT(*) c FROM tickets WHERE claimed_by IS NOT NULL AND created_at>? GROUP BY claimed_by', since)) bump(r.u, 'claimed', r.c);
      for (const r of tq(t, 'SELECT closed_by u, COUNT(*) c FROM tickets WHERE closed_by IS NOT NULL AND closed_at>? GROUP BY closed_by', since)) bump(r.u, 'closed', r.c);
      const top = [...m.entries()].sort((a, b) => (b[1].claimed + b[1].closed + b[1].warns) - (a[1].claimed + a[1].closed + a[1].warns)).slice(0, 8);
      return top.length ? top.map(([u, o], i) => `**${i + 1}.** <@${u}> • ${o.claimed} claimed • ${o.closed} closed • ${o.warns} warns`).join('\n') : 'No staff activity recorded in the last 30 days.';
    }
    if (view === 'security') {
      const inc = q('SELECT action,actor,result,ts FROM incidents WHERE guild=? ORDER BY ts DESC LIMIT 5', g.id), cfg = q('SELECT user,area,change,ts FROM config_audit WHERE guild=? ORDER BY ts DESC LIMIT 5', g.id);
      return [`**Antinuke incidents** (${one('SELECT COUNT(*) c FROM incidents WHERE guild=? AND ts>?', g.id, now - 7 * DAY).c || 0} in 7 days)`, ...(inc.length ? inc.map(r => `${r.action} • ${r.actor ? `<@${r.actor}>` : 'unknown'} • ${r.result || 'logged'} • ${rel(r.ts)}`) : ['None. All quiet.']),
        '', '**Latest setting changes**', ...(cfg.length ? cfg.map(r => `${r.area} • ${String(r.change).slice(0, 70)} • <@${r.user}> ${rel(r.ts)}`) : ['No changes recorded.'])].join('\n');
    }
    // overview
    const open = tq(t, "SELECT COUNT(*) c FROM tickets WHERE status='open'")[0]?.c ?? 0, unclaimed = tq(t, "SELECT COUNT(*) c FROM tickets WHERE status='open' AND claimed_by IS NULL")[0]?.c ?? 0;
    const closed7 = tq(t, "SELECT created_at a, closed_at b FROM tickets WHERE closed_at>?", now - 7 * DAY), avg = closed7.length ? dur(closed7.reduce((s, r) => s + (r.b - r.a), 0) / closed7.length) : 'n/a';
    const p24 = one('SELECT COUNT(*) c FROM punishments WHERE guild=? AND at>?', g.id, now - DAY).c || 0, p7 = one('SELECT COUNT(*) c FROM punishments WHERE guild=? AND at>?', g.id, now - 7 * DAY).c || 0;
    const w7 = one('SELECT COUNT(*) c FROM warns WHERE guild=? AND at>?', g.id, now - 7 * DAY).c || 0, inc = one('SELECT COUNT(*) c FROM incidents WHERE guild=? AND ts>?', g.id, now - 7 * DAY).c || 0;
    const gw = one("SELECT COUNT(*) c FROM giveaways WHERE guild=? AND status='open'", g.id).c || 0, top = q('SELECT user,xp FROM levels WHERE guild=? ORDER BY xp DESC LIMIT 1', g.id)[0];
    return [`**Members:** ${g.memberCount}`, '', `**Tickets open:** ${open} (${unclaimed} unclaimed)`, `**Avg ticket time (7d):** ${avg}`, '',
      `**Punishments:** ${p24} today • ${p7} this week`, `**Warnings (7d):** ${w7}`, `**Security incidents (7d):** ${inc}`, '', `**Giveaways running:** ${gw}`, top ? `**Top chatter:** <@${top.user}>` : null].filter(x => x !== null).join('\n');
  } finally { try { t?.close(); } catch { } }
}
function render(g, view, uid) {
  const v = VIEWS.find(x => x[0] === view) || VIEWS[0];
  const parts = [T.section([`## Command center\n-# ${g.name} • ${v[1]}`], g.iconURL({ extension: 'png', size: 128 }) || undefined), T.sep(true, 1), T.text(body(g, v[0]).slice(0, 3500)), T.sep(false, 1), T.text(`-# Updated ${rel(Date.now())}`),
    T.row([T.select(`dc:nav:${uid}`, 'Switch view', VIEWS.map(x => ({ label: x[1], value: x[0], description: x[2], default: x[0] === v[0] })))]),
    T.row([T.button({ id: `dc:ref:${uid}:${v[0]}`, label: 'Refresh', style: 2 })])];
  return { components: [T.container(parts.filter(p => p.type !== 1)), ...parts.filter(p => p.type === 1)], flags: T.V2, allowedMentions: { parse: [] } };
}
async function onInteraction(i) {
  const [, kind, uid, view] = i.customId.split(':');
  const deny = t => i.reply({ components: [T.container([T.text(t)])], flags: T.V2 | T.EPH, allowedMentions: { parse: [] } });
  if (i.user.id !== uid) return deny('This panel belongs to someone else. Run `/center` to open your own.');
  if (!i.memberPermissions?.has(P.ModerateMembers)) return deny('You need Moderate Members to use this panel.');
  return i.update(render(i.guild, kind === 'nav' ? i.values[0] : view, uid));
}
if (!Client.prototype.__dcHook) {
  Client.prototype.__dcHook = true; const login = Client.prototype.login;
  Client.prototype.login = function (...a) {
    this.on('interactionCreate', i => { if ((i.isButton() || i.isStringSelectMenu()) && i.customId.startsWith('dc:')) onInteraction(i).catch(e => console.error('Center:', e)); });
    return login.apply(this, a);
  };
}
module.exports = [{ perm: P.ModerateMembers, data: new S().setName('center').setDescription('Open the live staff command center').setDefaultMemberPermissions(P.ModerateMembers), run: ctx => ctx.reply(render(ctx.guild, 'overview', ctx.user.id)) }];
