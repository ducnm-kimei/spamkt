import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { createLogger, type DestinationStream, type LogLevel } from '@spamkt/logger';
import type { Tx } from '../../../platform/db/index.js';
import type { IngestHandlers } from './ingest.js';
import { CHANNEL_ACCOUNT_STATUS_CHANGED_EVENT, writeChatEvent } from '../../chat/chat-events.js';
import { syncPlatformChannelHealth } from '../platform-health-sync.js';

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
    if (event.selfUid && account.selfUid && event.selfUid !== account.selfUid)
      log('SELF_UID_MISMATCH');
    // The DB creation default is not a gateway timestamp. Once initialized, both sides are gateway
    // instants, including replay. The guard is the latest APPLIED status (last_status_at, S2-21e),
    // not status_changed_at, which only moves on a real change: an older entry arriving after a
    // newer same-state one (another writer, a replay) must still lose.
    const order = account.statusOrderAt ?? account.statusChangedAt;
    if (account.statusInitialized !== false && Date.parse(event.at) <= order.getTime()) {
      await tx.execute(
        sql`UPDATE channel_accounts SET last_probe_at = GREATEST(last_probe_at, ${event.lastProbeAt}::timestamptz) WHERE id = ${account.id}`,
      );
      await syncPlatformChannelHealth(tx, account.id);
      return;
    }
    // A same-state status (the gateway streams one per liveness probe, S2-21a) refreshes the reason,
    // close code and probe only: "since" (status_changed_at) and "connected since"
    // (last_connected_at) move only when the state changes.
    const changed = event.state !== account.sessionState;
    await tx.execute(sql`UPDATE channel_accounts SET session_state = ${event.state}, status_reason = ${event.reason},
      close_code = ${event.closeCode}, last_status_at = ${event.at},
      status_changed_at = CASE WHEN ${changed} THEN ${event.at}::timestamptz ELSE status_changed_at END,
      last_probe_at = GREATEST(last_probe_at, ${event.lastProbeAt}::timestamptz),
      last_connected_at = CASE WHEN ${changed} AND ${event.state} = 'connected' THEN ${event.at}::timestamptz ELSE last_connected_at END,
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
