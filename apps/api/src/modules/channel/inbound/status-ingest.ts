import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { createLogger, type DestinationStream, type LogLevel } from '@spamkt/logger';
import type { Tx } from '../../../platform/db/index.js';
import type { IngestHandlers } from './ingest.js';
import { CHANNEL_ACCOUNT_STATUS_CHANGED_EVENT, writeChatEvent } from '../../chat/chat-events.js';
import { syncPlatformChannelHealth } from '../platform-health-sync.js';
import { armAvatarBackfill, armAvatarFetch } from '../avatar-arm.js';
import { armContactSweep } from './contact-sweep.js';

export const createStatusLogger = (level: LogLevel, destination?: DestinationStream) =>
  createLogger<'ingest.status', { channelAccountId?: unknown; code?: unknown }>(
    level,
    destination,
    {
      service: 'ingest',
      messages: ['ingest.status'],
      fields: { channelAccountId: 'uuid', code: 'code' },
    },
  );
export function createStatusHandler(
  logger = createStatusLogger('info'),
): NonNullable<IngestHandlers['status']> {
  return async (tx, account, event) => {
    const log = (code: string) =>
      logger.warn('ingest.status', { channelAccountId: account.id, code });
    if (account.lifecycle === 'removed') {
      log('ACCOUNT_REMOVED');
      return;
    }
    // S15-15e: a live account (connect, liveness probe) arms the friend -> customer sweep at most
    // once per bucket, only when it has a friend with a globalId waiting.
    // S26-02b: the same for a friend avatar waiting to be fetched (best effort, own savepoint).
    if (account.lifecycle === 'active' && account.kind === 'zalo_personal') {
      await armContactSweep(tx, account.tenantId, account.id);
      await armAvatarFetch(tx, account.tenantId, account.id);
      // S26-02d: a connected account arms the bounded backfill for non-friend users (per bucket).
      if (event.state === 'connected') await armAvatarBackfill(tx, account.tenantId);
    }
    if (event.selfUid && account.selfUid && event.selfUid !== account.selfUid)
      log('SELF_UID_MISMATCH');
    // The DB creation default is not a gateway timestamp. Once initialized, both sides are gateway
    // instants, including replay. The guard is the latest APPLIED status (last_status_at, S2-21e),
    // not status_changed_at, which only moves on a real change: an older entry arriving after a
    // newer same-state one (another writer, a replay) must still lose.
    const order = account.statusOrderAt;
    if (account.statusInitialized !== false && Date.parse(event.at) <= order.getTime()) {
      await tx.execute(
        sql`UPDATE channel_accounts SET last_probe_at = GREATEST(last_probe_at, ${event.lastProbeAt}::timestamptz) WHERE id = ${account.id}`,
      );
      await syncPlatformChannelHealth(tx, account.id);
      return;
    }
    // A status with the same state AND reason (the gateway streams one per liveness probe, S2-21a)
    // refreshes the close code and probe only. A new state, or a new reason in the same state (e.g.
    // listener_closed -> restart_budget_exhausted), is a change: history row, outbox event,
    // "since" (status_changed_at) moves, so owner alerts come back. "Connected since"
    // (last_connected_at) moves only when the state becomes connected.
    const stateChanged = event.state !== account.sessionState;
    const changed = stateChanged || event.reason !== account.statusReason;
    await tx.execute(sql`UPDATE channel_accounts SET session_state = ${event.state}, status_reason = ${event.reason},
      close_code = ${event.closeCode}, last_status_at = ${event.at},
      status_changed_at = CASE WHEN ${changed} THEN ${event.at}::timestamptz ELSE status_changed_at END,
      last_probe_at = GREATEST(last_probe_at, ${event.lastProbeAt}::timestamptz),
      last_connected_at = CASE WHEN ${stateChanged} AND ${event.state} = 'connected' THEN ${event.at}::timestamptz ELSE last_connected_at END,
      updated_at = now() WHERE id = ${account.id}`);
    if (changed) {
      await tx.execute(sql`INSERT INTO channel_account_status_events
        (id, tenant_id, channel_account_id, from_state, to_state, reason, close_code, at)
        VALUES (${uuidv7()}, current_setting('app.tenant_id')::uuid, ${account.id}, ${account.sessionState},
          ${event.state}, ${event.reason}, ${event.closeCode}, ${event.at})`);
      await writeChatEvent(tx, CHANNEL_ACCOUNT_STATUS_CHANGED_EVENT, {
        channelAccountId: account.id,
        state: event.state,
        reason: event.reason,
        at: event.at,
      });
    }
    // After the status event insert: the copy's recent drops are counted from that history.
    await syncPlatformChannelHealth(tx, account.id);
  };
}
export const statusHandler: IngestHandlers['status'] = createStatusHandler();
export async function touchLastEvent(tx: Tx, accountId: string, at: string): Promise<void> {
  const result = await tx.execute(sql`
    UPDATE channel_accounts SET last_event_at = GREATEST(COALESCE(last_event_at, ${at}::timestamptz), ${at}::timestamptz),
      updated_at = now() WHERE id = ${accountId} AND (last_event_at IS NULL OR last_event_at < ${at}::timestamptz)`);
  if ((result.rowCount ?? 0) > 0) await syncPlatformChannelHealth(tx, accountId);
}
