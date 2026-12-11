import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import type { SignalDataSet, SignalKeyStore } from 'baileys';

import { withoutMessageSecrets } from '../src/utils/without-message-secrets';

function recordingStore() {
  const calls: { get: [string, string[]][]; set: SignalDataSet[]; clear: number } = { get: [], set: [], clear: 0 };
  const store: SignalKeyStore = {
    get: async (type, ids) => {
      calls.get.push([type, ids]);
      return Object.fromEntries(ids.map((id) => [id, `${type}:${id}`])) as any;
    },
    set: async (data) => {
      calls.set.push(data);
    },
    clear: async () => {
      calls.clear++;
    },
  };
  return { store, calls };
}

const secret = { secret: Buffer.alloc(32, 1), timestampS: 1 };

describe('withoutMessageSecrets', () => {
  it('answers message-secret reads with nothing, without reading the store', async () => {
    const { store, calls } = recordingStore();
    const keys = withoutMessageSecrets(store);

    assert.deepEqual(await keys.get('message-secret', ['a', 'b']), {});
    assert.deepEqual(calls.get, []);
  });

  it('passes other reads through', async () => {
    const { store, calls } = recordingStore();
    const keys = withoutMessageSecrets(store);

    assert.deepEqual(await keys.get('session', ['a']), { a: 'session:a' });
    assert.deepEqual(calls.get, [['session', ['a']]]);
  });

  it('drops a write that only holds message secrets', async () => {
    const { store, calls } = recordingStore();
    const keys = withoutMessageSecrets(store);

    await keys.set({ 'message-secret': { x: secret, y: null } });
    assert.deepEqual(calls.set, []);
  });

  it('forwards the rest of a mixed write unchanged', async () => {
    const { store, calls } = recordingStore();
    const keys = withoutMessageSecrets(store);
    const session = new Uint8Array([1, 2, 3]);

    await keys.set({ 'message-secret': { x: secret }, session: { a: session }, 'pre-key': { 1: null } });
    assert.deepEqual(calls.set, [{ session: { a: session }, 'pre-key': { 1: null } }]);
  });

  it('forwards writes without message secrets as they are', async () => {
    const { store, calls } = recordingStore();
    const keys = withoutMessageSecrets(store);
    const data: SignalDataSet = { 'lid-mapping': { a: 'b' } };

    await keys.set(data);
    assert.equal(calls.set[0], data);
  });

  it('keeps the other members of the store', async () => {
    const { store, calls } = recordingStore();
    const keys = withoutMessageSecrets(store);

    await keys.clear?.();
    assert.equal(calls.clear, 1);
  });
});
