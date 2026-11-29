-- Drop two indexes that no migration created and nothing uses. Both were added by hand, following operator notes for
-- apps that read Evolution's database; IF EXISTS makes this a no-op on databases that never had them.
--
-- "isonwhatsapp_jidoptions_trgm" (GIN, pg_trgm on "jidOptions") served `"jidOptions" LIKE '%jid%'`. Since #32 the
-- cache matches whole entries with `string_to_array("jidOptions", ',') && $1`, served by
-- "IsOnWhatsapp_jidOptions_elements_idx", so nothing issues that LIKE any more. In production it had 0 scans and took
-- 36 MB, and every write to "IsOnWhatsapp" still had to update it.
--
-- "message_lid_chat_idx" (partial btree on "Message"("instanceId") WHERE key->>'remoteJid' LIKE '%@lid') is superseded
-- by "message_lid_alt_idx" (WHERE key ? 'remoteJidAlt'), which the same LID-chat queries use. 0 scans, 26 MB.
--
-- DROP INDEX briefly takes an exclusive lock on its table; it waits for queries already running on it. Prisma runs
-- each migration in a transaction, so CONCURRENTLY isn't available here. To avoid the wait on a busy server, run
-- `DROP INDEX CONCURRENTLY IF EXISTS ...` by hand first; this migration then does nothing.
DROP INDEX IF EXISTS "isonwhatsapp_jidoptions_trgm";
DROP INDEX IF EXISTS "message_lid_chat_idx";
