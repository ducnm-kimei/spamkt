// S19-05b, S35-01: the name parts and code of the customer debt report's page ids, in the caller's
// tenant transaction (RLS applies). No phone column is read; names are masked in the service.
import { and, inArray, sql } from 'drizzle-orm';
import { customers } from '../../db/schema/index.js';
import type { Tx } from '../../platform/db/index.js';

export interface DebtorName {
  nickname: string | null;
  fullName: string | null;
  displayName: string | null;
  customerCode: string | null;
}

export async function debtorNames(
  tx: Tx,
  ids: readonly string[],
): Promise<Map<string, DebtorName>> {
  if (ids.length === 0) return new Map<string, DebtorName>();
  const rows = await tx
    .select({
      id: customers.id,
      nickname: customers.nickname,
      fullName: customers.fullName,
      displayName: customers.displayName,
      customerCode: customers.customerCode,
    })
    .from(customers)
    .where(
      and(
        sql`${customers.tenantId} = current_setting('app.tenant_id')::uuid`,
        inArray(customers.id, [...ids]),
      ),
    );
  return new Map(rows.map(({ id, ...name }): [string, DebtorName] => [id, name]));
}
