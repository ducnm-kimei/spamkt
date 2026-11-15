import { eq } from 'drizzle-orm';
import { tenants } from '../../db/schema/index.js';
import type { Tx } from '../../platform/db/index.js';
export { findTenantProfile, lockTenantProfile } from '../tenant/tenant.repository.js';

/** Called only with the tenant row locked; preserves all other settings and booking keys. */
export async function saveBookingSettings(
  tx: Tx,
  tenantId: string,
  settings: Record<string, unknown>,
  booking: Record<string, unknown>,
) {
  await tx
    .update(tenants)
    .set({ settings: { ...settings, booking } })
    .where(eq(tenants.id, tenantId));
}
