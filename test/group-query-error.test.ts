import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { groupQueryFailureOf } from '../src/api/integrations/channel/whatsapp/group-query-error';

/** The shape of Baileys' query() rejection: a Boom with WhatsApp's error text as message and its code as data. */
function boom(message: string, data?: unknown) {
  return Object.assign(new Error(message), { data, isBoom: true });
}

describe('groupQueryFailureOf', () => {
  it('reads forbidden as "not a participant"', () => {
    assert.equal(groupQueryFailureOf(boom('forbidden', 403)), 'forbidden');
    assert.equal(groupQueryFailureOf(boom('forbidden')), 'forbidden');
    assert.equal(groupQueryFailureOf(boom('something', 403)), 'forbidden');
  });

  it('reads item-not-found as an unknown group', () => {
    assert.equal(groupQueryFailureOf(boom('item-not-found', 404)), 'not-found');
    assert.equal(groupQueryFailureOf(boom('item-not-found')), 'not-found');
  });

  it('treats everything else as a real failure', () => {
    assert.equal(groupQueryFailureOf(boom('Timed Out', 408)), 'other');
    assert.equal(groupQueryFailureOf(boom('Connection Closed')), 'other');
    assert.equal(groupQueryFailureOf(new TypeError("Cannot read properties of undefined (reading 'groupMetadata')")), 'other');
    assert.equal(groupQueryFailureOf(boom('403')), 'other');
  });

  it('copes with values that are not errors', () => {
    assert.equal(groupQueryFailureOf(undefined), 'other');
    assert.equal(groupQueryFailureOf(null), 'other');
    assert.equal(groupQueryFailureOf('forbidden'), 'other');
  });
});
