/**
 * What a failed group query (`groupMetadata`) means for an API caller (#116, #120).
 *
 * Baileys' `query()` rejects with a Boom whose message is the `text` of WhatsApp's `<error>` node and whose `data` is
 * its numeric `code`. Two answers are expected rather than faults:
 * - `forbidden` (403): this account is not, or no longer, a participant of the group.
 * - `item-not-found` (404): the group does not exist.
 *
 * Every other failure is a 500 whose `reason` says what kind of failure it was, so a client can react without the
 * error's free text reaching the response:
 * - `rate-overlimit`: WhatsApp is throttling this account's queries (`rate-overlimit`, code 429). Asking again makes
 *   it worse.
 * - `connection-closed`: the socket exists but its connection is dead (`Connection Closed`, Boom status 428, and the
 *   other closed/lost texts).
 * - `timed-out`: no answer in time (`Timed out waiting for response to query …`, or `Timed Out`). Usually transient.
 *   Matched by text: its Boom status, 408, is shared with `Connection was lost`.
 * - `unknown`: anything else.
 *
 * Kept free of Baileys imports so its unit tests don't load Baileys.
 */

export type GroupQueryErrorReason = 'rate-overlimit' | 'connection-closed' | 'timed-out' | 'unknown';

export type GroupQueryFailure = 'forbidden' | 'not-found' | GroupQueryErrorReason;

const CONNECTION_CLOSED_TEXTS = new Set([
  'connection closed',
  'connection lost',
  'connection was lost',
  'connection terminated',
  'connection terminated by server',
  'not connected',
]);

/** Baileys' `DisconnectReason.connectionClosed`. */
const CONNECTION_CLOSED_STATUS = 428;

export function groupQueryFailureOf(error: unknown): GroupQueryFailure {
  const err = error as { message?: unknown; data?: unknown; output?: { statusCode?: unknown } } | null | undefined;
  const message = err?.message;
  const data = err?.data;
  const statusCode = err?.output?.statusCode;
  const text = typeof message === 'string' ? message.trim().toLowerCase() : '';

  if (data === 403 || text === 'forbidden') return 'forbidden';
  if (data === 404 || text === 'item-not-found') return 'not-found';
  if (data === 429 || text === 'rate-overlimit') return 'rate-overlimit';
  if (text.startsWith('timed out')) return 'timed-out';
  if (CONNECTION_CLOSED_TEXTS.has(text) || statusCode === CONNECTION_CLOSED_STATUS) return 'connection-closed';
  return 'unknown';
}
