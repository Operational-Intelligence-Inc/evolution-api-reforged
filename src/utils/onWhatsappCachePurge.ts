/**
 * Retention for the "IsOnWhatsapp" cache (see #99).
 *
 * The cache's only reader (getOnWhatsappCache → findCachedRecords in onWhatsappCache.ts) ignores rows whose
 * "updatedAt" is older than DATABASE_SAVE_IS_ON_WHATSAPP_DAYS, yet nothing ever deleted them, so the table kept every
 * phone number any instance had ever seen. This purge deletes exactly the rows the reader already ignores, using the
 * same setting as its retention period, so what is kept and what is read can't drift apart.
 *
 * Kept free of the app's module graph (server.module, env.config) so the tests can drive it with a fake repository.
 */

/** How often the purge runs. A row outlives its retention period by at most this much. */
export const PURGE_INTERVAL_MS = 60 * 60 * 1000;

/** Rows deleted per statement, so each one stays short on a large table. */
export const PURGE_BATCH_SIZE = 5000;

/** The slice of the Prisma client the purge uses. */
export interface IsOnWhatsappPurgeRepository {
  isOnWhatsapp: {
    findMany(args: {
      where: { updatedAt: { lt: Date } };
      select: { id: true };
      orderBy: { updatedAt: 'asc' };
      take: number;
    }): Promise<{ id: string }[]>;
    deleteMany(args: { where: { id: { in: string[] }; updatedAt: { lt: Date } } }): Promise<{ count: number }>;
  };
}

export interface PurgeLogger {
  info(message: string): void;
  warn(message: string): void;
  error(message: string): void;
}

export interface PurgeSettings {
  /** DATABASE_SAVE_IS_ON_WHATSAPP: the cache is in use. */
  enabled: boolean;
  /** DATABASE_SAVE_IS_ON_WHATSAPP_PURGE: opt-out, on unless set to 'false'. */
  purge: boolean;
  /** DATABASE_SAVE_IS_ON_WHATSAPP_DAYS: how long the reader trusts a row. */
  days: number;
}

/** DATABASE_SAVE_IS_ON_WHATSAPP_PURGE is on unless it is exactly 'false' (any case). */
export function parsePurgeFlag(value: string | undefined): boolean {
  return value?.trim().toLowerCase() !== 'false';
}

/**
 * Whether the purge should run, and why not when it shouldn't. A retention period that isn't a positive number
 * (unset, misspelled, 0) would make the cutoff now or invalid, so the purge refuses to start rather than empty the table.
 */
export function purgeDecision(settings: PurgeSettings): { run: true } | { run: false; reason: string } {
  if (!settings.enabled) {
    return { run: false, reason: 'DATABASE_SAVE_IS_ON_WHATSAPP is off' };
  }
  if (!settings.purge) {
    return { run: false, reason: 'DATABASE_SAVE_IS_ON_WHATSAPP_PURGE=false' };
  }
  if (!Number.isFinite(settings.days) || settings.days <= 0) {
    return { run: false, reason: `DATABASE_SAVE_IS_ON_WHATSAPP_DAYS is not a positive number (${settings.days})` };
  }
  return { run: true };
}

/**
 * Rows last updated before this are never read again. Matches the reader's `updatedAt >= now - days` (dayjs subtracts
 * calendar days there; a DST shift moves the two by at most an hour, and only towards keeping a row longer).
 */
export function purgeCutoff(now: Date, days: number): Date {
  return new Date(now.getTime() - days * 24 * 60 * 60 * 1000);
}

/** A row confirmed again is refreshed at most this often, so a busy chat doesn't write the same row per message. */
export const REFRESH_AFTER_MS = 24 * 60 * 60 * 1000;

/**
 * Whether saveOnWhatsappCache() should bump the "updatedAt" of a row whose data hasn't changed. Without this a number
 * seen every day still expired after DATABASE_SAVE_IS_ON_WHATSAPP_DAYS: the save skipped unchanged rows, so their
 * "updatedAt" never moved. Refreshing at most once per REFRESH_AFTER_MS (half the retention period when that is
 * shorter, so a row is refreshed before the reader stops trusting it) keeps numbers that are still seen cached, at
 * no more than one write per number per day.
 */
export function shouldRefreshRow(updatedAt: Date | null | undefined, now: Date, days: number): boolean {
  if (!updatedAt) {
    return true;
  }
  const retentionMs = Number.isFinite(days) && days > 0 ? days * 24 * 60 * 60 * 1000 : REFRESH_AFTER_MS * 2;
  const refreshAfterMs = Math.min(REFRESH_AFTER_MS, retentionMs / 2);
  return now.getTime() - new Date(updatedAt).getTime() >= refreshAfterMs;
}

/**
 * Deletes every row last updated before `cutoff`, `batchSize` at a time by primary key, until a batch comes back short.
 * Returns how many rows were deleted.
 *
 * Each delete repeats the `updatedAt < cutoff` test, so a row refreshed by saveOnWhatsappCache() between the select and
 * the delete is kept. Safe to run on several replicas at once: at worst two of them pick the same batch, and the second
 * delete finds nothing.
 */
export async function purgeOnWhatsappCache(
  repository: IsOnWhatsappPurgeRepository,
  cutoff: Date,
  batchSize = PURGE_BATCH_SIZE,
): Promise<number> {
  let deleted = 0;

  for (;;) {
    const batch = await repository.isOnWhatsapp.findMany({
      where: { updatedAt: { lt: cutoff } },
      select: { id: true },
      // Without an orderBy Prisma adds ORDER BY "id", and the planner may walk the primary key filtering on
      // "updatedAt". Ordering by "updatedAt" lets IsOnWhatsapp_updatedAt_idx serve the filter, the order and the LIMIT.
      orderBy: { updatedAt: 'asc' },
      take: batchSize,
    });
    if (batch.length === 0) {
      break;
    }

    const { count } = await repository.isOnWhatsapp.deleteMany({
      where: { id: { in: batch.map((row) => row.id) }, updatedAt: { lt: cutoff } },
    });
    deleted += count;

    if (batch.length < batchSize) {
      break;
    }
  }

  return deleted;
}

export interface PurgeSchedulerOptions {
  repository: IsOnWhatsappPurgeRepository;
  settings: PurgeSettings;
  logger: PurgeLogger;
  intervalMs?: number;
  batchSize?: number;
  now?: () => Date;
}

/**
 * Runs the purge once now (the first run on an existing server removes the backlog) and then every `intervalMs`.
 * Returns a stop function, or null when the settings say not to run. A run still in progress when the next one is due
 * is not overlapped. Errors are logged and the next run tries again.
 */
export function startOnWhatsappCachePurge(options: PurgeSchedulerOptions): (() => void) | null {
  const { repository, settings, logger } = options;
  const intervalMs = options.intervalMs ?? PURGE_INTERVAL_MS;
  const batchSize = options.batchSize ?? PURGE_BATCH_SIZE;
  const now = options.now ?? (() => new Date());

  const decision = purgeDecision(settings);
  if (decision.run === false) {
    // Only worth a warning when the cache is on and its rows would otherwise be kept forever.
    if (settings.enabled && settings.purge) {
      logger.warn(`IsOnWhatsapp purge not started: ${decision.reason}`);
    }
    return null;
  }

  let running = false;
  const run = async () => {
    if (running) {
      return;
    }
    running = true;
    try {
      const deleted = await purgeOnWhatsappCache(repository, purgeCutoff(now(), settings.days), batchSize);
      logger.info(`IsOnWhatsapp purge: removed ${deleted} row(s) older than ${settings.days} day(s)`);
    } catch (error) {
      logger.error(`IsOnWhatsapp purge failed: ${(error as Error)?.message ?? error}`);
    } finally {
      running = false;
    }
  };

  void run();
  const timer = setInterval(() => void run(), intervalMs);
  // Never keeps the process alive on its own.
  timer.unref?.();

  return () => clearInterval(timer);
}
