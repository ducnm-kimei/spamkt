import { randomUUID } from 'node:crypto';
import { zaloEventsStreamKey, zaloPinnedKey } from '@spamkt/shared';
import type { Redis } from 'ioredis';
import { v7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { connectRedis, EventStreamWriter, redisStreamClient, type StreamScope } from '../stream.js';
import * as normalizers from '../channel/normalize.js';
import type { RawStreamEntry } from '../channel/raw-consumer.js';
import {
  formatResults,
  MAX_SCAN,
  parseReplayArgs,
  replayExitCode,
  replayRawMarker,
  replayDeadLetters,
  redisDeadLetterClient,
  type DeadLetterClient,
  type ReplayOptions,
} from './replay-dead.js';

const message = () => ({
  type: 0,
  threadId: '1000000000000000001',
  isSelf: false,
  data: {
    msgId: '7001',
    uidFrom: '2000000000000000002',
    dName: 'Synthetic customer',
    msgType: 'webchat',
    content: 'Synthetic private content',
  },
});
const mapFields = (fields: readonly string[]): Record<string, string> => {
  const map: Record<string, string> = {};
  for (let i = 0; i < fields.length; i += 2) map[fields[i]!] = fields[i + 1]!;
  return map;
};
class Fake implements DeadLetterClient {
  rows = new Map<string, RawStreamEntry[]>();
  markers = new Map<string, string>();
  range = vi.fn(async (key: string, start: string, end: string, count: number) => {
    const rows = this.rows.get(key) ?? [];
    const compare = (left: string, right: string) => {
      const [lm = 0n, ls = 0n] = left.split('-').map(BigInt);
      const [rm = 0n, rs = 0n] = right.split('-').map(BigInt);
      return lm === rm ? (ls < rs ? -1 : ls > rs ? 1 : 0) : lm < rm ? -1 : 1;
    };
    return rows
      .filter(
        (entry) =>
          (start === '-' ||
            (start.startsWith('(')
              ? compare(entry.id, start.slice(1)) > 0
              : compare(entry.id, start) >= 0)) &&
          (end === '+' || compare(entry.id, end) <= 0),
      )
      .slice(0, count);
  });
  marker = vi.fn(async (_key: string, id: string) => this.markers.get(id) ?? null);
  mark = vi.fn(async (_key: string, id: string, value: string) => {
    if (!this.markers.has(id)) this.markers.set(id, value);
  });
  appendOnce = vi.fn(
    async (key: string, _markers: string, deadId: string, fields: readonly string[]) => {
      const body = mapFields(fields);
      const rawKey = replayRawMarker(body.channel_account_id!, body.raw_id!, body.raw_append_id!);
      const done = this.markers.get(rawKey) ?? this.markers.get(deadId);
      if (done && /^\d+-\d+$/.test(done)) return { id: done, existing: true };
      const id = '9000-0';
      this.rows.set(key, [...(this.rows.get(key) ?? []), { id, fields: mapFields(fields) }]);
      this.markers.set(deadId, id);
      this.markers.set(rawKey, id);
      return { id, existing: false };
    },
  );
  unpin = vi.fn(async () => {});
}
function fixture() {
  const client = new Fake();
  const scope: StreamScope = {
    tenantId: randomUUID(),
    channelAccountId: randomUUID(),
    kind: 'zalo_personal',
  };
  const options: ReplayOptions = {
    channelAccountId: scope.channelAccountId,
    deadLetterKey: `test:dead:${randomUUID()}`,
    markerKey: `test:markers:${randomUUID()}`,
  };
  const key = zaloEventsStreamKey(scope.channelAccountId);
  const header = {
    v: '1',
    tenant_id: scope.tenantId,
    channel_account_id: scope.channelAccountId,
    channel_kind: scope.kind,
  };
  const raw = {
    id: '1000-0',
    fields: {
      ...header,
      kind: 'raw',
      append_id: v7(),
      appended_at: '2026-10-20T00:00:00.000Z',
      payload: JSON.stringify({
        listener: 'message',
        payload: message(),
        receivedAt: '2026-10-19T00:00:00.000Z',
      }),
    },
  };
  const dead = {
    id: '2000-0',
    fields: {
      ...header,
      kind: 'rejection',
      rejection_code: 'replay_exhausted',
      raw_id: raw.id,
      raw_append_id: raw.fields.append_id,
    },
  };
  client.rows.set(key, [raw]);
  client.rows.set(options.deadLetterKey!, [dead]);
  return { client, options, key, raw, dead };
}
describe('replayDeadLetters in memory', () => {
  it('replays through the writer with trusted scope and raw references, once', async () => {
    const f = fixture();
    expect(await replayDeadLetters(f.client, f.options)).toEqual([
      { deadId: f.dead.id, outcome: 'replayed', eventId: '9000-0' },
    ]);
    expect(f.client.appendOnce).toHaveBeenCalledTimes(1);
    const fields = mapFields(f.client.appendOnce.mock.calls[0]![3]);
    expect(fields).toMatchObject({
      kind: 'event',
      tenant_id: f.dead.fields.tenant_id,
      channel_account_id: f.options.channelAccountId,
      raw_id: f.raw.id,
      raw_append_id: f.raw.fields.append_id,
    });
    expect(Date.parse(JSON.parse(fields.payload!).receivedAt)).toBe(
      Date.parse('2026-10-19T00:00:00.000Z'),
    );
    expect(f.client.unpin).toHaveBeenCalledWith(f.options.channelAccountId, f.raw.id);
    expect((await replayDeadLetters(f.client, f.options))[0]?.outcome).toBe('already_replayed');
    expect(f.client.appendOnce).toHaveBeenCalledTimes(1);
  });
  it('reports a marker without appending and repairs a missed unpin', async () => {
    const f = fixture();
    f.client.markers.set(
      replayRawMarker(f.options.channelAccountId, f.raw.id, f.raw.fields.append_id),
      '9000-0',
    );
    expect((await replayDeadLetters(f.client, f.options))[0]).toMatchObject({
      outcome: 'already_replayed',
      eventId: '9000-0',
    });
    expect(f.client.appendOnce).not.toHaveBeenCalled();
    expect(f.client.unpin).toHaveBeenCalledOnce();
  });
  it('reports raw_dead_lettered', async () => {
    const f = fixture();
    Object.assign(f.dead.fields, { raw_dead_id: '3000-0' });
    expect((await replayDeadLetters(f.client, f.options))[0]?.outcome).toBe('raw_dead_lettered');
    expect(f.client.appendOnce).not.toHaveBeenCalled();
  });
  it('reports raw_missing without writes', async () => {
    const f = fixture();
    f.client.rows.set(f.key, []);
    expect((await replayDeadLetters(f.client, f.options))[0]?.outcome).toBe('raw_missing');
    expect(f.client.appendOnce).not.toHaveBeenCalled();
    expect(f.client.mark).not.toHaveBeenCalled();
  });
  it.each([
    { channel_account_id: randomUUID() },
    { tenant_id: randomUUID() },
    { kind: 'event' },
    { append_id: v7() },
    { channel_kind: 'zalo_oa' },
    { v: '2' },
  ])('rejects mismatched raw %j', async (patch) => {
    const f = fixture();
    Object.assign(f.raw.fields, patch);
    expect((await replayDeadLetters(f.client, f.options))[0]?.outcome).toBe('raw_mismatch');
    expect(f.client.appendOnce).not.toHaveBeenCalled();
    expect(f.client.mark).not.toHaveBeenCalled();
    expect(f.client.unpin).not.toHaveBeenCalled();
  });
  it('reports deterministic raw faults', async () => {
    const f = fixture();
    Object.assign(f.dead.fields, { kind: 'raw', error_code: 'unserializable' });
    expect((await replayDeadLetters(f.client, f.options))[0]).toMatchObject({
      outcome: 'not_replayable',
      code: 'unserializable',
    });
  });
  it.each([
    { v: '2' },
    { tenant_id: 'bad' },
    { kind: 'bad' },
    { channel_kind: 'bad' },
    { raw_append_id: randomUUID() },
    { raw_id: 'payload text' },
  ])('reports invalid entry %j', async (patch) => {
    const f = fixture();
    Object.assign(f.dead.fields, patch);
    expect((await replayDeadLetters(f.client, f.options))[0]?.outcome).toBe('invalid_entry');
    expect(f.client.appendOnce).not.toHaveBeenCalled();
  });
  it('silently ignores another account', async () => {
    const f = fixture();
    f.dead.fields.channel_account_id = randomUUID();
    expect(await replayDeadLetters(f.client, f.options)).toEqual([]);
    expect(f.client.marker).not.toHaveBeenCalled();
  });
  it('keeps auxiliary raw_only retryable and pinned', async () => {
    const f = fixture();
    f.raw.fields.payload = JSON.stringify({ listener: 'seen_messages', payload: {} });
    expect((await replayDeadLetters(f.client, f.options))[0]?.outcome).toBe('raw_only');
    expect(f.client.mark).not.toHaveBeenCalled();
    expect(f.client.unpin).not.toHaveBeenCalled();
    expect((await replayDeadLetters(f.client, f.options))[0]).toEqual({
      deadId: f.dead.id,
      outcome: 'raw_only',
    });
  });
  it.each(['seen', 'broken-json', 'missing-msg-id'])(
    'keeps still_rejected retryable and pinned for %s',
    async (mode) => {
      const f = fixture();
      const payload = message();
      delete (payload.data as { msgId?: string }).msgId;
      f.raw.fields.payload =
        mode === 'broken-json'
          ? '{'
          : JSON.stringify({ listener: mode === 'seen' ? 'seen' : 'message', payload });
      const code = mode === 'missing-msg-id' ? 'missing_msg_id' : 'schema_mismatch';
      expect((await replayDeadLetters(f.client, f.options))[0]).toMatchObject({
        outcome: 'still_rejected',
        code,
      });
      expect(f.client.mark).not.toHaveBeenCalled();
      expect(f.client.unpin).not.toHaveBeenCalled();
      expect(f.client.appendOnce).not.toHaveBeenCalled();
    },
  );
  it.each(['message', 'seen_messages', 'seen'])('dry-run %s writes nothing', async (listener) => {
    const f = fixture();
    f.raw.fields.payload = JSON.stringify({ listener, payload: message() });
    await replayDeadLetters(f.client, { ...f.options, dryRun: true });
    expect(f.client.appendOnce).not.toHaveBeenCalled();
    expect(f.client.mark).not.toHaveBeenCalled();
    expect(f.client.unpin).not.toHaveBeenCalled();
  });
  it('keeps self messages provisional other_device without restored send context', async () => {
    const f = fixture();
    const payload = { ...message(), isSelf: true };
    f.raw.fields.payload = JSON.stringify({ listener: 'message', payload });
    await replayDeadLetters(f.client, f.options);
    const event = JSON.parse(mapFields(f.client.appendOnce.mock.calls[0]![3]).payload!);
    expect(event.origin).toBe('other_device');
    expect(event.direction).toBe('outbound');
  });
  it.each([true, false])(
    'infers self=%s from trusted session selfUid when the flag is absent',
    async (self) => {
      const f = fixture();
      const payload = message() as Omit<ReturnType<typeof message>, 'isSelf'> & {
        isSelf?: boolean;
      };
      delete payload.isSelf;
      f.raw.fields.payload = JSON.stringify({ listener: 'message', payload });
      await replayDeadLetters(f.client, {
        ...f.options,
        selfUid: self ? payload.data.uidFrom : '3000000000000000003',
      });
      const event = JSON.parse(mapFields(f.client.appendOnce.mock.calls[0]![3]).payload!);
      expect(event.direction).toBe(self ? 'outbound' : 'inbound');
    },
  );
  it('cannot replay an unclassified sender without trusted selfUid; never marks or unpins', async () => {
    const f = fixture();
    const payload = message() as Omit<ReturnType<typeof message>, 'isSelf'> & { isSelf?: boolean };
    delete payload.isSelf;
    f.raw.fields.payload = JSON.stringify({ listener: 'message', payload });
    expect((await replayDeadLetters(f.client, f.options))[0]?.outcome).toBe(
      'cannot_replay_missing_self',
    );
    expect(f.client.mark).not.toHaveBeenCalled();
    expect(f.client.unpin).not.toHaveBeenCalled();
    expect(f.client.appendOnce).not.toHaveBeenCalled();
    expect(
      (await replayDeadLetters(f.client, { ...f.options, selfUid: payload.data.uidFrom }))[0]
        ?.outcome,
    ).toBe('replayed');
  });
  it.each(['raw_only', 'rejected:schema_mismatch'])(
    'ignores a legacy terminal marker %s',
    async (marker) => {
      const f = fixture();
      f.client.markers.set(f.dead.id, marker);
      expect((await replayDeadLetters(f.client, f.options))[0]?.outcome).toBe('replayed');
      expect(f.client.appendOnce).toHaveBeenCalledTimes(1);
    },
  );
  it('retries successfully after a normalizer repair', async () => {
    const f = fixture();
    const rejected = vi
      .spyOn(normalizers, 'normalizeMessage')
      .mockReturnValueOnce({ ok: false, reason: 'schema_mismatch' });
    try {
      expect((await replayDeadLetters(f.client, f.options))[0]?.outcome).toBe('still_rejected');
      expect(f.client.markers.size).toBe(0);
      expect(f.client.unpin).not.toHaveBeenCalled();
      expect((await replayDeadLetters(f.client, f.options))[0]?.outcome).toBe('replayed');
      expect(f.client.appendOnce).toHaveBeenCalledTimes(1);
    } finally {
      rejected.mockRestore();
    }
  });
  it.each([false, true])(
    'uses Ingress replay echo matching in both orders (echoFirst=%s)',
    async (echoFirst) => {
      const f = fixture();
      const payload = { ...message(), isSelf: true };
      f.raw.fields.payload = JSON.stringify({ listener: 'message', payload });
      const externalMessageId = v7();
      await replayDeadLetters(f.client, {
        ...f.options,
        sends: [
          {
            send: {
              channelAccountId: f.options.channelAccountId,
              externalMessageId,
              origin: 'staff',
              threadType: 'user',
              threadId: payload.threadId,
            },
            ids: { externalEventId: payload.data.msgId },
            echoFirst,
          },
        ],
      });
      const event = JSON.parse(mapFields(f.client.appendOnce.mock.calls[0]![3]).payload!);
      expect(event.origin).toBe('staff');
      expect(event.externalMessageId).toBe(externalMessageId);
    },
  );
  it('deduplicates separate dead ids for one raw, even concurrently', async () => {
    const f = fixture();
    const second = { ...f.dead, id: '2001-0' };
    f.client.rows.set(f.options.deadLetterKey!, [f.dead, second]);
    await Promise.all([
      replayDeadLetters(f.client, { ...f.options, ids: [f.dead.id] }),
      replayDeadLetters(f.client, { ...f.options, ids: [second.id] }),
    ]);
    expect(f.client.rows.get(f.key)?.filter((e) => e.fields.kind === 'event')).toHaveLength(1);
    f.client.rows.set(f.key, []); // raw may be trimmed after its group was successfully replayed
    expect(
      (await replayDeadLetters(f.client, { ...f.options, ids: [second.id] }))[0]?.outcome,
    ).toBe('already_replayed');
  });
  it.each([false, true])(
    'normalizes undo and falls back to the raw timestamp or clock (clock=%s)',
    async (clock) => {
      const f = fixture();
      f.raw.fields.payload = JSON.stringify({
        listener: 'undo',
        receivedAt: '2026-10-19T00:00:00Z',
        payload: { ...message(), data: { msgId: '7001', content: { globalMsgId: '7000' } } },
      });
      if (clock) f.raw.fields.appended_at = 'invalid';
      const now = new Date('2026-10-21T00:00:00.000Z');
      await replayDeadLetters(f.client, { ...f.options, now: () => now });
      const event = JSON.parse(mapFields(f.client.appendOnce.mock.calls[0]![3]).payload!);
      expect(event.type).toBe('recall');
      expect(Date.parse(event.receivedAt)).toBe(
        clock ? now.getTime() : Date.parse(f.raw.fields.appended_at),
      );
    },
  );
  it('retries a lost append reply without duplicating the event', async () => {
    const f = fixture();
    const original = f.client.appendOnce.getMockImplementation()!;
    let first = true;
    f.client.appendOnce.mockImplementation(async (...args) => {
      const result = await original(...args);
      if (first) {
        first = false;
        throw new Error('timeout');
      }
      return result;
    });
    expect((await replayDeadLetters(f.client, f.options))[0]?.outcome).toBe('already_replayed');
    expect(f.client.rows.get(f.key)?.filter((entry) => entry.fields.kind === 'event')).toHaveLength(
      1,
    );
    expect(f.client.appendOnce).toHaveBeenCalledTimes(2);
    expect(f.client.unpin).toHaveBeenCalledOnce();
  });
  it('respects limit, filtering, explicit ids and pages past foreign entries', async () => {
    const f = fixture();
    const foreign = Array.from({ length: 101 }, (_, i) => ({
      id: `${i + 1}-0`,
      fields: { ...f.dead.fields, channel_account_id: randomUUID() },
    }));
    f.client.rows.set(f.options.deadLetterKey!, [
      ...foreign,
      f.dead,
      { ...f.dead, id: '2001-0', fields: { ...f.dead.fields, rejection_code: 'missing_msg_id' } },
    ]);
    expect(
      await replayDeadLetters(f.client, { ...f.options, limit: 1, dryRun: true }),
    ).toHaveLength(1);
    expect(
      await replayDeadLetters(f.client, { ...f.options, codes: ['missing_msg_id'], dryRun: true }),
    ).toEqual([{ deadId: '2001-0', outcome: 'replayed' }]);
    expect(
      await replayDeadLetters(f.client, { ...f.options, ids: ['2001-0'], dryRun: true }),
    ).toEqual([{ deadId: '2001-0', outcome: 'replayed' }]);
  });
  it.each([
    { channelAccountId: 'bad' },
    { limit: 0 },
    { limit: 1001 },
    { codes: ['unknown'] },
    { ids: ['bad'] },
    { after: 'bad' },
    { after: '1-0', ids: ['2-0'] },
    { selfUid: '' },
    { selfUid: 'x'.repeat(129) },
    { ids: Array<string>(1001).fill('1-0') },
  ])('validates options before calls %j', async (patch) => {
    const f = fixture();
    await expect(replayDeadLetters(f.client, { ...f.options, ...patch })).rejects.toThrow();
    expect(f.client.range).not.toHaveBeenCalled();
    expect(f.client.marker).not.toHaveBeenCalled();
    expect(f.client.mark).not.toHaveBeenCalled();
    expect(f.client.appendOnce).not.toHaveBeenCalled();
  });
  it('advances past excluded outcomes without spending the processing limit', async () => {
    const f = fixture();
    const resolved = { ...f.dead, id: '1-0', fields: { ...f.dead.fields, raw_id: '90-0' } };
    f.client.markers.set(
      replayRawMarker(f.options.channelAccountId, '90-0', f.raw.fields.append_id),
      '8000-0',
    );
    f.client.rows.set(f.options.deadLetterKey!, [
      resolved,
      { ...f.dead, id: '2-0', fields: { ...f.dead.fields, v: '2' } },
      {
        ...f.dead,
        id: '3-0',
        fields: { ...f.dead.fields, kind: 'raw', error_code: 'unserializable' },
      },
      f.dead,
      { ...f.dead, id: '2001-0' },
    ]);
    const first = await replayDeadLetters(f.client, { ...f.options, limit: 1, dryRun: true });
    expect(first.map((r) => r.outcome)).toEqual([
      'already_replayed',
      'invalid_entry',
      'not_replayable',
      'replayed',
    ]);
    expect(first.nextCursor).toBe(f.dead.id);
    expect(JSON.parse(formatResults(first).at(-1)!)).toMatchObject({ nextCursor: f.dead.id });
    const second = await replayDeadLetters(f.client, {
      ...f.options,
      after: first.nextCursor,
      limit: 1,
      dryRun: true,
    });
    expect(second.map((r) => r.deadId)).toEqual(['2001-0']);
    expect(second.nextCursor).toBeUndefined();
  });
  it('bounds shared-stream scanning and resumes after the last entry actually scanned', async () => {
    const f = fixture();
    const foreign = Array.from({ length: MAX_SCAN }, (_, i) => ({
      id: `${i + 1}-0`,
      fields: { ...f.dead.fields, channel_account_id: randomUUID() },
    }));
    f.dead.id = `${MAX_SCAN + 1}-0`;
    f.client.rows.set(f.options.deadLetterKey!, [...foreign, f.dead]);
    const first = await replayDeadLetters(f.client, f.options);
    expect(first).toHaveLength(0);
    expect(first.nextCursor).toBe(`${MAX_SCAN}-0`);
    expect(f.client.range).toHaveBeenCalledTimes(MAX_SCAN / 100 + 1);
    const second = await replayDeadLetters(f.client, { ...f.options, after: first.nextCursor });
    expect(second[0]?.outcome).toBe('replayed');
    expect(second.nextCursor).toBeUndefined();
  });
  it.each(['absent', 'foreign', 'filtered'])(
    'warns for explicit %s ids and returns CLI exit 3',
    async (mode) => {
      const f = fixture();
      if (mode === 'foreign') f.dead.fields.channel_account_id = randomUUID();
      const ids = [mode === 'absent' ? '9999-0' : f.dead.id];
      const results = await replayDeadLetters(f.client, {
        ...f.options,
        ids,
        ...(mode === 'filtered' ? { codes: ['missing_msg_id'] } : {}),
      });
      expect(results).toEqual([{ deadId: ids[0], outcome: 'skipped_unknown_id' }]);
      expect(JSON.parse(formatResults(results)[0]!)).toMatchObject({
        outcome: 'skipped_unknown_id',
      });
      expect(replayExitCode(results)).toBe(3);
      expect(f.client.appendOnce).not.toHaveBeenCalled();
    },
  );
  it('parses operator self uid and exclusive cursor; successful selections exit 0', async () => {
    const f = fixture();
    const payload = message() as Omit<ReturnType<typeof message>, 'isSelf'> & { isSelf?: boolean };
    delete payload.isSelf;
    f.raw.fields.payload = JSON.stringify({ listener: 'message', payload });
    const options = parseReplayArgs([
      '--account',
      f.options.channelAccountId,
      '--after',
      '1999-99',
      '--self-uid',
      '2000000000000000002',
      '--dry-run',
    ]);
    expect(options).toMatchObject({
      after: '1999-99',
      selfUid: '2000000000000000002',
      dryRun: true,
    });
    const results = await replayDeadLetters(f.client, { ...f.options, ...options });
    expect(results[0]?.outcome).toBe('replayed');
    expect(replayExitCode(results)).toBe(0);
    expect(() =>
      parseReplayArgs(['--account', f.options.channelAccountId, '--self-uid', '']),
    ).toThrow();
    expect(() => parseReplayArgs(['--account', f.options.channelAccountId, '--after'])).toThrow();
  });
  it('formats only safe result fields and a summary', async () => {
    const f = fixture();
    const lines = formatResults(await replayDeadLetters(f.client, f.options));
    expect(JSON.parse(lines.at(-1)!)).toEqual({ summary: { replayed: 1 } });
    const payload = message();
    for (const secret of [
      payload.data.content,
      payload.data.uidFrom,
      payload.data.dName,
      payload.threadId,
    ])
      expect(lines.join('\n')).not.toContain(secret);
    expect(formatResults([])).toEqual(['{"summary":{}}']);
  });
});

describe('replayDeadLetters against Redis', () => {
  const {
    REDIS_HOST = 'redis',
    REDIS_PORT = '6379',
    REDIS_PASSWORD = '',
    REDIS_DB = '0',
  } = process.env;
  const auth = REDIS_PASSWORD ? `:${encodeURIComponent(REDIS_PASSWORD)}@` : '';
  let redis: Redis;
  const keys: string[] = [];
  beforeAll(async () => {
    redis = await connectRedis(`redis://${auth}${REDIS_HOST}:${REDIS_PORT}/${REDIS_DB}`, {
      readyTimeoutMs: 3000,
    });
  });
  afterAll(async () => {
    if (!redis) return;
    if (keys.length) await redis.del(...keys);
    await redis.quit();
  });
  async function setup(envelope: unknown = { listener: 'message', payload: message() }) {
    const scope: StreamScope = {
      tenantId: randomUUID(),
      channelAccountId: randomUUID(),
      kind: 'zalo_personal',
    };
    const key = zaloEventsStreamKey(scope.channelAccountId);
    const deadLetterKey = `test:dead:${randomUUID()}`;
    const markerKey = `test:marker:${randomUUID()}`;
    keys.push(key, deadLetterKey, markerKey, zaloPinnedKey(scope.channelAccountId));
    const writer = new EventStreamWriter(redisStreamClient(redis), scope, { deadLetterKey });
    const raw = await writer.appendRaw(envelope);
    const rejection = await writer.appendRejection('replay_exhausted', raw);
    await writer.close();
    const options = { channelAccountId: scope.channelAccountId, deadLetterKey, markerKey };
    return { scope, key, raw, rejection, options };
  }
  it.each([false, true])(
    'appends one event across repeated/concurrent runs (parallel=%s), then unpins',
    async (parallel) => {
      const f = await setup();
      const client = redisDeadLetterClient(redis);
      const run = () => replayDeadLetters(client, f.options);
      const results = parallel ? await Promise.all([run(), run()]) : [await run(), await run()];
      expect(
        results
          .flat()
          .map((r) => r.outcome)
          .sort(),
      ).toEqual(['already_replayed', 'replayed']);
      const entries = (await redis.xrange(f.key, '-', '+')).map(([, fields]) => mapFields(fields));
      const events = entries.filter((e) => e.kind === 'event');
      expect(events).toHaveLength(1);
      expect(events[0]?.raw_append_id).toBe(f.raw.appendId);
      expect(events[0]?.raw_id).toBe(f.raw.id);
      expect(await redis.zcard(zaloPinnedKey(f.scope.channelAccountId))).toBe(0);
      expect(await redis.xlen(f.options.deadLetterKey)).toBe(1);
      expect((await run())[0]?.outcome).toBe('already_replayed');
      expect(await redis.xlen(f.options.deadLetterKey)).toBe(1);
    },
  );
  it('reports deleted raw without writing any event or changing dead letter', async () => {
    const f = await setup();
    await redis.xdel(f.key, f.raw.id);
    expect((await replayDeadLetters(redisDeadLetterClient(redis), f.options))[0]?.outcome).toBe(
      'raw_missing',
    );
    expect(await redis.xlen(f.key)).toBe(0);
    expect(await redis.xlen(f.options.deadLetterKey)).toBe(1);
    expect(await redis.hlen(f.options.markerKey)).toBe(0);
  });
  it('leaves account B dead entries and pins untouched when replaying A', async () => {
    const a = await setup();
    const b = await setup();
    const writer = new EventStreamWriter(redisStreamClient(redis), b.scope, {
      deadLetterKey: a.options.deadLetterKey,
    });
    const rejected = await writer.appendRejection('missing_msg_id', b.raw);
    await writer.close();
    const result = await replayDeadLetters(redisDeadLetterClient(redis), a.options);
    expect(result).toHaveLength(1);
    expect(result[0]?.deadId).toBe(a.rejection.id);
    expect(await redis.hget(a.options.markerKey, rejected.id)).toBeNull();
    expect(await redis.xlen(b.key)).toBe(1);
    expect(await redis.zcard(zaloPinnedKey(b.scope.channelAccountId))).toBe(1);
    expect(await redis.xlen(a.options.deadLetterKey)).toBe(2);
  });
  it('deduplicates two durable rejections of one raw and recovers a crash before unpin', async () => {
    const f = await setup();
    const writer = new EventStreamWriter(redisStreamClient(redis), f.scope, {
      deadLetterKey: f.options.deadLetterKey,
    });
    const second = await writer.appendRejection('replay_exhausted', f.raw);
    await writer.close();
    const client = redisDeadLetterClient(redis);
    const interrupted: DeadLetterClient = {
      ...client,
      unpin: async () => {
        throw new Error('simulated crash after durable append');
      },
    };
    await expect(
      replayDeadLetters(interrupted, { ...f.options, ids: [f.rejection.id] }),
    ).rejects.toThrow('simulated crash');
    expect(await redis.zcard(zaloPinnedKey(f.scope.channelAccountId))).toBe(1);
    expect(
      await redis.hget(
        f.options.markerKey,
        replayRawMarker(f.scope.channelAccountId, f.raw.id, f.raw.appendId),
      ),
    ).toMatch(/^\d+-\d+$/);
    const results = await Promise.all(
      [f.rejection.id, second.id].map((id) =>
        replayDeadLetters(client, { ...f.options, ids: [id] }),
      ),
    );
    expect(results.flat().every((r) => r.outcome === 'already_replayed')).toBe(true);
    expect(
      (await redis.xrange(f.key, '-', '+')).filter(
        ([, fields]) => mapFields(fields).kind === 'event',
      ),
    ).toHaveLength(1);
    expect(await redis.zcard(zaloPinnedKey(f.scope.channelAccountId))).toBe(0);
    expect(await redis.xlen(f.options.deadLetterKey)).toBe(2);
    await redis.xdel(f.key, f.raw.id);
    expect((await replayDeadLetters(client, { ...f.options, ids: [second.id] }))[0]?.outcome).toBe(
      'already_replayed',
    );
  });
  it('atomically deduplicates parallel runs for different dead ids referencing one raw', async () => {
    const f = await setup();
    const writer = new EventStreamWriter(redisStreamClient(redis), f.scope, {
      deadLetterKey: f.options.deadLetterKey,
    });
    const second = await writer.appendRejection('schema_mismatch', f.raw);
    await writer.close();
    const client = redisDeadLetterClient(redis);
    const results = await Promise.all(
      [f.rejection.id, second.id].map((id) =>
        replayDeadLetters(client, { ...f.options, ids: [id] }),
      ),
    );
    expect(
      results
        .flat()
        .map((r) => r.outcome)
        .sort(),
    ).toEqual(['already_replayed', 'replayed']);
    expect(
      (await redis.xrange(f.key, '-', '+')).filter(
        ([, fields]) => mapFields(fields).kind === 'event',
      ),
    ).toHaveLength(1);
    expect(await redis.zcard(zaloPinnedKey(f.scope.channelAccountId))).toBe(0);
    expect(await redis.xlen(f.options.deadLetterKey)).toBe(2);
  });
  it.each(['raw_only', 'still_rejected', 'invalid_entry'])(
    'retains the real pin for %s without a marker',
    async (outcome) => {
      const payload = message();
      delete (payload.data as { msgId?: string }).msgId;
      const f = await setup(
        outcome === 'raw_only'
          ? { listener: 'seen_messages', payload: {} }
          : { listener: 'message', payload },
      );
      let deadId = f.rejection.id;
      if (outcome === 'invalid_entry') {
        const fields = mapFields(
          (await redis.xrange(f.options.deadLetterKey, deadId, deadId))[0]![1],
        );
        fields.v = '2';
        deadId = (await redis.xadd(
          f.options.deadLetterKey,
          '*',
          ...Object.entries(fields).flat(),
        ))!;
      }
      const before = await redis.xlen(f.options.deadLetterKey);
      expect(
        (await replayDeadLetters(redisDeadLetterClient(redis), { ...f.options, ids: [deadId] }))[0]
          ?.outcome,
      ).toBe(outcome);
      expect(await redis.zcard(zaloPinnedKey(f.scope.channelAccountId))).toBe(1);
      expect(await redis.hlen(f.options.markerKey)).toBe(0);
      expect(await redis.xlen(f.key)).toBe(1);
      expect(await redis.xlen(f.options.deadLetterKey)).toBe(before);
    },
  );
  it('reaches three pending entries after 1500 already-replayed entries, with a resumable cursor', async () => {
    const f = await setup();
    const client = redisDeadLetterClient(redis);
    await replayDeadLetters(client, f.options);
    const existing = (
      await redis.xrange(f.options.deadLetterKey, f.rejection.id, f.rejection.id)
    )[0]![1];
    const pipeline = redis.pipeline();
    for (let i = 0; i < 1499; i++) pipeline.xadd(f.options.deadLetterKey, '*', ...existing);
    const replies = await pipeline.exec();
    expect(replies).toHaveLength(1499);
    expect(replies?.every(([error]) => error === null)).toBe(true);
    const writer = new EventStreamWriter(redisStreamClient(redis), f.scope, {
      deadLetterKey: f.options.deadLetterKey,
    });
    const pending: string[] = [];
    for (let i = 0; i < 3; i++) {
      const payload = message();
      payload.data.msgId = String(8000 + i);
      const raw = await writer.appendRaw({ listener: 'message', payload });
      pending.push((await writer.appendRejection('replay_exhausted', raw)).id);
    }
    await writer.close();
    const first = await replayDeadLetters(client, { ...f.options, limit: 2 });
    expect(first.filter((r) => r.outcome === 'already_replayed')).toHaveLength(1500);
    expect(first.filter((r) => r.outcome === 'replayed').map((r) => r.deadId)).toEqual(
      pending.slice(0, 2),
    );
    expect(first.nextCursor).toBe(pending[1]);
    const second = await replayDeadLetters(client, {
      ...f.options,
      after: first.nextCursor,
      limit: 2,
    });
    expect(second.map((r) => r.deadId)).toEqual([pending[2]]);
    expect(second[0]?.outcome).toBe('replayed');
    expect(second.nextCursor).toBeUndefined();
    expect(
      (await redis.xrange(f.key, '-', '+')).filter(
        ([, fields]) => mapFields(fields).kind === 'event',
      ),
    ).toHaveLength(4);
    expect(await redis.zcard(zaloPinnedKey(f.scope.channelAccountId))).toBe(0);
    expect(await redis.xlen(f.options.deadLetterKey)).toBe(1503);
  });
});
