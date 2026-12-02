// S8-07b; migration 0079. All queries run in inventoryTx under forced tenant RLS.
import type { Supplier } from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import type { Tx } from '../../platform/db/index.js';
import { badRequest, isUuid, rowsOf } from './inventory-access.js';

export type Editable = Pick<Supplier, 'name' | 'contactName' | 'phoneE164' | 'email' | 'note'>;
const COLUMNS = sql`s.id::text AS id, s.name, s.contact_name AS "contactName",
  s.phone_e164 AS "phoneE164", s.email, s.note, s.status, s.version,
  to_char(s.archived_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "archivedAt",
  to_char(s.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "createdAt",
  to_char(s.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "updatedAt"`;
export async function listSuppliers(
  tx: Tx,
  q: { status: string; q?: string | undefined; limit: number; cursorId?: string },
) {
  if (
    q.cursorId &&
    !(
      await rowsOf<{ id: string }>(tx, sql`SELECT id FROM suppliers WHERE id = ${q.cursorId}::uuid`)
    ).length
  )
    throw badRequest();
  const search = `%${(q.q ?? '').toLowerCase().replace(/[\\%_]/g, '\\$&')}%`;
  return rowsOf<Supplier>(
    tx,
    sql`SELECT ${COLUMNS} FROM suppliers s
    WHERE (${q.status} = 'all' OR s.status = ${q.status})
      AND lower(s.name) LIKE ${search} ESCAPE '\\'
      ${q.cursorId ? sql`AND (lower(s.name), s.id) > (SELECT lower(name), id FROM suppliers WHERE id = ${q.cursorId}::uuid)` : sql``}
    ORDER BY lower(s.name), s.id LIMIT ${q.limit + 1}`,
  );
}
export async function findSupplier(tx: Tx, id: string, lock = false) {
  if (!isUuid(id)) return undefined;
  return (
    await rowsOf<Supplier>(
      tx,
      sql`SELECT ${COLUMNS} FROM suppliers s
    WHERE s.id = ${id}::uuid ${lock ? sql`FOR UPDATE` : sql``}`,
    )
  )[0];
}
export async function insertSupplier(tx: Tx, f: Editable) {
  const id = uuidv7();
  await tx.execute(sql`INSERT INTO suppliers (id, tenant_id, name, contact_name, phone_e164, email, note)
    VALUES (${id}::uuid, current_setting('app.tenant_id')::uuid, ${f.name}, ${f.contactName}, ${f.phoneE164}, ${f.email}, ${f.note})`);
  return (await findSupplier(tx, id))!;
}
export async function updateSupplier(
  tx: Tx,
  id: string,
  version: number,
  f: Editable | { status: Supplier['status'] },
) {
  const changes =
    'status' in f
      ? sql`status = ${f.status}, archived_at = CASE WHEN ${f.status} = 'archived' THEN now() ELSE NULL END`
      : sql`name = ${f.name}, contact_name = ${f.contactName}, phone_e164 = ${f.phoneE164}, email = ${f.email}, note = ${f.note}`;
  return (
    (
      await rowsOf<{ id: string }>(
        tx,
        sql`UPDATE suppliers SET ${changes}, version = version + 1, updated_at = now()
    WHERE id = ${id}::uuid AND version = ${version} RETURNING id`,
      )
    ).length > 0
  );
}
