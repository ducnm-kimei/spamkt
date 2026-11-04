import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import type { Tx } from '../../../platform/db/index.js';
import type { LockedAccount } from './ingest.js';
import type { StreamRecord } from './stream-record.js';

// Keep in sync with apps/zalo-gateway/src/channel/ingest-types.ts.
const RAW_EVENT_TYPES = [
  'message',
  'undo',
  'old_messages',
  'reaction',
  'old_reactions',
  'seen_messages',
  'delivered_messages',
  'friend_event',
  'group_event',
] as const;
const plainObject = (value: unknown): value is Record<string, unknown> =>
  value !== null &&
  typeof value === 'object' &&
  (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
const cleanText = (value: string) =>
  value.replaceAll('\u0000', '').replace(/[\uD800-\uDFFF]/gu, '');
// PostgreSQL jsonb rejects NUL and unpaired UTF-16 surrogates. Keep valid pairs (emoji),
// and clean keys as well as values without changing the original stream record.
function cleanJson(value: unknown): unknown {
  if (typeof value === 'string') return cleanText(value);
  if (Array.isArray(value)) return value.map(cleanJson);
  if (plainObject(value))
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [cleanText(key), cleanJson(item)]),
    );
  return value;
}
export class InvalidRawRecord extends Error {
  readonly code = 'INVALID_RECORD';
  constructor() {
    super('INVALID_RECORD');
  }
}
export async function insertRawEvent(
  tx: Tx,
  account: LockedAccount,
  record: StreamRecord,
): Promise<void> {
  const envelope = cleanJson(record.payload);
  if (!plainObject(envelope)) throw new InvalidRawRecord();
  const type = RAW_EVENT_TYPES.find((type) => type === envelope.listener) ?? 'unknown';
  const payload = envelope.payload;
  const data = plainObject(payload) ? payload.data : undefined;
  const msgId = plainObject(data) ? data.msgId : undefined;
  const externalId =
    typeof msgId === 'string'
      ? msgId.trim()
      : typeof msgId === 'number' && Number.isSafeInteger(msgId) && msgId >= 0
        ? String(msgId)
        : '';
  await tx.execute(sql`
    INSERT INTO channel_events_raw
      (id, tenant_id, channel_account_id, stream_id, stream_at, event_type, external_event_id, payload)
    VALUES (${uuidv7()}, current_setting('app.tenant_id')::uuid, ${account.id}, ${record.id},
      ${record.streamAt}, ${type}, ${externalId.length >= 1 && externalId.length <= 128 ? externalId : null},
      ${JSON.stringify(envelope)}::jsonb)
    ON CONFLICT (tenant_id, channel_account_id, stream_id, stream_at) DO NOTHING
  `);
}
