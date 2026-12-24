// S15-14b; ADR 0003 M13, M17, M18; CLAUDE.md invariants 1, 4, 5, 8. Applies a Zalo globalId (g)
// to the owner of one account-scoped UID, inside the caller's withTenant (spa_app, RLS). The g lock
// precedes customer locks, taken in ascending id order. A clean provisional profile is merged into
// the g owner by the system (audit + outbox in the same transaction, ids only); any other pair is an
// id-only global_id conflict. The UID itself stays tied to its account. g is never logged.
import { sql, type SQL } from 'drizzle-orm';
import { sqlStateOf, type Tx } from '../../platform/db/index.js';
import { AuditWriter } from '../audit/audit-writer.js';
import { CUSTOMER_MERGED_EVENT, writeChatEvent } from '../chat/chat-events.js';
import { applyMerge, CLEAN_EXEMPT, CUSTOMER_LINKS } from './customer-merge.repository.js';
import { recordIdentityConflict } from './zalo-profile-link.js';

export type GlobalIdOutcome = 'attached' | 'same' | 'merged' | 'conflict';
const tenant = sql`current_setting('app.tenant_id')::uuid`;

export async function lockGlobalId(tx: Tx, globalId: string): Promise<void> {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(
    'cgid:' || ${tenant}::text || ':' || ${globalId}::text, 0))`);
}

/** The effective customer owning g, or null. */
export async function globalIdOwner(tx: Tx, globalId: string): Promise<string | null> {
  const { rows } = await tx.execute<{ id: string }>(sql`
    SELECT COALESCE(c.merged_into_id, c.id) AS id FROM customer_global_ids g
    JOIN customers c ON c.tenant_id = g.tenant_id AND c.id = g.customer_id
    WHERE g.tenant_id = ${tenant} AND g.global_id = ${globalId}`);
  return rows[0]?.id ?? null;
}

/** No ON CONFLICT: a unique violation (23505) is left to the caller, which re-reads the owner. */
export async function insertGlobalId(
  tx: Tx,
  input: { globalId: string; customerId: string; accountId: string },
): Promise<void> {
  await tx.execute(sql`INSERT INTO customer_global_ids
    (tenant_id, global_id, customer_id, source_channel_account_id)
    VALUES (${tenant}, ${input.globalId}, ${input.customerId}, ${input.accountId})`);
}

// Every lineage or union table of the registry blocks the automatic merge, so a table registered
// later blocks it too. Automatic assignees (assigned_by NULL) and their first-reply history rows
// do not: they are what the system itself writes on the first reply.
const exempt: readonly string[] = CLEAN_EXEMPT;
const BLOCKING = Object.entries(CUSTOMER_LINKS)
  .filter(([table, mode]) => (mode === 'lineage' || mode === 'union') && !exempt.includes(table))
  .map(([table]) => table);
const blockingRow = (table: string, id: SQL): SQL => {
  const where =
    table === 'customer_assignees'
      ? sql`customer_id = ${id} AND assigned_by IS NOT NULL`
      : table === 'customer_assignee_events'
        ? sql`customer_id = ${id} AND source <> 'self_first_reply'`
        : table === 'customer_identity_conflicts'
          ? sql`(customer_id = ${id} OR other_customer_id = ${id})`
          : table === 'customer_import_rows'
            ? // A match import that filled something; a preview alone changes no profile.
              sql`customer_id = ${id} AND cardinality(filled_fields) > 0`
            : sql`customer_id = ${id}`;
  return sql`EXISTS (SELECT 1 FROM ${sql.identifier(table)} WHERE ${where})`;
};

/** A provisional, unmerged profile holding only its one UID identity and its conversations. A
 * profile with a customer app account (S11-02a) is never clean. The caller holds the customer
 * lock. `ownGlobalId`: a globalId of its own does not count (it moves with a merge). */
export async function isCleanProvisional(
  tx: Tx,
  customerId: string,
  options: { ownGlobalId?: boolean } = {},
): Promise<boolean> {
  const id = sql`${customerId}::uuid`;
  const blocked = sql.join(
    BLOCKING.map((table) => blockingRow(table, id)),
    sql` OR `,
  );
  const { rows } = await tx.execute<{ clean: boolean }>(sql`
    SELECT (c.provisional AND c.merged_into_id IS NULL
      AND (SELECT count(*) FROM customer_identities WHERE customer_id = ${id}) = 1
      AND NOT EXISTS (SELECT 1 FROM customers WHERE merged_into_id = ${id})
      AND (${options.ownGlobalId === true}
        OR NOT EXISTS (SELECT 1 FROM customer_global_ids WHERE customer_id = ${id}))
      AND NOT EXISTS (SELECT 1 FROM customer_merges WHERE kept_customer_id = ${id})
      AND NOT EXISTS (SELECT 1 FROM customer_accounts WHERE customer_id = ${id})
      AND NOT (${blocked})) AS clean
    FROM customers c WHERE c.id = ${id}`);
  return rows[0]?.clean === true;
}

/** True when the customer holds a globalId other than `globalId`: another person on Zalo. */
export async function holdsOtherGlobalId(
  tx: Tx,
  customerId: string,
  globalId: string,
): Promise<boolean> {
  const { rows } = await tx.execute(sql`SELECT 1 FROM customer_global_ids
    WHERE customer_id = ${customerId}::uuid AND global_id <> ${globalId}`);
  return rows.length > 0;
}

/** The system merge of a clean provisional profile, audited and announced (ids only). */
async function mergeClean(tx: Tx, keptId: string, mergedId: string, audit: AuditWriter) {
  const { mergeId } = await applyMerge(tx, { keptId, mergedId, actor: { kind: 'system' } });
  await audit.record(tx, {
    action: 'customer.merged',
    actor: { kind: 'system' },
    objectId: keptId,
    after: { mergedCustomerId: mergedId, mergeId },
  });
  await writeChatEvent(tx, CUSTOMER_MERGED_EVENT, {
    keptCustomerId: keptId,
    mergedCustomerId: mergedId,
  });
}

/** M18, phone side: Zalo just said that the phone of `keptId` belongs to the UID (on `accountId`)
 * of `strangerId`. When that profile is only what the contact sweep created (zalo_sync, clean), it
 * joins the phone's customer, who would have received the UID had the sweep not run first. False,
 * with nothing written, for any other pair: the caller keeps its refusal or conflict. `globalId`: the
 * one Zalo returned with the UID, or null; two globalIds are two people (a phone changes hands), so
 * neither profile may hold another one and no third customer may own it. The caller holds the lock
 * of that globalId and no lock on other customers. */
export async function absorbSyncedStranger(
  tx: Tx,
  input: {
    keptId: string;
    strangerId: string;
    accountId: string;
    globalId: string | null;
    audit?: AuditWriter;
  },
): Promise<boolean> {
  const { keptId, strangerId, accountId, globalId } = input;
  if (keptId === strangerId) return false;
  const gOwner = globalId === null ? null : await globalIdOwner(tx, globalId);
  if (gOwner !== null && gOwner !== keptId && gOwner !== strangerId) return false;
  const locked = await tx.execute<{ id: string; source: string; merged: string | null }>(sql`
    SELECT id, source, merged_into_id AS merged FROM customers
    WHERE id IN (${keptId}::uuid, ${strangerId}::uuid) ORDER BY id FOR UPDATE`);
  if (locked.rows.length !== 2 || locked.rows.some((row) => row.merged !== null)) return false;
  if (locked.rows.find((row) => row.id === strangerId)?.source !== 'zalo_sync') return false;
  // Never a second UID on this account, nor a second globalId, for one customer.
  const clash = await tx.execute(sql`SELECT 1 FROM customer_identities
      WHERE customer_id = ${keptId}::uuid AND kind = 'zalo_uid' AND channel_account_id = ${accountId}
    UNION ALL SELECT 1 FROM customer_global_ids k JOIN customer_global_ids s
        ON s.tenant_id = k.tenant_id AND s.customer_id = ${strangerId}::uuid
      WHERE k.customer_id = ${keptId}::uuid`);
  if (clash.rows.length) return false;
  if (
    globalId !== null &&
    ((await holdsOtherGlobalId(tx, keptId, globalId)) ||
      (await holdsOtherGlobalId(tx, strangerId, globalId)))
  )
    return false;
  if (!(await isCleanProvisional(tx, strangerId, { ownGlobalId: true }))) return false;
  await mergeClean(tx, keptId, strangerId, input.audit ?? new AuditWriter());
  return true;
}

const effectiveOf = async (tx: Tx, customerId: string) =>
  (
    await tx.execute<{ id: string }>(sql`
    SELECT COALESCE(merged_into_id, id) AS id FROM customers WHERE id = ${customerId}::uuid`)
  ).rows[0]?.id ?? null;

/** M17/M18. The caller holds no customer lock yet. `customerId`: the profile the UID now belongs
 * to (the g owner after a merge, the UID owner otherwise). */
export async function applyGlobalId(
  tx: Tx,
  input: { globalId: string; accountId: string; uidOwner: string; audit: AuditWriter },
): Promise<{ outcome: GlobalIdOutcome; customerId: string }> {
  const { globalId, accountId, audit } = input;
  await lockGlobalId(tx, globalId);
  for (;;) {
    // Rollback releases the customer locks before re-reading a raced owner (sorted locks kept).
    await tx.execute(sql`SAVEPOINT global_id`);
    try {
      const gOwner = await globalIdOwner(tx, globalId);
      const uOwner = await effectiveOf(tx, input.uidOwner);
      if (uOwner === null) throw new Error('GLOBAL_ID_UID_OWNER_MISSING');
      const locked = await tx.execute<{ merged: string | null }>(sql`
        SELECT merged_into_id AS merged FROM customers
        WHERE id IN (${gOwner}::uuid, ${uOwner}::uuid) ORDER BY id FOR UPDATE`);
      if (
        locked.rows.some((row) => row.merged !== null) ||
        (await globalIdOwner(tx, globalId)) !== gOwner
      ) {
        await tx.execute(sql`ROLLBACK TO SAVEPOINT global_id`);
        await tx.execute(sql`RELEASE SAVEPOINT global_id`);
        continue;
      }
      let result: { outcome: GlobalIdOutcome; customerId: string };
      if (gOwner === null) {
        // The UID owner already holds a different g: never attach the new one, write nothing.
        // No conflict row: g rows follow merges (trigger customer_follows_merge), so the holder
        // is uOwner itself and the pair (uOwner, uOwner) breaks customer_identity_conflicts_distinct.
        const other = await tx.execute(sql`SELECT 1 FROM customer_global_ids g
          JOIN customers c ON c.tenant_id = g.tenant_id AND c.id = g.customer_id
          WHERE COALESCE(c.merged_into_id, c.id) = ${uOwner}::uuid`);
        if (other.rows.length) result = { outcome: 'conflict', customerId: uOwner };
        else {
          await insertGlobalId(tx, { globalId, customerId: uOwner, accountId });
          result = { outcome: 'attached', customerId: uOwner };
        }
      } else if (gOwner === uOwner) {
        result = { outcome: 'same', customerId: uOwner };
      } else if (await isCleanProvisional(tx, uOwner)) {
        await mergeClean(tx, gOwner, uOwner, audit);
        result = { outcome: 'merged', customerId: gOwner };
      } else {
        await recordIdentityConflict(tx, {
          kind: 'global_id',
          customerId: uOwner,
          otherCustomerId: gOwner,
          channelAccountId: accountId,
        });
        result = { outcome: 'conflict', customerId: uOwner };
      }
      await tx.execute(sql`RELEASE SAVEPOINT global_id`);
      return result;
    } catch (error) {
      if (sqlStateOf(error) !== '23505') throw error;
      await tx.execute(sql`ROLLBACK TO SAVEPOINT global_id`);
      await tx.execute(sql`RELEASE SAVEPOINT global_id`);
    }
  }
}
