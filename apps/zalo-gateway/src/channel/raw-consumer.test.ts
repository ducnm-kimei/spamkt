// Raw recovery (S0-10g7): crash recovery through the gateway consumer group, shared-stream filtering,
// poison parking and live acknowledgement. Real XREADGROUP/XCLAIM/XACK against the Compose Redis
// (Valkey; `make test` starts it) with the real writer, Ingress and correlator; a few edge cases with
// an in-memory client. Synthetic fixtures only; no Zalo.
import { randomUUID } from 'node:crypto';
import type { Redis } from 'ioredis';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  connectRedis,
  EventStreamWriter,
  redisStreamClient,
  type StreamEntryRef,
  type StreamScope,
} from '../stream.js';
import { Ingress, type EntryContext } from './ingest.js';
import type { RawZcaMessage } from './normalize.js';
import { EchoCorrelator, type PendingSend } from './origin.js';
import {
  CONSUMER,
  GROUP_PREFIX,
  RawConsumer,
  RawConsumerError,
  redisRawClient,
  type RawStreamClient,
  type RawStreamEntry,
} from './raw-consumer.js';

const TENANT = '0199a000-0000-7000-8000-000000000001';
const ACCOUNT = '0199a000-0000-7000-8000-0000000000a1';
const OTHER_ACCOUNT = '0199a000-0000-7000-8000-0000000000a2';
const SEND_1 = '0199a000-0000-7000-8000-00000000c001';
const scope: StreamScope = { tenantId: TENANT, channelAccountId: ACCOUNT, kind: 'zalo_personal' };
const other: StreamScope = { ...scope, channelAccountId: OTHER_ACCOUNT };
const CUSTOMER = '1000000000000000001';
const SPA = '2000000000000000002';
const TS_MS = 1_760_000_000_000;

function message(msgId: string, self = false): RawZcaMessage {
  return {
    type: 0,
    threadId: CUSTOMER,
    isSelf: self,
    data: {
      msgId,
      cliMsgId: `cli-${msgId}`,
      uidFrom: self ? SPA : CUSTOMER,
      dName: 'Khách Thử Nghiệm',
      msgType: 'webchat',
      ts: String(TS_MS),
      content: 'Xin chào spa',
    },
  };
}

const send: PendingSend = {
  channelAccountId: ACCOUNT,
  externalMessageId: SEND_1,
  origin: 'staff',
  threadType: 'user',
  threadId: CUSTOMER,
};

const toMap = (fields: string[]) => {
  const map: Record<string, string> = {};
  for (let i = 0; i + 1 < fields.length; i += 2) map[fields[i]!] = fields[i + 1]!;
  return map;
};

describe('RawConsumer against Redis', () => {
  const { REDIS_HOST = 'redis', REDIS_PORT = '6379', REDIS_PASSWORD = '' } = process.env;
  const { REDIS_DB = '0' } = process.env;
  const auth = REDIS_PASSWORD ? `:${encodeURIComponent(REDIS_PASSWORD)}@` : '';
  const url = `redis://${auth}${REDIS_HOST}:${REDIS_PORT}/${REDIS_DB}`;
  let redis: Redis;
  const keys: string[] = [];

  beforeAll(async () => {
    try {
      redis = await connectRedis(url, { readyTimeoutMs: 3000 });
    } catch (err) {
      throw new Error('Redis not ready at REDIS_HOST:REDIS_PORT within 3 s; use make test', {
        cause: err,
      });
    }
  }, 10_000);
  afterAll(async () => {
    if (!redis) return;
    if (keys.length > 0) await redis.del(...keys);
    await redis.quit();
  });

  function streams() {
    const key = `test:zalo:events:${randomUUID()}`;
    const dead = `${key}:dead`;
    keys.push(key, dead);
    return { key, dead };
  }

  /** One account child: writer, Ingress (real correlator) and consumer on the given streams. */
  function child(s: { key: string; dead: string }, o: { maxDeliveries?: number } = {}) {
    const writer = new EventStreamWriter(redisStreamClient(redis), scope, {
      key: s.key,
      deadLetterKey: s.dead,
    });
    const fatal: unknown[] = [];
    const errors: unknown[] = [];
    let consumer: RawConsumer | undefined = undefined;
    const ingress = new Ingress({
      writer,
      correlator: new EchoCorrelator<EntryContext>(),
      scope: { tenantId: TENANT, channelAccountId: ACCOUNT, selfUid: SPA },
      onComplete: (raw) => consumer!.complete(raw),
      onFatal: (err) => void fatal.push(err),
    });
    consumer = new RawConsumer({
      client: redisRawClient(redis),
      scope,
      ingress,
      writer,
      key: s.key,
      pollMs: 5,
      onError: (err) => void errors.push(err),
      ...o,
    });
    return { writer, ingress, consumer, fatal, errors };
  }

  const pendingCount = async (key: string, group: string) =>
    ((await redis.xpending(key, group)) as [number])[0];
  const fields = async (key: string) =>
    (await redis.xrange(key, '-', '+')).map(([id, f]): Record<string, string> => ({
      ...toMap(f),
      id,
    }));
  const until = async (check: () => boolean | Promise<boolean>) => {
    for (let i = 0; i < 400; i++) {
      if (await check()) return;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    throw new Error('condition not reached');
  };

  it('names one gateway group per account, created at $ (earlier entries are not replayed)', async () => {
    const s = streams();
    const before = new EventStreamWriter(redisStreamClient(redis), scope, { key: s.key });
    await before.appendRaw({ listener: 'message', payload: message('5001') });
    const a = child(s);
    expect(a.consumer.group).toBe(`${GROUP_PREFIX}${ACCOUNT}`);
    await a.consumer.recover();
    expect(await fields(s.key)).toHaveLength(1); // nothing replayed
    await expect(a.consumer.recover()).rejects.toBeInstanceOf(RawConsumerError);
    const b = child(s);
    await b.consumer.recover(); // BUSYGROUP is kept
    const groups = (await redis.xinfo('GROUPS', s.key)) as unknown[][];
    expect(groups).toHaveLength(1);
  });

  it('replays a held self echo and an unread raw entry after a crash, without a new raw append', async () => {
    const s = streams();
    const a = child(s);
    await a.consumer.recover();
    a.consumer.start();
    await a.ingress.sendStarted(send);
    void a.ingress.message(message('7001', true)).catch(() => undefined); // held: send in flight
    await until(() => a.consumer.inFlight === 1); // the tail read it into the PEL
    await a.consumer.stop(); // crash: never completed
    // Appended after the tail stopped: no child read it.
    const unread = await a.writer.appendRaw({ listener: 'message', payload: message('7002') });
    expect(await pendingCount(s.key, a.consumer.group)).toBe(1);

    const b = child(s);
    await b.consumer.recover();
    const all = await fields(s.key);
    const raws = all.filter((f) => f.kind === 'raw');
    const events = all.filter((f) => f.kind === 'event');
    expect(raws).toHaveLength(2); // no raw re-appended
    expect(
      events.map((e) => JSON.parse(e.payload!) as { externalEventId: string; origin: string }),
    ).toMatchObject([
      { externalEventId: '7001', origin: 'other_device' }, // provisional, the core upgrades it
      { externalEventId: '7002' },
    ]);
    expect(events.map((e) => e.raw_append_id)).toEqual([raws[0]!.append_id, unread.appendId]);
    expect(events.map((e) => e.raw_id)).toEqual([raws[0]!.id, unread.id]);
    expect(await pendingCount(s.key, b.consumer.group)).toBe(0);
    expect(b.fatal).toEqual([]);
  });

  it('never feeds other accounts or normalized output, and never acks a core group', async () => {
    const s = streams();
    await redis.xgroup('CREATE', s.key, 'core', '0', 'MKSTREAM');
    const a = child(s);
    await a.consumer.recover();
    const foreign = new EventStreamWriter(redisStreamClient(redis), other, { key: s.key });
    await foreign.appendRaw({ listener: 'message', payload: message('8001') });
    await a.ingress.message(message('8002')); // live, completed before any tail read
    await redis.xreadgroup('GROUP', 'core', 'worker', 'COUNT', 10, 'STREAMS', s.key, '>');
    expect(await pendingCount(s.key, 'core')).toBe(3);

    const b = child(s); // recovers the three entries: only the own raw one is replayed
    await b.consumer.recover();
    const all = await fields(s.key);
    const events = all.filter((f) => f.kind === 'event');
    expect(
      events.map((f) => (JSON.parse(f.payload!) as { externalEventId: string }).externalEventId),
    ).toEqual(['8002', '8002']); // replayed once more (the core dedupes), never 8001
    expect(all.filter((f) => f.channel_account_id === OTHER_ACCOUNT)).toHaveLength(1);
    expect(await pendingCount(s.key, b.consumer.group)).toBe(0);
    expect(await pendingCount(s.key, 'core')).toBe(3); // untouched
  });

  it('parks an entry delivered maxDeliveries times with one replay_exhausted rejection', async () => {
    const s = streams();
    const a = child(s, { maxDeliveries: 3 });
    await a.consumer.recover();
    const raw = await a.writer.appendRaw({ listener: 'message', payload: message('9001') });
    await redis.xreadgroup('GROUP', a.consumer.group, CONSUMER, 'STREAMS', s.key, '>');
    await redis.xclaim(s.key, a.consumer.group, CONSUMER, 0, raw.id); // 2 deliveries
    await redis.xclaim(s.key, a.consumer.group, CONSUMER, 0, raw.id); // 3: crashed each time

    const b = child(s, { maxDeliveries: 3 });
    await b.consumer.recover();
    expect((await fields(s.key)).filter((f) => f.kind === 'event')).toEqual([]);
    const dead = await fields(s.dead);
    expect(dead).toMatchObject([
      { kind: 'rejection', rejection_code: 'replay_exhausted', raw_append_id: raw.appendId },
    ]);
    expect(dead[0]!.payload).toBeUndefined();
    expect(await pendingCount(s.key, b.consumer.group)).toBe(0);
    await child(s, { maxDeliveries: 3 }).consumer.recover();
    expect(await fields(s.dead)).toHaveLength(1); // parked once, never again
  });

  it('rejects an unreadable stored payload once and acks it (no rejection on the next start)', async () => {
    const s = streams();
    const a = child(s);
    await a.consumer.recover();
    const [garbage, noId] = [
      await a.writer.appendRaw('not an envelope'),
      await a.writer.appendRaw({ listener: 'message', payload: { ...message('x'), data: {} } }),
    ];
    const b = child(s);
    await b.consumer.recover();
    const dead = await fields(s.dead);
    expect(dead.map((f) => [f.rejection_code, f.raw_append_id])).toEqual([
      ['schema_mismatch', garbage.appendId],
      ['missing_msg_id', noId.appendId],
    ]);
    await child(s).consumer.recover();
    expect(await fields(s.dead)).toHaveLength(2);
    expect(await pendingCount(s.key, b.consumer.group)).toBe(0);
  });

  it('replays each stored listener kind as the live path would, with the stored receive time', async () => {
    const s = streams();
    const a = child(s);
    await a.consumer.recover();
    const undo = { ...message('4002', true), data: { ...message('4002', true).data } };
    undo.data.content = { globalMsgId: '4001' } as unknown as string;
    await a.ingress.undo(undo);
    await a.ingress.auxiliary('reaction', { r: 1 });
    await a.ingress.history({ not: 'an array' }, 0);
    await a.ingress.history([message('4003')], 0);
    const live = (await fields(s.key)).filter((f) => f.kind === 'event');
    const liveDead = await fields(s.dead);
    await redis.del(s.dead);

    const b = child(s); // the four raw entries were never read by the group: all replayed
    await b.consumer.recover();
    const replayed = (await fields(s.key)).filter((f) => f.kind === 'event').slice(live.length);
    const strip = (f: Record<string, string>) => {
      const rest = { ...f };
      for (const k of ['id', 'append_id', 'appended_at']) delete rest[k];
      return rest;
    };
    expect(replayed.map(strip)).toEqual(live.map(strip)); // same events, receivedAt included
    expect((await fields(s.dead)).map((f) => f.rejection_code)).toEqual(
      liveDead.map((f) => f.rejection_code),
    );
    expect(liveDead.map((f) => f.rejection_code)).toEqual(['schema_mismatch']);
  });

  it('acks live entries once terminal, whether completion comes before or after the tail read', async () => {
    const s = streams();
    const a = child(s);
    await a.consumer.recover();
    await a.ingress.message(message('6001')); // terminal before the tail ever ran (early)
    a.consumer.start();
    await a.ingress.message(message('6002'));
    await a.ingress.sendStarted(send);
    const held = a.ingress.message(message('6003', true));
    await until(async () => (await pendingCount(s.key, a.consumer.group)) === 1);
    expect(a.consumer.inFlight).toBe(1); // the held self echo: not acked before it is emitted
    await a.ingress.sendCompleted(send, { externalEventId: '6003' });
    await held;
    await until(async () => (await pendingCount(s.key, a.consumer.group)) === 0);
    await a.consumer.stop();
    const events = (await fields(s.key)).filter((f) => f.kind === 'event');
    const self = JSON.parse(events.at(-1)!.payload!) as { origin: string };
    expect(self.origin).toBe('staff');
    expect(a.errors).toEqual([]);
  });
});

/** In-memory group, enough for the edge cases. */
class FakeGroup implements RawStreamClient {
  acked: string[] = [];
  failAck = false;
  queue: RawStreamEntry[] = [];
  createGroup = () => Promise.resolve();
  pending = () => Promise.resolve([]);
  claim = () => Promise.resolve([]);
  read = (_k: string, _g: string, _c: string, count: number) =>
    Promise.resolve(this.queue.splice(0, count));
  ack = (_k: string, _g: string, ids: string[]) => {
    if (this.failAck) return Promise.reject(new Error('redis down'));
    this.acked.push(...ids);
    return Promise.resolve(ids.length);
  };
}

describe('RawConsumer edge cases', () => {
  const unused = () => Promise.reject(new Error('unused'));
  const ownRaw = (id: string): RawStreamEntry => ({
    id,
    fields: { kind: 'raw', tenant_id: TENANT, channel_account_id: ACCOUNT, append_id: `a-${id}` },
  });

  function setup(o: { maxTracked?: number } = {}) {
    const client = new FakeGroup();
    const errors: unknown[] = [];
    const replayed: StreamEntryRef[] = [];
    const consumer = new RawConsumer({
      client,
      scope: { ...scope, channelAccountId: ACCOUNT.toUpperCase() },
      ingress: {
        replay: (raw) => {
          replayed.push(raw);
          return Promise.resolve();
        },
        drain: () => Promise.resolve(),
      },
      writer: { admit: () => Promise.reject(new Error('unused')), appendRejection: unused },
      pollMs: 1,
      onError: (err) => void errors.push(err),
      ...o,
    });
    return { client, consumer, errors, replayed };
  }
  const tick = () => new Promise((resolve) => setTimeout(resolve, 10));

  it('ignores dead-lettered raw refs and refuses start before recover', async () => {
    const t = setup();
    expect(() => t.consumer.start()).toThrow(RawConsumerError);
    await t.consumer.recover();
    await t.consumer.complete({ id: '1-0', appendId: 'a', deadLetter: 'unserializable' });
    t.consumer.start();
    t.client.queue.push(ownRaw('1-0'));
    await tick();
    await t.consumer.stop();
    expect(t.client.acked).toEqual([]); // still pending: the dead-letter ref was not this entry
    expect(t.consumer.group).toBe(`${GROUP_PREFIX}${ACCOUNT}`); // lowercase, whatever the config
  });

  it('bounds tracked ids (oldest dropped) and reports XACK failures without throwing', async () => {
    const t = setup({ maxTracked: 2 });
    await t.consumer.recover();
    for (const id of ['1-0', '2-0', '3-0']) await t.consumer.complete({ id, appendId: id });
    t.consumer.start();
    t.client.queue.push(ownRaw('1-0'), ownRaw('2-0'), ownRaw('3-0'));
    await tick();
    expect(t.client.acked).toEqual(['2-0', '3-0']); // 1-0 was dropped: replayed after a restart
    expect(t.consumer.inFlight).toBe(1);
    t.client.failAck = true;
    await expect(t.consumer.complete({ id: '1-0', appendId: '1-0' })).resolves.toBeUndefined();
    await t.consumer.stop();
    expect(t.errors).toHaveLength(1);
    expect(t.replayed).toEqual([]);
  });
});
