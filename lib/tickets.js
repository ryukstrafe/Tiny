const { ActionRowBuilder: Row, ButtonBuilder, ButtonStyle, ModalBuilder, TextInputBuilder, TextInputStyle, EmbedBuilder, ChannelType,
  PermissionFlagsBits: P, ContainerBuilder, SectionBuilder, TextDisplayBuilder, SeparatorBuilder, MessageFlags, AttachmentBuilder } = require('discord.js');
const db = require('./db'); const { EPH, BRAND, BRAND_EMOJI, toEmoji, isStaff } = require('./util');
const getT = ch => db.raw.prepare('SELECT * FROM tickets WHERE channel=?').get(ch);
const tlog = (guild, payload) => guild.channels.cache.get(db.get(guild.id).ticket.logCh)?.send(payload).catch(() => { });

// ---------- Panel (Components V2: text + Open button on the right, like the StrafeSMP screenshot) ----------
function panelPayload(s) {
  const c = new ContainerBuilder().setAccentColor(0xED4245)
    .addTextDisplayComponents(new TextDisplayBuilder().setContent(`# ${BRAND_EMOJI} ${BRAND} Support\nNeed a hand? Pick a category below and a staff member will be with you shortly.`))
    .addSeparatorComponents(new SeparatorBuilder());
  for (const k of s.ticket.cats) {
    c.addSectionComponents(new SectionBuilder()
      .addTextDisplayComponents(new TextDisplayBuilder().setContent(`### ${k.emoji}  ${k.name}\n${k.desc}`))
      .setButtonAccessory(new ButtonBuilder().setCustomId(`tk:open:${k.id}`).setLabel('Open').setEmoji(toEmoji(k.emoji)).setStyle(ButtonStyle[k.style] || ButtonStyle.Secondary)))
      .addSeparatorComponents(new SeparatorBuilder());
  }
  c.addTextDisplayComponents(new TextDisplayBuilder().setContent('-# Spam tickets or false reports may lead to a punishment.'));
  return { components: [c], flags: MessageFlags.IsComponentsV2 };
}
async function sendPanel(ch, gid) {
  const s = db.get(gid), p = panelPayload(s);
  if (s.ticket.panelMsg && s.ticket.panelCh === ch.id) { const old = await ch.messages.fetch(s.ticket.panelMsg).catch(() => null); if (old) { await old.edit(p); return old; } }
  const msg = await ch.send(p);
  db.mut(gid, 'ticket', t => { t.panelCh = ch.id; t.panelMsg = msg.id; });
  return msg;
}

// ---------- Permissions / categories ----------
function overwrites(guild, s, opener) {
  const ow = [{ id: guild.id, deny: [P.ViewChannel] },
    { id: guild.members.me.id, allow: [P.ViewChannel, P.SendMessages, P.ManageChannels, P.ManageMessages, P.ReadMessageHistory, P.EmbedLinks, P.AttachFiles] }];
  for (const r of s.ticket.roles) if (guild.roles.cache.has(r)) ow.push({ id: r, allow: [P.ViewChannel, P.SendMessages, P.ReadMessageHistory, P.AttachFiles, P.ManageMessages] });
  if (opener) ow.push({ id: opener, allow: [P.ViewChannel, P.SendMessages, P.ReadMessageHistory, P.AttachFiles, P.EmbedLinks] });
  return ow;
}
// each ticket type gets its own Discord category, e.g. "DynastySMP • Bug Reports"
async function ensureParent(guild, catId) {
  const s = db.get(guild.id), cat = s.ticket.cats.find(c => c.id === catId);
  let p = cat.parent && guild.channels.cache.get(cat.parent); if (p) return p;
  p = await guild.channels.create({ name: `${BRAND} • ${cat.name}`.slice(0, 100), type: ChannelType.GuildCategory, permissionOverwrites: overwrites(guild, s) });
  db.mut(guild.id, 'ticket', t => { t.cats.find(c => c.id === catId).parent = p.id; });
  return p;
}
const ticketRow = claimed => new Row().addComponents(
  new ButtonBuilder().setCustomId('tk:close').setLabel('Close').setEmoji('🔒').setStyle(ButtonStyle.Danger),
  new ButtonBuilder().setCustomId('tk:closereason').setLabel('Close with Reason').setEmoji('📝').setStyle(ButtonStyle.Secondary),
  new ButtonBuilder().setCustomId('tk:claim').setLabel(claimed ? 'Claimed' : 'Claim').setEmoji('✋').setStyle(ButtonStyle.Success).setDisabled(!!claimed));

// ---------- Open ----------
async function onOpen(i, catId) {
  const s = db.get(i.guild.id), cat = s.ticket.cats.find(c => c.id === catId);
  if (!cat) return i.reply({ content: '❌ This category no longer exists.', flags: EPH });
  if (s.ticket.blacklist.includes(i.user.id)) return i.reply({ content: '🚫 You are blocked from opening tickets.', flags: EPH });
  const open = db.raw.prepare("SELECT COUNT(*) n FROM tickets WHERE guild=? AND opener=? AND status='open'").get(i.guild.id, i.user.id).n;
  if (open >= s.ticket.max) return i.reply({ content: `❌ You already have ${open} open ticket(s) (max ${s.ticket.max}).`, flags: EPH });
  if (!cat.q?.length) return create(i, cat, []);
  const modal = new ModalBuilder().setCustomId(`tk:modal:${cat.id}`).setTitle(cat.name.slice(0, 45));
  cat.q.slice(0, 5).forEach(([label, kind], n) => modal.addComponents(new Row().addComponents(
    new TextInputBuilder().setCustomId('q' + n).setLabel(label.slice(0, 45)).setStyle(kind === 'p' ? TextInputStyle.Paragraph : TextInputStyle.Short).setRequired(true).setMaxLength(1000))));
  return i.showModal(modal);
}
async function create(i, cat, answers) {
  await i.deferReply({ flags: EPH });
  db.mut(i.guild.id, 'ticket', t => { t.counter++; });
  const s = db.get(i.guild.id), num = s.ticket.counter, parent = await ensureParent(i.guild, cat.id);
  const name = `${cat.id}-${i.user.username}-${String(num).padStart(4, '0')}`.toLowerCase().replace(/[^a-z0-9-_]/g, '').slice(0, 95);
  const ch = await i.guild.channels.create({ name, type: ChannelType.GuildText, parent: parent.id, topic: `Ticket #${num} • ${cat.name} • opener ${i.user.id}`, permissionOverwrites: overwrites(i.guild, s, i.user.id) });
  db.raw.prepare('INSERT INTO tickets(guild,channel,opener,category,number,opened_at) VALUES(?,?,?,?,?,?)').run(i.guild.id, ch.id, i.user.id, cat.id, num, Date.now());
  const emb = new EmbedBuilder().setColor(0xED4245).setTitle(`${cat.emoji} ${cat.name}`).setDescription(`Welcome ${i.user}! A staff member will be with you shortly.`).setFooter({ text: `Ticket #${num}` }).setTimestamp();
  if (answers.length) emb.addFields(answers.map(([q, a]) => ({ name: q, value: a.slice(0, 1024) })));
  await ch.send({ content: `${i.user} ${s.ticket.roles.map(r => `<@&${r}>`).join(' ')}`, embeds: [emb], components: [ticketRow(false)] });
  await i.editReply(`✅ Your ticket has been created: ${ch}`);
  tlog(i.guild, { embeds: [new EmbedBuilder().setColor(0x57F287).setTitle('🎫 Ticket opened').setDescription(`${ch} • **${cat.name}**\nOpened by ${i.user} (${i.user.id})`).setTimestamp()] });
}

// ---------- Claim / Close ----------
async function claim(i) {
  const t = getT(i.channelId), s = db.get(i.guild.id); if (!t) return;
  if (!isStaff(i.member, s)) return i.reply({ content: '❌ Only support staff can claim tickets.', flags: EPH });
  if (t.claimed_by) return i.reply({ content: `Already claimed by <@${t.claimed_by}>.`, flags: EPH });
  db.raw.prepare('UPDATE tickets SET claimed_by=? WHERE id=?').run(i.user.id, t.id);
  await i.update({ components: [ticketRow(true)] });
  await i.channel.send({ embeds: [new EmbedBuilder().setColor(0x57F287).setDescription(`✋ Ticket claimed by ${i.user}`)] });
  tlog(i.guild, { embeds: [new EmbedBuilder().setColor(0x5865F2).setTitle('✋ Ticket claimed').setDescription(`${i.channel} claimed by ${i.user}`).setTimestamp()] });
}
function canClose(i) { const t = getT(i.channelId); return t && t.status === 'open' && (isStaff(i.member, db.get(i.guild.id)) || i.user.id === t.opener); }
async function doClose(i, reason) {
  if (!canClose(i)) return i.reply({ content: '❌ Only staff or the ticket owner can close this ticket.', flags: EPH });
  const t = getT(i.channelId);
  if (i.isModalSubmit()) await i.reply({ content: '🔒 Closing…', flags: EPH }); else await i.update({ content: '🔒 Closing…', components: [] });
  await closeTicket(i.guild, i.channel, t, i.user, reason);
}
async function closeTicket(guild, channel, t, closer, reason) {
  db.raw.prepare("UPDATE tickets SET status='closed',closed_at=?,closed_by=? WHERE id=?").run(Date.now(), closer.id, t.id);
  const msgs = []; let before;
  for (let n = 0; n < 5; n++) { const b = await channel.messages.fetch({ limit: 100, before }).catch(() => null); if (!b?.size) break; msgs.push(...b.values()); before = b.last().id; }
  msgs.reverse();
  const text = `Transcript • #${channel.name}\nOpened by ${t.opener} • Closed by ${closer.username} • Reason: ${reason || 'none'}\n\n` +
    msgs.map(m => `[${m.createdAt.toISOString()}] ${m.author.username}: ${m.content}${m.attachments.size ? ' ' + [...m.attachments.values()].map(a => a.url).join(' ') : ''}${!m.content && m.embeds.length ? '[embed]' : ''}`).join('\n');
  const file = () => new AttachmentBuilder(Buffer.from(text), { name: `${channel.name}.txt` });
  const e = new EmbedBuilder().setColor(0xED4245).setTitle('🔒 Ticket closed').setDescription(`**${channel.name}**\nOpened by <@${t.opener}>\nClosed by ${closer}${t.claimed_by ? `\nClaimed by <@${t.claimed_by}>` : ''}\n**Reason:** ${reason || 'No reason given'}`).setTimestamp();
  tlog(guild, { embeds: [e], files: [file()] });
  const u = await guild.client.users.fetch(t.opener).catch(() => null);
  u?.send({ content: `Your ticket in **${guild.name}** was closed. Transcript attached.\nHow was the support? Rate below 👇`, embeds: [e], files: [file()],
    components: [new Row().addComponents([1, 2, 3, 4, 5].map(n => new ButtonBuilder().setCustomId(`tk:rate:${t.id}:${n}`).setLabel(`${n}⭐`).setStyle(ButtonStyle.Secondary)))] }).catch(() => { });
  await channel.send('🗑️ This channel will be deleted in 5 seconds…').catch(() => { });
  setTimeout(() => channel.delete().catch(() => { }), 5000);
}
async function rate(i, id, n) {
  const t = db.raw.prepare('SELECT * FROM tickets WHERE id=?').get(id);
  if (!t || t.opener !== i.user.id) return i.reply({ content: 'This is not your ticket.', flags: EPH });
  if (t.rating) return i.update({ content: 'You already rated this ticket.', components: [] });
  db.raw.prepare('UPDATE tickets SET rating=? WHERE id=?').run(+n, id);
  await i.update({ content: `Thanks for your feedback! ${'⭐'.repeat(n)}`, components: [] });
  const g = i.client.guilds.cache.get(t.guild);
  if (g) tlog(g, { embeds: [new EmbedBuilder().setColor(0xFEE75C).setTitle('⭐ Ticket rated').setDescription(`Ticket #${t.number} rated **${n}/5** by <@${t.opener}>${t.claimed_by ? `\nHandled by <@${t.claimed_by}>` : ''}`).setTimestamp()] });
}

async function handle(i) {
  const [, act, arg] = i.customId.split(':');
  if (act === 'rate') return rate(i, arg, i.customId.split(':')[3]);
  if (!i.guild) return;
  switch (act) {
    case 'open': return onOpen(i, arg);
    case 'modal': { const cat = db.get(i.guild.id).ticket.cats.find(c => c.id === arg); if (!cat) return; return create(i, cat, cat.q.slice(0, 5).map(([l], n) => [l, i.fields.getTextInputValue('q' + n)])); }
    case 'claim': return claim(i);
    case 'close': if (!canClose(i)) return i.reply({ content: '❌ Only staff or the ticket owner can close this ticket.', flags: EPH });
      return i.reply({ content: 'Are you sure you want to close this ticket?', flags: EPH, components: [new Row().addComponents(
        new ButtonBuilder().setCustomId('tk:yes').setLabel('Yes, close').setStyle(ButtonStyle.Danger), new ButtonBuilder().setCustomId('tk:no').setLabel('Cancel').setStyle(ButtonStyle.Secondary))] });
    case 'closereason': return i.showModal(new ModalBuilder().setCustomId('tk:reason').setTitle('Close ticket').addComponents(new Row().addComponents(
      new TextInputBuilder().setCustomId('r').setLabel('Reason').setStyle(TextInputStyle.Paragraph).setRequired(true).setMaxLength(500))));
    case 'reason': return doClose(i, i.fields.getTextInputValue('r'));
    case 'yes': return doClose(i, null);
    case 'no': return i.update({ content: 'Cancelled.', components: [] });
  }
}
function onMessage(m, s) {
  const t = db.raw.prepare("SELECT id,opener,first_response FROM tickets WHERE channel=? AND status='open'").get(m.channelId);
  if (t && !t.first_response && m.author.id !== t.opener && m.member && isStaff(m.member, s)) db.raw.prepare('UPDATE tickets SET first_response=? WHERE id=?').run(Date.now(), t.id);
}
module.exports = { handle, onMessage, sendPanel, ensureParent, getT };
