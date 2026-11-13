'use strict';
const { SlashCommandBuilder: S, PermissionFlagsBits: P } = require('discord.js');
const db = require('../lib/db'); const core = require('../lib/antinuke-core'); const an = require('../lib/antinuke'); const theme = require('../lib/theme');
const { EPH, guildTheme, logE } = require('../lib/util');

const idOf = s => (String(s || '').match(/\d{15,25}/) || [])[0];
const ACT = core.ACTIONS.map(a => ({ name: a, value: a }));
const KEYS = ['dryrun', 'allowkickban', 'timeoutminutes', 'cooldown', 'alertrole'];
const data = new S().setName('antinuke').setDescription('Server protection: setup, thresholds, trust list, lockdown, incidents').setDefaultMemberPermissions(P.Administrator)
  .addSubcommand(s => s.setName('setup').setDescription('Create the private SECURITY・LOGS category + antinuke-logs channel (reuses existing)')
    .addStringOption(o => o.setName('category_name').setDescription('Category name (default SECURITY・LOGS)').setMaxLength(90))
    .addStringOption(o => o.setName('channel_name').setDescription('Channel name (default antinuke-logs)').setMaxLength(90)))
  .addSubcommand(s => s.setName('enable').setDescription('Turn protection on (starts in dry-run mode)'))
  .addSubcommand(s => s.setName('disable').setDescription('Turn protection off (server owner only)'))
  .addSubcommand(s => s.setName('status').setDescription('Show protection status, thresholds and latency'))
  .addSubcommand(s => s.setName('config').setDescription('Change a setting: dryrun, allowkickban, timeoutminutes, cooldown, alertrole')
    .addStringOption(o => o.setName('key').setDescription('Setting').setRequired(true).addChoices(...KEYS.map(k => ({ name: k, value: k })))).addStringOption(o => o.setName('value').setDescription('New value').setRequired(true)))
  .addSubcommand(s => s.setName('threshold').setDescription('Set count + time window for an action')
    .addStringOption(o => o.setName('action').setDescription('Action').setRequired(true).addChoices(...ACT)).addIntegerOption(o => o.setName('count').setDescription('Triggers at this many (1-100)').setRequired(true).setMinValue(1).setMaxValue(100)).addIntegerOption(o => o.setName('seconds').setDescription('Within this many seconds (1-3600)').setRequired(true).setMinValue(1).setMaxValue(3600)))
  .addSubcommand(s => s.setName('response').setDescription('Choose what happens when an action triggers')
    .addStringOption(o => o.setName('action').setDescription('Action').setRequired(true).addChoices(...ACT)).addStringOption(o => o.setName('policy').setDescription('Response').setRequired(true).addChoices(...core.RESPONSES.map(r => ({ name: r, value: r })))))
  .addSubcommandGroup(g => g.setName('trust').setDescription('Manage who is exempt (server owner only to change)')
    .addSubcommand(s => s.setName('add').setDescription('Trust a user, role or bot').addStringOption(o => o.setName('type').setDescription('Type').setRequired(true).addChoices({ name: 'user', value: 'user' }, { name: 'role', value: 'role' }, { name: 'bot', value: 'bot' })).addStringOption(o => o.setName('id').setDescription('Mention or ID').setRequired(true)))
    .addSubcommand(s => s.setName('remove').setDescription('Remove a trusted entry').addStringOption(o => o.setName('type').setDescription('Type').setRequired(true).addChoices({ name: 'user', value: 'user' }, { name: 'role', value: 'role' }, { name: 'bot', value: 'bot' })).addStringOption(o => o.setName('id').setDescription('Mention or ID').setRequired(true)))
    .addSubcommand(s => s.setName('list').setDescription('Show the trust list')))
  .addSubcommand(s => s.setName('lockdown').setDescription('Emergency lockdown: deny @everyone from sending in text channels')
    .addStringOption(o => o.setName('state').setDescription('on or off').setRequired(true).addChoices({ name: 'on', value: 'on' }, { name: 'off', value: 'off' })))
  .addSubcommand(s => s.setName('incidents').setDescription('Show recent incidents'))
  .addSubcommand(s => s.setName('recover').setDescription('Undo the punishment of an incident (owner only)').addStringOption(o => o.setName('incident').setDescription('Incident ID').setRequired(true)))
  .addSubcommand(s => s.setName('test').setDescription('Send a simulated incident to the log channel (no action taken)'));

const OWNER_ONLY = new Set(['disable', 'recover', 'trust:add', 'trust:remove']);
const card = (ctx, o) => theme.card({ ...o, theme: guildTheme(ctx.guild), ephemeral: ctx.isSlash });
const ref = id => id ? `<#${id}>` : '*not set*';

module.exports = { data, perm: P.Administrator, async run(ctx) {
  const g = ctx.guild, o = ctx.opts, grp = o.getSubcommandGroup(), sub = o.getSubcommand(), key = grp ? `${grp}:${sub}` : sub;
  const isOwner = ctx.user.id === g.ownerId, cfg = db.get(g.id).antinuke;
  const deny = t => ctx.reply({ content: `❌ ${t}`, flags: EPH });
  if (OWNER_ONLY.has(key) && !isOwner) return deny('Only the **server owner** can do this (this protects the trust list and kill-switch from a compromised admin).');
  const changed = (what) => { db.audit(g.id, ctx.user.id, 'antinuke', what); an.sendAN(g, logE(0x5865F2, '⚙️ Antinuke configuration changed').setDescription(`**By:** ${ctx.user} (\`${ctx.user.id}\`)\n**Change:** ${what}`)).catch(() => { }); };

  if (sub === 'setup') { await ctx.defer?.(true);
    try { const r = await an.setup(g, ctx.user.id, { categoryName: o.getString('category_name') || undefined, channelName: o.getString('channel_name') || undefined });
      return ctx.reply(card(ctx, { title: '🛡️ Antinuke setup', body: `Category: ${r.category.name} ${r.createdCategory ? '*(created)*' : '*(existing)*'}\nLog channel: ${r.channel} ${r.createdChannel ? '*(created)*' : '*(existing)*'}\nOnly the bot, the server owner and your alert role can see it.\n\nNext: \`/antinuke enable\` (starts in **dry-run**), then review \`/antinuke status\`.` }));
    } catch (e) { return ctx.reply({ content: `❌ ${e.message}`, flags: EPH }); } }
  if (sub === 'enable' || sub === 'disable') { const on = sub === 'enable'; db.mut(g.id, 'antinuke', c => { c.enabled = on; }); changed(`Antinuke ${on ? 'ENABLED' : 'DISABLED'}`);
    return ctx.reply(card(ctx, { title: `🛡️ Antinuke ${on ? 'enabled' : 'disabled'}`, body: on ? `Mode: **${cfg.dryRun ? 'dry-run (nothing is punished)' : 'live'}**. ${cfg.logChannelId ? '' : '⚠️ No log channel yet — run `/antinuke setup`.'}` : 'Protection is off.' })); }
  if (sub === 'status') { const s = an.stats(), t = cfg.thresholds, ms = v => v == null ? 'n/a' : `${v}ms`;
    return ctx.reply(card(ctx, { title: '🛡️ Antinuke status', body: `**State:** ${cfg.enabled ? '🟢 enabled' : '🔴 disabled'} • **Mode:** ${cfg.dryRun ? '🧪 dry-run' : '⚔️ live'} • **Lockdown:** ${cfg.lockdown.active ? '🔒 active' : 'off'}\n**Log channel:** ${ref(cfg.logChannelId)} • **Alert role:** ${cfg.alertRoleId ? `<@&${cfg.alertRoleId}>` : '*none*'}\n**Kick/ban policy:** ${cfg.allowKickBan ? 'allowed' : 'off'} • **Timeout:** ${cfg.timeoutMinutes}m • **Cooldown:** ${cfg.cooldownSeconds}s`,
      fields: [{ name: 'Thresholds → response', value: core.ACTIONS.map(a => `\`${a}\` ${t[a].count}/${t[a].seconds}s → **${cfg.response[a]}**`).join('\n') },
        { name: 'Trusted', value: `users ${cfg.trustedUsers.length} • roles ${cfg.trustedRoles.length} • bots ${cfg.trustedBots.length}` },
        { name: 'Measured (since restart)', value: `entries ${s.entries} • incidents ${s.incidents} • dropped ${s.dropped}\nevent→detect p50 ${ms(s.detectP50)} p95 ${ms(s.detectP95)} • event→action p50 ${ms(s.actionP50)} p95 ${ms(s.actionP95)}` }] })); }
  if (sub === 'config') { const k = o.getString('key'), raw = String(o.getString('value')).trim(); let msg;
    const bool = /^(1|true|yes|on|enable)$/i.test(raw) ? true : /^(0|false|no|off|disable)$/i.test(raw) ? false : null;
    if (k === 'dryrun') { if (bool == null) return deny('Use on/off.'); if (!bool && !isOwner) return deny('Only the server owner can switch to **live** mode.'); db.mut(g.id, 'antinuke', c => { c.dryRun = bool; }); msg = `dry-run ${bool ? 'ON' : 'OFF (live)'}`; }
    else if (k === 'allowkickban') { if (!isOwner) return deny('Only the server owner can allow kick/ban responses.'); if (bool == null) return deny('Use on/off.'); db.mut(g.id, 'antinuke', c => { c.allowKickBan = bool; if (!bool) for (const a of core.ACTIONS) if (core.SEVERE.has(c.response[a])) c.response[a] = 'alert'; }); msg = `kick/ban policy ${bool ? 'ALLOWED' : 'off'}`; }
    else if (k === 'timeoutminutes') { const n = parseInt(raw, 10); if (!(n >= 1 && n <= 40320)) return deny('Enter 1-40320 minutes.'); db.mut(g.id, 'antinuke', c => { c.timeoutMinutes = n; }); msg = `timeout = ${n}m`; }
    else if (k === 'cooldown') { const n = parseInt(raw, 10); if (!(n >= 5 && n <= 3600)) return deny('Enter 5-3600 seconds.'); db.mut(g.id, 'antinuke', c => { c.cooldownSeconds = n; }); msg = `cooldown = ${n}s`; }
    else if (k === 'alertrole') { const id = /^(none|off)$/i.test(raw) ? null : idOf(raw); if (raw && id === undefined) return deny('Mention a role or paste its ID (or `none`).'); if (id && !g.roles.cache.has(id)) return deny('That role does not exist here.'); db.mut(g.id, 'antinuke', c => { c.alertRoleId = id; }); msg = `alert role = ${id ? `<@&${id}>` : 'none'}`; }
    changed(msg); return ctx.reply(card(ctx, { title: '✅ Updated', body: msg })); }
  if (sub === 'threshold') { const a = o.getString('action'), n = o.getInteger('count'), w = o.getInteger('seconds'); db.mut(g.id, 'antinuke', c => { c.thresholds[a] = { count: n, seconds: w }; }); changed(`threshold ${a} = ${n} in ${w}s`); return ctx.reply(card(ctx, { title: '✅ Threshold set', body: `\`${a}\` triggers at **${n}** within **${w}s**.` })); }
  if (sub === 'response') { const a = o.getString('action'), p = o.getString('policy'); if (core.SEVERE.has(p) && !cfg.allowKickBan) return deny('Kick/ban responses are disabled. The server owner must run `/antinuke config key:allowkickban value:on` first.'); db.mut(g.id, 'antinuke', c => { c.response[a] = p; }); changed(`response ${a} → ${p}`); return ctx.reply(card(ctx, { title: '✅ Response set', body: `\`${a}\` → **${p}**.` })); }
  if (grp === 'trust') {
    if (sub === 'list') return ctx.reply(card(ctx, { title: '🤝 Trust list', body: `**Server owner:** <@${g.ownerId}> (always trusted)`, fields: [{ name: 'Users', value: cfg.trustedUsers.map(i => `<@${i}> \`${i}\``).join('\n') || '*none*' }, { name: 'Roles', value: cfg.trustedRoles.map(i => `<@&${i}>`).join(' ') || '*none*' }, { name: 'Bots', value: cfg.trustedBots.map(i => `<@${i}> \`${i}\``).join('\n') || '*none*' }] }));
    const type = o.getString('type'), id = idOf(o.getString('id')); if (!id) return deny('Mention or paste a valid ID.');
    const list = { user: 'trustedUsers', role: 'trustedRoles', bot: 'trustedBots' }[type];
    if (type === 'role' && !g.roles.cache.has(id)) return deny('That role does not exist here.');
    db.mut(g.id, 'antinuke', c => { c[list] = sub === 'add' ? [...new Set([...c[list], id])] : c[list].filter(x => x !== id); }); changed(`trust ${sub} ${type} \`${id}\``);
    return ctx.reply(card(ctx, { title: `✅ Trust list updated`, body: `${sub === 'add' ? 'Added' : 'Removed'} ${type} \`${id}\`.` })); }
  if (sub === 'lockdown') { const on = o.getString('state') === 'on'; if (!on && !isOwner && cfg.lockdown.by !== ctx.user.id) return deny('Only the owner (or whoever started it) can lift the lockdown.');
    await ctx.defer?.(true); try { const r = await an.lockdown(g, on, ctx.user.id); return ctx.reply(card(ctx, { title: on ? '🔒 Lockdown enabled' : '🔓 Lockdown lifted', body: `${r.done} channel(s) ${on ? 'locked' : 'restored'}${r.failed ? `, ${r.failed} failed` : ''}.` })); } catch (e) { return ctx.reply({ content: `❌ ${e.message}`, flags: EPH }); } }
  if (sub === 'incidents') { const rows = db.raw.prepare('SELECT id,ts,action,actor,mode,result FROM incidents WHERE guild=? ORDER BY ts DESC LIMIT 10').all(g.id);
    return ctx.reply(card(ctx, { title: '📋 Recent incidents', body: rows.length ? rows.map(r => `\`${r.id}\` <t:${Math.floor(r.ts / 1000)}:R> **${r.action}** by ${r.actor === 'unknown' ? '`unknown`' : `<@${r.actor}>`} • ${r.mode} • ${r.result}`).join('\n') : 'No incidents recorded.' })); }
  if (sub === 'recover') { try { const lines = await an.recover(g, o.getString('incident').trim(), ctx.user.id); return ctx.reply(card(ctx, { title: '♻️ Recovery', body: lines.join('\n') })); } catch (e) { return deny(e.message); } }
  if (sub === 'test') { if (!cfg.logChannelId) return deny('Run `/antinuke setup` first so there is a log channel.'); await ctx.defer?.(true); const id = await an.simulate(g, ctx.user.id); return ctx.reply(card(ctx, { title: '🧪 Test sent', body: `Simulated incident \`${id}\` posted to ${ref(cfg.logChannelId)}. No action was taken.` })); }
} };
