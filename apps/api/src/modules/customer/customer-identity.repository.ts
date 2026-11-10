// S3-11b; explicit granted columns (0033/0044/0050), caller's withTenant under spa_app RLS.
// Phone writes only; no Zalo identity can be selected or deleted here.
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import type { Tx } from '../../platform/db/index.js';

export async function countPhones(tx: Tx, customerId: string): Promise<number> {
  const { rows } = await tx.execute<{ n: number }>(sql`SELECT count(*)::int AS n
    FROM customer_identities WHERE customer_id = ${customerId}::uuid AND kind = 'phone'`);
  return rows[0]!.n;
}
export async function phoneHolder(tx: Tx, bidx: Buffer): Promise<string | undefined> {
  const { rows } = await tx.execute<{ customer_id: string }>(sql`SELECT customer_id
    FROM customer_identities WHERE kind = 'phone' AND value_bidx = ${bidx}`);
  return rows[0]?.customer_id;
}
export async function findPhoneIdentity(tx: Tx, customerId: string, identityId: string) {
  if (!z.uuid().safeParse(identityId).success) return undefined;
  const { rows } = await tx.execute<{ id: string; bidx: Buffer }>(sql`SELECT id, value_bidx AS bidx
    FROM customer_identities WHERE id = ${identityId}::uuid
      AND customer_id = ${customerId}::uuid AND kind = 'phone'`);
  return rows[0];
}
export async function deletePhoneIdentity(tx: Tx, identityId: string) {
  const { rows } = await tx.execute<{ id: string }>(sql`DELETE FROM customer_identities
    WHERE id = ${identityId}::uuid AND kind = 'phone' RETURNING id`);
  return rows[0]?.id;
}
export async function insertPhoneClaim(
  tx: Tx,
  input: { customerId: string; bidx: Buffer; userId: string },
): Promise<void> {
  await tx.execute(sql`INSERT INTO customer_phone_claims (tenant_id, customer_id, value_bidx, created_by)
    VALUES (current_setting('app.tenant_id')::uuid, ${input.customerId}::uuid, ${input.bidx}, ${input.userId}::uuid)
    ON CONFLICT DO NOTHING`);
}

/** The id just inserted by the caller, without changing the shared insertion helper. */
export async function phoneIdentityId(tx: Tx, customerId: string, bidx: Buffer): Promise<string> {
  const { rows } = await tx.execute<{ id: string }>(sql`SELECT id FROM customer_identities
    WHERE customer_id = ${customerId}::uuid AND kind = 'phone' AND value_bidx = ${bidx}`);
  return rows[0]!.id;
}
