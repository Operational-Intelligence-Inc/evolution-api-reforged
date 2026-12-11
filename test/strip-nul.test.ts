import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { stripNul } from '../src/utils/strip-nul';

describe('stripNul', () => {
  it('removes NUL from strings at any depth, including object keys', () => {
    const input = {
      conversation: 'hi\u0000 there',
      contextInfo: { quotedMessage: { conversation: '\u0000quoted' }, mentionedJid: ['a\u0000@s.whatsapp.net'] },
      ['bad\u0000key']: 1,
    };
    assert.deepEqual(stripNul(input), {
      conversation: 'hi there',
      contextInfo: { quotedMessage: { conversation: 'quoted' }, mentionedJid: ['a@s.whatsapp.net'] },
      badkey: 1,
    });
    assert.equal(input.conversation, 'hi\u0000 there', 'the input is not modified');
  });

  it('returns the same value when there is no NUL anywhere', () => {
    const input = { conversation: 'hello', list: [1, 'two', { three: true }], nothing: null };
    assert.equal(stripNul(input), input);
  });

  it('leaves byte arrays and other non-plain objects alone', () => {
    const bytes = new Uint8Array([0, 1, 2]);
    const result = stripNul({ mediaKey: bytes, caption: 'a\u0000b' });
    assert.equal(result.mediaKey, bytes);
    assert.equal(result.caption, 'ab');
  });

  it('passes through primitives, null and undefined', () => {
    assert.equal(stripNul(undefined), undefined);
    assert.equal(stripNul(null), null);
    assert.equal(stripNul(42), 42);
    assert.equal(stripNul('\u0000'), '');
  });
});
