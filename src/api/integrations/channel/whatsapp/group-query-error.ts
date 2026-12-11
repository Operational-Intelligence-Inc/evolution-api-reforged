/**
 * What a failed group query (`groupMetadata`) means for an API caller (#116).
 *
 * Baileys' `query()` rejects with a Boom whose message is the `text` of WhatsApp's `<error>` node and whose `data` is
 * its numeric `code`. Two answers are expected rather than faults:
 * - `forbidden` (403): this account is not, or no longer, a participant of the group.
 * - `item-not-found` (404): the group does not exist.
 * Everything else (a timeout, a closed socket, a database error) is `other`.
 *
 * Kept free of Baileys imports so its unit tests don't load Baileys.
 */

export type GroupQueryFailure = 'forbidden' | 'not-found' | 'other';

export function groupQueryFailureOf(error: unknown): GroupQueryFailure {
  const message = (error as { message?: unknown } | null | undefined)?.message;
  const data = (error as { data?: unknown } | null | undefined)?.data;
  const text = typeof message === 'string' ? message.trim().toLowerCase() : '';

  if (data === 403 || text === 'forbidden') return 'forbidden';
  if (data === 404 || text === 'item-not-found') return 'not-found';
  return 'other';
}
