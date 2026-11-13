'use strict';
// Central UI/theme system. Builds "bar-less" Components V2 messages (no coloured side bar) as plain API JSON,
// so it needs no discord.js builders and is unit-testable. Per-guild branding + emoji overrides with safe fallbacks.
const V2 = 1 << 15; // MessageFlags.IsComponentsV2
const EPH = 1 << 6;
const clip = (s, n) => { s = String(s ?? ''); return s.length > n ? s.slice(0, n - 1) + '…' : s; };

const DEFAULT_EMOJIS = {
  home: '🏠', security: '🛡️', antinuke: '🛡️', automod: '🤖', moderation: '🔨', verification: '✅', utility: '✨', automations: '⚙️',
  autoresponders: '💬', vanity: '🏷️', greetings: '👋', tickets: '🎫', logging: '🧾', roles: '🎭', voice: '🔊', embeds: '🧩',
  success: '✅', error: '❌', warn: '⚠️', info: 'ℹ️', lock: '🔒', unlock: '🔓', leaderboard: '🏆', settings: '⚙️', alert: '🚨',
};
const EMOJI_KEYS = Object.keys(DEFAULT_EMOJIS);
const CUSTOM_RE = /^<(a?):([A-Za-z0-9_]{2,32}):(\d{15,25})>$/;
// valid = server custom emoji markup, or a unicode emoji (must contain no plain ascii letters/digits)
const isValidEmoji = s => typeof s === 'string' && s.length > 0 && s.length <= 64 && (CUSTOM_RE.test(s) || (!/[A-Za-z0-9<>:\s]/.test(s)));
const toComponentEmoji = s => { const m = CUSTOM_RE.exec(s || ''); return m ? { id: m[3], name: m[2], animated: !!m[1] } : { name: s }; };

// theme config stored per guild: { brand, bar, accent, emojis:{key:markup} }
const DEFAULT_THEME = () => ({ brand: null, bar: false, accent: null, emojis: {} });

function makeTheme(cfg = {}, client = null, fallbackBrand = 'Bot') {
  const c = { ...DEFAULT_THEME(), ...cfg, emojis: { ...(cfg.emojis || {}) } };
  const usable = s => { const m = CUSTOM_RE.exec(s); if (!m) return true; return !client || !client.emojis?.cache || client.emojis.cache.has(m[3]); };
  return {
    brand: c.brand || fallbackBrand, bar: !!c.bar, accent: c.accent,
    // emoji for a key; falls back to the unicode default if the override is invalid, deleted or not visible to the bot
    e(key) { const o = c.emojis[key]; return o && isValidEmoji(o) && usable(o) ? o : (DEFAULT_EMOJIS[key] ?? '▫️'); },
  };
}

const text = c => ({ type: 10, content: clip(c, 4000) });
const sep = (divider = true, spacing = 1) => ({ type: 14, divider, spacing });
const thumb = url => ({ type: 11, media: { url } });
const container = (components, accent = null) => ({ type: 17, ...(accent != null ? { accent_color: accent } : {}), components });
const section = (lines, accessoryUrl) => accessoryUrl
  ? { type: 9, components: [].concat(lines).map(text), accessory: thumb(accessoryUrl) }
  : text([].concat(lines).join('\n'));
const row = components => ({ type: 1, components });
const select = (customId, placeholder, options) => ({ type: 3, custom_id: customId, placeholder: clip(placeholder, 150),
  options: options.map(o => ({ label: clip(o.label, 100), value: String(o.value).slice(0, 100), ...(o.description ? { description: clip(o.description, 100) } : {}), ...(o.emoji ? { emoji: toComponentEmoji(o.emoji) } : {}), ...(o.default ? { default: true } : {}) })).slice(0, 25) });
const button = ({ id, label, style = 2, emoji, url, disabled }) => ({ type: 2, style: url ? 5 : style, ...(url ? { url } : { custom_id: id }), ...(label ? { label: clip(label, 80) } : {}), ...(emoji ? { emoji: toComponentEmoji(emoji) } : {}), ...(disabled ? { disabled: true } : {}) });

// a message payload. flags merged in, never carries content/embeds (illegal with Components V2)
function message(parts, { theme = null, ephemeral = false, mentions = null } = {}) {
  const accent = theme && theme.bar && theme.accent != null ? theme.accent : null;
  const top = []; const inner = [];
  for (const p of parts) (p && p.type === 1 ? top : inner).push(p); // action rows go under the card
  return { components: [container(inner, accent), ...top], flags: V2 | (ephemeral ? EPH : 0), allowedMentions: mentions || { parse: [] } };
}

// legacy helper kept for every existing `ctx.reply(say('text'))` call: now a bar-less card
const say = (t, _color) => message([text(t)]);

// card: title + body (+ fields) + footer; the main building block for new UI
function card({ title, body, fields, thumbnail, footer, timestamp, theme, ephemeral, components = [] }) {
  const parts = [];
  const head = [title ? `## ${title}` : null, body].filter(Boolean).join('\n');
  if (head) parts.push(thumbnail ? section(head.split('\n').length ? [head] : [head], thumbnail) : text(head));
  if (fields && fields.length) { if (parts.length) parts.push(sep(false, 1)); parts.push(text(fields.map(f => `**${f.name}**\n${f.value}`).join('\n\n'))); }
  const foot = [timestamp ? `<t:${Math.floor((timestamp === true ? Date.now() : timestamp) / 1000)}:f>` : null, footer].filter(Boolean).join(' • ');
  if (foot) { parts.push(sep(true, 1)); parts.push(text(`-# ${foot}`)); }
  return message([...parts, ...components], { theme, ephemeral });
}

// Convert any discord.js EmbedBuilder / embed JSON into a bar-less V2 card, so every existing log/automod embed upgrades automatically.
function embedToV2(embed, theme = null) {
  const d = embed && embed.data ? embed.data : (embed || {});
  const fields = (d.fields || []).map(f => ({ name: f.name, value: f.value }));
  // inline fields are rendered compactly (name: value) to stay readable on mobile
  const compact = (d.fields || []).length && (d.fields || []).every(f => f.inline) && (d.fields || []).length <= 6;
  const fieldText = compact ? (d.fields || []).map(f => `**${f.name}:** ${f.value}`).join('\n') : null;
  const footerBits = [];
  if (d.timestamp) footerBits.push(`<t:${Math.floor(new Date(d.timestamp).getTime() / 1000)}:f>`);
  if (d.footer && d.footer.text) footerBits.push(d.footer.text);
  const head = [d.author && d.author.name ? `-# ${d.author.name}` : null, d.title ? `## ${d.title}` : null, d.description].filter(Boolean).join('\n');
  const parts = [];
  const thumbUrl = d.thumbnail && d.thumbnail.url;
  if (head) parts.push(thumbUrl ? section([clip(head, 3000)], thumbUrl) : text(head));
  if (compact) { parts.push(sep(false, 1)); parts.push(text(fieldText)); }
  else if (fields.length) { parts.push(sep(false, 1)); parts.push(text(fields.map(f => `**${f.name}**\n${f.value}`).join('\n'))); }
  if (footerBits.length) { parts.push(sep(true, 1)); parts.push(text(`-# ${footerBits.join(' • ')}`)); }
  if (!parts.length) parts.push(text('\u200b'));
  return message(parts, { theme });
}

module.exports = { V2, EPH, clip, DEFAULT_EMOJIS, EMOJI_KEYS, CUSTOM_RE, isValidEmoji, toComponentEmoji, DEFAULT_THEME, makeTheme,
  text, sep, thumb, container, section, row, select, button, message, say, card, embedToV2 };
