import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { insertUnlessStored, MessageInsertOps } from '../src/api/integrations/channel/whatsapp/message-insert';

type Row = { id: string };

const duplicateKey = Object.assign(new Error('Unique constraint failed'), { code: 'P2002' });

/** Ops that record which of them ran. */
function ops(overrides: Partial<MessageInsertOps<Row>>) {
  const calls: string[] = [];
  const wrap =
    <T>(name: string, fn: () => Promise<T>) =>
    () => {
      calls.push(name);
      return fn();
    };

  const built: MessageInsertOps<Row> = {
    insert: wrap('insert', overrides.insert ?? (async () => ({ id: 'new' }))),
    findStored: wrap('findStored', overrides.findStored ?? (async () => ({ id: 'stored' }))),
    insertSkippingDuplicate: overrides.insertSkippingDuplicate
      ? wrap('insertSkippingDuplicate', overrides.insertSkippingDuplicate)
      : undefined,
  };
  return { ops: built, calls };
}

describe('insertUnlessStored on PostgreSQL (ON CONFLICT DO NOTHING)', () => {
  it('returns the created row without a lookup', async () => {
    const { ops: o, calls } = ops({ insertSkippingDuplicate: async () => [{ id: 'new' }] });

    assert.deepEqual(await insertUnlessStored(o), { message: { id: 'new' }, created: true });
    assert.deepEqual(calls, ['insertSkippingDuplicate']);
  });

  it('returns the stored row, created: false, when the key is already stored', async () => {
    const { ops: o, calls } = ops({ insertSkippingDuplicate: async () => [] });

    assert.deepEqual(await insertUnlessStored(o), { message: { id: 'stored' }, created: false });
    // Never falls back to the plain insert, which is what logs the ERROR.
    assert.deepEqual(calls, ['insertSkippingDuplicate', 'findStored']);
  });

  it('throws when skipped as a duplicate but no stored row is found', async () => {
    const { ops: o } = ops({ insertSkippingDuplicate: async () => [], findStored: async () => undefined });

    await assert.rejects(insertUnlessStored(o), /no stored row holds its key/);
  });

  it('passes other insert errors through', async () => {
    const boom = new Error('connection lost');
    const { ops: o, calls } = ops({
      insertSkippingDuplicate: async () => {
        throw boom;
      },
    });

    await assert.rejects(insertUnlessStored(o), boom);
    assert.deepEqual(calls, ['insertSkippingDuplicate']);
  });
});

describe('insertUnlessStored on MySQL (insert, then catch P2002)', () => {
  it('returns the created row', async () => {
    const { ops: o, calls } = ops({});

    assert.deepEqual(await insertUnlessStored(o), { message: { id: 'new' }, created: true });
    assert.deepEqual(calls, ['insert']);
  });

  it('returns the stored row, created: false, on a duplicate key', async () => {
    const { ops: o, calls } = ops({
      insert: async () => {
        throw duplicateKey;
      },
    });

    assert.deepEqual(await insertUnlessStored(o), { message: { id: 'stored' }, created: false });
    assert.deepEqual(calls, ['insert', 'findStored']);
  });

  it('rethrows the duplicate-key error when no stored row is found', async () => {
    const { ops: o } = ops({
      insert: async () => {
        throw duplicateKey;
      },
      findStored: async () => undefined,
    });

    await assert.rejects(insertUnlessStored(o), duplicateKey);
  });

  it('passes other errors through without a lookup', async () => {
    const boom = Object.assign(new Error('value too long'), { code: 'P2000' });
    const { ops: o, calls } = ops({
      insert: async () => {
        throw boom;
      },
    });

    await assert.rejects(insertUnlessStored(o), boom);
    assert.deepEqual(calls, ['insert']);
  });
});
