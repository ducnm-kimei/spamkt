// S15-15e (A17, ADR 0003 M13/M17; CLAUDE.md invariants 1, 4, 5, 6): friend rows of channel_contacts
// become CRM customers only through the shared S15-14 path (findOrCreateCustomer) and only when the
// friend carries a globalId (owner decision 10/12/2026: no globalId, no customer, no guess). Such
// customers have source zalo_sync, which is never a new-customer campaign source. Runs as spa_app in
// withTenant; one transaction per contact with the ingest lock order account -> cgid -> customers.
// Logs carry the contact id and a code only: never the UID, globalId or a name.
import { sql } from 'drizzle-orm';
import { v5 as uuidv5 } from 'uuid';
import { createLogger, type DestinationStream, type LogLevel } from '@spamkt/logger';
import { sqlStateOf, withTenant, type Tx } from '../../../platform/db/index.js';
import { enqueue } from '../../../platform/queue/index.js';
import { findOrCreateCustomer } from '../../chat/inbound/thread.repository.js';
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
// The predicates of a friend that may become a customer (re-checked under the row lock).
const QUALIFIES = sql`c.kind = 'user' AND c.is_friend AND c.global_id IS NOT NULL
  AND c.customer_id IS NULL AND c.excluded_at IS NULL AND c.gone_at IS NULL
  AND a.lifecycle = 'active' AND a.kind = 'zalo_personal'`;

export async function processContactCustomers(
  tenantId: string,
  options: { limit?: number; logger?: ReturnType<typeof createContactSweepLogger> } = {},
): Promise<{ processed: number; linked: number; failed: number; more: boolean }> {
  const limit = Math.max(1, Math.floor(options.limit ?? CONTACT_SWEEP_BATCH));
  const logger = options.logger ?? defaultLogger;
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
      if (await withTenant(tenantId, (tx) => linkContact(tx, candidate))) linked += 1;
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
  // A full batch that only failed does not spin every 5 s; the next bucket retries it.
  const more = candidates.length === limit && failed < candidates.length;
  return { processed: candidates.length, linked, failed, more };
}

async function linkContact(tx: Tx, candidate: Candidate): Promise<boolean> {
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
  const customerId = await findOrCreateCustomer(
    tx,
    account,
    contact.uid,
    contact.name,
    null,
    contact.g,
    'zalo_sync',
  );
  await tx.execute(sql`UPDATE channel_contacts SET customer_id = ${customerId}, updated_at = now()
    WHERE id = ${contact.id}`);
  return true;
}

/** Arms one sweep for the tenant in the current bucket when `accountId` has a friend waiting.
 * Called from status ingest (connect and liveness probes); a fixed jobId per bucket keeps one job. */
export async function armContactSweep(tx: Tx, tenantId: string, accountId: string): Promise<void> {
  const waiting = await tx.execute(sql`SELECT 1 FROM channel_contacts c JOIN channel_accounts a
      ON a.tenant_id = c.tenant_id AND a.id = c.channel_account_id
    WHERE c.channel_account_id = ${accountId} AND ${QUALIFIES} LIMIT 1`);
  if (!waiting.rows.length) return;
  const bucket = Math.floor(Date.now() / CONTACT_SWEEP_BUCKET_MS);
  await enqueue(tx, { tenantId, type: CONTACT_SWEEP_JOB, version: 1, data: {} }, undefined, {
    jobId: uuidv5(`${tenantId.toLowerCase()}/${bucket}`, NAMESPACE),
  });
}
