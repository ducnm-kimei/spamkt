// S3-11b; explicit granted columns (0033/0044/0050), caller's withTenant under spa_app RLS.
// Phone writes only; no Zalo identity can be selected or deleted here.
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import { v7 as uuidv7 } from 'uuid';
import type { Tx } from '../../platform/db/index.js';
import { isPhoneTaken } from './customer-write.repository.js';

type PhoneIdentity = { id: string; bidx: Buffer; createdAt: string };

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
  const { rows } = await tx.execute<PhoneIdentity>(sql`SELECT id, value_bidx AS bidx,
      created_at::text AS "createdAt"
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

/** 0033 grants INSERT including created_at. Text preserves microseconds on replacement. */
async function insertPhoneIdentity(
  tx: Tx,
  input: { customerId: string; e164: string; bidx: Buffer; createdAt?: string | undefined },
): Promise<string> {
  const id = uuidv7();
  await tx.execute(sql`INSERT INTO customer_identities
      (id, tenant_id, customer_id, kind, value, value_bidx, created_at)
    VALUES (${id}::uuid, current_setting('app.tenant_id')::uuid, ${input.customerId}::uuid,
      'phone', ${input.e164}, ${input.bidx}, coalesce(${input.createdAt ?? null}::timestamptz, now()))`);
  return id;
}
/** A unique race rolls back only this write, including the old identity's deletion. */
export async function writePhoneIdentity(
  tx: Tx,
  input: Parameters<typeof insertPhoneIdentity>[1],
  previousId?: string,
): Promise<string | undefined> {
  await tx.execute(sql`SAVEPOINT customer_phone_write`);
  try {
    if (previousId !== undefined) await deletePhoneIdentity(tx, previousId);
    const id = await insertPhoneIdentity(tx, input);
    await tx.execute(sql`RELEASE SAVEPOINT customer_phone_write`);
    return id;
  } catch (error) {
    await tx.execute(sql`ROLLBACK TO SAVEPOINT customer_phone_write`);
    await tx.execute(sql`RELEASE SAVEPOINT customer_phone_write`);
    if (!isPhoneTaken(error)) throw error;
    return undefined;
  }
}
