// S15-15e (A17, ADR 0003 M13/M17; CLAUDE.md invariants 1, 4, 5, 6): friend rows of channel_contacts
// become CRM customers only through the shared S15-14 path (findOrCreateCustomer) and only when the
// friend carries a globalId (owner decision 10/12/2026: no globalId, no customer, no guess). Such
// customers have source zalo_sync, which is never a new-customer campaign source. Runs as spa_app in
// withTenant; one transaction per contact with the lock order account -> contact row -> cgid
// (applyGlobalId or the g branch of findOrCreateCustomer) -> customers (ascending id).
// S15-22a: a UID that already has a customer gets the friend globalId through applyGlobalId (attach,
// system merge of a clean provisional, or conflict), as the profile sweep does (S15-14b).
// Logs carry the contact id and a code only: never the UID, globalId or a name.
import { sql } from 'drizzle-orm';
import { v5 as uuidv5 } from 'uuid';
import { createLogger, type DestinationStream, type LogLevel } from '@spamkt/logger';
import { sqlStateOf, withTenant, type Tx } from '../../../platform/db/index.js';
import { enqueue } from '../../../platform/queue/index.js';
import { AuditWriter } from '../../audit/audit-writer.js';
import { findOrCreateCustomer } from '../../chat/inbound/thread.repository.js';
import { applyGlobalId } from '../../customer/customer-global-id.js';
import { lockAccount } from './ingest.js';

export const CONTACT_SWEEP_JOB = 'channel.contact_sweep';
export const CONTACT_SWEEP_BATCH = 50;
/** A run that filled its batch continues after this delay; an idle tenant is re-armed by status. */
export const CONTACT_SWEEP_MORE_MS = 5_000;
/** One armed sweep per tenant per bucket (the jobId is fixed inside a bucket). */
export const CONTACT_SWEEP_BUCKET_MS = 600_000;
const NAMESPACE = '5b0f6f43-8f0e-4c9a-a3a1-2f7d0c6e9b15';

export const createContactSweepLogger = (level: LogLevel, destination?: DestinationStream) =>
  createLogger<'channel.contact_sweep', { contactId?: unknown; code?: unknown }>(
    level,
    destination,
    {
      service: 'worker',
      messages: ['channel.contact_sweep'],
      fields: { contactId: 'uuid', code: 'code' },
    },
  );
const defaultLogger = createContactSweepLogger('info');

type Candidate = { id: string; accountId: string; uid: string; name: string | null; g: string };
type AliasCandidate = { id: string; accountId: string };
// The predicates of a friend that may become a customer (re-checked under the row lock).
const QUALIFIES = sql`c.kind = 'user' AND c.is_friend AND c.global_id IS NOT NULL
  AND c.customer_id IS NULL AND c.excluded_at IS NULL AND c.gone_at IS NULL
  AND a.lifecycle = 'active' AND a.kind = 'zalo_personal'`;
// A contact of a known customer whose alias changed since the API last applied it to
// customers.nickname: a linked friend, or anyone (friend or not) whose UID identifies a customer on
// that account. A customer created after the sync is still unmarked, so it is picked up.
// Gone/excluded rows stay eligible so removing a friend or excluding them recomputes the fallback.
const ALIAS_DIRTY = sql`c.kind = 'user' AND c.alias_synced_at IS DISTINCT FROM c.updated_at
  AND (c.customer_id IS NOT NULL OR ((c.alias_name IS NOT NULL OR c.alias_synced_at IS NOT NULL) AND EXISTS (
    SELECT 1 FROM customer_identities i WHERE i.tenant_id = c.tenant_id
      AND i.channel_account_id = c.channel_account_id AND i.kind = 'zalo_uid'
      AND i.value = c.external_id)))`;

export async function processContactCustomers(
  tenantId: string,
  options: {
    limit?: number;
    logger?: ReturnType<typeof createContactSweepLogger>;
    audit?: AuditWriter;
  } = {},
): Promise<{ processed: number; linked: number; failed: number; more: boolean }> {
  const limit = Math.max(1, Math.floor(options.limit ?? CONTACT_SWEEP_BATCH));
  const logger = options.logger ?? defaultLogger;
  const audit = options.audit ?? new AuditWriter();
  const candidates = await withTenant(
    tenantId,
    async (tx) =>
      (
        await tx.execute<Candidate>(sql`SELECT c.id, c.channel_account_id AS "accountId",
          c.external_id AS uid, c.display_name AS name, c.global_id AS g
        FROM channel_contacts c JOIN channel_accounts a
          ON a.tenant_id = c.tenant_id AND a.id = c.channel_account_id
        WHERE ${QUALIFIES}
        -- A failed row moves to the back (updated_at bumped), so durable failures never starve the rest.
        ORDER BY c.updated_at, c.channel_account_id, c.id LIMIT ${limit}`)
      ).rows,
  );
  let linked = 0;
  let failed = 0;
  for (const candidate of candidates) {
    try {
      if (await withTenant(tenantId, (tx) => linkContact(tx, candidate, audit))) linked += 1;
    } catch (error) {
      failed += 1;
      logger.warn('channel.contact_sweep', {
        contactId: candidate.id,
        code: sqlStateOf(error) ?? 'CONTACT_LINK_FAILED',
      });
      try {
        await withTenant(tenantId, (tx) =>
          tx.execute(
            sql`UPDATE channel_contacts SET updated_at = now() WHERE id = ${candidate.id}`,
          ),
        );
      } catch (bumpError) {
        logger.warn('channel.contact_sweep', {
          contactId: candidate.id,
          code: sqlStateOf(bumpError) ?? 'CONTACT_ROTATE_FAILED',
        });
      }
    }
  }
  // S29-01: apply each linked friend's Zalo alias (or fallback when it was removed) to the
  // customer's nickname. A dirty marker is alias_synced_at differing from updated_at.
  const aliasRows = await withTenant(
    tenantId,
    async (tx) =>
      (
        await tx.execute<AliasCandidate>(sql`SELECT c.id, c.channel_account_id AS "accountId"
          FROM channel_contacts c JOIN channel_accounts a
            ON a.tenant_id = c.tenant_id AND a.id = c.channel_account_id
          WHERE ${ALIAS_DIRTY} AND a.lifecycle = 'active' AND a.kind = 'zalo_personal'
          ORDER BY c.updated_at, c.channel_account_id, c.id LIMIT ${limit}`)
      ).rows,
  );
  let aliasFailed = 0;
  for (const row of aliasRows) {
    try {
      await withTenant(tenantId, (tx) => syncContactAlias(tx, row));
    } catch (error) {
      aliasFailed += 1;
      failed += 1;
      logger.warn('channel.contact_sweep', {
        contactId: row.id,
        code: sqlStateOf(error) ?? 'CONTACT_ALIAS_FAILED',
      });
      try {
        await withTenant(tenantId, (tx) =>
          tx.execute(sql`UPDATE channel_contacts SET updated_at = now() WHERE id = ${row.id}`),
        );
      } catch (bumpError) {
        logger.warn('channel.contact_sweep', {
          contactId: row.id,
          code: sqlStateOf(bumpError) ?? 'CONTACT_ROTATE_FAILED',
        });
      }
    }
  }
  // A full batch that only failed does not spin every 5 s; the next bucket retries it.
  const more =
    (candidates.length === limit && failed - aliasFailed < candidates.length) ||
    (aliasRows.length === limit && aliasFailed < aliasRows.length);
  return { processed: candidates.length + aliasRows.length, linked, failed, more };
}

async function linkContact(tx: Tx, candidate: Candidate, audit: AuditWriter): Promise<boolean> {
  // Lock order as ingest: account (FOR NO KEY UPDATE serializes identity creation per account),
  // then the g lock and customers inside findOrCreateCustomer.
  const account = await lockAccount(tx, candidate.accountId, 'event');
  if (account.lifecycle !== 'active' || account.kind !== 'zalo_personal') return false;
  const current = await tx.execute<Omit<Candidate, 'accountId'>>(sql`SELECT c.id,
      c.external_id AS uid, c.display_name AS name, c.global_id AS g
    FROM channel_contacts c JOIN channel_accounts a
      ON a.tenant_id = c.tenant_id AND a.id = c.channel_account_id
    WHERE c.id = ${candidate.id} AND ${QUALIFIES} FOR UPDATE OF c`);
  const contact = current.rows[0];
  // Linked, excluded, gone or unfriended since the read: nothing to do.
  if (!contact) return false;
  // A UID that already has a customer: findOrCreateCustomer ignores g for it, so apply it here
  // (M17/M18). Errors are not caught: the per-contact transaction rolls back, the contact stays
  // unlinked and the caller logs the code and rotates it. A new UID takes the g branch of
  // findOrCreateCustomer instead.
  const owner = (
    await tx.execute<{ id: string }>(sql`SELECT customer_id AS id FROM customer_identities
      WHERE channel_account_id = ${account.id} AND kind = 'zalo_uid' AND value = ${contact.uid}`)
  ).rows[0];
  if (owner)
    await applyGlobalId(tx, {
      globalId: contact.g,
      accountId: account.id,
      uidOwner: owner.id,
      audit,
    });
  const customerId = await findOrCreateCustomer(
    tx,
    account,
    contact.uid,
    contact.name,
    null,
    contact.g,
    'zalo_sync',
  );
  // Last write: a linked contact row makes the customer "not clean" and would block the merge.
  await tx.execute(sql`UPDATE channel_contacts SET customer_id = ${customerId},
    alias_synced_at = now(), updated_at = now() WHERE id = ${contact.id}`);
  await syncCustomerNickname(tx, customerId);
  return true;
}

/** Recompute one customer's nickname from its active linked friend contacts: newest synced
 * non-empty alias wins; none clears it. Never bumps version (background alias sync). */
export async function syncCustomerNickname(tx: Tx, customerId: string): Promise<void> {
  // Two lookups that each start from the customer: an OR over both would scan every contact.
  const desired = await tx.execute<{
    nickname: string | null;
  }>(sql`SELECT NULLIF(btrim(c.alias_name), '') AS nickname
    FROM (
      SELECT d.* FROM channel_contacts d
      WHERE d.tenant_id = current_setting('app.tenant_id')::uuid AND d.customer_id = ${customerId}
      UNION ALL
      SELECT u.* FROM customers k
      JOIN customer_identities i ON i.tenant_id = k.tenant_id AND i.customer_id = k.id
        AND i.kind = 'zalo_uid'
      JOIN channel_contacts u ON u.tenant_id = i.tenant_id
        AND u.channel_account_id = i.channel_account_id AND u.kind = 'user'
        AND u.external_id = i.value
      WHERE k.tenant_id = current_setting('app.tenant_id')::uuid
        AND (k.id = ${customerId} OR k.merged_into_id = ${customerId})
    ) c
    JOIN channel_accounts a ON a.tenant_id = c.tenant_id AND a.id = c.channel_account_id
      AND a.lifecycle = 'active'
    WHERE c.kind = 'user' AND c.alias_name IS NOT NULL AND c.gone_at IS NULL
      AND c.excluded_at IS NULL
    ORDER BY c.alias_changed_at DESC NULLS LAST, c.last_synced_at DESC, c.id DESC LIMIT 1`);
  const nickname = desired.rows[0]?.nickname ?? null;
  await tx.execute(sql`UPDATE customers SET nickname = ${nickname}, updated_at = now()
    WHERE id = ${customerId} AND nickname IS DISTINCT FROM ${nickname}`);
}

/** A removed account's aliases no longer name anyone: recompute the customers it named. Runs in
 * the removing transaction, after the account is marked removed. */
export async function recomputeNicknamesOfAccount(tx: Tx, accountId: string): Promise<void> {
  const affected = await tx.execute<{ id: string }>(sql`SELECT k.id FROM customers k
    WHERE k.nickname IS NOT NULL AND (EXISTS (SELECT 1 FROM channel_contacts c
        WHERE c.channel_account_id = ${accountId} AND c.customer_id = k.id)
      OR EXISTS (SELECT 1 FROM customer_identities i
        WHERE i.channel_account_id = ${accountId} AND i.customer_id = k.id AND i.kind = 'zalo_uid'))
    ORDER BY k.id FOR NO KEY UPDATE OF k`);
  if (affected.rows.length === 0) return;
  // One statement for all of them: an account may have named thousands of customers.
  const ids = sql.join(
    affected.rows.map((r) => sql`${r.id}::uuid`),
    sql`, `,
  );
  await tx.execute(sql`WITH named AS (
      SELECT c.customer_id AS id, c.alias_name, c.alias_changed_at, c.last_synced_at,
        c.id AS contact_id, c.channel_account_id
      FROM channel_contacts c
      WHERE c.kind = 'user' AND c.alias_name IS NOT NULL AND c.gone_at IS NULL
        AND c.excluded_at IS NULL AND c.customer_id IS NOT NULL
      UNION ALL
      SELECT COALESCE(k.merged_into_id, k.id), c.alias_name, c.alias_changed_at,
        c.last_synced_at, c.id, c.channel_account_id
      FROM channel_contacts c
      JOIN customer_identities i ON i.tenant_id = c.tenant_id
        AND i.channel_account_id = c.channel_account_id AND i.kind = 'zalo_uid'
        AND i.value = c.external_id
      JOIN customers k ON k.tenant_id = i.tenant_id AND k.id = i.customer_id
      WHERE c.kind = 'user' AND c.alias_name IS NOT NULL AND c.gone_at IS NULL
        AND c.excluded_at IS NULL
    ), latest AS (
      SELECT DISTINCT ON (n.id) n.id, NULLIF(btrim(n.alias_name), '') AS nickname
      FROM named n
      JOIN channel_accounts a ON a.id = n.channel_account_id AND a.lifecycle = 'active'
      ORDER BY n.id, n.alias_changed_at DESC NULLS LAST, n.last_synced_at DESC, n.contact_id DESC
    ), wanted AS (
      SELECT k.id, l.nickname FROM customers k LEFT JOIN latest l ON l.id = k.id
      WHERE k.id IN (${ids})
    )
    UPDATE customers k SET nickname = w.nickname, updated_at = now() FROM wanted w
    WHERE k.id = w.id AND k.nickname IS DISTINCT FROM w.nickname`);
}

/** Apply one dirty contact's alias change. Lock order: account -> customer -> contact, customers
 * before contacts as the manual merge does. */
async function syncContactAlias(tx: Tx, row: AliasCandidate): Promise<boolean> {
  const account = await lockAccount(tx, row.accountId, 'event');
  if (account.lifecycle !== 'active' || account.kind !== 'zalo_personal') return false;
  const current = await tx.execute<{
    customerId: string | null;
  }>(sql`SELECT COALESCE(c.customer_id, (
      SELECT COALESCE(k.merged_into_id, k.id) FROM customer_identities i
      JOIN customers k ON k.tenant_id = i.tenant_id AND k.id = i.customer_id
      WHERE i.tenant_id = c.tenant_id AND i.channel_account_id = c.channel_account_id
        AND i.kind = 'zalo_uid' AND i.value = c.external_id)) AS "customerId"
    FROM channel_contacts c JOIN channel_accounts a
      ON a.tenant_id = c.tenant_id AND a.id = c.channel_account_id
    WHERE c.id = ${row.id} AND ${ALIAS_DIRTY}
      AND a.lifecycle = 'active' AND a.kind = 'zalo_personal'`);
  const contact = current.rows[0];
  if (!contact?.customerId) return false;
  await tx.execute(sql`SELECT 1 FROM customers WHERE id = ${contact.customerId} FOR NO KEY UPDATE`);
  // Re-read under the contact lock: a merge that won the race moved the contact, so leave the row
  // dirty for the next sweep.
  const locked = await tx.execute<{ customerId: string | null }>(sql`SELECT customer_id
    AS "customerId" FROM channel_contacts WHERE id = ${row.id} FOR UPDATE`);
  const linkedTo = locked.rows[0]?.customerId ?? null;
  if (linkedTo !== null && linkedTo !== contact.customerId) return false;
  await syncCustomerNickname(tx, contact.customerId);
  await tx.execute(
    sql`UPDATE channel_contacts SET alias_synced_at = updated_at WHERE id = ${row.id}`,
  );
  return true;
}

/** Arms one sweep for the tenant in the current bucket when `accountId` has a friend waiting.
 * Called from status ingest (connect and liveness probes); a fixed jobId per bucket keeps one job. */
export async function armContactSweep(tx: Tx, tenantId: string, accountId: string): Promise<void> {
  const waiting = await tx.execute(sql`SELECT 1 FROM channel_contacts c JOIN channel_accounts a
      ON a.tenant_id = c.tenant_id AND a.id = c.channel_account_id
    WHERE c.channel_account_id = ${accountId}
      AND ((${QUALIFIES}) OR (${ALIAS_DIRTY} AND a.lifecycle = 'active' AND a.kind = 'zalo_personal'))
    LIMIT 1`);
  if (!waiting.rows.length) return;
  const bucket = Math.floor(Date.now() / CONTACT_SWEEP_BUCKET_MS);
  await enqueue(tx, { tenantId, type: CONTACT_SWEEP_JOB, version: 1, data: {} }, undefined, {
    jobId: uuidv5(`${tenantId.toLowerCase()}/${bucket}`, NAMESPACE),
  });
}
