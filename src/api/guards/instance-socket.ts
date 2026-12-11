import { Integration } from '@api/types/wa.types';

/**
 * Whether a request that needs a live WhatsApp socket must be refused before it reaches the instance (#116).
 *
 * At boot, instances stored as `close` are registered without a socket (`WAMonitoringService.setInstance` skips
 * auto-connect), so a Baileys instance's `client` stays undefined until `/instance/connect`. A route that calls the
 * socket would then throw `TypeError: Cannot read properties of undefined (...)`, and the method's `catch` returned
 * that text under whatever status it picked (404 "No participants", 500, ...).
 *
 * An instance that exists in the database but was never loaded into the monitor is refused too: its controller call
 * would hit `undefined` the same way. Other integrations (Meta Business API, Evolution) have no Baileys socket and
 * are never refused here.
 *
 * Kept free of server-module imports so its unit tests don't boot the app.
 */
export function lacksSocket(instance: { integration?: string; client?: unknown } | null | undefined): boolean {
  if (!instance) return true;
  return instance.integration === Integration.WHATSAPP_BAILEYS && !instance.client;
}
