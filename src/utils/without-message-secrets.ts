import type { SignalDataSet, SignalDataTypeMap, SignalKeyStore } from 'baileys';

/** The key type Baileys 7.2.0 added for per-message secrets. */
export const MESSAGE_SECRET = 'message-secret' satisfies keyof SignalDataTypeMap;

/**
 * Wraps an auth key store so Baileys' per-message secrets never reach it.
 *
 * Since 7.2.0 Baileys writes a `message-secret` record to the key store for every message it sends, receives or
 * gets from history sync, and keeps it until the message or its chat is deleted. Our stores put each key in a Redis
 * hash field (or a file) per instance, so a full-history pairing would add one field per message, forever.
 *
 * We already store every message, secret included, in Postgres. Without these records Baileys keeps the last 1024
 * secrets in memory and otherwise asks our getMessage, which is how poll votes, encrypted reactions, edits and the
 * like were decrypted before 7.2.0.
 */
export function withoutMessageSecrets(keys: SignalKeyStore): SignalKeyStore {
  return {
    ...keys,
    get: async (type, ids) => {
      if (type === MESSAGE_SECRET) {
        return {};
      }
      return keys.get(type, ids);
    },
    set: async (data) => {
      if (!(MESSAGE_SECRET in data)) {
        return keys.set(data);
      }
      const rest: SignalDataSet = { ...data };
      delete rest[MESSAGE_SECRET];
      if (Object.keys(rest).length > 0) {
        await keys.set(rest);
      }
    },
  };
}
