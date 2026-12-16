import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { sqlStateOf, type Tx } from '../../platform/db/index.js';
import { enqueue } from '../../platform/queue/index.js';

export type PhoneHint = { phone: string; bidx: Buffer };
export type PhoneLinkOutcome =
  | 'use_owner'
  | 'create_with_phone'
  | 'add_phone'
  | 'kept'
  | 'same'
  | 'conflict_phone'
  | 'conflict_uid';
const tenant = sql`current_setting('app.tenant_id')::uuid`;
export const phoneOwner = async (tx: Tx, bidx: Buffer) =>
  (
    await tx.execute<{ id: string }>(sql`
  SELECT COALESCE(c.merged_into_id, c.id) AS id FROM customer_identities i
  JOIN customers c ON c.tenant_id = i.tenant_id AND c.id = i.customer_id
  WHERE i.kind = 'phone' AND i.value_bidx = ${bidx}`)
  ).rows[0]?.id ?? null;
export async function insertProfilePhone(tx: Tx, customerId: string, hint: PhoneHint) {
  await tx.execute(sql`INSERT INTO customer_identities (id, tenant_id, customer_id, kind, value, value_bidx)
    VALUES (${uuidv7()}, ${tenant}, ${customerId}, 'phone', ${hint.phone}, ${hint.bidx})`);
}

/** M17 cphone lock; re-taking it in the same transaction is a no-op. */
export async function lockProfilePhone(tx: Tx, bidx: Buffer) {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(
    'cphone:' || ${tenant}::text || ':' || encode(${bidx}::bytea, 'hex'), 0))`);
}

/** M17: account (ingest only) -> cphone -> effective customers in ascending id order. */
export async function linkZaloPhone(
  tx: Tx,
  input: PhoneHint & { accountId: string; uidOwner: string | null },
): Promise<{ outcome: PhoneLinkOutcome; customerId: string | null }> {
  await lockProfilePhone(tx, input.bidx);
  for (;;) {
    // Rollback releases customer locks before re-reading a raced owner, preserving sorted locks.
    await tx.execute(sql`SAVEPOINT profile_phone`);
    try {
      const pOwner = await phoneOwner(tx, input.bidx);
      const uidOwner =
        (
          await tx.execute<{ id: string }>(sql`
        SELECT COALESCE(merged_into_id, id) AS id FROM customers WHERE id = ${input.uidOwner}::uuid`)
        ).rows[0]?.id ?? null;
      const locked = await tx.execute<{ merged: string | null }>(sql`
        SELECT merged_into_id AS merged FROM customers WHERE id IN (${pOwner}::uuid, ${uidOwner}::uuid)
        ORDER BY id FOR UPDATE`);
      if (
        locked.rows.some((row) => row.merged !== null) ||
        (await phoneOwner(tx, input.bidx)) !== pOwner
      ) {
        await tx.execute(sql`ROLLBACK TO SAVEPOINT profile_phone`);
        await tx.execute(sql`RELEASE SAVEPOINT profile_phone`);
        continue;
      }
      let outcome: PhoneLinkOutcome;
      if (pOwner) {
        if (uidOwner) {
          outcome = pOwner === uidOwner ? 'same' : 'conflict_phone';
          if (outcome === 'conflict_phone')
            await recordIdentityConflict(tx, {
              kind: 'phone',
              customerId: uidOwner,
              otherCustomerId: pOwner,
              channelAccountId: input.accountId,
            });
        } else {
          const occupied = await tx.execute(sql`SELECT 1 FROM customer_identities i
            JOIN customers c ON c.tenant_id = i.tenant_id AND c.id = i.customer_id
            WHERE COALESCE(c.merged_into_id, c.id) = ${pOwner} AND i.kind = 'zalo_uid'
              AND i.channel_account_id = ${input.accountId}`);
          outcome = occupied.rows.length ? 'conflict_uid' : 'use_owner';
        }
      } else if (uidOwner) {
        const existing = await tx.execute(sql`SELECT 1 FROM customer_identities i
          JOIN customers c ON c.tenant_id = i.tenant_id AND c.id = i.customer_id
          WHERE COALESCE(c.merged_into_id, c.id) = ${uidOwner} AND i.kind = 'phone'`);
        outcome = existing.rows.length ? 'kept' : 'add_phone';
        if (outcome === 'add_phone') await insertProfilePhone(tx, uidOwner, input);
      } else outcome = 'create_with_phone';
      await tx.execute(sql`RELEASE SAVEPOINT profile_phone`);
      return { outcome, customerId: uidOwner ?? pOwner };
    } catch (error) {
      if (sqlStateOf(error) !== '23505') throw error;
      await tx.execute(sql`ROLLBACK TO SAVEPOINT profile_phone`);
      await tx.execute(sql`RELEASE SAVEPOINT profile_phone`);
    }
  }
}

export async function recordIdentityConflict(
  tx: Tx,
  input: {
    kind: 'phone' | 'uid' | 'global_id';
    customerId: string;
    otherCustomerId: string;
    channelAccountId: string | null;
  },
) {
  await tx.execute(sql`INSERT INTO customer_identity_conflicts
    (id, tenant_id, kind, customer_id, other_customer_id, channel_account_id)
    VALUES (${uuidv7()}, ${tenant}, ${input.kind}, ${input.customerId}, ${input.otherCustomerId}, ${input.channelAccountId}::uuid)
    ON CONFLICT (tenant_id, kind, customer_id, other_customer_id) WHERE status = 'open' DO NOTHING`);
}
export async function markProfileLookup(
  tx: Tx,
  input: {
    accountId: string;
    uid: string;
    status: 'pending' | 'done' | 'missing' | 'failed';
    attempts?: number;
    nextAttemptAt?: Date;
    lastError?: string | null;
  },
) {
  const row = await tx.execute<{ tenantId: string }>(sql`INSERT INTO zalo_profile_lookups
    (tenant_id, channel_account_id, uid, status, attempts, next_attempt_at, last_error)
    VALUES (${tenant}, ${input.accountId}, ${input.uid}, ${input.status}, ${input.attempts ?? 0},
      COALESCE(${input.nextAttemptAt?.toISOString() ?? null}::timestamptz, now()), ${input.lastError ?? null})
    ON CONFLICT (tenant_id, channel_account_id, uid) DO UPDATE SET status = EXCLUDED.status,
      attempts = COALESCE(${input.attempts ?? null}::int, zalo_profile_lookups.attempts),
      next_attempt_at = EXCLUDED.next_attempt_at, last_error = EXCLUDED.last_error, updated_at = now()
    RETURNING tenant_id AS "tenantId"`);
  // New UIDs and message-triggered retries arm a job; backoff attempts reuse the running job.
  if (input.status === 'pending' && (input.attempts ?? 0) === 0)
    await enqueue(tx, {
      tenantId: row.rows[0]!.tenantId,
      type: 'channel.profile_sweep',
      version: 1,
      data: {},
    });
}
