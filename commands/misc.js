const { SlashCommandBuilder: S, EmbedBuilder, PermissionFlagsBits: P } = require('discord.js');
const db = require('../lib/db'); const { EPH, say, isAdmin, BRAND } = require('../lib/util'); const help = require('../lib/help');
module.exports = [
  { data: new S().setName('prefix').setDescription('View, change or reset the bot prefix (1-5 characters)').addStringOption(o => o.setName('new').setDescription('New prefix, or "reset" for the default')),
    async run(ctx) {
      const n = ctx.opts.getString('new'), cur = db.get(ctx.guild.id).prefix;
      if (!n) return ctx.reply(say(`My prefix here is \`${cur}\`\nChange it: \`${cur}prefix <new>\` or \`/prefix new:<new>\` • Reset: \`${cur}prefix reset\`\nYou can also use me by mention: <@${ctx.client.user.id}> help`));
      if (!isAdmin(ctx.member)) return ctx.reply({ content: '❌ You need Manage Server to change the prefix.', flags: EPH });
      const next = n.toLowerCase() === 'reset' ? db.DEFAULT_PREFIX : n;
      if (next.length < 1 || next.length > 5 || /\s|[`\\@#<>]/.test(next)) return ctx.reply({ content: '❌ Prefix must be 1-5 characters, no spaces, and none of ` \\ @ # < >.', flags: EPH });
      db.set(ctx.guild.id, { prefix: next }); db.audit(ctx.guild.id, ctx.user.id, 'prefix', `${cur} -> ${next}`);
      return ctx.reply(say(`✅ Prefix changed to \`${next}\`${next === db.DEFAULT_PREFIX ? ' (default)' : ''}. Ticket commands follow this prefix too.`));
    } },
  { data: new S().setName('help').setDescription('Interactive help menu (pick a module)'),
    async run(ctx) { return ctx.reply(help.view(ctx, 'home', !!ctx.client.ticketLoaded)); } },
  { data: new S().setName('ping').setDescription('Bot latency'), async run(ctx) { return ctx.reply(say(`🏓 Pong! **${ctx.client.ws.ping}ms**`)); } },
  { data: new S().setName('avatar').setDescription('Show an avatar').addUserOption(o => o.setName('user').setDescription('User')),
    async run(ctx) { const u = ctx.opts.getUser('user') || ctx.user; return ctx.reply({ embeds: [new EmbedBuilder().setColor(0x5865F2).setTitle(u.username).setImage(u.displayAvatarURL({ size: 1024 }))] }); } },
  { data: new S().setName('userinfo').setDescription('User info').addUserOption(o => o.setName('user').setDescription('User')),
    async run(ctx) { const u = ctx.opts.getUser('user') || ctx.user, m = ctx.opts.getMember('user') || (u.id === ctx.user.id ? ctx.member : null);
      return ctx.reply({ embeds: [new EmbedBuilder().setColor(0x5865F2).setTitle(u.username).setThumbnail(u.displayAvatarURL()).addFields({ name: 'ID', value: u.id, inline: true },
        { name: 'Created', value: `<t:${Math.floor(u.createdTimestamp / 1000)}:R>`, inline: true }, ...(m ? [{ name: 'Joined', value: `<t:${Math.floor(m.joinedTimestamp / 1000)}:R>`, inline: true }, { name: 'Roles', value: m.roles.cache.filter(r => r.id !== ctx.guild.id).map(r => r).join(' ').slice(0, 1000) || 'none' }] : []))] }); } },
  { perm: P.ManageMessages, data: new S().setName('poll').setDescription('Create a poll, e.g. a time vote').setDefaultMemberPermissions(P.ManageMessages)
      .addStringOption(o => o.setName('question').setDescription('Question').setRequired(true))
      .addStringOption(o => o.setName('answers').setDescription('Answers separated by | (2-10), e.g. 5:00PM | 6:30PM | 7:00PM').setRequired(true))
      .addIntegerOption(o => o.setName('hours').setDescription('Duration in hours (default 24)').setMinValue(1).setMaxValue(768))
      .addBooleanOption(o => o.setName('multiple').setDescription('Allow multiple answers'))
      .addRoleOption(o => o.setName('ping').setDescription('Role to ping, e.g. @Whitelisted')),
    async run(ctx) {
      const a = ctx.opts.getString('answers').split('|').map(x => x.trim()).filter(Boolean).slice(0, 10);
      if (a.length < 2) return ctx.reply({ content: '❌ Give at least 2 answers separated by `|`.', flags: EPH });
      const ping = ctx.opts.getRole('ping');
      await ctx.channel.send({ content: ping ? `${ping}` : undefined, allowedMentions: { parse: ['roles'] }, poll: { question: { text: ctx.opts.getString('question').slice(0, 300) }, answers: a.map(text => ({ text: text.slice(0, 55) })), duration: ctx.opts.getInteger('hours') || 24, allowMultiselect: !!ctx.opts.getBoolean('multiple') } });
      if (ctx.isSlash) return ctx.reply({ content: '✅ Poll posted.', flags: EPH }); ctx.src.delete().catch(() => { });
    } },
];
