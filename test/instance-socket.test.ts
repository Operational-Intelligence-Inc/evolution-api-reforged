import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { lacksSocket } from '../src/api/guards/instance-socket';

describe('lacksSocket', () => {
  it('refuses a Baileys instance with no socket (loaded as close at boot)', () => {
    assert.equal(lacksSocket({ integration: 'WHATSAPP-BAILEYS', client: undefined }), true);
    assert.equal(lacksSocket({ integration: 'WHATSAPP-BAILEYS' }), true);
  });

  it('lets a Baileys instance with a socket through, whatever its state', () => {
    assert.equal(lacksSocket({ integration: 'WHATSAPP-BAILEYS', client: {} }), false);
  });

  it('never refuses other integrations, which have no Baileys socket', () => {
    assert.equal(lacksSocket({ integration: 'WHATSAPP-BUSINESS' }), false);
    assert.equal(lacksSocket({ integration: 'EVOLUTION' }), false);
  });

  it('refuses an instance that is not loaded in the monitor', () => {
    assert.equal(lacksSocket(undefined), true);
    assert.equal(lacksSocket(null), true);
  });
});
