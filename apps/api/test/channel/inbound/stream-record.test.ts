import { describe, expect, it } from 'vitest';
import { v7 as uuidv7 } from 'uuid';
import { zaloEventsStreamKey, ZALO_RECORD_VERSION } from '@spamkt/shared';
import { parseStreamRecord } from '../../../src/modules/channel/inbound/stream-record.js';

const tenantId = '0199a000-0000-7000-8000-0000000000a1';
const accountId = '0199a000-0000-7000-8000-0000000000a2';
const appendId = uuidv7();
const key = zaloEventsStreamKey(accountId);
const id = '1793740000000-18446744073709551615';
const raw = {
  v: ZALO_RECORD_VERSION,
  kind: 'raw',
  append_id: appendId,
  tenant_id: tenantId,
  channel_account_id: accountId,
  channel_kind: 'zalo_personal',
  appended_at: '2026-11-04T00:00:00.000Z',
  payload: '{"listener":"message"}',
};
const fields = (row: Record<string, string>) => Object.entries(row).flat();
const parse = (row: Record<string, string>) => parseStreamRecord(key, id, fields(row));

describe('parseStreamRecord', () => {
  it.each(['raw', 'message', 'recall', 'status'])('accepts %s', (kind) => {
    const row =
      kind === 'raw' ? raw : { ...raw, kind: 'event', event_type: kind, raw_append_id: appendId };
    const result = parse(row);
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error('expected record');
    expect(result.record).toEqual({
      streamKey: key,
      id,
      streamAt: new Date(1793740000000),
      channelAccountId: accountId,
      tenantId,
      appendId,
      kind: kind === 'raw' ? 'raw' : 'event',
      eventType: kind === 'raw' ? null : kind,
      rawAppendId: kind === 'raw' ? null : appendId,
      payload: { listener: 'message' },
    });
  });
  it.each([
    ['v', '2'],
    ['kind', 'rejection'],
    ['kind', 'other'],
    ['append_id', 'bad'],
    ['tenant_id', 'bad'],
    ['tenant_id', tenantId.toUpperCase()],
    ['channel_account_id', 'bad'],
    ['channel_account_id', accountId.toUpperCase()],
    ['channel_kind', 'zalo_oa'],
    ['event_type', 'message'],
    ['payload', '[]'],
    ['payload', 'null'],
    ['payload', '1'],
    ['payload', '"text"'],
    ['payload', '{'],
  ])('rejects invalid %s=%s', (name, value) => {
    expect(parse({ ...raw, [name!]: value! })).toMatchObject({ ok: false, code: 'invalid_record' });
  });
  it.each(Object.keys(raw))('rejects missing %s except the unused timestamp', (name) => {
    const row: Record<string, string> = { ...raw };
    delete row[name];
    expect(parse(row).ok).toBe(name === 'appended_at');
  });
  it.each(['', '1', '-1-0', '1-a', '1234567890123456-0', '1-123456789012345678901'])(
    'rejects id %s',
    (invalidId) => {
      expect(parseStreamRecord(key, invalidId, fields(raw))).toMatchObject({
        ok: false,
        code: 'invalid_record',
      });
    },
  );
  it.each(['other', zaloEventsStreamKey(accountId).toUpperCase(), `${key}:attempts:core`])(
    'rejects key %s',
    (invalidKey) => {
      expect(parseStreamRecord(invalidKey, id, fields(raw))).toMatchObject({
        ok: false,
        code: 'invalid_record',
      });
    },
  );
  it.each([undefined, 'other'])('requires a supported event type (%s)', (eventType) => {
    const row: Record<string, string> = { ...raw, kind: 'event' };
    if (eventType !== undefined) row.event_type = eventType;
    expect(parse(row)).toMatchObject({ ok: false, code: 'invalid_record' });
  });
  it('reports foreign account scope without returning field values', () => {
    expect(parse({ ...raw, channel_account_id: uuidv7() })).toEqual({
      ok: false,
      code: 'scope_mismatch',
      claimedTenantId: tenantId,
    });
    expect(parse({ ...raw, tenant_id: 'private' })).toEqual({
      ok: false,
      code: 'invalid_record',
      claimedTenantId: null,
    });
  });
  it('rejects duplicate fields and odd field counts', () => {
    expect(parseStreamRecord(key, id, [...fields(raw), 'kind', 'raw'])).toMatchObject({
      ok: false,
      code: 'invalid_record',
    });
    expect(parseStreamRecord(key, id, [...fields(raw), 'odd'])).toMatchObject({
      ok: false,
      code: 'invalid_record',
    });
  });
});
