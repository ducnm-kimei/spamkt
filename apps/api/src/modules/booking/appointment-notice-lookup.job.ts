// S12-02a (invariants 1, 5, 6, 7; Q-07): a notice/reminder whose customer has no Zalo thread looks
// the customer's phone up on the branch default account, OUTSIDE any transaction, stores the
// zalo_uid identity on THAT account only, then the normal notice path queues the message (same
// deterministic key). The payload holds ids and enums only; the phone and uid never leave this file
// (no log, audit, error or return value carries them).
import { sql } from 'drizzle-orm';
import { v5 as uuidv5, v7 as uuidv7 } from 'uuid';
import type { PhoneLookupResult } from '@spamkt/shared';
import type { Tx } from '../../platform/db/index.js';
import { enqueue, JobError, type JobHandlers, type JobRunner } from '../../platform/queue/index.js';
import { AuditWriter } from '../audit/audit-writer.js';
import {
  absorbSyncedStranger,
  applyGlobalId,
  lockGlobalId,
} from '../customer/customer-global-id.js';
import { queueAppointmentNotice, rejectNoticeReason } from './appointment-notice.js';
import { resolveNoticeTarget } from './notice-target.repository.js';

export const NOTICE_LOOKUP_MAX_ATTEMPTS = 3;
export type NoticeLookupFn = (input: {
  tenantId: string;
  channelAccountId: string;
  phone: string;
}) => Promise<PhoneLookupResult>;

type Kind = 'received' | 'confirmed' | 'rejected' | 'reminder_24h' | 'reminder_2h';
type ReasonCode = 'customer_request' | 'unavailable' | 'other';
export type NoticeLookupData = {
  appointmentId: string;
  kind: Kind;
  reminderId: string | null;
  reasonCode: ReasonCode | null;
};
export type NoticeLookupOutcome = 'done' | 'stale' | 'not_notified' | 'retry';
type InTenant = <T>(fn: (tx: Tx) => Promise<T>) => Promise<T>;

/** Transactional outbox only; the id is fixed per notice (or per reminder row). */
export async function enqueueNoticeLookup(
  tx: Tx,
  input: {
    appointmentId: string;
    kind: Kind;
    reminderId?: string | null;
    reasonCode?: ReasonCode | null;
  },
) {
  const { appointmentId, kind } = input;
  const reminderId = input.reminderId ?? null;
  const tenantId = (
    await tx.execute<{ id: string }>(sql`SELECT current_setting('app.tenant_id') AS id`)
  ).rows[0]!.id;
  await enqueue(
    tx,
    {
      tenantId,
      type: 'appointment.notice_lookup',
      version: 1,
      data: { appointmentId, kind, reminderId, reasonCode: input.reasonCode ?? null },
    },
    undefined,
    {
      jobId: uuidv5(
        reminderId
          ? `${reminderId.toLowerCase()}/reminder-lookup`
          : `${appointmentId.toLowerCase()}/${kind}/notice-lookup`,
        uuidv5.URL,
      ),
    },
  );
}

const WANTED_STATUS = {
  received: 'pending',
  confirmed: 'confirmed',
  rejected: 'rejected',
  reminder_24h: 'confirmed',
  reminder_2h: 'confirmed',
} as const;
const BY_LINK = sql`(SELECT l.conversation_id FROM booking_links l WHERE l.id = a.booking_link_id)`;

type Head = { branchId: string; customerId: string | null };

/** One read of the live state; undefined = stale (gone, other tenant by RLS, or status moved on). */
async function readHead(tx: Tx, data: NoticeLookupData): Promise<Head | undefined> {
  const row = (
    await tx.execute<{ status: string; branchId: string; customerId: string | null }>(sql`
      SELECT a.status::text AS status, a.branch_id::text AS "branchId",
        COALESCE(c.merged_into_id, c.id)::text AS "customerId"
      FROM appointments a
      LEFT JOIN customers c ON c.tenant_id = a.tenant_id AND c.id = a.customer_id
      WHERE a.id = ${data.appointmentId}::uuid`)
  ).rows[0];
  if (row === undefined || row.status !== WANTED_STATUS[data.kind]) return undefined;
  if (data.reminderId !== null) {
    const pending = await tx.execute(sql`SELECT 1 FROM appointment_reminders
      WHERE id = ${data.reminderId}::uuid AND appointment_id = ${data.appointmentId}::uuid
        AND status = 'queued' AND outbound_message_id IS NULL`);
    if (pending.rows.length === 0) return undefined;
  }
  return { branchId: row.branchId, customerId: row.customerId };
}

const isReminder = (data: NoticeLookupData) => data.kind.startsWith('reminder_');

/** Notices: queue through the normal path. Reminders: only check whether a thread exists now. */
async function hasThread(tx: Tx, data: NoticeLookupData): Promise<boolean> {
  if (!isReminder(data)) {
    const result = await queueAppointmentNotice(tx, {
      appointmentId: data.appointmentId,
      kind: data.kind as 'received' | 'confirmed' | 'rejected',
      noLookup: true,
      ...(data.kind === 'rejected'
        ? { reason: rejectNoticeReason(data.reasonCode ?? undefined) }
        : {}),
    } as Parameters<typeof queueAppointmentNotice>[1]);
    return result !== 'not_notified';
  }
  const target = await resolveNoticeTarget(tx, data.appointmentId, BY_LINK);
  return target !== undefined && target.conversationId !== null;
}

async function fail(tx: Tx, data: NoticeLookupData): Promise<void> {
  if (!isReminder(data)) {
    await tx.execute(sql`UPDATE appointments
      SET customer_not_notified = true, updated_at = clock_timestamp()
      WHERE id = ${data.appointmentId}::uuid`);
    return;
  }
  const changed = await tx.execute(sql`UPDATE appointment_reminders
    SET status = 'skipped', reason_code = 'no_conversation', updated_at = clock_timestamp()
    WHERE id = ${data.reminderId}::uuid AND status = 'queued' AND outbound_message_id IS NULL`);
  if ((changed.rowCount ?? 0) > 0 && data.reminderId !== null) {
    await new AuditWriter().record(tx, {
      action: 'appointment_reminder.skipped',
      actor: { kind: 'system' },
      objectId: data.appointmentId,
      after: {
        kind: data.kind as 'reminder_24h' | 'reminder_2h',
        reminderId: data.reminderId,
        reasonCode: 'no_conversation',
      },
    });
  }
}

/** The branch default account and the customer's earliest phone; null when either is missing. */
async function readTarget(tx: Tx, head: Head) {
  if (head.customerId === null) return null;
  const account = (
    await tx.execute<{ id: string }>(sql`SELECT cab.channel_account_id::text AS id
      FROM channel_account_branches cab
      JOIN channel_accounts ca ON ca.tenant_id = cab.tenant_id AND ca.id = cab.channel_account_id
      WHERE cab.branch_id = ${head.branchId}::uuid AND cab.is_default
        AND ca.lifecycle = 'active' AND ca.kind = 'zalo_personal'
      LIMIT 1`)
  ).rows[0];
  const phone = (
    await tx.execute<{ value: string }>(sql`SELECT value FROM customer_identities
      WHERE customer_id = ${head.customerId}::uuid AND kind = 'phone'
      ORDER BY created_at, id LIMIT 1`)
  ).rows[0];
  if (account === undefined || phone === undefined) return null;
  return { accountId: account.id, phone: phone.value, customerId: head.customerId };
}

export async function processNoticeLookup(
  inTenant: InTenant,
  lookup: NoticeLookupFn,
  data: NoticeLookupData,
  context: { tenantId: string; attempt: number },
): Promise<NoticeLookupOutcome> {
  // tx1: decide whether a lookup is needed at all.
  const first = await inTenant(
    async (
      tx,
    ): Promise<NoticeLookupOutcome | { accountId: string; phone: string; customerId: string }> => {
      const head = await readHead(tx, data);
      if (head === undefined) return 'stale';
      if (await hasThread(tx, data)) return 'done';
      const target = await readTarget(tx, head);
      if (target === null) {
        await fail(tx, data);
        return 'not_notified';
      }
      return { accountId: target.accountId, phone: target.phone, customerId: target.customerId };
    },
  );
  if (typeof first === 'string') return first;

  // Outside any transaction: the gateway round trip.
  let result: PhoneLookupResult;
  try {
    result = await lookup({
      tenantId: context.tenantId,
      channelAccountId: first.accountId,
      phone: first.phone,
    });
  } catch {
    result = {
      tenantId: context.tenantId,
      channelAccountId: first.accountId,
      phone: first.phone,
      status: 'failed',
      reason: 'provider_error',
    };
  }

  // tx2: re-check, then store the identity on the looked-up account only.
  return inTenant(async (tx): Promise<NoticeLookupOutcome> => {
    const head = await readHead(tx, data);
    if (head === undefined) return 'stale';
    if (await hasThread(tx, data)) return 'done';
    const target = await readTarget(tx, head);
    if (target === null || target.accountId !== first.accountId) {
      await fail(tx, data);
      return 'not_notified';
    }
    // The customer or the phone changed during the lookup: the uid belongs to the old phone.
    if (target.customerId !== first.customerId || target.phone !== first.phone) {
      if (context.attempt < NOTICE_LOOKUP_MAX_ATTEMPTS) return 'retry';
      await fail(tx, data);
      return 'not_notified';
    }
    if (result.status === 'not_found' || result.status === 'blocked') {
      await fail(tx, data);
      return 'not_notified';
    }
    if (result.status !== 'found') {
      if (context.attempt >= NOTICE_LOOKUP_MAX_ATTEMPTS) {
        await fail(tx, data);
        return 'not_notified';
      }
      return 'retry';
    }
    // The uid owner on this account (effective customer), or undefined.
    const uidOwner = async () =>
      (
        await tx.execute<{ id: string }>(sql`SELECT COALESCE(c.merged_into_id, c.id)::text AS id
          FROM customer_identities ci
          JOIN customers c ON c.tenant_id = ci.tenant_id AND c.id = ci.customer_id
          WHERE ci.channel_account_id = ${first.accountId}::uuid AND ci.kind = 'zalo_uid'
            AND ci.value = ${result.uid}
          LIMIT 1`)
      ).rows[0]?.id;
    const early = await uidOwner();
    if (early !== undefined && early !== target.customerId) {
      // cgid before the customer locks (M17); applyGlobalId below re-takes it.
      if (result.globalId !== null) await lockGlobalId(tx, result.globalId);
      const joined = await absorbSyncedStranger(tx, {
        keptId: target.customerId,
        strangerId: early,
        accountId: first.accountId,
        globalId: result.globalId,
      });
      if (!joined) {
        await fail(tx, data);
        return 'not_notified';
      }
    }
    // applyGlobalId first: it takes the g advisory lock and then the customer locks itself, so we
    // hold no customer lock yet (it may merge a clean provisional owner into the g owner).
    let eff = target.customerId;
    if (result.globalId !== null) {
      eff = (
        await applyGlobalId(tx, {
          globalId: result.globalId,
          accountId: first.accountId,
          uidOwner: eff,
          audit: new AuditWriter(),
        })
      ).customerId;
    }
    // Lock the effective customer; follow a merge that happened meanwhile until stable.
    for (let hops = 0; ; hops += 1) {
      const row = (
        await tx.execute<{ merged: string | null }>(sql`SELECT merged_into_id::text AS merged
          FROM customers WHERE id = ${eff}::uuid FOR NO KEY UPDATE`)
      ).rows[0];
      if (row === undefined || hops > 8) {
        await fail(tx, data);
        return 'not_notified';
      }
      if (row.merged === null) break;
      eff = row.merged;
    }
    await tx.execute(sql`INSERT INTO customer_identities
      (id, tenant_id, customer_id, kind, value, channel_account_id)
      VALUES (${uuidv7()}, current_setting('app.tenant_id')::uuid, ${eff}::uuid,
        'zalo_uid', ${result.uid}, ${first.accountId}::uuid)
      ON CONFLICT (tenant_id, channel_account_id, value) WHERE kind = 'zalo_uid' DO NOTHING`);
    const owner = await uidOwner();
    if (owner !== eff) {
      await fail(tx, data);
      return 'not_notified';
    }
    if (isReminder(data)) return 'done'; // the 60 s reminder loop queues it
    if (!(await hasThread(tx, data))) {
      await fail(tx, data);
      return 'not_notified';
    }
    return 'done';
  });
}

export function createNoticeLookupHandlers(lookup: NoticeLookupFn): JobHandlers {
  const runner: JobRunner = {
    async run(data, job) {
      const outcome = await processNoticeLookup(
        job.inTenant,
        lookup,
        data as unknown as NoticeLookupData,
        { tenantId: job.tenantId, attempt: job.attempt ?? 1 },
      );
      if (outcome === 'retry') throw new JobError('JOB_HANDLER_FAILED');
    },
  };
  return { 'appointment.notice_lookup': { 1: runner } };
}
