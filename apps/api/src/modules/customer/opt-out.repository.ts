// S6-02a; erd.md section 16, decision 44. Caller's withTenant under spa_app RLS.
// A customer does not receive marketing when any profile of its merge lineage is opted_out.
// Merge chains are flattened (merged_into_id always points at the kept profile), so the kept
// profile plus its direct children is the whole lineage. Does not import customer-merge.repository
// (import cycle). Without app.tenant_id the uuid cast fails: the query errors, never returns false.
import { sql } from 'drizzle-orm';
import type { Tx } from '../../platform/db/index.js';

export async function isCustomerOptedOut(tx: Tx, customerId: string): Promise<boolean> {
  const { rows } = await tx.execute<{ optedOut: boolean }>(sql`SELECT EXISTS (
    SELECT 1 FROM opt_outs o
    WHERE o.tenant_id = current_setting('app.tenant_id')::uuid
      AND o.status = 'opted_out'
      AND o.customer_id IN (
        SELECT c.id FROM customers c
        WHERE c.tenant_id = current_setting('app.tenant_id')::uuid
          AND coalesce(c.merged_into_id, c.id) = (
            SELECT coalesce(k.merged_into_id, k.id) FROM customers k
            WHERE k.tenant_id = current_setting('app.tenant_id')::uuid AND k.id = ${customerId}::uuid)))
    AS "optedOut"`);
  return rows[0]!.optedOut;
}
