import { effectiveBookingSettings, type OverlapPolicy, type StartMode } from '@spamkt/shared';
import { eq, sql } from 'drizzle-orm';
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

async function loadEffective(tx: Tx) {
  const [row] = await tx
    .select({ settings: tenants.settings })
    .from(tenants)
    .where(sql`${tenants.id} = current_setting('app.tenant_id')::uuid`)
    .limit(1);
  return effectiveBookingSettings(row?.settings);
}

/** Tenant overlap policy from the current tenant context (`app.tenant_id`); missing = `block`. */
export async function loadOverlapPolicy(tx: Tx): Promise<OverlapPolicy> {
  return (await loadEffective(tx)).overlapPolicy;
}

/** Tenant start mode from the current tenant context (`app.tenant_id`); missing = `step`. */
export async function loadStartMode(tx: Tx): Promise<StartMode> {
  return (await loadEffective(tx)).startMode;
}
