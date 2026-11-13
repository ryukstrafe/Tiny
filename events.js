// Audit-log events -> log channel(s)
const db = require('./lib/db'); const { logSend, audit, logE, AuditLogEvent: A } = require('./lib/util');
const { PermissionFlagsBits: PF } = require('discord.js'); const core = require('./lib/antinuke-core');
const seenDeletes = new Map(); // MESSAGE_DELETE audit entries already attributed (Discord merges repeats into one entry with a growing count)
const by = a => a.by ? `\n**By:** ${a.by}` : '', why = a => a.reason ? `\n**Reason:** ${a.reason}` : '', ts = ms => `<t:${Math.floor(ms / 1000)}:R>`;
module.exports = c => {
  c.on('messageDelete', async m => { if (!m.guild || m.author?.bot) return;
    const authorId = m.author?.id ?? null; let by = { status: 'unknown', actorId: null };
    try { // Discord only writes this audit entry when someone OTHER than the author deletes a message, so "unknown" is honest, never a guess
      if (authorId && m.guild.members.me?.permissions.has(PF.ViewAuditLog)) {
        const r = await m.guild.fetchAuditLogs({ type: A.MessageDelete, limit: 5 });
        const entries = [...r.entries.values()].map(e => ({ id: e.id, executorId: e.executor?.id, targetId: e.target?.id, channelId: e.extra?.channel?.id, count: e.extra?.count, createdTimestamp: e.createdTimestamp }));
        by = core.attributeMessageDelete(entries, { channelId: m.channelId, authorId }, Date.now(), seenDeletes);
      }
    } catch { /* missing permission / API error: stay "unknown" */ }
    const deletedBy = by.status === 'attributed' ? `<@${by.actorId}> (\`${by.actorId}\`)` : by.status === 'ambiguous' ? '`Unknown / not reliably attributable` (several possible actors)' : '`Unknown / not reliably attributable`';
    const content = m.content ? m.content.slice(0, 1500) : '*Content unavailable (message was not cached, or Message Content intent is off)*';
    const att = m.attachments?.size ? m.attachments.map(a => `[${a.name || 'file'}](${a.url})`).join('\n').slice(0, 900) : '*none / unavailable*';
    const lines = [`**Author:** ${m.author ? `${m.author} (\`${m.author.id}\`)` : '`Unknown (not cached)`'}`, `**Channel:** ${m.channel ?? `<#${m.channelId}>`}`, `**Message:** ${content}`, `**Attachments:** ${att}`, `**Deleted by:** ${deletedBy}`, `**Time:** <t:${Math.floor(Date.now() / 1000)}:F>`];
    if (m.id && m.channelId) lines.push(`**Jump link:** [Open channel position](https://discord.com/channels/${m.guild.id}/${m.channelId}/${m.id})`);
    logSend(m.guild, 'message', logE(0xED4245, '🗑️ Message Deleted').setDescription(lines.join('\n'))); });
  c.on('messageUpdate', (o, n) => { if (!n.guild || n.author?.bot || o.content === n.content || o.partial) return;
    logSend(n.guild, 'message', logE(0xFEE75C, '✏️ Message edited').setDescription(`**Author:** ${n.author} • [Jump](${n.url})\n**Channel:** ${n.channel}\n\n**Before:** ${o.content?.slice(0, 800) || '—'}\n**After:** ${n.content?.slice(0, 800) || '—'}`)); });
  c.on('messageDeleteBulk', (ms, ch) => logSend(ch.guild, 'message', logE(0xED4245, '🧹 Bulk delete').setDescription(`**${ms.size}** messages deleted in ${ch}`)));
  c.on('guildMemberAdd', m => logSend(m.guild, 'member', logE(0x57F287, '📥 Member joined').setDescription(`${m} (${m.id})\n**Account created:** ${ts(m.user.createdTimestamp)}`).setThumbnail(m.user.displayAvatarURL())));
  c.on('guildMemberRemove', async m => { const a = await audit(m.guild, A.MemberKick, m.id);
    if (a.by) logSend(m.guild, 'mod', logE(0xE67E22, '👢 Member kicked').setDescription(`${m.user} (${m.id})${by(a)}${why(a)}`));
    else logSend(m.guild, 'member', logE(0xED4245, '📤 Member left').setDescription(`${m.user} (${m.id})`)); });
  c.on('guildMemberUpdate', async (o, n) => { if (o.partial) return;
    const add = n.roles.cache.filter(r => !o.roles.cache.has(r.id)), rem = o.roles.cache.filter(r => !n.roles.cache.has(r.id));
    if (add.size || rem.size) logSend(n.guild, 'member', logE(0x5865F2, '🎭 Roles updated').setDescription(`${n} (${n.id})\n${add.size ? '**Added:** ' + add.map(r => r).join(' ') + '\n' : ''}${rem.size ? '**Removed:** ' + rem.map(r => r).join(' ') : ''}`));
    if (o.nickname !== n.nickname) logSend(n.guild, 'member', logE(0x5865F2, '📝 Nickname changed').setDescription(`${n}\n**Before:** ${o.nickname || '—'}\n**After:** ${n.nickname || '—'}`));
    if (o.communicationDisabledUntilTimestamp !== n.communicationDisabledUntilTimestamp) { const on = n.communicationDisabledUntilTimestamp > Date.now(), a = await audit(n.guild, A.MemberUpdate, n.id);
      logSend(n.guild, 'mod', logE(on ? 0xE67E22 : 0x57F287, on ? '🔇 Member timed out' : '🔊 Timeout removed').setDescription(`${n} (${n.id})${on ? `\n**Until:** ${ts(n.communicationDisabledUntilTimestamp)}` : ''}${by(a)}${why(a)}`)); } });
  c.on('guildBanAdd', async b => { const a = await audit(b.guild, A.MemberBanAdd, b.user.id); logSend(b.guild, 'mod', logE(0xED4245, '🔨 Member banned').setDescription(`${b.user} (${b.user.id})${by(a)}${why(a)}`)); });
  c.on('guildBanRemove', async b => { const a = await audit(b.guild, A.MemberBanRemove, b.user.id); logSend(b.guild, 'mod', logE(0x57F287, '✅ Member unbanned').setDescription(`${b.user} (${b.user.id})${by(a)}${why(a)}`)); });
  c.on('channelCreate', async ch => { if (!ch.guild) return; const a = await audit(ch.guild, A.ChannelCreate, ch.id); logSend(ch.guild, 'channel', logE(0x57F287, '📁 Channel created').setDescription(`${ch} (${ch.name})${by(a)}`)); });
  c.on('channelDelete', async ch => { if (!ch.guild) return;
    db.raw.prepare("UPDATE tickets SET status='closed',closed_at=? WHERE channel=? AND status='open'").run(Date.now(), ch.id);
    const a = await audit(ch.guild, A.ChannelDelete, ch.id); logSend(ch.guild, 'channel', logE(0xED4245, '🗑️ Channel deleted').setDescription(`**#${ch.name}**${by(a)}`)); });
  c.on('channelUpdate', (o, n) => { if (!n.guild) return; const sig = x => x.permissionOverwrites?.cache.map(p => p.id + p.allow.bitfield + p.deny.bitfield).sort().join();
    if (o.name !== n.name) logSend(n.guild, 'channel', logE(0x5865F2, '✏️ Channel renamed').setDescription(`${n}\n**Before:** ${o.name}\n**After:** ${n.name}`));
    if (sig(o) !== sig(n)) logSend(n.guild, 'channel', logE(0x5865F2, '🔐 Channel permissions changed').setDescription(`${n}`)); });
  c.on('roleCreate', async r => { const a = await audit(r.guild, A.RoleCreate, r.id); logSend(r.guild, 'role', logE(0x57F287, '🎭 Role created').setDescription(`${r}${by(a)}`)); });
  c.on('roleDelete', async r => { const a = await audit(r.guild, A.RoleDelete, r.id); logSend(r.guild, 'role', logE(0xED4245, '🎭 Role deleted').setDescription(`**${r.name}**${by(a)}`)); });
  c.on('roleUpdate', (o, n) => { const d = []; if (o.name !== n.name) d.push(`**Name:** ${o.name} → ${n.name}`); if (o.permissions.bitfield !== n.permissions.bitfield) d.push('**Permissions changed**'); if (o.color !== n.color) d.push('**Color changed**');
    if (d.length) logSend(n.guild, 'role', logE(0x5865F2, '🎭 Role updated').setDescription(`${n}\n${d.join('\n')}`)); });
  c.on('emojiCreate', e => logSend(e.guild, 'server', logE(0x57F287, '😀 Emoji added').setDescription(`${e} \`${e.name}\``)));
  c.on('emojiDelete', e => logSend(e.guild, 'server', logE(0xED4245, '😀 Emoji deleted').setDescription(`\`${e.name}\``)));
  c.on('guildUpdate', (o, n) => { const d = []; if (o.name !== n.name) d.push(`**Name:** ${o.name} → ${n.name}`); if (o.icon !== n.icon) d.push('**Icon changed**');
    if (d.length) logSend(n, 'server', logE(0x5865F2, '⚙️ Server updated').setDescription(d.join('\n'))); });
  c.on('inviteCreate', i => i.guild && logSend(i.guild, 'server', logE(0x57F287, '🔗 Invite created').setDescription(`\`${i.code}\` by ${i.inviter ?? 'unknown'} → ${i.channel}`)));
  c.on('inviteDelete', i => i.guild && logSend(i.guild, 'server', logE(0xED4245, '🔗 Invite deleted').setDescription(`\`${i.code}\``)));
  c.on('voiceStateUpdate', (o, n) => { if (o.channelId === n.channelId || !n.member) return;
    const t = !o.channelId ? `joined ${n.channel}` : !n.channelId ? `left ${o.channel}` : `moved ${o.channel} → ${n.channel}`;
    logSend(n.guild, 'voice', logE(0x5865F2, '🔊 Voice').setDescription(`${n.member} ${t}`)); });
  // ── additional events ──
  c.on('webhooksUpdate', async ch => { if (!ch.guild) return; const a = await audit(ch.guild, A.WebhookCreate, null).catch(() => ({})); logSend(ch.guild, 'server', logE(0x5865F2, '🪝 Webhooks changed').setDescription(`${ch}${by(a)}`)); });
  c.on('stickerCreate', st => st.guild && logSend(st.guild, 'server', logE(0x57F287, '🏷️ Sticker added').setDescription(`\`${st.name}\``)));
  c.on('stickerDelete', st => st.guild && logSend(st.guild, 'server', logE(0xED4245, '🏷️ Sticker deleted').setDescription(`\`${st.name}\``)));
  c.on('emojiUpdate', (o, n) => o.name !== n.name && logSend(n.guild, 'server', logE(0x5865F2, '😀 Emoji renamed').setDescription(`${n}\n**Before:** \`${o.name}\`\n**After:** \`${n.name}\``)));
};
