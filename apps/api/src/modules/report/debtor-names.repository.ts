// S19-05b: display names of the customer debt report's page ids, in the caller's tenant
// transaction (RLS applies). Never a phone number; names are masked in the service.
import { and, inArray, sql } from 'drizzle-orm';
import { customers } from '../../db/schema/index.js';
import type { Tx } from '../../platform/db/index.js';

export async function debtorNames(
  tx: Tx,
  ids: readonly string[],
): Promise<Map<string, string | null>> {
  if (ids.length === 0) return new Map<string, string | null>();
  const rows = await tx
    .select({ id: customers.id, fullName: customers.fullName, displayName: customers.displayName })
    .from(customers)
    .where(
      and(
        sql`${customers.tenantId} = current_setting('app.tenant_id')::uuid`,
        inArray(customers.id, [...ids]),
      ),
    );
  return new Map(
    rows.map((row): [string, string | null] => [row.id, row.fullName ?? row.displayName]),
  );
}
