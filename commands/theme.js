'use strict';
const { SlashCommandBuilder: S, PermissionFlagsBits: P } = require('discord.js');
const db = require('../lib/db'); const theme = require('../lib/theme'); const { EPH, guildTheme, parseColor, COLOR_HELP } = require('../lib/util');
const KEYS = theme.EMOJI_KEYS;
const data = new S().setName('theme').setDescription('Customize branding and emojis used by my menus and logs').setDefaultMemberPermissions(P.ManageGuild)
  .addSubcommand(s => s.setName('view').setDescription('Show the current theme'))
  .addSubcommand(s => s.setName('brand').setDescription('Set the brand name shown in menus').addStringOption(o => o.setName('name').setDescription('Brand name (max 40) or "reset"').setRequired(true).setMaxLength(40)))
  .addSubcommand(s => s.setName('bar').setDescription('Show a coloured side bar on cards (default: off = clean, bar-less)').addStringOption(o => o.setName('state').setDescription('on or off').setRequired(true).addChoices({ name: 'on', value: 'on' }, { name: 'off', value: 'off' })))
  .addSubcommand(s => s.setName('accent').setDescription('Accent colour used when the bar is on').addStringOption(o => o.setName('color').setDescription('Color name (red, blue...), hex like #ff0000, or none').setRequired(true)))
  .addSubcommand(s => s.setName('emoji').setDescription('Set an emoji for a UI slot (unicode or <:name:id> from a server I am in)')
    .addStringOption(o => o.setName('slot').setDescription('Slot').setRequired(true).addChoices(...KEYS.slice(0, 25).map(k => ({ name: k, value: k })))).addStringOption(o => o.setName('emoji').setDescription('Emoji, or "reset"').setRequired(true)));
module.exports = { data, perm: P.ManageGuild, async run(ctx) {
  const g = ctx.guild, o = ctx.opts, sub = o.getSubcommand(), t = db.get(g.id).theme; const out = (title, body) => ctx.reply(theme.card({ title, body, theme: guildTheme(g), ephemeral: ctx.isSlash }));
  const save = (fn, what) => { db.mut(g.id, 'theme', fn); db.audit(g.id, ctx.user.id, 'theme', what); };
  if (sub === 'view') { const th = guildTheme(g); return out('🎨 Theme', `**Brand:** ${th.brand}\n**Side bar:** ${t.bar ? `on (${t.accent != null ? '#' + t.accent.toString(16).padStart(6, '0') : 'no accent set'})` : 'off (clean)'}\n**Emoji overrides:** ${Object.keys(t.emojis).length ? Object.entries(t.emojis).map(([k, v]) => `${k} ${v}`).join(' • ') : 'none'}\n**Slots:** ${KEYS.map(k => `${th.e(k)} ${k}`).join(' • ')}`); }
  if (sub === 'brand') { const n = o.getString('name').trim(); const v = /^reset$/i.test(n) ? null : n; save(c => { c.brand = v; }, `brand = ${v}`); return out('✅ Brand updated', v ? `Brand is now **${v}**.` : 'Brand reset.'); }
  if (sub === 'bar') { const on = o.getString('state') === 'on'; save(c => { c.bar = on; }, `bar ${on}`); return out('✅ Updated', `Side bar is now **${on ? 'on' : 'off'}**.`); }
  if (sub === 'accent') { const r = parseColor(o.getString('color')); if (!r.ok) return ctx.reply({ content: `❌ Use: ${COLOR_HELP}`, flags: EPH }); save(c => { c.accent = r.color; }, `accent ${r.color}`); return out('✅ Accent set', r.color == null ? 'Accent cleared.' : `Accent saved. It only shows when the bar is **on** (\`/theme bar on\`).`); }
  if (sub === 'emoji') { const slot = o.getString('slot'), v = o.getString('emoji').trim();
    if (/^reset$/i.test(v)) { save(c => { delete c.emojis[slot]; }, `emoji ${slot} reset`); return out('✅ Emoji reset', `${slot} → ${theme.DEFAULT_EMOJIS[slot]}`); }
    if (!theme.isValidEmoji(v)) return ctx.reply({ content: '❌ Use a unicode emoji or a custom one like `<:name:123456789012345678>` / `<a:name:123…>`.', flags: EPH });
    save(c => { c.emojis[slot] = v; }, `emoji ${slot} = ${v}`);
    const m = theme.CUSTOM_RE.exec(v), usable = !m || ctx.client.emojis.cache.has(m[3]);
    return out('✅ Emoji set', `${slot} → ${v}${usable ? '' : '\n⚠️ I cannot see that custom emoji (I must share a server with it) — the default will be shown until I can.'}`); }
} };
