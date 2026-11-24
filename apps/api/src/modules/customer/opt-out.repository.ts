// S6-02a; erd.md section 16, decision 44. Caller's withTenant under spa_app RLS.
// A customer does not receive marketing when any profile of its merge lineage is opted_out.
// Merge chains are flattened (merged_into_id always points at the kept profile), so the kept
// profile plus its direct children is the whole lineage. Does not import customer-merge.repository
// (import cycle). Without app.tenant_id the uuid cast fails: the query errors, never returns false.
import { sql } from 'drizzle-orm';
import { z } from 'zod';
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

/** Batch form for campaigns (S6-07, S6-09): the input ids that are opted out (lineage rule above). */
export async function optedOutCustomerIds(
  tx: Tx,
  customerIds: readonly string[],
): Promise<Set<string>> {
  // Postgres returns uuid::text lowercase; map back to every input spelling so that
  // set.has(input) holds for any case the caller passed.
  const byLower = new Map<string, string[]>();
  for (const input of customerIds) {
    const key = z.uuid().parse(input).toLowerCase();
    byLower.set(key, [...(byLower.get(key) ?? []), input]);
  }
  const out = new Set<string>();
  const unique = [...byLower.keys()];
  for (let i = 0; i < unique.length; i += OPTED_OUT_BATCH) {
    for (const id of await optedOutChunk(tx, unique.slice(i, i + OPTED_OUT_BATCH))) {
      for (const input of byLower.get(id) ?? []) out.add(input);
    }
  }
  return out;
}

// One bind parameter per id; stays well under the 65535 parameter limit of the wire protocol.
const OPTED_OUT_BATCH = 10_000;

async function optedOutChunk(tx: Tx, ids: readonly string[]): Promise<string[]> {
  const { rows } = await tx.execute<{ id: string }>(sql`SELECT i.id::text AS id
    FROM unnest(ARRAY[${sql.join(
      ids.map((id) => sql`${id}::uuid`),
      sql`, `,
    )}]::uuid[]) AS i(id)
    WHERE EXISTS (
      SELECT 1 FROM opt_outs o
      WHERE o.tenant_id = current_setting('app.tenant_id')::uuid
        AND o.status = 'opted_out'
        AND o.customer_id IN (
          SELECT c.id FROM customers c
          WHERE c.tenant_id = current_setting('app.tenant_id')::uuid
            AND coalesce(c.merged_into_id, c.id) = (
              SELECT coalesce(k.merged_into_id, k.id) FROM customers k
              WHERE k.tenant_id = current_setting('app.tenant_id')::uuid AND k.id = i.id)))`);
  return rows.map((r) => r.id);
}
