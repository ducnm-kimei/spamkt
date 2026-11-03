// Raw recovery (S0-10g7): crash recovery through the gateway consumer group, account-stream isolation,
// poison parking and live acknowledgement. Real XREADGROUP/XCLAIM/XACK against the Compose Redis
// (Valkey; `make test` starts it) with the real writer, Ingress and correlator; a few edge cases with
// an in-memory client. Synthetic fixtures only; no Zalo.
import {
  zaloEventsStreamKey,
  zaloPinnedKey,
  ZALO_CORE_GROUP,
  ZALO_CORE_BOOTSTRAP_CONSUMER,
} from '@spamkt/shared';
import { randomUUID } from 'node:crypto';
import type { Redis } from 'ioredis';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createGatewayLogger } from '../logger.js';
import {
  connectRedis,
  EventStreamWriter,
  redisStreamClient,
  type StreamEntryRef,
  type StreamScope,
} from '../stream.js';
import { Ingress, type EntryContext, type IngressOptions } from './ingest.js';
import type { RawZcaMessage } from './normalize.js';
import { EchoCorrelator, type PendingSend } from './origin.js';
import {
  GROUP_PREFIX,
  RawConsumer,
  RawConsumerError,
  redisRawClient,
  type RawConsumerOptions,
  type RawStreamClient,
  type RawStreamEntry,
} from './raw-consumer.js';

const TENANT = '0199a000-0000-7000-8000-000000000001';
const ACCOUNT = '0199a000-0000-7000-8000-0000000000a1';
const OTHER_ACCOUNT = '0199a000-0000-7000-8000-0000000000a2';
const SEND_1 = '0199a000-0000-7000-8000-00000000c001';
const scope: StreamScope = { tenantId: TENANT, channelAccountId: ACCOUNT, kind: 'zalo_personal' };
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
  const indexKey = `test:zalo:index:${randomUUID()}`;
  const keys: string[] = [indexKey];
  let scope: StreamScope;
  let tenantId: string;
  let accountId: string;
  let other: StreamScope;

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
    tenantId = randomUUID();
    accountId = randomUUID();
    scope = { tenantId, channelAccountId: accountId, kind: 'zalo_personal' };
    other = { ...scope, channelAccountId: randomUUID() };
    const key = zaloEventsStreamKey(accountId);
    const dead = `${key}:dead`;
    keys.push(key, dead, zaloPinnedKey(accountId));
    return { key, dead };
  }

  /** One account child: writer, Ingress (real correlator) and consumer on the given streams. */
  interface ChildOptions {
    consumer?: Partial<RawConsumerOptions>;
    ingress?: Partial<IngressOptions>;
  }
  function child(s: { key: string; dead: string }, o: ChildOptions = {}) {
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
      scope: { tenantId, channelAccountId: accountId, selfUid: SPA },
      onComplete: (raw) => consumer!.complete(raw),
      onFatal: (err) => void fatal.push(err),
      ...o.ingress,
    });
    consumer = new RawConsumer({
      client: redisRawClient(redis),
      indexKey,
      scope,
      ingress,
      writer,
      key: s.key,
      pollMs: 5,
      onError: (err) => void errors.push(err),
      onFatal: (err) => void fatal.push(err),
      ...o.consumer,
    });
    keys.push(consumer.attemptsKey);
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
      if (
        await Promise.resolve()
          .then(check)
          .catch(() => false)
      )
        return; // NOGROUP: not yet
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    throw new Error('condition not reached');
  };

  it('names one gateway group per account, created at 0 and replays retained entries', async () => {
    const s = streams();
    const before = new EventStreamWriter(redisStreamClient(redis), scope, { key: s.key });
    await before.appendRaw({ listener: 'message', payload: message('5001') });
    const a = child(s);
    expect(a.consumer.group).toBe(`${GROUP_PREFIX}${accountId}`);
    await a.consumer.recover();
    expect(await fields(s.key)).toHaveLength(2); // retained raw replayed
    expect(await redis.smembers(indexKey)).toContain(accountId);
    await expect(a.consumer.recover()).rejects.toBeInstanceOf(RawConsumerError);
    const b = child(s);
    await b.consumer.recover(); // BUSYGROUP is kept
    const groups = (await redis.xinfo('GROUPS', s.key)) as unknown[][];
    expect(groups).toHaveLength(2);
    expect(groups.map((g) => g[g.indexOf('name') + 1]).sort()).toEqual(
      ['core', a.consumer.group].sort(),
    );
  });

  it('registers core at zero before publishing the stream index, preserving existing groups', async () => {
    const s = streams();
    const client = redisRawClient(redis);
    await client.register(indexKey, accountId);
    const groups = (await redis.xinfo('GROUPS', s.key)) as unknown[][];
    const core = groups.find((g) => g[g.indexOf('name') + 1] === ZALO_CORE_GROUP)!;
    expect(core[core.indexOf('last-delivered-id') + 1]).toBe('0-0');
    const consumers = (await redis.xinfo('CONSUMERS', s.key, ZALO_CORE_GROUP)) as unknown[][];
    expect(consumers.some((c) => c[c.indexOf('name') + 1] === ZALO_CORE_BOOTSTRAP_CONSUMER)).toBe(
      true,
    );
    expect(await redis.smembers(indexKey)).toContain(accountId);
    const before = await redis.xinfo('GROUPS', s.key);
    await client.register(indexKey, accountId);
    expect(await redis.xinfo('GROUPS', s.key)).toEqual(before);
  });
  it('replays a held self echo and an unread raw entry after a crash, without a new raw append', async () => {
    const s = streams();
    const a = child(s);
    await a.consumer.recover();
    a.consumer.start();
    await a.ingress.sendStarted({ ...send, channelAccountId: accountId });
    void a.ingress.message(message('7001', true)).catch(() => undefined); // held: send in flight
    await until(async () => (await pendingCount(s.key, a.consumer.group)) === 1); // tail read it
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

  it('never feeds other accounts or normalized output, parks own other-layout raws, spares core', async () => {
    const s = streams();
    await redis.xgroup('CREATE', s.key, 'core', '0', 'MKSTREAM');
    const a = child(s);
    await a.consumer.recover();
    const foreignKey = zaloEventsStreamKey(other.channelAccountId);
    keys.push(foreignKey);
    const foreign = new EventStreamWriter(redisStreamClient(redis), other);
    await foreign.appendRaw({ listener: 'message', payload: message('8001') });
    await redis.xgroup('CREATE', foreignKey, `${GROUP_PREFIX}${other.channelAccountId}`, '0');
    const foreignGroupsBefore = await redis.xinfo('GROUPS', foreignKey);
    await a.ingress.message(message('8002')); // live, completed before any tail read
    const header = [
      'kind',
      'raw',
      'tenant_id',
      tenantId,
      'channel_account_id',
      accountId,
      'append_id',
    ];
    const envelope = JSON.stringify({ listener: 'message', payload: message('8003') });
    const v2 = await redis.xadd(
      s.key,
      '*',
      'v',
      '2',
      ...header,
      'x',
      'channel_kind',
      'zalo_personal',
      'payload',
      envelope,
    );
    const oa = await redis.xadd(
      s.key,
      '*',
      'v',
      '1',
      ...header,
      'y',
      'channel_kind',
      'zalo_oa',
      'payload',
      envelope,
    );
    await redis.xreadgroup('GROUP', 'core', 'worker', 'COUNT', 10, 'STREAMS', s.key, '>');
    expect(await pendingCount(s.key, 'core')).toBe(4);

    const b = child(s); // recovers the four entries: only the own current-layout raw is replayed
    await b.consumer.recover();
    const all = await fields(s.key);
    const events = all.filter((f) => f.kind === 'event');
    expect(
      events.map((f) => (JSON.parse(f.payload!) as { externalEventId: string }).externalEventId),
    ).toEqual(['8002', '8002']); // replayed once more (the core dedupes), never 8001 or 8003
    expect(all.filter((f) => f.channel_account_id === other.channelAccountId)).toHaveLength(0);
    expect(await fields(foreignKey)).toHaveLength(1);
    expect(await redis.xinfo('GROUPS', foreignKey)).toEqual(foreignGroupsBefore);
    expect(await pendingCount(s.key, b.consumer.group)).toBe(0);
    expect(await pendingCount(s.key, 'core')).toBe(4); // untouched
    // Own raws of another layout: a rejection + onError, never interpreted nor silently acked.
    const dead = (await fields(s.dead)).map((f) => [f.rejection_code, f.raw_id, f.raw_append_id]);
    expect(dead).toEqual([
      ['schema_mismatch', v2, undefined],
      ['schema_mismatch', oa, undefined],
    ]);
    expect(b.errors).toEqual([
      new RawConsumerError('malformed_entry'),
      new RawConsumerError('malformed_entry'),
    ]);
  });

  it('replays unread raw when the group was destroyed while down', async () => {
    const s = streams();
    const a = child(s);
    await a.consumer.recover();
    await a.consumer.stop();
    await redis.xgroup('DESTROY', s.key, a.consumer.group);
    const raw = await a.writer.appendRaw({ listener: 'message', payload: message('8101') });
    const b = child(s);
    await b.consumer.recover();
    expect((await fields(s.key)).filter((f) => f.kind === 'event')).toMatchObject([
      { raw_id: raw.id },
    ]);
    expect(await pendingCount(s.key, b.consumer.group)).toBe(0);
  });

  it('clears markers and pending ids for entries trimmed before recovery', async () => {
    const s = streams();
    const a = child(s);
    await a.consumer.recover();
    const raw = await a.writer.appendRaw({ listener: 'message', payload: message('8201') });
    await redis.xreadgroup('GROUP', a.consumer.group, 'old', 'STREAMS', s.key, '>');
    await redis.hset(a.consumer.attemptsKey, raw.id, 1);
    const last = await a.writer.appendRaw({ listener: 'seen', payload: {} });
    await redis.xtrim(s.key, 'MINID', last.id);
    const b = child(s);
    await b.consumer.recover();
    expect(await redis.hlen(b.consumer.attemptsKey)).toBe(0);
    expect(await pendingCount(s.key, b.consumer.group)).toBe(0);
  });

  /** A child that dies inside the replay of its first own entry (its attempt counted). */
  async function crashInReplay(s: { key: string; dead: string }) {
    let entered!: () => void;
    const replayed = new Promise<void>((resolve) => (entered = resolve));
    const consumer = new RawConsumer({
      client: redisRawClient(redis),
      indexKey,
      scope,
      key: s.key,
      maxAttempts: 2,
      ingress: {
        replay: () => {
          entered();
          return new Promise<void>(() => undefined); // never finishes: the child dies here
        },
        drain: () => new Promise<void>(() => undefined),
      },
      writer: {
        admit: () => Promise.reject(new Error('unused')),
        appendRejection: unused,
        appendMalformedRawRejection: unused,
      },
      onFatal: () => undefined,
    });
    void consumer.recover();
    await replayed;
  }
  const unused = () => Promise.reject(new Error('unused'));

  it('parks a true poison entry once, after maxAttempts replays died inside it', async () => {
    const s = streams();
    const a = child(s, { consumer: { maxAttempts: 2 } });
    await a.consumer.recover();
    const raw = await a.writer.appendRaw({ listener: 'message', payload: message('9001') });
    await crashInReplay(s);
    await crashInReplay(s);
    expect(await redis.hget(a.consumer.attemptsKey, raw.id)).toBe('2');

    const b = child(s, { consumer: { maxAttempts: 2 } });
    await b.consumer.recover();
    expect((await fields(s.key)).filter((f) => f.kind === 'event')).toEqual([]);
    const dead = await fields(s.dead);
    expect(dead).toMatchObject([
      { kind: 'rejection', rejection_code: 'replay_exhausted', raw_append_id: raw.appendId },
    ]);
    expect(dead[0]!.payload).toBeUndefined();
    expect(await pendingCount(s.key, b.consumer.group)).toBe(0);
    await until(async () => (await redis.hlen(b.consumer.attemptsKey)) === 0); // removed with XACK
    await child(s, { consumer: { maxAttempts: 2 } }).consumer.recover();
    expect(await fields(s.dead)).toHaveLength(1); // parked once, never again
  });

  it('never counts restarts that failed before the entry was tried (Redis down)', async () => {
    const s = streams();
    const a = child(s, { consumer: { maxAttempts: 2 } });
    await a.consumer.recover();
    a.consumer.start();
    await a.ingress.sendStarted({ ...send, channelAccountId: accountId });
    void a.ingress.message(message('9101', true)).catch(() => undefined); // held, then crash
    await until(async () => (await pendingCount(s.key, a.consumer.group)) === 1);
    await a.consumer.stop();
    const down = Promise.reject(new Error('redis down'));
    down.catch(() => undefined);
    for (const failing of ['claim', 'attempt', 'claim', 'attempt', 'pending', 'attempt'] as const) {
      const client: RawStreamClient = { ...redisRawClient(redis), [failing]: () => down };
      const consumer = new RawConsumer({
        client,
        indexKey,
        scope,
        key: s.key,
        maxAttempts: 2,
        ingress: a.ingress,
        writer: a.writer,
        onFatal: () => undefined,
      });
      await expect(consumer.recover()).rejects.toThrow('redis down');
    }
    const b = child(s, { consumer: { maxAttempts: 2 } });
    await b.consumer.recover();
    const events = (await fields(s.key)).filter((f) => f.kind === 'event');
    expect(
      events.map((f) => (JSON.parse(f.payload!) as { externalEventId: string }).externalEventId),
    ).toEqual(['9101']);
    expect(await fields(s.dead)).toEqual([]);
    expect(await pendingCount(s.key, b.consumer.group)).toBe(0);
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

  it('replays each stored listener kind as the live path would, with the stored receivedAt', async () => {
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

  it('uses the envelope receivedAt, appended_at only for an entry without one', async () => {
    const s = streams();
    const a = child(s);
    await a.consumer.recover();
    await a.ingress.message(message('4101'));
    const [raw, live] = await fields(s.key);
    const stamp = (JSON.parse(raw!.payload!) as { receivedAt: string }).receivedAt;
    expect((JSON.parse(live!.payload!) as { receivedAt: string }).receivedAt).toBe(stamp);
    const old = await a.writer.appendRaw({ listener: 'message', payload: message('4102') });
    const bad = await a.writer.appendRaw({
      ...{ listener: 'message', payload: message('4103') },
      receivedAt: 'yesterday',
    });
    await child(s).consumer.recover();
    const all = await fields(s.key);
    const at = (id: string) =>
      all
        .filter((f) => f.kind === 'event' && f.raw_id === id)
        .map((f) => (JSON.parse(f.payload!) as { receivedAt: string }).receivedAt);
    expect(at(raw!.id!)).toEqual([stamp, stamp]); // live, then replayed: the same arrival time
    expect(at(old.id)).toEqual([all.find((f) => f.id === old.id)!.appended_at]);
    expect(at(bad.id)).toEqual([all.find((f) => f.id === bad.id)!.appended_at]); // not ISO
  });

  it('acks live entries once terminal, whether completion comes before or after the tail read', async () => {
    const s = streams();
    const a = child(s);
    await a.consumer.recover();
    await a.ingress.message(message('6001')); // terminal before the tail ever ran (early)
    a.consumer.start();
    await a.ingress.message(message('6002'));
    await a.ingress.sendStarted({ ...send, channelAccountId: accountId });
    const held = a.ingress.message(message('6003', true));
    await until(async () => (await pendingCount(s.key, a.consumer.group)) === 1);
    // the held self echo: not acked before it is emitted
    await a.ingress.sendCompleted(
      { ...send, channelAccountId: accountId },
      { externalEventId: '6003' },
    );
    await held;
    await until(async () => (await pendingCount(s.key, a.consumer.group)) === 0);
    await a.consumer.stop();
    const events = (await fields(s.key)).filter((f) => f.kind === 'event');
    const self = JSON.parse(events.at(-1)!.payload!) as { origin: string };
    expect(self.origin).toBe('staff');
    expect(a.errors).toEqual([]);
  });

  it('stop() acks completions the tail had not read yet; a restart replays nothing', async () => {
    const s = streams();
    const a = child(s, { consumer: { pollMs: 60_000 } });
    await a.consumer.recover();
    a.consumer.start(); // one empty read, then a long sleep: no poll before stop
    await a.ingress.message(message('6101'));
    await a.ingress.message({ ...message('6102'), data: {} }); // rejected
    await a.ingress.drain();
    await a.consumer.stop(); // wakes the tail, reads to the end, waits for the XACKs
    expect(await pendingCount(s.key, a.consumer.group)).toBe(0);
    const before = [(await fields(s.key)).length, (await fields(s.dead)).length];
    const b = child(s);
    await b.consumer.recover();
    expect([(await fields(s.key)).length, (await fields(s.dead)).length]).toEqual(before);
    expect(await redis.hlen(b.consumer.attemptsKey)).toBe(0); // no attempt counted either
  });

  it('recreates a lost group at the last id seen (never $) and keeps tracking live entries', async () => {
    const s = streams();
    const a = child(s);
    await a.consumer.recover();
    a.consumer.start();
    await a.ingress.message(message('6201'));
    await until(async () => (await pendingCount(s.key, a.consumer.group)) === 0);
    await redis.xgroup('DESTROY', s.key, a.consumer.group);
    await a.ingress.sendStarted({ ...send, channelAccountId: accountId });
    void a.ingress.message(message('6202', true)).catch(() => undefined); // held
    await until(async () => (await pendingCount(s.key, a.consumer.group)) === 1); // recreated PEL
    expect(a.errors.length).toBeGreaterThan(0); // the NOGROUP read was reported
    expect(a.fatal).toEqual([]);
    await a.consumer.stop();
  });

  it('a lost group is recreated before an older unfinished echo; later finished ones are acked', async () => {
    const s = streams();
    const a = child(s);
    await a.consumer.recover();
    a.consumer.start();
    await a.ingress.sendStarted({ ...send, channelAccountId: accountId });
    void a.ingress.message(message('6401', true)).catch(() => undefined); // Z: held, read
    await until(async () => (await pendingCount(s.key, a.consumer.group)) === 1);
    await a.ingress.message(message('6402')); // A: newer, finished and acked
    await until(async () => (await pendingCount(s.key, a.consumer.group)) === 1);
    await redis.xgroup('DESTROY', s.key, a.consumer.group);
    await until(async () => {
      const groups = (await redis.xinfo('GROUPS', s.key)) as unknown[];
      // the gateway group is recreated; the core group (created at registration) is still there
      return groups.length === 2 && (await pendingCount(s.key, a.consumer.group)) === 1;
    });
    await a.consumer.stop(); // crash with Z unfinished
    const [z] = (await redis.xpending(s.key, a.consumer.group, '-', '+', 10)) as [string][];
    const raws = (await fields(s.key)).filter((f) => f.kind === 'raw');
    expect(z![0]).toBe(raws[0]!.id); // Z, not A, is pending in the recreated group
    const b = child(s);
    await b.consumer.recover();
    const ids = (await fields(s.key))
      .filter((f) => f.kind === 'event')
      .map((f) => (JSON.parse(f.payload!) as { externalEventId: string }).externalEventId);
    expect(ids).toEqual(['6402', '6401']); // Z replayed once; A not again
  });

  it('a NOGROUP before the first live read rebuilds at the group position, not the backlog', async () => {
    const s = streams();
    const writer = new EventStreamWriter(redisStreamClient(redis), scope, { key: s.key });
    await redis.xgroup('CREATE', s.key, `${GROUP_PREFIX}${accountId}`, '$', 'MKSTREAM');
    for (const id of ['6501', '6502']) {
      await writer.appendRaw({ listener: 'message', payload: message(id) }); // finished backlog
    }
    await redis.xgroup('SETID', s.key, `${GROUP_PREFIX}${accountId}`, '$'); // an earlier child read it
    const a = child(s);
    await a.consumer.recover(); // quiet start: nothing pending, nothing unread
    await redis.xgroup('DESTROY', s.key, a.consumer.group);
    a.consumer.start();
    await until(async () => ((await redis.xinfo('GROUPS', s.key)) as unknown[]).length === 1);
    await a.ingress.message(message('6503'));
    await until(async () => (await pendingCount(s.key, a.consumer.group)) === 0);
    await new Promise((resolve) => setTimeout(resolve, 30)); // a few more polls
    expect(await pendingCount(s.key, a.consumer.group)).toBe(0); // backlog never re-delivered
    await a.consumer.stop();
  });

  it.each([undefined, '', 'private payload text', randomUUID()])(
    'parks an own raw entry with unusable append_id %s (rejection + onError), never a silent XACK',
    async (appendId) => {
      const s = streams();
      const header = [
        'v',
        '1',
        'kind',
        'raw',
        'tenant_id',
        tenantId,
        'channel_account_id',
        accountId,
      ];
      const corrupt = () =>
        redis.xadd(
          s.key,
          '*',
          ...header,
          'channel_kind',
          'zalo_personal',
          'payload',
          '{}',
          ...(appendId === undefined ? [] : ['append_id', appendId]),
        );
      const a = child(s);
      await a.consumer.recover();
      const unread = await corrupt();
      const b = child(s);
      await b.consumer.recover();
      b.consumer.start();
      const live = await corrupt();
      await until(async () => (await fields(s.dead)).length === 2);
      await b.consumer.stop();
      const dead = await fields(s.dead);
      expect(dead.map((f) => [f.rejection_code, f.raw_id, f.raw_append_id])).toEqual([
        ['schema_mismatch', unread, undefined],
        ['schema_mismatch', live, undefined],
      ]);
      expect(b.errors).toEqual([
        new RawConsumerError('malformed_entry'),
        new RawConsumerError('malformed_entry'),
      ]);
      expect(await pendingCount(s.key, b.consumer.group)).toBe(0);
    },
  );

  it('stop() during a recovery replay waits for it: acked, marker removed, recover rejects', async () => {
    const s = streams();
    const a = child(s);
    await a.consumer.recover();
    const raw = await a.writer.appendRaw({ listener: 'message', payload: message('6601') });
    let finish!: () => void;
    let entered!: () => void;
    const replaying = new Promise<void>((resolve) => (entered = resolve));
    const consumer: RawConsumer = new RawConsumer({
      client: redisRawClient(redis),
      indexKey,
      scope,
      key: s.key,
      ingress: {
        replay: (ref) => {
          entered();
          return new Promise<void>((resolve) => {
            finish = () => void consumer.complete(ref).then(resolve);
          });
        },
        drain: () => Promise.resolve(),
      },
      writer: {
        admit: () => Promise.reject(new Error('unused')),
        appendRejection: unused,
        appendMalformedRawRejection: unused,
      },
      onFatal: () => undefined,
    });
    keys.push(consumer.attemptsKey);
    const recovering = consumer.recover();
    await replaying;
    expect(await redis.hget(consumer.attemptsKey, raw.id)).toBe('1');
    const stopping = consumer.stop();
    finish(); // the in-flight replay finishes during the stop
    await stopping;
    await expect(recovering).rejects.toEqual(new RawConsumerError('invalid_state'));
    expect(await pendingCount(s.key, consumer.group)).toBe(0);
    expect(await redis.hlen(consumer.attemptsKey)).toBe(0); // no attempt left behind
  });

  it('recovery replays one entry at a time, so a small Ingress FIFO never overflows', async () => {
    const s = streams();
    const a = child(s);
    await a.consumer.recover();
    for (const id of ['6301', '6302', '6303', '6304', '6305']) {
      await a.writer.appendRaw({ listener: 'message', payload: message(id) });
    }
    const b = child(s, { ingress: { maxCommands: 2 }, consumer: { batch: 100 } });
    await b.consumer.recover();
    expect((await fields(s.key)).filter((f) => f.kind === 'event')).toHaveLength(5);
    expect(b.fatal).toEqual([]);
  });
});

/** In-memory group, enough for the edge cases. */
class FakeGroup implements RawStreamClient {
  acked: string[] = [];
  failAck = false;
  failRead = false;
  queue: RawStreamEntry[] = [];
  calls: unknown[][] = [];
  register = (key: string, id: string) => {
    this.calls.push(['register', key, id]);
    return Promise.resolve();
  };
  createGroup = (key: string, group: string, from: string) => {
    this.calls.push(['createGroup', key, group, from]);
    return Promise.resolve('0-0');
  };
  pending: RawStreamClient['pending'] = () => Promise.resolve([]);
  claim: RawStreamClient['claim'] = () => Promise.resolve([]);
  attempt = () => Promise.resolve(1);
  read = (_k: string, _g: string, _c: string, count: number) =>
    this.failRead
      ? Promise.reject(new Error('LOADING'))
      : Promise.resolve(this.queue.splice(0, count));
  ack = (_k: string, _g: string, _a: string, ids: string[]) => {
    if (this.failAck) return Promise.reject(new Error('redis down'));
    this.acked.push(...ids);
    return Promise.resolve();
  };
}

describe('RawConsumer edge cases', () => {
  const unused = () => Promise.reject(new Error('unused'));
  const ownRaw = (id: string): RawStreamEntry => ({
    id,
    fields: {
      v: '1',
      kind: 'raw',
      tenant_id: TENANT,
      channel_account_id: ACCOUNT,
      channel_kind: 'zalo_personal',
      append_id: '0199a000-0000-7000-8000-' + id.replace('-', '').padStart(12, '0'),
    },
  });

  function setup(o: Partial<RawConsumerOptions> = {}) {
    const client = new FakeGroup();
    const errors: unknown[] = [];
    const fatal: unknown[] = [];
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
      writer: {
        admit: () => Promise.reject(new Error('unused')),
        appendRejection: unused,
        appendMalformedRawRejection: unused,
      },
      pollMs: 1,
      onError: (err) => void errors.push(err),
      onFatal: (err) => void fatal.push(err),
      ...o,
    });
    return { client, consumer, errors, replayed, fatal };
  }
  const tick = () => new Promise((resolve) => setTimeout(resolve, 10));

  it('registers before creating the group at 0', async () => {
    const t = setup({ indexKey: 'test:index' });
    await t.consumer.recover();
    expect(t.client.calls).toEqual([
      ['register', 'test:index', ACCOUNT],
      ['createGroup', zaloEventsStreamKey(ACCOUNT), `${GROUP_PREFIX}${ACCOUNT}`, '0'],
    ]);
  });

  it('acks foreign scopes untouched and reports once per recovery and live batch', async () => {
    const t = setup();
    const foreign = (id: string) => ({
      ...ownRaw(id),
      fields: { ...ownRaw(id).fields, channel_account_id: OTHER_ACCOUNT },
    });
    t.client.queue.push(foreign('1-0'), foreign('2-0'));
    await t.consumer.recover();
    t.consumer.start();
    t.client.queue.push(foreign('3-0'), {
      ...ownRaw('4-0'),
      fields: { ...ownRaw('4-0').fields, tenant_id: randomUUID() },
    });
    await tick();
    await t.consumer.stop();
    expect(t.client.acked).toEqual(['1-0', '2-0', '3-0', '4-0']);
    expect(t.errors).toEqual([
      new RawConsumerError('foreign_entry'),
      new RawConsumerError('foreign_entry'),
    ]);
    expect(t.replayed).toEqual([]);
  });

  it('silently acks own non-raw entries', async () => {
    const t = setup();
    t.client.queue.push(
      ...['event', 'rejection', 'status'].map((kind, i) => ({
        ...ownRaw(`${i + 1}-0`),
        fields: { ...ownRaw(`${i + 1}-0`).fields, kind },
      })),
    );
    await t.consumer.recover();
    expect(t.client.acked).toEqual(['1-0', '2-0', '3-0']);
    expect(t.errors).toEqual([]);
    expect(t.replayed).toEqual([]);
  });

  it('acks ids missing from XCLAIM so their attempt markers are cleared', async () => {
    const t = setup();
    t.client.pending = async (_k, _g, after) => (after === '-' ? ['1-0', '2-0', '3-0'] : []);
    t.client.claim = async () => [ownRaw('1-0'), ownRaw('2-0')];
    await t.consumer.recover();
    expect(t.client.acked).toEqual(['3-0']);
    expect(t.replayed.map((r) => r.id)).toEqual(['1-0', '2-0']);
  });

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

  it('never drops an unfinished entry: a full tracking set stops reads until one completes', async () => {
    const t = setup({ maxTracked: 2, batch: 1 });
    await t.consumer.recover();
    t.consumer.start();
    t.client.queue.push(ownRaw('1-0'), ownRaw('2-0'), ownRaw('3-0'));
    await tick();
    expect(t.client.queue.map((e) => e.id)).toEqual(['3-0']); // backpressure: not read
    await t.consumer.complete({ id: '1-0', appendId: 'a-1-0' });
    await tick();
    expect(t.client.queue).toEqual([]);
    expect(t.client.acked).toEqual(['1-0']);
    await t.consumer.complete({ id: '9-0', appendId: 'x' }); // unread: early, until read
    await t.consumer.complete({ id: '0-5', appendId: 'y' }); // already read past: not kept
    t.client.failAck = true;
    await expect(t.consumer.complete({ id: '2-0', appendId: 'a-2-0' })).resolves.toBeUndefined();
    t.client.failAck = false;
    t.client.queue.push(ownRaw('9-0'));
    await t.consumer.stop();
    expect(t.client.acked).toEqual(['1-0', '9-0']);
    expect(t.errors).toHaveLength(1);
    expect(t.replayed).toEqual([]);
  });

  it('completions that become durable while stop() runs are still acked', async () => {
    const t = setup();
    await t.consumer.recover();
    t.consumer.start();
    t.client.queue.push(ownRaw('1-0'));
    await tick();
    let release!: () => void;
    const read = t.client.read;
    t.client.read = (...args) => {
      t.client.read = read; // only this read waits
      return new Promise((r) => (release = () => r(read(...args))));
    };
    const stopping = t.consumer.stop(); // waits in its final read
    await tick();
    await t.consumer.complete({ id: '1-0', appendId: 'a-1-0' });
    release();
    await stopping;
    expect(t.client.acked).toEqual(['1-0']);
    await t.consumer.complete({ id: '2-0', appendId: 'a-2-0' }); // after stop: nothing
    expect(t.client.acked).toEqual(['1-0']);
  });

  it('read errors lasting readFailureMs are fatal once and end the tail', async () => {
    let now = 0;
    const t = setup({ clock: () => now, readFailureMs: 1000 });
    await t.consumer.recover();
    t.client.failRead = true;
    t.consumer.start();
    await tick();
    expect(t.fatal).toEqual([]);
    now = 1000;
    await tick();
    expect(t.fatal).toEqual([new RawConsumerError('tail_failed')]);
    const reported = t.errors.length;
    await tick();
    expect(t.errors).toHaveLength(reported); // no silent loop after the fatal
    await t.consumer.stop();
  });

  it('a stop during recovery is final: recover does not go live, start and recover refuse', async () => {
    const t = setup();
    let release!: () => void;
    t.client.pending = () => new Promise((resolve) => (release = () => resolve([])));
    const recovering = t.consumer.recover();
    await tick();
    const stopping = t.consumer.stop(); // waits for the recovery
    release();
    await stopping;
    await expect(recovering).rejects.toEqual(new RawConsumerError('invalid_state'));
    expect(() => t.consumer.start()).toThrow(RawConsumerError);
    await expect(t.consumer.recover()).rejects.toBeInstanceOf(RawConsumerError);
  });

  it('a tail failure (the writer refuses a park) reaches onFatal once, never unhandled', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (err: unknown) => unhandled.push(err);
    process.on('unhandledRejection', onUnhandled);
    try {
      const t = setup();
      await t.consumer.recover();
      t.consumer.start();
      const broken = { ...ownRaw('1-0').fields, append_id: undefined }; // no append id
      t.client.queue.push({ id: '1-0', fields: broken }, ownRaw('2-0'));
      await tick();
      expect(t.fatal).toEqual([new RawConsumerError('tail_failed')]);
      expect(t.errors).toEqual([new RawConsumerError('malformed_entry')]);
      expect(t.client.queue).toEqual([]); // the tail stopped after that read
      await t.consumer.stop();
      await tick();
      expect(t.fatal).toHaveLength(1);
      expect(t.client.acked).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
    expect(unhandled).toEqual([]);
  });

  it('never drops a completion: a full early set makes the tail read forward (capacity 1)', async () => {
    const t = setup({ maxTracked: 1 });
    await t.consumer.recover();
    t.consumer.start();
    t.client.queue.push(ownRaw('1-0'));
    await tick(); // 1-0 unfinished: the tracking set is full, reads stop
    await t.consumer.complete({ id: '5-0', appendId: 'a-5-0' });
    await t.consumer.complete({ id: '6-0', appendId: 'a-6-0' }); // early over capacity: kept
    t.client.queue.push(ownRaw('5-0'), ownRaw('6-0'));
    await tick();
    expect(t.client.acked).toEqual(['5-0', '6-0']); // read forward despite the full set
    await t.consumer.complete({ id: '1-0', appendId: 'a-1-0' });
    await t.consumer.stop();
    expect(t.client.acked).toEqual(['5-0', '6-0', '1-0']);
  });

  // Real Redis adapter and allowlisted logger with metadata-only fakes; no service needed.
  it.each([0, 3])('startup warns once only when legacy XLEN is nonzero (%i)', async (count) => {
    const lines: string[] = [];
    const log = createGatewayLogger('warn', { write: (line: string) => void lines.push(line) });
    const xlen = vi.fn(async () => count); // Redis returns 0 when the key does not exist.
    const evaluate = vi.fn(async () => 1);
    // Only metadata and registration commands are exposed: payload reads/deletes would fail.
    const redis = { xlen, eval: evaluate } as unknown as Redis;
    const client = new FakeGroup();
    client.register = redisRawClient(redis, log).register;
    for (let i = 0; i < 2; i++) {
      const t = setup({ client, indexKey: 'test:index' });
      await t.consumer.recover();
      await t.consumer.stop();
    }
    expect(xlen).toHaveBeenCalledTimes(1);
    expect(xlen).toHaveBeenCalledWith('zalo:events');
    expect(evaluate).toHaveBeenCalledTimes(2);
    for (const call of [1, 2]) {
      expect(evaluate).toHaveBeenNthCalledWith(
        call,
        expect.any(String),
        2,
        zaloEventsStreamKey(ACCOUNT),
        'test:index',
        ACCOUNT,
        ZALO_CORE_GROUP,
        ZALO_CORE_BOOTSTRAP_CONSUMER,
      );
    }
    const records = lines.map((line) => JSON.parse(line) as Record<string, unknown>);
    if (count === 0) expect(records).toEqual([]);
    else {
      expect(records).toHaveLength(1);
      expect(records[0]).toMatchObject({
        level: 'warn',
        msg: 'session.error',
        code: 'LEGACY_STREAM_NOT_EMPTY',
        count,
      });
      expect(Object.keys(records[0]!).sort()).toEqual([
        'code',
        'count',
        'level',
        'msg',
        'service',
        'time',
      ]);
    }
  });
});
