// S15-15e (A17, ADR 0003 M13/M17; CLAUDE.md invariants 1, 4, 5, 6): friend rows of channel_contacts
// become CRM customers only through the shared S15-14 path (findOrCreateCustomer) and only when the
// friend carries a globalId (owner decision 10/12/2026: no globalId, no customer, no guess). Such
// customers have source zalo_sync, which is never a new-customer campaign source. Runs as spa_app in
// withTenant; one transaction per contact with the lock order account -> contact row -> cgid
// (applyGlobalId or the g branch of findOrCreateCustomer) -> customers (ascending id).
// S15-22a: a UID that already has a customer gets the friend globalId through applyGlobalId (attach,
// system merge of a clean provisional, or conflict), as the profile sweep does (S15-14b).
// A phone of the friend list goes to the linked customer through linkZaloPhone, as in the profile sweep:
// add it, keep the phone the customer has, or record a conflict (never a merge).
// People the spa named (alias) without being friends (owner decision 24/12/2026) have no globalId in
// the friend list, so they take the path of a stranger who writes: a provisional zalo_sync customer
// for the UID, then a profile lookup whose globalId merges it into the same person of another account.
// Logs carry the contact id and a code only: never the UID, globalId, phone or a name.
import { syncCustomerNickname } from '../../customer/customer-nickname.js';
import { sql } from 'drizzle-orm';
import { v5 as uuidv5 } from 'uuid';
import { ZALO_PROFILE_BATCH_MAX } from '@spamkt/shared';
import { createLogger, type DestinationStream, type LogLevel } from '@spamkt/logger';
import { sqlStateOf, withTenant, type Tx } from '../../../platform/db/index.js';
import { enqueue } from '../../../platform/queue/index.js';
import type { CryptoService } from '../../../platform/crypto/crypto.service.js';
import { AuditWriter } from '../../audit/audit-writer.js';
import { findOrCreateCustomer } from '../../chat/inbound/thread.repository.js';
import {
  applyGlobalId,
  holdsOtherGlobalId,
  lockGlobalId,
} from '../../customer/customer-global-id.js';
import { phoneBlindIndex } from '../../customer/customer-write.service.js';
import {
  linkZaloPhone,
  lockProfilePhone,
  phoneOwner,
  type PhoneHint,
} from '../../customer/zalo-profile-link.js';
import { lockAccount } from './ingest.js';
import { contactBlockedSql } from '../blocked-contacts.js';
import { STRANGER_SLOT_S } from './profile-sweep.js';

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
  AND a.lifecycle = 'active' AND a.kind = 'zalo_personal' AND NOT ${contactBlockedSql('c')}`;
// A contact of a known customer whose alias changed since the API last applied it to
// customers.nickname: a linked friend, or anyone (friend or not) whose UID identifies a customer on
// that account. A customer created after the sync is still unmarked, so it is picked up.
// Gone/excluded rows stay eligible so removing a friend or excluding them recomputes the fallback.
const ALIAS_DIRTY = sql`c.kind = 'user' AND c.alias_synced_at IS DISTINCT FROM c.updated_at
  AND (c.customer_id IS NOT NULL OR ((c.alias_name IS NOT NULL OR c.alias_synced_at IS NOT NULL) AND EXISTS (
    SELECT 1 FROM customer_identities i WHERE i.tenant_id = c.tenant_id
      AND i.channel_account_id = c.channel_account_id AND i.kind = 'zalo_uid'
      AND i.value = c.external_id)))`;
// Someone named by the spa who is not a friend and has no customer on this account yet.
const NAMED_STRANGER = sql`c.kind = 'user' AND NOT ${contactBlockedSql('c')} AND NOT c.is_friend AND c.alias_name IS NOT NULL
  AND c.customer_id IS NULL AND c.excluded_at IS NULL AND c.gone_at IS NULL
  AND a.lifecycle = 'active' AND a.kind = 'zalo_personal' AND NOT EXISTS (
    SELECT 1 FROM customer_identities i WHERE i.tenant_id = c.tenant_id
      AND i.channel_account_id = c.channel_account_id AND i.kind = 'zalo_uid'
      AND i.value = c.external_id)`;
/** Their lookups are due in slots (STRANGER_SLOT_S). The rows of a slot share one due time (one call
 * takes them all) and leave room for customers who write meanwhile. */
const STRANGERS_PER_SLOT = ZALO_PROFILE_BATCH_MAX - 5;
// A phone the API has not offered to the linked customer yet. Linked rows only: the globalId step
// (which may merge a clean provisional customer) always comes before the phone (M18).
const PHONE_DIRTY = sql`c.kind = 'user' AND c.customer_id IS NOT NULL AND c.phone IS NOT NULL
  AND c.phone_synced_at IS DISTINCT FROM c.phone_changed_at
  AND c.excluded_at IS NULL AND c.gone_at IS NULL
  AND a.lifecycle = 'active' AND a.kind = 'zalo_personal'`;

export async function processContactCustomers(
  tenantId: string,
  options: {
    crypto: CryptoService;
    limit?: number;
    logger?: ReturnType<typeof createContactSweepLogger>;
    audit?: AuditWriter;
  },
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
      if (
        await withTenant(tenantId, (tx) =>
          linkContact(tx, tenantId, candidate, audit, options.crypto),
        )
      )
        linked += 1;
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
  const strangers = await withTenant(
    tenantId,
    async (tx) =>
      (
        await tx.execute<AliasCandidate>(sql`SELECT c.id, c.channel_account_id AS "accountId"
          FROM channel_contacts c JOIN channel_accounts a
            ON a.tenant_id = c.tenant_id AND a.id = c.channel_account_id
          WHERE ${NAMED_STRANGER}
          ORDER BY c.updated_at, c.channel_account_id, c.id LIMIT ${limit}`)
      ).rows,
  );
  const strangersFailed = await eachRow(
    tenantId,
    strangers,
    logger,
    'CONTACT_CREATE_FAILED',
    (tx, row) => createStranger(tx, tenantId, row),
  );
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
  // After the links above, so a friend linked in this run gets the phone in the same run.
  const phoneRows = await withTenant(
    tenantId,
    async (tx) =>
      (
        await tx.execute<AliasCandidate>(sql`SELECT c.id, c.channel_account_id AS "accountId"
          FROM channel_contacts c JOIN channel_accounts a
            ON a.tenant_id = c.tenant_id AND a.id = c.channel_account_id
          WHERE ${PHONE_DIRTY}
          ORDER BY c.updated_at, c.channel_account_id, c.id LIMIT ${limit}`)
      ).rows,
  );
  const phoneFailed = await eachRow(
    tenantId,
    phoneRows,
    logger,
    'CONTACT_PHONE_FAILED',
    (tx, row) => syncContactPhone(tx, tenantId, row, options.crypto),
  );
  failed += phoneFailed;
  const linkFailed = failed - aliasFailed - phoneFailed;
  failed += strangersFailed;
  // A full batch that only failed does not spin every 5 s; the next bucket retries it.
  const more =
    (candidates.length === limit && linkFailed < candidates.length) ||
    (strangers.length === limit && strangersFailed < strangers.length) ||
    (aliasRows.length === limit && aliasFailed < aliasRows.length) ||
    (phoneRows.length === limit && phoneFailed < phoneRows.length);
  return {
    processed: candidates.length + strangers.length + aliasRows.length + phoneRows.length,
    linked,
    failed,
    more,
  };
}

/** One transaction per row; a failed row is logged by code and moves to the back. The failures. */
async function eachRow(
  tenantId: string,
  rows: readonly AliasCandidate[],
  logger: ReturnType<typeof createContactSweepLogger>,
  fallback: string,
  run: (tx: Tx, row: AliasCandidate) => Promise<void>,
): Promise<number> {
  let failures = 0;
  for (const row of rows) {
    try {
      await withTenant(tenantId, (tx) => run(tx, row));
    } catch (error) {
      failures += 1;
      logger.warn('channel.contact_sweep', {
        contactId: row.id,
        code: sqlStateOf(error) ?? fallback,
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
  return failures;
}

/** A provisional customer for one named stranger, plus a pending profile lookup. The contact row
 * stays unlinked: only an unlinked row brings the globalId along (linkContact) when they become a
 * friend later. The alias reaches the customer through the UID. */
async function createStranger(tx: Tx, tenantId: string, row: AliasCandidate): Promise<void> {
  const account = await lockAccount(tx, row.accountId, 'event');
  const contact = (
    await tx.execute<{ uid: string; name: string | null; g: string | null }>(sql`SELECT
        c.external_id AS uid, c.display_name AS name, c.global_id AS g
      FROM channel_contacts c JOIN channel_accounts a
        ON a.tenant_id = c.tenant_id AND a.id = c.channel_account_id
      WHERE c.id = ${row.id} AND ${NAMED_STRANGER}`)
  ).rows[0];
  if (!contact) return;
  await findOrCreateCustomer(tx, account, contact.uid, contact.name, null, contact.g, 'zalo_sync');
  // Not markProfileLookup: it is due now and starts one self-repeating job per row (thousands here).
  await tx.execute(sql`INSERT INTO zalo_profile_lookups
      (tenant_id, channel_account_id, uid, status, next_attempt_at)
    SELECT current_setting('app.tenant_id')::uuid, ${account.id}, ${contact.uid}, 'pending',
      to_timestamp(${STRANGER_SLOT_S}::int * (2 + floor(extract(epoch FROM now()) / ${STRANGER_SLOT_S}::int)
        + count(*)::int / ${STRANGERS_PER_SLOT}::int))
    FROM zalo_profile_lookups WHERE channel_account_id = ${account.id}
      AND status = 'pending' AND next_attempt_at > now()
    ON CONFLICT (tenant_id, channel_account_id, uid) DO NOTHING`);
  // Same transaction as the lookup, so none waits without a job. One job per bucket: it repeats
  // itself while lookups are pending, and the slot above is always past the end of the bucket.
  const bucket = Math.floor(Date.now() / CONTACT_SWEEP_BUCKET_MS);
  await enqueue(tx, { tenantId, type: 'channel.profile_sweep', version: 1, data: {} }, undefined, {
    jobId: uuidv5(`profile/${tenantId.toLowerCase()}/${bucket}`, NAMESPACE),
  });
}

/** The phone of a friend new to the CRM, as a hint to join the customer who has it (M17), or null
 * when that customer is another person on Zalo (another globalId): the phone step then records the
 * conflict. Locks cgid -> cphone, re-taken by findOrCreateCustomer. */
async function friendPhoneHint(
  tx: Tx,
  tenantId: string,
  contact: { g: string; phone: string },
  crypto: CryptoService,
): Promise<PhoneHint | null> {
  await lockGlobalId(tx, contact.g);
  const bidx = await phoneBlindIndex(crypto, tx, tenantId, contact.phone);
  await lockProfilePhone(tx, bidx);
  const holder = await phoneOwner(tx, bidx);
  if (holder !== null && (await holdsOtherGlobalId(tx, holder, contact.g))) return null;
  return { phone: contact.phone, bidx };
}

async function linkContact(
  tx: Tx,
  tenantId: string,
  candidate: Candidate,
  audit: AuditWriter,
  crypto: CryptoService,
): Promise<boolean> {
  // Lock order as ingest: account (FOR NO KEY UPDATE serializes identity creation per account),
  // then the g lock and customers inside findOrCreateCustomer.
  const account = await lockAccount(tx, candidate.accountId, 'event');
  if (account.lifecycle !== 'active' || account.kind !== 'zalo_personal') return false;
  const current = await tx.execute<
    Omit<Candidate, 'accountId'> & { phone: string | null }
  >(sql`SELECT
      c.id, c.external_id AS uid, c.display_name AS name, c.global_id AS g, c.phone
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
    // As for a message (M17): a friend new to the CRM joins the customer who has their phone.
    !owner && contact.phone
      ? await friendPhoneHint(tx, tenantId, { g: contact.g, phone: contact.phone }, crypto)
      : null,
    contact.g,
    'zalo_sync',
  );
  // Last write: a linked contact row makes the customer "not clean" and would block the merge.
  await tx.execute(sql`UPDATE channel_contacts SET customer_id = ${customerId},
    alias_synced_at = now(), updated_at = now() WHERE id = ${contact.id}`);
  await syncCustomerNickname(tx, customerId);
  return true;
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

/** Offer one contact's phone to its customer. Lock order (M17): account -> cphone -> customers
 * (inside linkZaloPhone) -> contact. */
async function syncContactPhone(
  tx: Tx,
  tenantId: string,
  row: AliasCandidate,
  crypto: CryptoService,
): Promise<void> {
  await lockAccount(tx, row.accountId, 'event');
  const contact = (
    await tx.execute<{ customerId: string; phone: string; changedAt: string }>(sql`SELECT
        c.customer_id AS "customerId", c.phone, c.phone_changed_at::text AS "changedAt"
      FROM channel_contacts c JOIN channel_accounts a
        ON a.tenant_id = c.tenant_id AND a.id = c.channel_account_id
      WHERE c.id = ${row.id} AND ${PHONE_DIRTY}`)
  ).rows[0];
  if (!contact) return;
  await linkZaloPhone(tx, {
    accountId: row.accountId,
    phone: contact.phone,
    uidOwner: contact.customerId,
    bidx: await phoneBlindIndex(crypto, tx, tenantId, contact.phone),
  });
  // The mark of the phone just offered: one the gateway changed meanwhile stays waiting.
  await tx.execute(sql`UPDATE channel_contacts SET phone_synced_at = ${contact.changedAt}::timestamptz
    WHERE id = ${row.id}`);
}

/** Arms one sweep for the tenant in the current bucket when `accountId` has a friend waiting.
 * Called from status ingest (connect and liveness probes); a fixed jobId per bucket keeps one job. */
export async function armContactSweep(tx: Tx, tenantId: string, accountId: string): Promise<void> {
  const waiting = await tx.execute(sql`SELECT 1 FROM channel_contacts c JOIN channel_accounts a
      ON a.tenant_id = c.tenant_id AND a.id = c.channel_account_id
    WHERE c.channel_account_id = ${accountId}
      AND ((${QUALIFIES}) OR (${ALIAS_DIRTY} AND a.lifecycle = 'active' AND a.kind = 'zalo_personal') OR (${PHONE_DIRTY}) OR (${NAMED_STRANGER}))
    LIMIT 1`);
  if (!waiting.rows.length) return;
  const bucket = Math.floor(Date.now() / CONTACT_SWEEP_BUCKET_MS);
  await enqueue(tx, { tenantId, type: CONTACT_SWEEP_JOB, version: 1, data: {} }, undefined, {
    jobId: uuidv5(`${tenantId.toLowerCase()}/${bucket}`, NAMESPACE),
  });
}
