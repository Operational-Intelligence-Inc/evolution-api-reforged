/**
 * Inserting a message row that may already be stored (#61).
 *
 * "Message" has a unique index on (instanceId, remoteJid, key id, fromMe) (see #9). A redelivery, or history sync
 * racing a live upsert, hits it. Inserting first and catching P2002 handles that in Evolution, but PostgreSQL still
 * logs every unique violation as an ERROR, with the key (instance, chat JID, message id) in plain text. So on
 * PostgreSQL the insert is `ON CONFLICT DO NOTHING RETURNING *`, and a duplicate is an empty result, not an error.
 * MySQL has no RETURNING (Prisma's createManyAndReturn is unsupported there) and does not log duplicate-key errors
 * server-side by default, so it keeps the insert-then-catch path.
 */

export interface MessageInsertOps<M> {
  /**
   * PostgreSQL only: inserts the row unless its key is already stored. Returns the created row, or nothing for a
   * duplicate. Absent on MySQL.
   */
  insertSkippingDuplicate?: () => Promise<M[]>;
  /** Plain insert; rejects with Prisma's P2002 when the key is already stored. */
  insert: () => Promise<M>;
  /** The stored row holding the same unique key. */
  findStored: () => Promise<M | undefined>;
}

export interface MessageInsertResult<M> {
  message: M;
  created: boolean;
}

export async function insertUnlessStored<M>(ops: MessageInsertOps<M>): Promise<MessageInsertResult<M>> {
  if (ops.insertSkippingDuplicate) {
    const [created] = await ops.insertSkippingDuplicate();
    if (created) {
      return { message: created, created: true };
    }

    const existing = await ops.findStored();
    if (!existing) {
      // Skipped as a duplicate, yet nothing holds the key: the stored row was deleted in between. Rare enough to
      // surface rather than retry.
      throw new Error('Message insert skipped as a duplicate, but no stored row holds its key');
    }
    return { message: existing, created: false };
  }

  try {
    return { message: await ops.insert(), created: true };
  } catch (error) {
    if ((error as { code?: string })?.code !== 'P2002') {
      throw error;
    }

    const existing = await ops.findStored();
    if (!existing) {
      throw error;
    }
    return { message: existing, created: false };
  }
}
