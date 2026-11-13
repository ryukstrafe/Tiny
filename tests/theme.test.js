const { test } = require('node:test'); const assert = require('node:assert/strict');
const th = require('../lib/theme'); const { EmbedBuilder } = require('discord.js');
test('say() is a bar-less Components V2 card (no accent_color, no embeds/content)', () => {
  const m = th.say('hello'); assert.equal(m.flags & th.V2, th.V2); assert.equal(m.components[0].type, 17); assert.equal('accent_color' in m.components[0], false);
  assert.equal(m.embeds, undefined); assert.equal(m.content, undefined); assert.deepEqual(m.allowedMentions, { parse: [] });
});
test('bar only appears when the guild turns it on AND sets an accent', () => {
  const off = th.message([th.text('x')], { theme: th.makeTheme({ bar: false, accent: 0xff0000 }) }); assert.equal('accent_color' in off.components[0], false);
  const on = th.message([th.text('x')], { theme: th.makeTheme({ bar: true, accent: 0xff0000 }) }); assert.equal(on.components[0].accent_color, 0xff0000);
});
test('action rows sit under the card, ephemeral flag preserved with V2', () => {
  const m = th.message([th.text('x'), th.row([th.button({ id: 'a', label: 'A' })])], { ephemeral: true });
  assert.equal(m.components.length, 2); assert.equal(m.components[1].type, 1); assert.equal(m.components[0].components.length, 1); assert.equal(m.flags, th.V2 | th.EPH);
});
test('embedToV2 converts embeds, truncates to the 4000 char limit, keeps mentions off', () => {
  const e = new EmbedBuilder().setTitle('T').setDescription('x'.repeat(9000)).setTimestamp();
  const m = th.embedToV2(e); const all = JSON.stringify(m.components); assert.ok(m.components[0].components.every(c => c.type !== 10 || c.content.length <= 4000));
  assert.match(all, /## T/); assert.deepEqual(m.allowedMentions, { parse: [] }); assert.equal('accent_color' in m.components[0], false);
});
test('embedToV2 renders inline fields compactly and a thumbnail as a section', () => {
  const e = new EmbedBuilder().setTitle('T').setThumbnail('https://x/y.png').addFields({ name: 'A', value: '1', inline: true }, { name: 'B', value: '2', inline: true });
  const m = th.embedToV2(e); const inner = m.components[0].components; assert.equal(inner[0].type, 9); assert.ok(JSON.stringify(inner).includes('**A:** 1'));
});
test('emoji: validation + safe fallback', () => {
  assert.equal(th.isValidEmoji('🛡️'), true); assert.equal(th.isValidEmoji('<:aa:123456789012345678>'), true); assert.equal(th.isValidEmoji('<a:b_c:123456789012345678>'), true);
  assert.equal(th.isValidEmoji('abc'), false); assert.equal(th.isValidEmoji('<:x:1>'), false); assert.equal(th.isValidEmoji(''), false);
  const client = { emojis: { cache: new Map([['123456789012345678', {}]]) } };
  assert.equal(th.makeTheme({ emojis: { security: '<:aa:123456789012345678>' } }, client).e('security'), '<:aa:123456789012345678>');
  assert.equal(th.makeTheme({ emojis: { security: '<:aa:999999999999999999>' } }, client).e('security'), th.DEFAULT_EMOJIS.security, 'not visible to the bot -> unicode fallback');
  assert.equal(th.makeTheme({ emojis: { security: 'garbage' } }, client).e('security'), th.DEFAULT_EMOJIS.security);
  assert.equal(th.makeTheme({}, null).e('nonexistent'), '▫️');
  assert.deepEqual(th.toComponentEmoji('<a:x_y:123456789012345678>'), { id: '123456789012345678', name: 'x_y', animated: true });
});
test('select/button builders respect Discord limits', () => {
  const s = th.select('id', 'p'.repeat(300), Array.from({ length: 40 }, (_, i) => ({ label: 'L'.repeat(200), value: 'v' + i, description: 'd'.repeat(200) })));
  assert.equal(s.options.length, 25); assert.ok(s.placeholder.length <= 150); assert.ok(s.options[0].label.length <= 100); assert.ok(s.options[0].description.length <= 100);
});
