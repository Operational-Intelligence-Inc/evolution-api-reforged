import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  IsOnWhatsappPurgeRepository,
  parsePurgeFlag,
  purgeCutoff,
  purgeDecision,
  purgeOnWhatsappCache,
  shouldRefreshRow,
  startOnWhatsappCachePurge,
} from '../src/utils/onWhatsappCachePurge';

const NOW = new Date(Date.UTC(2026, 10, 29, 12, 0, 0));
const DAY = 24 * 60 * 60 * 1000;

/** An in-memory "IsOnWhatsapp" table answering the two queries the purge makes. */
function fakeTable(rows: { id: string; updatedAt: Date }[]) {
  const table = new Map(rows.map((row) => [row.id, { ...row }]));
  const calls = { findMany: 0, deleteMany: 0 };
  let beforeDelete: (() => void) | undefined;

  const repository: IsOnWhatsappPurgeRepository = {
    isOnWhatsapp: {
      async findMany({ where, take }) {
        calls.findMany++;
        return [...table.values()]
          .filter((row) => row.updatedAt < where.updatedAt.lt)
          .slice(0, take)
          .map((row) => ({ id: row.id }));
      },
      async deleteMany({ where }) {
        calls.deleteMany++;
        beforeDelete?.();
        let count = 0;
        for (const id of where.id.in) {
          const row = table.get(id);
          if (row && row.updatedAt < where.updatedAt.lt) {
            table.delete(id);
            count++;
          }
        }
        return { count };
      },
    },
  };

  return {
    repository,
    table,
    calls,
    onBeforeDelete(fn: () => void) {
      beforeDelete = fn;
    },
  };
}

function rowsAged(prefix: string, count: number, ageDays: number) {
  return Array.from({ length: count }, (_, i) => ({
    id: `${prefix}${i}`,
    updatedAt: new Date(NOW.getTime() - ageDays * DAY),
  }));
}

const silentLogger = () => {
  const lines: { level: string; message: string }[] = [];
  return {
    lines,
    info: (message: string) => lines.push({ level: 'info', message }),
    warn: (message: string) => lines.push({ level: 'warn', message }),
    error: (message: string) => lines.push({ level: 'error', message }),
  };
};

describe('parsePurgeFlag', () => {
  it('is on unless set to false', () => {
    assert.equal(parsePurgeFlag(undefined), true);
    assert.equal(parsePurgeFlag(''), true);
    assert.equal(parsePurgeFlag('true'), true);
    assert.equal(parsePurgeFlag('false'), false);
    assert.equal(parsePurgeFlag(' FALSE '), false);
  });
});

describe('purgeDecision', () => {
  it('runs only while the cache is on, the purge is not opted out and the retention period is positive', () => {
    assert.deepEqual(purgeDecision({ enabled: true, purge: true, days: 7 }), { run: true });
    assert.equal(purgeDecision({ enabled: false, purge: true, days: 7 }).run, false);
    assert.equal(purgeDecision({ enabled: true, purge: false, days: 7 }).run, false);
    assert.equal(purgeDecision({ enabled: true, purge: true, days: 0 }).run, false);
    assert.equal(purgeDecision({ enabled: true, purge: true, days: -1 }).run, false);
    assert.equal(purgeDecision({ enabled: true, purge: true, days: Number.NaN }).run, false);
  });
});

describe('purgeCutoff', () => {
  it('is the same instant the reader trusts rows from', () => {
    assert.equal(purgeCutoff(NOW, 7).toISOString(), '2026-11-22T12:00:00.000Z');
  });
});

describe('shouldRefreshRow', () => {
  const ago = (ms: number) => new Date(NOW.getTime() - ms);
  const HOUR = 60 * 60 * 1000;

  it('refreshes an unchanged row at most once a day', () => {
    assert.equal(shouldRefreshRow(ago(23 * HOUR), NOW, 7), false);
    assert.equal(shouldRefreshRow(ago(DAY), NOW, 7), true);
    assert.equal(shouldRefreshRow(ago(6 * DAY), NOW, 7), true);
  });

  it('refreshes an expired row, so a number seen again is cached again', () => {
    assert.equal(shouldRefreshRow(ago(30 * DAY), NOW, 7), true);
  });

  it('refreshes at half the retention period when that is shorter than a day', () => {
    assert.equal(shouldRefreshRow(ago(5 * HOUR), NOW, 0.5), false);
    assert.equal(shouldRefreshRow(ago(6 * HOUR), NOW, 0.5), true);
  });

  it('refreshes a row with no updatedAt, and falls back to daily for an invalid period', () => {
    assert.equal(shouldRefreshRow(null, NOW, 7), true);
    assert.equal(shouldRefreshRow(ago(23 * HOUR), NOW, Number.NaN), false);
    assert.equal(shouldRefreshRow(ago(DAY), NOW, Number.NaN), true);
  });

  it('accepts updatedAt as a string, as a raw query may return it', () => {
    assert.equal(shouldRefreshRow(ago(2 * DAY).toISOString() as any, NOW, 7), true);
  });
});

describe('purgeOnWhatsappCache', () => {
  it('deletes only rows older than the cutoff', async () => {
    const t = fakeTable([...rowsAged('old', 3, 8), ...rowsAged('fresh', 2, 6)]);

    const deleted = await purgeOnWhatsappCache(t.repository, purgeCutoff(NOW, 7));

    assert.equal(deleted, 3);
    assert.deepEqual([...t.table.keys()].sort(), ['fresh0', 'fresh1']);
  });

  it('keeps a row updated exactly at the cutoff, which the reader still returns', async () => {
    const t = fakeTable(rowsAged('edge', 1, 7));

    assert.equal(await purgeOnWhatsappCache(t.repository, purgeCutoff(NOW, 7)), 0);
    assert.equal(t.table.size, 1);
  });

  it('deletes in batches until a batch comes back short', async () => {
    const t = fakeTable([...rowsAged('old', 12, 30), ...rowsAged('fresh', 4, 1)]);

    const deleted = await purgeOnWhatsappCache(t.repository, purgeCutoff(NOW, 7), 5);

    assert.equal(deleted, 12);
    assert.equal(t.table.size, 4);
    // 5 + 5 + 2: the short third batch ends the loop without another select.
    assert.deepEqual(t.calls, { findMany: 3, deleteMany: 3 });
  });

  it('stops on an empty select when the backlog is an exact multiple of the batch size', async () => {
    const t = fakeTable(rowsAged('old', 10, 30));

    assert.equal(await purgeOnWhatsappCache(t.repository, purgeCutoff(NOW, 7), 5), 10);
    assert.deepEqual(t.calls, { findMany: 3, deleteMany: 2 });
  });

  it('does nothing on an empty or fresh table', async () => {
    const t = fakeTable(rowsAged('fresh', 3, 1));

    assert.equal(await purgeOnWhatsappCache(t.repository, purgeCutoff(NOW, 7)), 0);
    assert.deepEqual(t.calls, { findMany: 1, deleteMany: 0 });
  });

  it('keeps a row refreshed between the select and the delete', async () => {
    const t = fakeTable(rowsAged('old', 2, 30));
    t.onBeforeDelete(() => {
      t.table.get('old1')!.updatedAt = NOW;
    });

    assert.equal(await purgeOnWhatsappCache(t.repository, purgeCutoff(NOW, 7)), 1);
    assert.deepEqual([...t.table.keys()], ['old1']);
  });
});

describe('startOnWhatsappCachePurge', () => {
  it('runs once at start and logs the count, never a number', async () => {
    const t = fakeTable([...rowsAged('5511999999999@s.whatsapp.net', 2, 30), ...rowsAged('fresh', 1, 1)]);
    const logger = silentLogger();

    const stop = startOnWhatsappCachePurge({
      repository: t.repository,
      settings: { enabled: true, purge: true, days: 7 },
      logger,
      now: () => NOW,
    });
    assert.ok(stop);
    await new Promise((resolve) => setImmediate(resolve));
    stop();

    assert.equal(t.table.size, 1);
    assert.deepEqual(logger.lines, [
      { level: 'info', message: 'IsOnWhatsapp purge: removed 2 row(s) older than 7 day(s)' },
    ]);
  });

  it('does not start when the cache is off or the purge is opted out, and says so only for a bad period', () => {
    const t = fakeTable(rowsAged('old', 1, 30));
    const logger = silentLogger();

    for (const settings of [
      { enabled: false, purge: true, days: 7 },
      { enabled: true, purge: false, days: 7 },
    ]) {
      assert.equal(startOnWhatsappCachePurge({ repository: t.repository, settings, logger }), null);
    }
    assert.deepEqual(logger.lines, []);

    assert.equal(
      startOnWhatsappCachePurge({
        repository: t.repository,
        settings: { enabled: true, purge: true, days: NaN },
        logger,
      }),
      null,
    );
    assert.equal(logger.lines.length, 1);
    assert.equal(logger.lines[0].level, 'warn');
    assert.equal(t.calls.findMany, 0);
  });

  it('logs a failed run and does not throw', async () => {
    const logger = silentLogger();
    const repository: IsOnWhatsappPurgeRepository = {
      isOnWhatsapp: {
        findMany: async () => {
          throw new Error('connection lost');
        },
        deleteMany: async () => ({ count: 0 }),
      },
    };

    const stop = startOnWhatsappCachePurge({ repository, settings: { enabled: true, purge: true, days: 7 }, logger });
    await new Promise((resolve) => setImmediate(resolve));
    stop?.();

    assert.deepEqual(logger.lines, [{ level: 'error', message: 'IsOnWhatsapp purge failed: connection lost' }]);
  });

  it('does not overlap a run still in progress', async () => {
    let selects = 0;
    let release!: () => void;
    const repository: IsOnWhatsappPurgeRepository = {
      isOnWhatsapp: {
        findMany: async () => {
          selects++;
          await new Promise<void>((resolve) => (release = resolve));
          return [];
        },
        deleteMany: async () => ({ count: 0 }),
      },
    };

    const stop = startOnWhatsappCachePurge({
      repository,
      settings: { enabled: true, purge: true, days: 7 },
      logger: silentLogger(),
      intervalMs: 5,
    });
    await new Promise((resolve) => setTimeout(resolve, 30));
    stop?.();
    release();

    assert.equal(selects, 1);
  });
});
