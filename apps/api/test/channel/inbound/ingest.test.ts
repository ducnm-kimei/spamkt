import { Writable } from 'node:stream';
import { Redis } from 'ioredis';
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { ZALO_CORE_GROUP, zaloEventsStreamKey } from '@spamkt/shared';
import { branches, users } from '../../../src/db/schema/index.js';
import * as database from '../../../src/platform/db/index.js';
import { createChannelAccount } from '../../../src/modules/channel/channel-account.repository.js';
import { createIngestProcessor } from '../../../src/modules/channel/inbound/ingest.js';
import { insertRawEvent } from '../../../src/modules/channel/inbound/raw-events.repository.js';
import {
  CoreStreamConsumer,
  createIngestLogger,
  type IngestOutcome,
} from '../../../src/modules/channel/inbound/core-consumer.js';
import {
  parseStreamRecord,
  type StreamRecord,
} from '../../../src/modules/channel/inbound/stream-record.js';
import { createTestTenant } from '../../support/tenant-fixture.js';
import { createProvisionedTenant } from '../../support/provisioned-tenant-fixture.js';
import { createTestStreams } from '../../support/zalo-stream.js';
import { platformHealthRow } from '../../support/platform-health.js';

const connection = {
  host: process.env.REDIS_HOST ?? 'redis',
  port: Number(process.env.REDIS_PORT ?? 6379),
  db: Number(process.env.REDIS_DB ?? 0),
  ...(process.env.REDIS_PASSWORD ? { password: process.env.REDIS_PASSWORD } : {}),
};
const redis = new Redis(connection);
redis.on('error', () => {
  /* Awaited commands surface connection errors. */
});
const streamsList: ReturnType<typeof createTestStreams>[] = [];
const consumers: CoreStreamConsumer[] = [];
const privateText = `text-${uuidv7()}`;
const privateName = `name-${uuidv7()}`;
const privateUid = `uid-${uuidv7()}`;
const envelope = {
  listener: 'message',
  payload: { data: { msgId: ' 123 ', text: privateText, name: privateName, uid: privateUid } },
};
const logs: string[] = [];
const logger = createIngestLogger(
  'debug',
  new Writable({
    write(chunk: Buffer, _encoding, done) {
      logs.push(chunk.toString());
      done();
    },
  }),
);
async function fixture(tenantId = '') {
  tenantId ||= await createTestTenant(`Ingest ${uuidv7()}`);
  const branchId = uuidv7();
  const createdBy = uuidv7();
  await database.withTenant(tenantId, async (tx) => {
    await tx.insert(branches).values({ id: branchId, tenantId, name: `Branch ${branchId}` });
    await tx.insert(users).values({
      id: createdBy,
      tenantId,
      fullName: `Owner ${createdBy}`,
      email: `${createdBy}@example.vn`,
    });
  });
  const kind = 'zalo_personal' as const;
  const account = await database.withTenant(tenantId, (tx) =>
    createChannelAccount(tx, { tenantId, branchId, createdBy, kind }, 1),
  );
  if (!account.ok) throw new Error('fixture account refused');
  const scope = { tenantId, channelAccountId: account.id, kind };
  const streams = createTestStreams(redis);
  streamsList.push(streams);
  await streams.register(account.id);
  return { ...scope, streams };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;
async function append(
  f: Fixture,
  payload: { listener: string; payload: unknown; receivedAt?: string } = envelope,
): Promise<StreamRecord> {
  const ref = await f.streams.appendRaw(f, payload);
  const rows = await redis.xrange(zaloEventsStreamKey(f.channelAccountId), ref.id, ref.id);
  const parsed = parseStreamRecord(zaloEventsStreamKey(f.channelAccountId), ref.id, rows[0]![1]);
  if (!parsed.ok) throw new Error('fixture record invalid');
  return parsed.record;
}
const rows = (f: Pick<Fixture, 'tenantId' | 'channelAccountId'>) =>
  database.withTenant(f.tenantId, (tx) =>
    tx.execute<{ event_type: string; external_event_id: string | null }>(sql`
  SELECT event_type, external_event_id FROM channel_events_raw WHERE channel_account_id = ${f.channelAccountId}
`),
  );
const pending = async (f: Fixture) =>
  ((await redis.xpending(zaloEventsStreamKey(f.channelAccountId), ZALO_CORE_GROUP)) as [number])[0];
const consumer = (
  f: Fixture,
  process: (record: StreamRecord) => Promise<IngestOutcome>,
  failAck = false,
) => {
  let connections = 0;
  const c = new CoreStreamConsumer({
    connect: () => {
      const client = new Redis(connection);
      if (++connections === 2 && failAck)
        vi.spyOn(client, 'multi').mockImplementationOnce(() => {
          throw new Error('ACK_SIMULATED');
        });
      return client;
    },
    process,
    logger,
    options: {
      indexKey: f.streams.indexKey,
      deadLetterKey: f.streams.deadLetterKey,
      consumer: `core:${uuidv7()}`,
      blockMs: 20,
      claimIdleMs: 30,
      discoverMs: 40,
      maxAttempts: 20,
    },
  });
  consumers.push(c);
  c.start();
  return c;
};
const statusPayload = (f: Fixture) => ({
  type: 'status',
  tenantId: f.tenantId,
  channelAccountId: f.channelAccountId,
  state: 'connected',
  at: new Date().toISOString(),
});
afterEach(async () => {
  for (const c of consumers.splice(0)) await c.stop();
  vi.restoreAllMocks();
  for (const secret of [privateText, privateName, privateUid])
    expect(logs.join('')).not.toContain(secret);
});
afterAll(async () => {
  try {
    for (const streams of streamsList) await streams.cleanup();
  } finally {
    try {
      await redis.quit();
    } finally {
      await database.closeDatabase();
    }
  }
});
describe('tenant checked ingest', () => {
  it('deduplicates three direct attempts and consumer replay after a lost ack', async () => {
    const f = await fixture();
    const record = await append(f);
    const process = createIngestProcessor({});
    for (let i = 0; i < 3; i++) expect(await process(record)).toEqual({ kind: 'ack' });
    await redis.xreadgroup('GROUP', ZALO_CORE_GROUP, 'core:lost', 'STREAMS', record.streamKey, '>');
    consumer(f, process);
    await vi.waitFor(async () => expect(await pending(f)).toBe(0));
    expect((await rows(f)).rows).toEqual([{ event_type: 'message', external_event_id: '123' }]);
  });
  it('rolls back a handler write, retains the PEL, then retries atomically', async () => {
    const f = await fixture();
    const raw = await append(f);
    // Remove the raw entry from delivery; the handler explicitly writes its row in the event transaction.
    await redis.xreadgroup('GROUP', ZALO_CORE_GROUP, 'core:setup', 'STREAMS', raw.streamKey, '>');
    await redis.xack(raw.streamKey, ZALO_CORE_GROUP, raw.id);
    const eventRef = await f.streams.appendEvent(
      f,
      {
        ...statusPayload(f),
        type: 'status',
        state: 'connected',
        reason: null,
        closeCode: null,
        lastProbeAt: null,
      },
      null,
    );
    let allow = false;
    const handler = vi.fn(
      async (tx: database.Tx, account: Parameters<typeof insertRawEvent>[1]) => {
        await insertRawEvent(tx, account, raw);
        if (!allow) throw new Error('SIMULATED_DEATH');
      },
    );
    const process = createIngestProcessor({ status: handler });
    let rolledBack = 0;
    consumer(f, async (record) => {
      const outcome = await process(record);
      if (outcome.kind === 'retry') rolledBack++;
      return outcome;
    });
    await vi.waitFor(() => expect(rolledBack).toBeGreaterThan(0));
    expect(await pending(f)).toBe(1);
    expect((await rows(f)).rows).toHaveLength(0);
    expect(eventRef.id).not.toBe(raw.id);
    allow = true;
    await vi.waitFor(async () => expect(await pending(f)).toBe(0));
    expect((await rows(f)).rows).toHaveLength(1);
  });
  it('replays a committed entry when ack fails once', async () => {
    const f = await fixture();
    await append(f);
    const process = vi.fn(createIngestProcessor({}));
    consumer(f, process, true);
    await vi.waitFor(async () => {
      expect(process.mock.calls.length).toBeGreaterThanOrEqual(2);
      expect(await pending(f)).toBe(0);
    });
    expect((await rows(f)).rows).toHaveLength(1);
  });
  it('dead letters a forged tenant with only its claimed id', async () => {
    const a = await fixture();
    const b = await fixture();
    const record = await append({ ...a, tenantId: b.tenantId });
    const process = createIngestProcessor({});
    expect(await process(record)).toEqual({ kind: 'dead', code: 'account_not_found' });
    consumer(a, process);
    await vi.waitFor(async () => expect(await redis.xlen(a.streams.deadLetterKey)).toBe(1));
    const dead = await redis.xrange(a.streams.deadLetterKey, '-', '+');
    expect(
      Object.fromEntries(
        Array.from({ length: dead[0]![1].length / 2 }, (_, i) => [
          dead[0]![1][2 * i],
          dead[0]![1][2 * i + 1],
        ]),
      ),
    ).toMatchObject({ claimed_tenant_id: b.tenantId, error_code: 'account_not_found' });
    expect((await rows(a)).rows).toHaveLength(0);
    expect((await rows({ ...a, tenantId: b.tenantId })).rows).toHaveLength(0);
  });
  it('rejects scope, malformed events and absent handlers before database access', async () => {
    const f = await fixture();
    const raw = await append(f);
    const spy = vi.spyOn(database, 'withTenant');
    const process = createIngestProcessor({ status: async () => undefined });
    expect(
      await process({
        ...raw,
        kind: 'event',
        eventType: 'status',
        payload: { ...statusPayload(f), tenantId: uuidv7() },
      }),
    ).toEqual({ kind: 'dead', code: 'scope_mismatch' });
    expect(await process({ ...raw, kind: 'event', eventType: 'status', payload: {} })).toEqual({
      kind: 'dead',
      code: 'invalid_event',
    });
    expect(
      await createIngestProcessor({})({
        ...raw,
        kind: 'event',
        eventType: 'status',
        payload: statusPayload(f),
      }),
    ).toEqual({ kind: 'dead', code: 'unsupported_event' });
    expect(spy).not.toHaveBeenCalled();
  });
  it('stores raw for a suspended tenant', async () => {
    const tenant = await createProvisionedTenant();
    const f = await fixture(tenant.tenantId);
    await database.withPlatformTenant(tenant.tenantId, (tx) =>
      tx.execute(
        sql`SELECT platform_suspend_tenant(${tenant.tenantId}::uuid, ${tenant.adminId}::uuid, NULL::inet, ${uuidv7()}::uuid)`,
      ),
    );
    expect(await createIngestProcessor({})(await append(f))).toEqual({ kind: 'ack' });
    expect((await rows(f)).rows).toHaveLength(1);
  });
  it('stores raw for a removed account', async () => {
    const f = await fixture();
    await database.withTenant(f.tenantId, (tx) =>
      tx.execute(
        sql`UPDATE channel_accounts SET lifecycle = 'removed', desired_state = 'stopped', removed_at = now() WHERE id = ${f.channelAccountId}`,
      ),
    );
    expect(await createIngestProcessor({})(await append(f))).toEqual({ kind: 'ack' });
    expect((await rows(f)).rows).toHaveLength(1);
  });
  it.each([
    ['reaction', 0, 'reaction', '0'],
    ['undo', Number.MAX_SAFE_INTEGER, 'undo', String(Number.MAX_SAFE_INTEGER)],
    ['unrecognized', 'id', 'unknown', 'id'],
    ['old_messages', -1, 'old_messages', null],
    ['old_reactions', Number.MAX_SAFE_INTEGER + 1, 'old_reactions', null],
    ['seen_messages', ' '.repeat(5), 'seen_messages', null],
    ['delivered_messages', 'x'.repeat(129), 'delivered_messages', null],
    ['friend_event', 'x'.repeat(128), 'friend_event', 'x'.repeat(128)],
    ['group_event', 1.5, 'group_event', null],
  ])('extracts raw metadata for %s', async (listener, msgId, eventType, externalId) => {
    const f = await fixture();
    const raw = await append(f, { listener: String(listener), payload: { data: { msgId } } });
    expect(await createIngestProcessor({})(raw)).toEqual({ kind: 'ack' });
    expect((await rows(f)).rows).toEqual([
      { event_type: eventType, external_event_id: externalId },
    ]);
  });
  it('rejects an unknown tenant without writing under the real tenant', async () => {
    const f = await fixture();
    const raw = await append(f);
    expect(await createIngestProcessor({})({ ...raw, tenantId: uuidv7() })).toEqual({
      kind: 'dead',
      code: 'account_not_found',
    });
    expect((await rows(f)).rows).toHaveLength(0);
  });
  it.each([
    [Object.assign(new Error('private SQL detail'), { code: '40001' }), 'DB_40001'],
    [new database.DbAccessError('TX_ABORTED'), 'TX_ABORTED'],
    [new Error(privateText), 'PROCESS_FAILED'],
  ])('returns only a stable retry code (%s)', async (error, code) => {
    const f = await fixture();
    const raw = await append(f);
    const process = createIngestProcessor({
      status: async () => {
        throw error;
      },
    });
    expect(
      await process({ ...raw, kind: 'event', eventType: 'status', payload: statusPayload(f) }),
    ).toEqual({
      kind: 'retry',
      code,
    });
    expect((await rows(f)).rows).toHaveLength(0);
  });
  it('decodes the locked account timestamp as Date', async () => {
    const f = await fixture();
    const raw = await append(f);
    const handler = vi.fn(
      async (_tx: database.Tx, account: Parameters<typeof insertRawEvent>[1]) => {
        expect(account.statusChangedAt).toBeInstanceOf(Date);
        expect(Number.isFinite(account.statusChangedAt.getTime())).toBe(true);
      },
    );
    expect(
      await createIngestProcessor({ status: handler })({
        ...raw,
        kind: 'event',
        eventType: 'status',
        payload: statusPayload(f),
      }),
    ).toEqual({ kind: 'ack' });
    expect(handler).toHaveBeenCalledOnce();
  });
  it('rejects event/header type mismatch before database access', async () => {
    const f = await fixture();
    const raw = await append(f);
    const spy = vi.spyOn(database, 'withTenant');
    const handler = vi.fn(async () => undefined);
    expect(
      await createIngestProcessor({ status: handler })({
        ...raw,
        kind: 'event',
        eventType: 'message',
        payload: statusPayload(f),
      }),
    ).toEqual({ kind: 'dead', code: 'invalid_event' });
    expect(spy).not.toHaveBeenCalled();
    expect(handler).not.toHaveBeenCalled();
  });
  it('stores raw containing NUL and lone surrogates while preserving emoji and literal escapes', async () => {
    const f = await fixture();
    const text = 'a\u0000b\ud800c\udfff😀\\u0000';
    const raw = await append(f, {
      listener: 'message',
      payload: { data: { msgId: 'id\u0000', text }, nested: [{ ['key\u0000\ud800']: text }] },
    });
    const original = JSON.stringify(raw.payload);
    expect(await createIngestProcessor({})(raw)).toEqual({ kind: 'ack' });
    const stored = await database.withTenant(f.tenantId, (tx) =>
      tx.execute<{ payload: unknown; external_event_id: string }>(sql`
      SELECT payload, external_event_id FROM channel_events_raw
      WHERE channel_account_id = ${f.channelAccountId} AND stream_id = ${raw.id}
    `),
    );
    expect(stored.rows).toEqual([
      {
        external_event_id: 'id',
        payload: {
          listener: 'message',
          payload: {
            data: { msgId: 'id', text: 'abc😀\\u0000' },
            nested: [{ key: 'abc😀\\u0000' }],
          },
        },
      },
    ]);
    expect(JSON.stringify(raw.payload)).toBe(original);
  });
  it.each(['22P05', '22021', '22P02', '23514', '22001', '23502'])(
    'dead letters permanent data error %s after rollback',
    async (code) => {
      const f = await fixture();
      const raw = await append(f);
      const process = createIngestProcessor({
        status: async (tx, account) => {
          await insertRawEvent(tx, account, raw);
          throw Object.assign(new Error('DATA_REJECTED'), { cause: { code } });
        },
      });
      expect(
        await process({ ...raw, kind: 'event', eventType: 'status', payload: statusPayload(f) }),
      ).toEqual({ kind: 'dead', code: 'invalid_data' });
      expect((await rows(f)).rows).toHaveLength(0);
    },
  );
  // S2-18b, erd.md decision 15: touchLastEvent syncs the platform copy, which only copies
  // last_event_at when it advances by 60 seconds or more; an older raw event writes nothing.
  it('syncs the platform last_event_at from raw events, per tenant', async () => {
    const f = await fixture();
    const other = await fixture();
    const otherBefore = await platformHealthRow(other.channelAccountId);
    expect(otherBefore).toMatchObject({ accountTenantId: other.tenantId, lastEventAt: null });
    const t = Date.now() - 120_000;
    const at = (ms: number) => new Date(t + ms).toISOString();
    const process = createIngestProcessor({});
    const ingestAt = async (ms: number) =>
      expect(
        await process(await append(f, { listener: 'message', payload: {}, receivedAt: at(ms) })),
      ).toEqual({ kind: 'ack' });
    const lastEventAt = async () => (await platformHealthRow(f.channelAccountId))?.lastEventAt;
    await ingestAt(0);
    expect(await lastEventAt()).toBe(t);
    await ingestAt(10_000);
    expect(await lastEventAt()).toBe(t);
    await ingestAt(70_000);
    expect(await lastEventAt()).toBe(t + 70_000);
    const before = await platformHealthRow(f.channelAccountId);
    await ingestAt(5_000);
    expect(await platformHealthRow(f.channelAccountId)).toEqual(before);
    expect((await rows(f)).rows).toHaveLength(4);
    expect(await platformHealthRow(other.channelAccountId)).toEqual(otherBefore);
  });
  it('rejects non-object raw envelopes without committing', async () => {
    const f = await fixture();
    const raw = await append(f);
    expect(await createIngestProcessor({})({ ...raw, payload: [] })).toEqual({
      kind: 'dead',
      code: 'invalid_record',
    });
    expect((await rows(f)).rows).toHaveLength(0);
  });
});
