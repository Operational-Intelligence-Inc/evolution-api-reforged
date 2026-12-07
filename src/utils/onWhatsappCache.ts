import { prismaRepository } from '@api/server.module';
import { configService, Database } from '@config/env.config';
import { Logger } from '@config/logger.config';
import { IsOnWhatsapp, Prisma } from '@prisma/client';
import { purgeCutoff } from '@utils/onWhatsappCachePurge';
import {
  getAvailableNumbers,
  OnWhatsappCacheItem,
  OnWhatsappCacheWriter,
  writeOnWhatsappBatch,
} from '@utils/onWhatsappCacheWrite';

const logger = new Logger('OnWhatsappCache');

// jidOptions is a comma-joined list of JIDs. Lookups match whole entries, never substrings: a substring test finds
// '15511987654321@s.whatsapp.net' when asked for '5511987654321@s.whatsapp.net', and saveOnWhatsappCache() would then
// merge one number's JIDs into another number's row (see #32).
//
// On PostgreSQL this is `string_to_array("jidOptions", ',') && $1::text[]`, served by the GIN index
// "IsOnWhatsapp_jidOptions_elements_idx". The WHERE expression must stay exactly `string_to_array("jidOptions", ',')`,
// or the planner silently stops using the index. Prisma can't express `&&` on an expression, hence $queryRaw.
// MySQL keeps the Prisma `contains` query and drops the substring-only matches afterwards.

function isPostgres(): boolean {
  return ['postgresql', 'psql_bouncer'].includes(configService.get<Database>('DATABASE').PROVIDER);
}

/** PostgreSQL: rows whose jidOptions list any of `jids`. Keep the predicate exactly as is, see above. */
function selectByJidOptions(jids: string[]): Prisma.Sql {
  return Prisma.sql`
    SELECT "id", "remoteJid", "jidOptions", "lid", "createdAt", "updatedAt"
    FROM "IsOnWhatsapp"
    WHERE string_to_array("jidOptions", ',') && ${jids}::text[]`;
}

function hasJidOption(record: Pick<IsOnWhatsapp, 'jidOptions'>, jids: Set<string>): boolean {
  return record.jidOptions.split(',').some((jid) => jids.has(jid));
}

/**
 * The row to merge `remoteJid` into: one listing any of `jids` (its spellings, `remoteJid` included), or stored under
 * one of them as its remoteJid. Replaces #31's two-step lookup (exact remoteJid, then a LIKE scan): the GIN index on
 * jidOptions and the unique index on remoteJid serve both branches of one query.
 */
async function findRecordToMerge(remoteJid: string, jids: string[]): Promise<IsOnWhatsapp | null> {
  const wanted = new Set(jids);
  let matches: IsOnWhatsapp[];

  if (isPostgres()) {
    // No LIMIT 1: the planner guesses hundreds of matches for `&&` and, under a LIMIT, bets on a sequential scan that
    // stops early. Without it both branches use their index (BitmapOr). A number matches a row or two.
    matches = await prismaRepository.$queryRaw<IsOnWhatsapp[]>`
      ${selectByJidOptions(jids)}
         OR "remoteJid" = ANY(${jids}::text[])
    `;
  } else {
    const candidates = await prismaRepository.isOnWhatsapp.findMany({
      where: {
        OR: [...jids.map((jid) => ({ jidOptions: { contains: jid } })), { remoteJid: { in: jids } }],
      },
    });
    matches = candidates.filter((record) => wanted.has(record.remoteJid) || hasJidOption(record, wanted));
  }

  // Prefer remoteJid's own row (updating another row to this remoteJid would violate its unique constraint), then a
  // row stored under one of its other spellings, then one that only lists it in jidOptions.
  return (
    matches.find((record) => record.remoteJid === remoteJid) ??
    matches.find((record) => wanted.has(record.remoteJid)) ??
    matches[0] ??
    null
  );
}

/** Rows listing any of `jids`, saved at or after `since`. */
async function findCachedRecords(jids: string[], since: Date): Promise<IsOnWhatsapp[]> {
  if (isPostgres()) {
    // "updatedAt" is a timestamp without time zone holding UTC (Prisma writes it so). Casting the ISO string drops
    // its 'Z' and compares UTC to UTC whatever the session time zone is.
    return prismaRepository.$queryRaw<IsOnWhatsapp[]>`
      ${selectByJidOptions(jids)}
        AND "updatedAt" >= ${since.toISOString()}::timestamp
    `;
  }

  const wanted = new Set(jids);
  const candidates = await prismaRepository.isOnWhatsapp.findMany({
    where: {
      OR: jids.map((jid) => ({ jidOptions: { contains: jid } })),
      updatedAt: { gte: since },
    },
  });
  return candidates.filter((record) => hasJidOption(record, wanted));
}

const writer: OnWhatsappCacheWriter = {
  findRecordToMerge,
  create: (data) => prismaRepository.isOnWhatsapp.create({ data }),
  update: (id, data) => prismaRepository.isOnWhatsapp.update({ where: { id }, data }),
};

export async function saveOnWhatsappCache(data: OnWhatsappCacheItem[]) {
  if (!configService.get<Database>('DATABASE').SAVE_DATA.IS_ON_WHATSAPP) {
    return;
  }

  const now = new Date();
  const days = configService.get<Database>('DATABASE').SAVE_DATA.IS_ON_WHATSAPP_DAYS;
  // Unchanged rows seen again, refreshed together after the batch.
  const refreshIds = await writeOnWhatsappBatch(data, writer, { now, days }, logger);

  // One statement per chunk rather than one per row. updateMany: the purge may have deleted a row meanwhile; then
  // there is nothing to refresh.
  const REFRESH_CHUNK = 5000;
  for (let i = 0; i < refreshIds.length; i += REFRESH_CHUNK) {
    try {
      await prismaRepository.isOnWhatsapp.updateMany({
        where: { id: { in: refreshIds.slice(i, i + REFRESH_CHUNK) } },
        data: { updatedAt: now },
      });
    } catch (e) {
      logger.error(`[saveOnWhatsappCache] Error refreshing updatedAt for ${refreshIds.length} row(s): `);
      logger.error(e);
    }
  }
}

export async function getOnWhatsappCache(remoteJids: string[]) {
  let results: {
    remoteJid: string;
    number: string;
    jidOptions: string[];
    lid?: string;
  }[] = [];

  if (configService.get<Database>('DATABASE').SAVE_DATA.IS_ON_WHATSAPP) {
    const remoteJidsWithoutPlus = [...new Set(remoteJids.flatMap((remoteJid) => getAvailableNumbers(remoteJid)))];
    if (remoteJidsWithoutPlus.length === 0) {
      return results;
    }

    const onWhatsappCache = await findCachedRecords(
      remoteJidsWithoutPlus,
      // The purge's cutoff, so what is read and what is kept can't drift apart (#99).
      purgeCutoff(new Date(), configService.get<Database>('DATABASE').SAVE_DATA.IS_ON_WHATSAPP_DAYS),
    );

    results = onWhatsappCache.map((item) => ({
      remoteJid: item.remoteJid,
      number: item.remoteJid.split('@')[0],
      jidOptions: item.jidOptions.split(','),
      lid: item.lid,
    }));
  }

  return results;
}
