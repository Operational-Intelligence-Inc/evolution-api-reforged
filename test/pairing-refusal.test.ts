import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { pairingRefusalOf } from '../src/api/integrations/channel/whatsapp/pairing-refusal';

/** The shape of Baileys' query() rejection: a Boom with WhatsApp's error text as message and its code as data. */
function boom(message: string, data?: unknown) {
  return Object.assign(new Error(message), { data, isBoom: true });
}

describe('pairingRefusalOf', () => {
  it('keeps WhatsApp error text and code', () => {
    assert.deepEqual(pairingRefusalOf(boom('rate-overlimit', 429)), { reason: 'rate-overlimit', code: 429 });
    assert.deepEqual(pairingRefusalOf(boom('bad-request', 400)), { reason: 'bad-request', code: 400 });
  });

  it('omits a missing or malformed code', () => {
    assert.deepEqual(pairingRefusalOf(boom('rate-overlimit')), { reason: 'rate-overlimit' });
    assert.deepEqual(pairingRefusalOf(boom('rate-overlimit', NaN)), { reason: 'rate-overlimit' });
    assert.deepEqual(pairingRefusalOf(boom('rate-overlimit', '429')), { reason: 'rate-overlimit' });
  });

  it('reports free text as unknown, so no error message reaches the API', () => {
    assert.deepEqual(pairingRefusalOf(boom('Timed Out')), { reason: 'unknown' });
    assert.deepEqual(pairingRefusalOf(boom('Connection Closed', 428)), { reason: 'unknown', code: 428 });
    assert.deepEqual(pairingRefusalOf(boom('x'.repeat(41))), { reason: 'unknown' });
  });

  it('copes with values that are not errors', () => {
    assert.deepEqual(pairingRefusalOf(undefined), { reason: 'unknown' });
    assert.deepEqual(pairingRefusalOf('rate-overlimit'), { reason: 'unknown' });
    assert.deepEqual(pairingRefusalOf({ message: 42 }), { reason: 'unknown' });
  });
});
