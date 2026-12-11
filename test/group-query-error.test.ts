import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { groupQueryFailureOf } from '../src/api/integrations/channel/whatsapp/group-query-error';

/** The shape of Baileys' query() rejection: a Boom with WhatsApp's error text as message and its code as data. */
function boom(message: string, data?: unknown, statusCode?: number) {
  return Object.assign(new Error(message), {
    data,
    isBoom: true,
    ...(statusCode === undefined ? {} : { output: { statusCode } }),
  });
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

  it('reads rate-overlimit as throttling', () => {
    assert.equal(groupQueryFailureOf(boom('rate-overlimit', 429)), 'rate-overlimit');
    assert.equal(groupQueryFailureOf(boom('rate-overlimit')), 'rate-overlimit');
    assert.equal(groupQueryFailureOf(boom('something', 429)), 'rate-overlimit');
  });

  it('reads a dead socket as connection-closed', () => {
    assert.equal(groupQueryFailureOf(boom('Connection Closed', undefined, 428)), 'connection-closed');
    assert.equal(groupQueryFailureOf(boom('Connection Closed')), 'connection-closed');
    assert.equal(groupQueryFailureOf(boom('Connection Lost')), 'connection-closed');
    assert.equal(groupQueryFailureOf(boom('Connection was lost', undefined, 408)), 'connection-closed');
    assert.equal(groupQueryFailureOf(boom('Connection Terminated', undefined, 428)), 'connection-closed');
    assert.equal(groupQueryFailureOf(boom('Not Connected')), 'connection-closed');
    assert.equal(groupQueryFailureOf(boom('anything', null, 428)), 'connection-closed');
  });

  it('reads a query timeout as timed-out', () => {
    const timeout = boom('Timed out waiting for response to query 3EB0ABC', { msgId: '3EB0ABC', timeoutMs: 60000 }, 408);
    assert.equal(groupQueryFailureOf(timeout), 'timed-out');
    assert.equal(groupQueryFailureOf(boom('Timed Out', undefined, 408)), 'timed-out');
  });

  it('treats everything else as unknown', () => {
    assert.equal(groupQueryFailureOf(boom('Query Cancelled')), 'unknown');
    assert.equal(groupQueryFailureOf(boom('something', undefined, 408)), 'unknown');
    assert.equal(groupQueryFailureOf(new TypeError("Cannot read properties of undefined (reading 'groupMetadata')")), 'unknown');
    assert.equal(groupQueryFailureOf(boom('403')), 'unknown');
  });

  it('copes with values that are not errors', () => {
    assert.equal(groupQueryFailureOf(undefined), 'unknown');
    assert.equal(groupQueryFailureOf(null), 'unknown');
    assert.equal(groupQueryFailureOf('forbidden'), 'unknown');
    assert.equal(groupQueryFailureOf('rate-overlimit'), 'unknown');
  });
});
