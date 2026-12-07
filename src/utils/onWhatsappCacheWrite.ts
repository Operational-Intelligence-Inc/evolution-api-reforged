/**
 * The write side of the "IsOnWhatsapp" cache. saveOnWhatsappCache() (onWhatsappCache.ts) hands each batch to
 * writeOnWhatsappBatch() along with the database calls it needs.
 *
 * Kept free of the app's module graph (server.module, env.config) so the tests can drive it with a fake repository.
 */
import type { IsOnWhatsapp } from '@prisma/client';

import { shouldRefreshRow } from './onWhatsappCachePurge';

export interface OnWhatsappCacheItem {
  remoteJid: string;
  remoteJidAlt?: string;
  lid?: 'lid' | undefined;
}

export type OnWhatsappCacheRow = Pick<IsOnWhatsapp, 'id' | 'remoteJid' | 'jidOptions' | 'lid' | 'updatedAt'>;
export type OnWhatsappCacheRowData = Pick<IsOnWhatsapp, 'remoteJid' | 'jidOptions' | 'lid'>;

/** The database calls a batch needs. */
export interface OnWhatsappCacheWriter {
  /** The row to merge `remoteJid` into: one listing any of `jids` in jidOptions, or stored under one of them. */
  findRecordToMerge(remoteJid: string, jids: string[]): Promise<OnWhatsappCacheRow | null>;
  create(data: OnWhatsappCacheRowData): Promise<unknown>;
  update(id: string, data: OnWhatsappCacheRowData): Promise<unknown>;
}

export interface OnWhatsappCacheLogger {
  verbose(value: any): void;
  warn(value: any): void;
  error(value: any): void;
}

/** One JID to write, after the batch's duplicates are merged (see dedupeOnWhatsappItems). */
export interface OnWhatsappCacheEntry {
  remoteJid: string;
  /** The `@lid` alternates the batch gave for this JID. */
  lidAltJids: string[];
  lid: 'lid' | null;
}

export function getAvailableNumbers(remoteJid: string) {
  const numbersAvailable: string[] = [];

  if (remoteJid.startsWith('+')) {
    remoteJid = remoteJid.slice(1);
  }

  const [number, domain] = remoteJid.split('@');

  // TODO: Se já for @lid, retornar apenas ele mesmo SEM adicionar @domain novamente
  if (domain === 'lid' || domain === 'g.us') {
    return [remoteJid]; // Retorna direto para @lid e @g.us
  }

  // Brazilian numbers
  if (remoteJid.startsWith('55')) {
    const numberWithDigit =
      number.slice(4, 5) === '9' && number.length === 13 ? number : `${number.slice(0, 4)}9${number.slice(4)}`;
    const numberWithoutDigit = number.length === 12 ? number : number.slice(0, 4) + number.slice(5);

    numbersAvailable.push(numberWithDigit);
    numbersAvailable.push(numberWithoutDigit);
  }

  // Mexican/Argentina numbers
  // Ref: https://faq.whatsapp.com/1294841057948784
  else if (number.startsWith('52') || number.startsWith('54')) {
    let prefix = '';
    if (number.startsWith('52')) {
      prefix = '1';
    }
    if (number.startsWith('54')) {
      prefix = '9';
    }

    const numberWithDigit =
      number.slice(2, 3) === prefix && number.length === 13
        ? number
        : `${number.slice(0, 2)}${prefix}${number.slice(2)}`;
    const numberWithoutDigit = number.length === 12 ? number : number.slice(0, 2) + number.slice(3);

    numbersAvailable.push(numberWithDigit);
    numbersAvailable.push(numberWithoutDigit);
  }

  // Other countries
  // Push the bare number: the domain is appended below, so pushing remoteJid stored and searched for
  // '<number>@s.whatsapp.net@s.whatsapp.net' (see #30).
  else {
    numbersAvailable.push(number);
  }

  return numbersAvailable.map((number) => `${number}@${domain}`);
}

// Entries written before #30 was fixed carry the domain twice ('<number>@s.whatsapp.net@s.whatsapp.net').
// The migration rewrites existing rows; this keeps a row clean if an old build writes one again (e.g. mid-deploy).
function repairDoubledDomain(jid: string): string {
  return jid.replace(/@s\.whatsapp\.net@s\.whatsapp\.net$/, '@s.whatsapp.net');
}

function normalizeJid(jid: string | null | undefined): string | null {
  if (!jid) return null;
  return jid.startsWith('+') ? jid.slice(1) : jid;
}

/** Prisma's unique-constraint violation. Checked by code so this module needn't load the Prisma runtime. */
export function isUniqueConstraintError(e: unknown): boolean {
  return (e as { code?: unknown } | null)?.code === 'P2002';
}

/**
 * Collapses the batch to one entry per JID. The items are written in parallel, and two items for the same JID would
 * both find no row and both create one, the second failing on the unique "remoteJid" (#108). Baileys can name a
 * contact more than once in one contacts.upsert. The duplicates' `@lid` alternates and LID flag are merged, so none
 * is lost.
 */
export function dedupeOnWhatsappItems(
  data: OnWhatsappCacheItem[],
  logger: Pick<OnWhatsappCacheLogger, 'warn'>,
): OnWhatsappCacheEntry[] {
  const byJid = new Map<string, OnWhatsappCacheEntry>();

  for (const item of data) {
    const remoteJid = normalizeJid(item.remoteJid);
    if (!remoteJid) {
      logger.warn('[saveOnWhatsappCache] Item skipped, missing remoteJid.');
      continue;
    }

    let entry = byJid.get(remoteJid);
    if (!entry) {
      entry = { remoteJid, lidAltJids: [], lid: null };
      byJid.set(remoteJid, entry);
    }

    const altJid = normalizeJid(item.remoteJidAlt);
    if (altJid?.includes('@lid') && !entry.lidAltJids.includes(altJid)) {
      entry.lidAltJids.push(altJid);
    }

    if (item.lid === 'lid' || remoteJid.includes('@lid')) {
      entry.lid = 'lid';
    }
  }

  return [...byJid.values()];
}

/**
 * Creates or merges one JID's row. Returns the row's id when it is unchanged but due an "updatedAt" refresh.
 *
 * Finding the row and creating it aren't atomic, so another writer (a concurrent call, another instance that knows the
 * same number) can create it in between, and the create fails on the unique "remoteJid" (#108). Then the row exists:
 * read it again and merge into it, once.
 */
async function writeEntry(
  entry: OnWhatsappCacheEntry,
  writer: OnWhatsappCacheWriter,
  now: Date,
  days: number,
  logger: OnWhatsappCacheLogger,
): Promise<string | null> {
  const { remoteJid, lid } = entry;
  // The variants (Brazilian 9th digit, MX/AR) and the LID alternates, so the row is found under any of its spellings.
  const expandedJids = [remoteJid, ...entry.lidAltJids].flatMap((jid) => getAvailableNumbers(jid));
  // Sometimes remoteJid itself is not in jidOptions (mostly groups carrying the creator's number in their id, e.g.
  // '559911223345-1234567890@g.us'), so it is looked up as a remoteJid as well.
  const lookupJids = [...new Set([...expandedJids, remoteJid])];

  for (let attempt = 1; ; attempt++) {
    const existingRecord = await writer.findRecordToMerge(remoteJid, lookupJids);

    logger.verbose(
      `[saveOnWhatsappCache] Register exists for [${expandedJids.join(',')}]? => ${existingRecord ? existingRecord.remoteJid : 'Not found'}`,
    );

    const finalJidOptions = new Set(expandedJids);
    existingRecord?.jidOptions?.split(',').forEach((jid) => finalJidOptions.add(repairDoubledDomain(jid)));

    // Sorted, so the same set of JIDs always gives the same string.
    const dataPayload: OnWhatsappCacheRowData = {
      remoteJid,
      jidOptions: [...finalJidOptions].sort().join(','),
      lid,
    };

    try {
      if (!existingRecord) {
        logger.verbose(
          `[saveOnWhatsappCache] Register does not exist, creating: remoteJid=${remoteJid}, jidOptions=${dataPayload.jidOptions}, lid=${dataPayload.lid}`,
        );
        await writer.create(dataPayload);
        return null;
      }

      const existingJidOptionsString = existingRecord.jidOptions
        ? existingRecord.jidOptions.split(',').sort().join(',')
        : '';
      const isDataSame =
        existingRecord.remoteJid === dataPayload.remoteJid &&
        existingJidOptionsString === dataPayload.jidOptions &&
        existingRecord.lid === dataPayload.lid;

      if (isDataSame) {
        logger.verbose(`[saveOnWhatsappCache] Data for ${remoteJid} is already up-to-date. Skipping update.`);
        // Unchanged, but seen again: refresh "updatedAt" (at most daily) so a number still in use doesn't expire
        // from the cache and get purged (see #99).
        return shouldRefreshRow(existingRecord.updatedAt, now, days) ? existingRecord.id : null;
      }

      logger.verbose(
        `[saveOnWhatsappCache] Register exists, updating: remoteJid=${remoteJid}, jidOptions=${dataPayload.jidOptions}, lid=${dataPayload.lid}`,
      );
      await writer.update(existingRecord.id, dataPayload);
      return null;
    } catch (e) {
      if (attempt === 1 && isUniqueConstraintError(e)) {
        logger.verbose(`[saveOnWhatsappCache] ${remoteJid} was written concurrently, merging into that row.`);
        continue;
      }
      throw e;
    }
  }
}

/**
 * Writes a batch, one JID at a time in parallel. A failing JID is logged and doesn't stop the others. Returns the ids
 * of unchanged rows due an "updatedAt" refresh, for the caller to refresh together.
 */
export async function writeOnWhatsappBatch(
  data: OnWhatsappCacheItem[],
  writer: OnWhatsappCacheWriter,
  options: { now: Date; days: number },
  logger: OnWhatsappCacheLogger,
): Promise<string[]> {
  const refreshIds: string[] = [];

  await Promise.allSettled(
    dedupeOnWhatsappItems(data, logger).map(async (entry) => {
      try {
        const refreshId = await writeEntry(entry, writer, options.now, options.days, logger);
        if (refreshId) {
          refreshIds.push(refreshId);
        }
      } catch (e) {
        logger.error(`[saveOnWhatsappCache] Error processing item for ${entry.remoteJid}: `);
        logger.error(e);
      }
    }),
  );

  return refreshIds;
}
