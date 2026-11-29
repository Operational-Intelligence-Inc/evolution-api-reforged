-- Serves the "IsOnWhatsapp" retention purge (see #99), which deletes rows older than DATABASE_SAVE_IS_ON_WHATSAPP_DAYS
-- in batches: `WHERE "updatedAt" < $1 LIMIT 5000`. Without it every batch scans the table.
CREATE INDEX "IsOnWhatsapp_updatedAt_idx" ON "IsOnWhatsapp"("updatedAt");
