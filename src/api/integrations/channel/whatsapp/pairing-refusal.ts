/**
 * Why WhatsApp refused a pairing-code request, in a form safe to hand to API callers.
 *
 * Since Baileys 7.2.0 `requestPairingCode` waits for WhatsApp's answer to `companion_hello` and rejects when it is
 * refused (WhiskeySockets/Baileys#3016). The rejection is Baileys' `query()` error: a Boom whose message is the `text`
 * of WhatsApp's `<error>` node (`rate-overlimit`, `bad-request`, ...) and whose `data` is its numeric `code`. Before,
 * the refusal was only logged, so a caller polling `GET /instance/connect` saw a QR with `pairingCode: null` and could
 * not tell a refusal from a code still on its way.
 *
 * Only a short token is kept: anything else (a timeout, a closed socket) is reported as `unknown`, so no free text
 * from an error reaches the API.
 *
 * Kept free of Baileys imports so its unit tests don't load Baileys.
 */

export interface PairingRefusal {
  /** WhatsApp's error text, e.g. `rate-overlimit` or `bad-request`; `unknown` when the error carried none. */
  reason: string;
  /** WhatsApp's numeric error code (e.g. 429), when it sent one. */
  code?: number;
}

const REASON_TOKEN = /^[a-z0-9][a-z0-9_-]{0,39}$/i;

export function pairingRefusalOf(error: unknown): PairingRefusal {
  const message = (error as { message?: unknown } | null | undefined)?.message;
  const data = (error as { data?: unknown } | null | undefined)?.data;

  const reason =
    typeof message === 'string' && REASON_TOKEN.test(message.trim()) ? message.trim().toLowerCase() : 'unknown';
  const code = typeof data === 'number' && Number.isInteger(data) && data > 0 && data < 1000 ? data : undefined;

  return code === undefined ? { reason } : { reason, code };
}
