// Public brand routes (S23-02c): the one tenant row they read, under the caller's RLS context.
import { eq } from 'drizzle-orm';
import { tenants } from '../../db/schema/index.js';
import type { Tx } from '../../platform/db/index.js';

/** The name, status and settings of the tenant, or undefined; nothing else leaves this file. */
export async function findBrandRow(tx: Tx, tenantId: string) {
  const [row] = await tx
    .select({ name: tenants.name, status: tenants.status, settings: tenants.settings })
    .from(tenants)
    .where(eq(tenants.id, tenantId));
  return row;
}
