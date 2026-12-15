import { sql } from 'drizzle-orm';
import {
  inboundEventSchema,
  toUtcInstant,
  type InboundEvent,
  type ZaloProfileReply,
} from '@spamkt/shared';
import type { channelAccounts } from '../../../db/schema/index.js';
import { sqlStateOf, withTenant, type Tx } from '../../../platform/db/index.js';
import { retryOutcome, type IngestOutcome } from './core-consumer.js';
import { insertRawEvent, InvalidRawRecord } from './raw-events.repository.js';
import { touchLastEvent } from './status-ingest.js';
import type { StreamRecord } from './stream-record.js';

export type LockedAccount = Pick<
  typeof channelAccounts.$inferSelect,
  | 'id'
  | 'tenantId'
  | 'branchId'
  | 'kind'
  | 'lifecycle'
  | 'sessionState'
  | 'statusChangedAt'
  | 'statusReason'
  | 'selfUid'
> & {
  statusInitialized?: boolean;
  /** The out-of-order guard of status ingest (S2-21e): the latest applied status instant,
   * COALESCE(last_status_at, status_changed_at). */
  statusOrderAt: Date;
};
export type ProfileHint = { reply: ZaloProfileReply };
export type IngestHandlers = {
  [K in InboundEvent['type']]?: (
    tx: Tx,
    account: LockedAccount,
    event: Extract<InboundEvent, { type: K }>,
    record: StreamRecord,
    ...hint: K extends 'message' ? [hint: ProfileHint | null] : []
  ) => Promise<void>;
};
class AccountNotFound extends Error {
  readonly code = 'ACCOUNT_NOT_FOUND';
  constructor() {
    super('ACCOUNT_NOT_FOUND');
  }
}
export async function lockAccount(
  tx: Tx,
  id: string,
  kind: StreamRecord['kind'],
): Promise<LockedAccount> {
  type AccountRow = Omit<LockedAccount, 'statusChangedAt' | 'statusOrderAt'> & {
    statusChangedAt: Date | string;
    statusOrderAt: Date | string;
  };
  // Raw inserts only need to protect the FK; event handlers serialize account state changes.
  const lock = kind === 'raw' ? sql`FOR KEY SHARE` : sql`FOR NO KEY UPDATE`;
  const result = await tx.execute<AccountRow>(sql`
    SELECT id, tenant_id AS "tenantId", branch_id AS "branchId", kind, lifecycle,
      session_state AS "sessionState", status_reason AS "statusReason",
      status_changed_at AS "statusChangedAt", self_uid AS "selfUid",
      COALESCE(last_status_at, status_changed_at) AS "statusOrderAt",
      (last_status_at IS NOT NULL OR status_changed_at IS DISTINCT FROM created_at OR EXISTS (
        SELECT 1 FROM channel_account_status_events WHERE channel_account_id = channel_accounts.id
      )) AS "statusInitialized"
    FROM channel_accounts WHERE id = ${id} ${lock}
  `);
  const account = result.rows[0];
  if (!account) throw new AccountNotFound();
  // Raw execute bypasses Drizzle's timestamp decoder (the pg parser returns a string).
  const date = (v: Date | string) => (v instanceof Date ? v : new Date(v));
  return {
    ...account,
    statusChangedAt: date(account.statusChangedAt),
    statusOrderAt: date(account.statusOrderAt),
  };
}
export function createIngestProcessor(
  handlers: IngestHandlers,
  options?: {
    profileHint?: (
      record: StreamRecord,
      event: Extract<InboundEvent, { type: 'message' }>,
    ) => Promise<ProfileHint | null>;
  },
): (record: StreamRecord) => Promise<IngestOutcome> {
  return async (record) => {
    let dispatch: ((tx: Tx, account: LockedAccount) => Promise<void>) | undefined;
    if (record.kind === 'event') {
      const parsed = inboundEventSchema.safeParse(record.payload);
      if (!parsed.success) return { kind: 'dead', code: 'invalid_event' };
      const event = parsed.data;
      if (event.type !== record.eventType) return { kind: 'dead', code: 'invalid_event' };
      if (
        event.tenantId.toLowerCase() !== record.tenantId ||
        event.channelAccountId.toLowerCase() !== record.channelAccountId
      )
        return { kind: 'dead', code: 'scope_mismatch' };
      // Narrow each variant before invoking its typed handler.
      switch (event.type) {
        case 'message': {
          const handler = handlers.message;
          if (handler) {
            let hint: ProfileHint | null = null;
            try {
              hint = (await options?.profileHint?.(record, event)) ?? null;
            } catch {
              // Enrichment must never prevent durable message ingestion.
            }
            dispatch = (tx, account) => handler(tx, account, event, record, hint);
          }
          break;
        }
        case 'recall': {
          const handler = handlers.recall;
          if (handler) dispatch = (tx, account) => handler(tx, account, event, record);
          break;
        }
        case 'status': {
          const handler = handlers.status;
          if (handler) dispatch = (tx, account) => handler(tx, account, event, record);
          break;
        }
      }
      if (!dispatch) return { kind: 'dead', code: 'unsupported_event' };
    }
    try {
      await withTenant(record.tenantId, async (tx) => {
        const account = await lockAccount(tx, record.channelAccountId, record.kind);
        if (record.kind === 'raw') {
          await insertRawEvent(tx, account, record);
          const envelope = record.payload as Record<string, unknown>;
          const at = toUtcInstant(envelope.receivedAt) ?? toUtcInstant(record.streamAt.getTime());
          if (at !== null) await touchLastEvent(tx, account.id, at);
        } else await dispatch!(tx, account);
      });
      return { kind: 'ack' };
    } catch (error) {
      if (error instanceof AccountNotFound) return { kind: 'dead', code: 'account_not_found' };
      if (error instanceof InvalidRawRecord) return { kind: 'dead', code: 'invalid_record' };
      const state = sqlStateOf(error);
      // Class 22: data exceptions; malformed values/check failures cannot improve on replay.
      if (state?.startsWith('22') || state === '23514' || state === '23502')
        return { kind: 'dead', code: 'invalid_data' };
      return retryOutcome(error);
    }
  };
}

/** A removed account's child may still flush a last entry while it stops: only an account removed
 * this long ago may leave the stream index (core-consumer prune, which re-adds it on new entries). */
export const REMOVED_GRACE_MS = 15 * 60_000;
/** Which of `ids` are removed in `tenantId` since graceMs, in one query (RLS: another tenant's id
 * is simply not found, so a forged tenant claim never prunes). Removal is final (0032 trigger) and
 * implies desired_state 'stopped' (channel_accounts_removed_is_stopped). */
export async function removedAccounts(
  tenantId: string,
  ids: string[],
  graceMs = REMOVED_GRACE_MS,
): Promise<Set<string>> {
  if (ids.length === 0) return new Set();
  return withTenant(tenantId, async (tx) => {
    const { rows } = await tx.execute<{
      id: string;
    }>(sql`SELECT id::text AS id FROM channel_accounts
      WHERE id = ANY(${`{${ids.join(',')}}`}::uuid[]) AND lifecycle = 'removed'
        AND desired_state = 'stopped'
        AND removed_at < now() - make_interval(secs => ${graceMs / 1000})`);
    return new Set(rows.map((r) => r.id));
  });
}
