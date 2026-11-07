// The supervisor's status writer over in-memory clients: the child's record format, the stream
// registered before the first entry, a failed writer replaced (no Redis, no Zalo).
import { sessionStatusSchema, zaloEventsStreamKey } from '@spamkt/shared';
import { describe, expect, it, vi } from 'vitest';
import { RECORD_VERSION, type StreamClient } from '../stream.js';
import { StatusStream } from './status-stream.js';

const TENANT = '0199c100-0000-7000-8000-000000000001';
const ACCOUNT = '0199c100-0000-7000-8000-0000000000A1'; // upper case: keys and payload are lower
const SCOPE = { tenantId: TENANT, channelAccountId: ACCOUNT, kind: 'zalo_personal' as const };
const status = (state: 'blocked' | 'disconnected', at: number) =>
  sessionStatusSchema.parse({
    tenantId: TENANT,
    channelAccountId: ACCOUNT,
    state,
    reason: 'restart_budget_exhausted',
    closeCode: null,
    lastProbeAt: null,
    at: new Date(at).toISOString(),
  });

function clients() {
  const calls: string[] = [];
  const entries: { key: string; fields: Record<string, string> }[] = [];
  let fail = 0;
  const stream: StreamClient = {
    xadd: vi.fn(async (key: string, fields: readonly string[]) => {
      calls.push('xadd');
      if (fail-- > 0) throw new Error('READONLY');
      const map: Record<string, string> = {};
      for (let i = 0; i < fields.length; i += 2) map[fields[i]!] = fields[i + 1]!;
      entries.push({ key, fields: map });
      return `1-${entries.length}`;
    }),
  };
  const register = vi.fn(async (id: string) => void calls.push(`register:${id}`));
  return { stream, register, calls, entries, failNext: (n: number) => (fail = n) };
}

describe('StatusStream', () => {
  it('registers the account stream, then appends a status entry as the child does', async () => {
    const c = clients();
    const writer = new StatusStream(c);
    await writer.write(SCOPE, status('blocked', Date.UTC(2026, 10, 7)));
    await writer.write(SCOPE, status('disconnected', Date.UTC(2026, 10, 7, 0, 1)));
    const id = ACCOUNT.toLowerCase();
    expect(c.calls).toEqual([`register:${id}`, 'xadd', 'xadd']); // registered once, first
    expect(c.entries.map((e) => e.key)).toEqual([zaloEventsStreamKey(id), zaloEventsStreamKey(id)]);
    const [first] = c.entries;
    expect(first!.fields).toMatchObject({
      v: RECORD_VERSION,
      kind: 'event',
      event_type: 'status',
      tenant_id: TENANT,
      channel_account_id: id,
      channel_kind: 'zalo_personal',
    });
    expect(first!.fields.raw_append_id).toBeUndefined();
    expect(JSON.parse(first!.fields.payload!)).toMatchObject({
      type: 'status',
      channelAccountId: id,
      state: 'blocked',
      reason: 'restart_budget_exhausted',
      at: '2026-11-07T00:00:00.000Z',
    });
  });

  it('rejects when the stream stays down; the next write uses a fresh writer', async () => {
    const c = clients();
    const writer = new StatusStream(c, {
      retryDeadlineMs: 1,
      baseDelayMs: 1,
      maxDelayMs: 1,
      sleep: async () => undefined,
    });
    c.failNext(1_000);
    await expect(writer.write(SCOPE, status('blocked', 1))).rejects.toMatchObject({
      code: 'unavailable',
    });
    c.failNext(0);
    await writer.write(SCOPE, status('blocked', 2));
    expect(c.entries).toHaveLength(1);
    expect(c.register).toHaveBeenCalledTimes(2);
  });

  it('a failed registration writes nothing and is retried', async () => {
    const c = clients();
    c.register.mockRejectedValueOnce(new Error('NOSCRIPT'));
    const writer = new StatusStream(c);
    await expect(writer.write(SCOPE, status('blocked', 1))).rejects.toThrow('NOSCRIPT');
    expect(c.entries).toEqual([]);
    await writer.write(SCOPE, status('blocked', 2));
    expect(c.entries).toHaveLength(1);
  });
});
