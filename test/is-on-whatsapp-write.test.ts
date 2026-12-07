import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  dedupeOnWhatsappItems,
  isUniqueConstraintError,
  OnWhatsappCacheRow,
  OnWhatsappCacheWriter,
  writeOnWhatsappBatch,
} from '../src/utils/onWhatsappCacheWrite';

const NOW = new Date(Date.UTC(2026, 11, 6, 20, 0, 0));
const PN = '14155550123@s.whatsapp.net';
const LID = '123456789012345@lid';

/** Lets every pending writer run up to its next await, so parallel writers interleave as they do against a database. */
const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

/**
 * An in-memory "IsOnWhatsapp" table with the unique index on remoteJid. Every call yields first, so a find and the
 * create that follows it aren't atomic, as in production.
 */
function fakeTable(rows: OnWhatsappCacheRow[] = []) {
  const table = new Map(rows.map((row) => [row.id, { ...row }]));
  const calls = { create: 0, update: 0, conflicts: 0 };
  let nextId = rows.length + 1;

  const writer: OnWhatsappCacheWriter = {
    async findRecordToMerge(remoteJid, jids) {
      await tick();
      const wanted = new Set(jids);
      const matches = [...table.values()].filter(
        (row) => wanted.has(row.remoteJid) || row.jidOptions.split(',').some((jid) => wanted.has(jid)),
      );
      return (
        matches.find((row) => row.remoteJid === remoteJid) ??
        matches.find((row) => wanted.has(row.remoteJid)) ??
        matches[0] ??
        null
      );
    },
    async create(data) {
      await tick();
      calls.create++;
      if ([...table.values()].some((row) => row.remoteJid === data.remoteJid)) {
        calls.conflicts++;
        throw Object.assign(new Error('Unique constraint failed on the fields: (`remoteJid`)'), { code: 'P2002' });
      }
      const id = `row${nextId++}`;
      table.set(id, { id, ...data, updatedAt: NOW });
    },
    async update(id, data) {
      await tick();
      calls.update++;
      table.set(id, { ...table.get(id)!, ...data, updatedAt: NOW });
    },
  };

  return { writer, table, calls };
}

function recordingLogger() {
  const errors: unknown[] = [];
  const warnings: unknown[] = [];
  return {
    errors,
    warnings,
    verbose: () => {},
    warn: (value: unknown) => warnings.push(value),
    error: (value: unknown) => errors.push(value),
  };
}

const write = (
  t: ReturnType<typeof fakeTable>,
  data: Parameters<typeof writeOnWhatsappBatch>[0],
  logger = recordingLogger(),
) => writeOnWhatsappBatch(data, t.writer, { now: NOW, days: 7 }, logger);

describe('isUniqueConstraintError', () => {
  it("recognises Prisma's P2002 only", () => {
    assert.equal(isUniqueConstraintError({ code: 'P2002' }), true);
    assert.equal(isUniqueConstraintError({ code: 'P2025' }), false);
    assert.equal(isUniqueConstraintError(new Error('boom')), false);
    assert.equal(isUniqueConstraintError(null), false);
  });
});

describe('dedupeOnWhatsappItems', () => {
  it('keeps one entry per JID, merging the LID alternates and flag', () => {
    const logger = recordingLogger();
    const entries = dedupeOnWhatsappItems(
      [
        { remoteJid: PN },
        { remoteJid: `+${PN}`, remoteJidAlt: LID },
        { remoteJid: PN, remoteJidAlt: LID, lid: 'lid' },
        { remoteJid: LID },
        { remoteJid: '' },
      ],
      logger,
    );

    assert.deepEqual(entries, [
      { remoteJid: PN, lidAltJids: [LID], lid: 'lid' },
      { remoteJid: LID, lidAltJids: [], lid: 'lid' },
    ]);
    assert.equal(logger.warnings.length, 1);
  });

  it('ignores an alternate that is not a LID', () => {
    assert.deepEqual(
      dedupeOnWhatsappItems([{ remoteJid: PN, remoteJidAlt: '14155550999@s.whatsapp.net' }], recordingLogger()),
      [{ remoteJid: PN, lidAltJids: [], lid: null }],
    );
  });
});

describe('writeOnWhatsappBatch', () => {
  it('makes one create, and logs no error, for a JID named twice in one batch (#108)', async () => {
    const t = fakeTable();
    const logger = recordingLogger();

    await write(t, [{ remoteJid: PN }, { remoteJid: PN, remoteJidAlt: LID }], logger);

    assert.deepEqual(logger.errors, []);
    assert.deepEqual(t.calls, { create: 1, update: 0, conflicts: 0 });
    assert.equal(t.table.size, 1);
    // The duplicate's LID alternate isn't lost.
    assert.equal([...t.table.values()][0].jidOptions, `${LID},${PN}`);
  });

  it('merges into the row another call created meanwhile instead of logging an error (#108)', async () => {
    const t = fakeTable();
    const logger = recordingLogger();

    await Promise.all([
      write(t, [{ remoteJid: PN }], logger),
      write(t, [{ remoteJid: PN, remoteJidAlt: LID }], logger),
    ]);

    assert.deepEqual(logger.errors, []);
    assert.equal(t.calls.conflicts, 1);
    assert.equal(t.table.size, 1);
    // The loser's LID alternate is merged into the winner's row.
    assert.equal([...t.table.values()][0].jidOptions, `${LID},${PN}`);
  });

  it('still logs an error that is not a unique-constraint violation', async () => {
    const t = fakeTable();
    t.writer.create = async () => {
      throw new Error('connection reset');
    };
    const logger = recordingLogger();

    await write(t, [{ remoteJid: PN }], logger);

    assert.equal(logger.errors.length, 2);
    assert.match(String(logger.errors[0]), /Error processing item for 14155550123@s\.whatsapp\.net/);
  });

  it('gives up after one retry and logs the error', async () => {
    const t = fakeTable();
    let creates = 0;
    t.writer.create = async () => {
      creates++;
      throw Object.assign(new Error('Unique constraint failed'), { code: 'P2002' });
    };
    const logger = recordingLogger();

    await write(t, [{ remoteJid: PN }], logger);

    assert.equal(creates, 2);
    assert.equal(logger.errors.length, 2);
  });

  it('returns an unchanged row for refresh once it is a day old, and leaves it alone otherwise', async () => {
    const row = (id: string, ageHours: number): OnWhatsappCacheRow => ({
      id,
      remoteJid: id === 'old' ? PN : LID,
      jidOptions: id === 'old' ? PN : LID,
      lid: id === 'old' ? null : 'lid',
      updatedAt: new Date(NOW.getTime() - ageHours * 60 * 60 * 1000),
    });
    const t = fakeTable([row('old', 30), row('fresh', 2)]);

    const refreshIds = await write(t, [{ remoteJid: PN }, { remoteJid: LID }]);

    assert.deepEqual(refreshIds, ['old']);
    assert.deepEqual(t.calls, { create: 0, update: 0, conflicts: 0 });
  });
});
