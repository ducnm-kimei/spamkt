import { parseZaloEventsStreamKey, ZALO_RECORD_VERSION } from '@spamkt/shared';
import { z } from 'zod';
export interface StreamRecord {
  streamKey: string;
  id: string;
  streamAt: Date;
  channelAccountId: string;
  tenantId: string;
  appendId: string;
  kind: 'raw' | 'event';
  eventType: 'message' | 'recall' | 'status' | null;
  rawAppendId: string | null;
  payload: unknown;
}
const uuid = z.uuid();
const lowerUuid = (value: string | undefined): value is string =>
  value !== undefined && value === value.toLowerCase() && uuid.safeParse(value).success;
type ParsedRecord =
  | { ok: true; record: StreamRecord }
  | { ok: false; code: 'invalid_record' | 'scope_mismatch'; claimedTenantId: string | null };
export function parseStreamRecord(
  streamKey: string,
  id: string,
  fields: readonly string[],
): ParsedRecord {
  const f = new Map<string, string>();
  let duplicate = false;
  for (let i = 0; i + 1 < fields.length; i += 2) {
    duplicate ||= f.has(fields[i]!);
    f.set(fields[i]!, fields[i + 1]!);
  }
  const tenantId = f.get('tenant_id');
  const claimedTenantId = uuid.safeParse(tenantId).success ? tenantId! : null;
  const invalid = (code: 'invalid_record' | 'scope_mismatch' = 'invalid_record'): ParsedRecord => ({
    ok: false,
    code,
    claimedTenantId,
  });
  const channelAccountId = parseZaloEventsStreamKey(streamKey);
  const kind = f.get('kind');
  const appendId = f.get('append_id');
  const eventType = f.get('event_type');
  if (
    !/^\d{1,15}-\d{1,20}$/.test(id) ||
    !channelAccountId ||
    fields.length % 2 ||
    duplicate ||
    f.get('v') !== ZALO_RECORD_VERSION ||
    (kind !== 'raw' && kind !== 'event') ||
    !appendId ||
    !uuid.safeParse(appendId).success ||
    !lowerUuid(tenantId) ||
    !lowerUuid(f.get('channel_account_id')) ||
    f.get('channel_kind') !== 'zalo_personal' ||
    (kind === 'raw'
      ? eventType !== undefined
      : eventType !== 'message' && eventType !== 'recall' && eventType !== 'status')
  )
    return invalid();
  if (f.get('channel_account_id') !== channelAccountId) return invalid('scope_mismatch');
  let payload: unknown;
  try {
    payload = JSON.parse(f.get('payload') ?? '') as unknown;
  } catch {
    return invalid();
  }
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) return invalid();
  return {
    ok: true,
    record: {
      streamKey,
      id,
      streamAt: new Date(Number(id.split('-')[0])),
      channelAccountId,
      tenantId,
      appendId,
      kind,
      eventType: (eventType as StreamRecord['eventType']) ?? null,
      rawAppendId: f.get('raw_append_id') ?? null,
      payload,
    },
  };
}
