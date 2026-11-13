'use strict';
// Interactive help: a bar-less card + select menu. Only modules/commands that are actually loaded are shown.
const db = require('./db'); const theme = require('./theme'); const { guildTheme } = require('./util');
// emojiKey -> per-guild customizable emoji (see /theme emoji)
const MODULES = [
  { id: 'security', label: 'Security', emoji: 'security', desc: 'Antinuke protection, trust list, lockdown, incidents', cmds: ['antinuke'], ex: ['antinuke setup', 'antinuke enable', 'antinuke threshold channelDelete 3 10', 'antinuke trust add user @someone', 'antinuke lockdown on'] },
  { id: 'automod', label: 'Automod', emoji: 'automod', desc: 'Spam, links, invites, banned words, media-only channels', cmds: ['automod', 'mediaonly'], ex: ['automod status', 'automod badwords add word', 'mediaonly add #memes'] },
  { id: 'moderation', label: 'Moderation', emoji: 'moderation', desc: 'Ban, kick, timeout, warn, purge, lock', cmds: ['ban', 'unban', 'kick', 'softban', 'timeout', 'untimeout', 'warn', 'warnings', 'unwarn', 'clearwarns', 'punishment', 'punishments', 'purge', 'slowmode', 'lock', 'unlock', 'lockdown', 'nick', 'snipe', 'center'], ex: ['ban @user spamming', 'timeout @user 30 reason', 'purge 25', 'punishment create @user', 'center'] },
  { id: 'tickets', label: 'Tickets', emoji: 'tickets', desc: 'Panels, categories, claim/close, transcripts, leaderboard', cmds: ['ticket'], ex: ['ticket setup', 'ticket panel', 'ticket leaderboard view', 'ticket stats'] },
  { id: 'logging', label: 'Logging', emoji: 'logging', desc: 'Per-category log channels and toggles', cmds: ['log'], ex: ['log set #logs', 'log set #mod-logs mod', 'log toggle voice off', 'log view'] },
  { id: 'embeds', label: 'Embeds & Polls', emoji: 'embeds', desc: 'Custom embed builder and polls', cmds: ['embed', 'poll'], ex: ['embed create "Title" "Text" blue', 'poll "Time?" "5PM | 6PM" 24'] },
  { id: 'utility', label: 'Utility', emoji: 'utility', desc: 'Prefix, theme, info and diagnostics', cmds: ['prefix', 'theme', 'ping', 'serverinfo', 'si', 'userinfo', 'avatar', 'help', 'say', 'afk', 'remind', 'suggest'], ex: ['prefix !', 'prefix reset', 'theme emoji security 🛡️', 'userinfo @user'] },
  { id: 'roles', label: 'Roles & Verify', emoji: 'greetings', desc: 'Role commands, button roles, reaction roles, verification', cmds: ['role', 'rolepanel', 'reactionrole', 'verify'], ex: ['role add @user @Member', 'rolepanel'] },
  { id: 'community', label: 'Giveaways & Levels', emoji: 'embeds', desc: 'Giveaways, XP ranks, leaderboard, auto-responders', cmds: ['giveaway', 'rank', 'leaderboard', 'levels', 'trigger'], ex: ['rank', 'leaderboard', 'giveaway start'] },
  { id: 'greetings', label: 'Greetings & Invites', emoji: 'greetings', desc: 'Welcome panels and invite tracking', cmds: ['welcome', 'invitetracker', 'invites', 'inviteleaderboard', 'invitereset', 'config'], ex: [] },
];
const TICKET_DESC = 'Ticket system (panels, categories, staff, leaderboard, promotions)';

function available(client, hasTicket) {
  const names = new Set([...client.commands.keys()]); if (hasTicket) names.add('ticket');
  return MODULES.map(m => ({ ...m, cmds: m.cmds.filter(c => names.has(c)) })).filter(m => m.cmds.length);
}
const subs = c => { try { const j = c.data.toJSON(); return (j.options || []).filter(o => o.type <= 2).map(o => o.name); } catch { return []; } };
const describe = (client, name) => { if (name === 'ticket' && !client.commands.has('ticket')) return TICKET_DESC; const c = client.commands.get(name); try { return c.data.toJSON().description; } catch { return ''; } };

function view(ctx, moduleId, hasTicket) {
  const client = ctx.client, g = ctx.guild, th = guildTheme(g), p = db.get(g.id).prefix, mods = available(client, hasTicket);
  const menu = theme.row([theme.select(`help:menu:${ctx.user.id}`, 'Choose a module…', [{ label: 'Home', value: 'home', emoji: th.e('home'), description: 'Overview of every module' }, ...mods.map(m => ({ label: m.label, value: m.id, emoji: th.e(m.emoji), description: m.desc, default: m.id === moduleId }))])]);
  if (moduleId === 'home' || !mods.find(m => m.id === moduleId)) {
    return theme.card({ title: `${th.brand} • Help`, body: `Every command works as **/command** and **${p}command**.\nMy prefix here is \`${p}\` — change it with \`${p}prefix <new>\`.\nPick a module below for commands and examples.`,
      fields: [{ name: 'Modules', value: mods.map(m => `${th.e(m.emoji)} **${m.label}** — ${m.desc}`).join('\n') }], thumbnail: client.user.displayAvatarURL(), footer: `${th.brand} • ${mods.length} modules`, theme: th, components: [menu] });
  }
  const m = mods.find(x => x.id === moduleId);
  const lines = m.cmds.map(c => { const s = subs(client.commands.get(c) || { data: { toJSON: () => ({}) } }); return `\`${p}${c}\` — ${describe(client, c)}${s.length ? `\n-# ${s.join(' • ')}` : ''}`; }).join('\n');
  return theme.card({ title: `${th.e(m.emoji)} ${m.label}`, body: m.desc, fields: [{ name: 'Commands', value: lines }, ...(m.ex.length ? [{ name: 'Examples', value: m.ex.map(e => `\`${p}${e}\``).join('\n') }] : [])], footer: `${th.brand} • slash and prefix both work`, theme: th, components: [menu] });
}

// select-menu handler; only the person who ran help can use it
async function handle(i, hasTicket) {
  const [, , owner] = i.customId.split(':');
  if (owner && owner !== i.user.id) return i.reply({ content: `Run \`${db.get(i.guild.id).prefix}help\` yourself to browse the modules.`, flags: theme.EPH });
  const ctx = { client: i.client, guild: i.guild, user: i.user };
  return i.update(view(ctx, i.values[0], hasTicket));
}
module.exports = { view, handle, available, MODULES };
