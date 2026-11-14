// S3-15b (US-PUSH-03, US-PUSH-04; brainstorm §3.2; invariants 1, 2, 7, 10): the one client event,
// `push.presence`, end to end: a real server (createApp on 127.0.0.1:0), a real socket.io-client,
// the Compose Valkey. The hint lands in `spamkt:push:presence:<tenant>:<user>` (field = socket id,
// value = `<conversation>|<expires ms>`, 60 s key TTL), is removed on null and on disconnect, is
// throttled per socket keeping the latest value, ignores a bad payload silently (never logged),
// is read by `openConversations` without expired or malformed entries, never across tenants, and
// fails open on a read error. A fresh tenant per test; assertions only on keys this file made.
import { REALTIME_CLIENT_EVENTS } from '@spamkt/shared';
import { Redis } from 'ioredis';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  openConversations,
  presenceKey,
  writePresence,
} from '../../src/modules/realtime/presence.js';
import { redisOptions } from '../../src/platform/config/config.module.js';
import { closeDatabase } from '../../src/platform/db/index.js';
import {
  bindRealtimeHost,
  connectSocket,
  pause,
  type RealtimeHarness,
  type Socket,
  startRealtime,
  waitDisconnect,
} from '../support/realtime-client.js';
import { startRedisFaultProxy } from '../support/redis-fault-proxy.js';
import { config, signedIn, type SignedIn } from '../support/session-http.js';
import { createTestTenant } from '../support/tenant-fixture.js';

const redis = new Redis(redisOptions(config.redis));
let h: RealtimeHarness;
let n = 0;

beforeAll(async () => {
  h = await startRealtime();
});
afterAll(async () => {
  await h?.app.close();
  redis.disconnect();
  await closeDatabase();
});

interface Fresh {
  readonly tenantId: string;
  readonly host: string;
  readonly user: SignedIn;
  readonly key: string;
}
/** A new tenant bound to its own host, with one signed-in user. */
async function fresh(): Promise<Fresh> {
  const tenantId = await createTestTenant(`Spa push presence ${++n}`);
  const host = `pp-${n}-${tenantId.slice(-6)}.spa.localhost`;
  bindRealtimeHost(host, tenantId);
  const user = await signedIn(tenantId, 'Lan');
  return { tenantId, host, user, key: presenceKey(tenantId, user.userId) };
}
const connect = (f: Fresh, who = f.user) => connectSocket(h.port, f.host, who.token);
const tell = (socket: Socket, payload: unknown) =>
  socket.emit(REALTIME_CLIENT_EVENTS.pushPresence, payload);

/** Polls `read` until `done` holds (or fails with the last value after `ms`). */
async function until<T>(read: () => Promise<T>, done: (v: T) => boolean, ms = 2_000): Promise<T> {
  const end = performance.now() + ms;
  for (;;) {
    const value = await read();
    if (done(value) || performance.now() > end) return value;
    await pause(25);
  }
}
const fields = (key: string) => redis.hgetall(key);
const VALUE = /^([0-9a-f-]{36})\|(\d+)$/;

describe('push.presence → Redis', () => {
  it('stores conversation|expiry under the socket id, a 60 s TTL, read back by openConversations', async () => {
    const f = await fresh();
    const socket = await connect(f);
    const c = uuidv7();
    const before = Date.now();
    tell(socket, { conversationId: c });
    const stored = await until(
      () => fields(f.key),
      (v) => Object.keys(v).length > 0,
    );
    expect(Object.keys(stored)).toEqual([socket.id]);
    const [, conversation, expires] = VALUE.exec(stored[socket.id!]!) ?? [];
    expect(conversation).toBe(c);
    expect(Number(expires)).toBeGreaterThan(before);
    expect(Number(expires)).toBeLessThanOrEqual(Date.now() + 60_000);
    const ttl = await redis.pttl(f.key);
    expect(ttl).toBeGreaterThan(0);
    expect(ttl).toBeLessThanOrEqual(60_000);
    const open = await openConversations(redis, f.tenantId, [f.user.userId], Date.now());
    expect(open).toEqual(new Map([[f.user.userId, new Set([c])]]));
  });

  it('null removes the field; a disconnect removes it too', async () => {
    const f = await fresh();
    const socket = await connect(f);
    tell(socket, { conversationId: uuidv7() });
    await until(
      () => fields(f.key),
      (v) => Object.keys(v).length === 1,
    );
    await pause(1_100); // past the per-socket write interval: the null is written at once
    tell(socket, { conversationId: null });
    expect(
      await until(
        () => fields(f.key),
        (v) => Object.keys(v).length === 0,
      ),
    ).toEqual({});

    const again = await connect(f);
    tell(again, { conversationId: uuidv7() });
    await until(
      () => fields(f.key),
      (v) => Object.keys(v).length === 1,
    );
    again.close();
    expect(
      await until(
        () => fields(f.key),
        (v) => Object.keys(v).length === 0,
      ),
    ).toEqual({});
  });

  it('two sockets of one user on two conversations: two fields; closing one leaves the other', async () => {
    const f = await fresh();
    const [one, two] = [await connect(f), await connect(f)];
    const [c1, c2] = [uuidv7(), uuidv7()];
    tell(one, { conversationId: c1 });
    tell(two, { conversationId: c2 });
    const both = await until(
      () => fields(f.key),
      (v) => Object.keys(v).length === 2,
    );
    expect(new Set(Object.keys(both))).toEqual(new Set([one.id, two.id]));
    expect(
      (await openConversations(redis, f.tenantId, [f.user.userId], Date.now())).get(f.user.userId),
    ).toEqual(new Set([c1, c2]));
    one.close();
    const left = await until(
      () => fields(f.key),
      (v) => Object.keys(v).length === 1,
    );
    expect(Object.keys(left)).toEqual([two.id]);
    expect(two.connected).toBe(true);
  });
});

describe('openConversations', () => {
  it('drops expired and malformed entries, and never writes', async () => {
    const f = await fresh();
    const now = Date.now();
    const [live, expired] = [uuidv7(), uuidv7()];
    await redis.hset(f.key, {
      a: `${live}|${now + 30_000}`,
      b: `${expired}|${now - 1}`,
      c: `${expired}|${now}`,
      d: 'abc',
      e: `${live}|x`,
      f: `${live.toUpperCase()}|${now + 30_000}`,
      g: `not-a-uuid|${now + 30_000}`,
    });
    await redis.pexpire(f.key, 60_000);
    const open = await openConversations(redis, f.tenantId, [f.user.userId], now);
    expect(open).toEqual(new Map([[f.user.userId, new Set([live])]]));
    expect(await redis.hlen(f.key)).toBe(7); // reading cleans nothing
    const other = uuidv7();
    expect(await openConversations(redis, f.tenantId, [other], now)).toEqual(new Map());
  });

  it('is per tenant: a user present in T1 is absent from T2; every key carries its tenant id', async () => {
    const t1 = await fresh();
    const t2 = await fresh();
    const socket = await connect(t1);
    const c = uuidv7();
    tell(socket, { conversationId: c });
    await until(
      () => fields(t1.key),
      (v) => Object.keys(v).length === 1,
    );
    const a = t1.user.userId;
    expect(await openConversations(redis, t2.tenantId, [a], Date.now())).toEqual(new Map());
    expect(await redis.exists(presenceKey(t2.tenantId, a))).toBe(0);
    expect(t1.key).toBe(`spamkt:push:presence:${t1.tenantId}:${a}`);
    expect((await openConversations(redis, t1.tenantId, [a], Date.now())).get(a)).toEqual(
      new Set([c]),
    );
  });

  it('refuses ids that are not lower-case UUIDs when building a key', () => {
    const u = uuidv7();
    expect(() => presenceKey(u.toUpperCase(), u)).toThrow(RangeError);
    expect(() => presenceKey(u, 'x')).toThrow(RangeError);
    expect(() => presenceKey(`${u}:x`, u)).toThrow(RangeError);
  });

  it('returns an empty Map, without throwing, when Redis cannot be read (fail open)', async () => {
    const f = await fresh();
    await writePresence(redis, {
      tenantId: f.tenantId,
      userId: f.user.userId,
      socketId: 'sock-1',
      conversationId: uuidv7(),
      nowMs: Date.now(),
    });
    const proxy = await startRedisFaultProxy();
    const broken = new Redis({
      ...redisOptions({ ...config.redis, host: '127.0.0.1', port: proxy.port }),
      maxRetriesPerRequest: 0,
      enableOfflineQueue: false,
      retryStrategy: () => null,
    });
    try {
      if (broken.status !== 'ready')
        await new Promise<void>((resolve) => broken.once('ready', () => resolve()));
      await broken.ping();
      await proxy.close();
      await pause(100);
      const open = await openConversations(broken, f.tenantId, [f.user.userId], Date.now());
      expect(open).toEqual(new Map());
    } finally {
      broken.disconnect();
    }
  });
});

describe('push.presence guards', () => {
  it('ignores a bad payload silently: nothing written, the socket lives, nothing logged', async () => {
    const f = await fresh();
    const socket = await connect(f);
    const marker = `presence-junk-${uuidv7()}`;
    const junk: unknown[] = [
      {},
      { conversationId: 'x' },
      { conversationId: uuidv7(), extra: marker },
      { conversationId: `${marker}-${'a'.repeat(800)}` }, // below the 1 KiB frame limit
      marker,
      null,
    ];
    for (const payload of junk) tell(socket, payload);
    await pause(1_300); // past the write interval: a held valid value would have been written
    expect(await redis.exists(f.key)).toBe(0);
    expect(socket.connected).toBe(true);
    expect(h.logs()).not.toContain(marker);
  });

  it('writes at most once per second per socket and keeps the latest (C1…C9, then null)', async () => {
    const f = await fresh();
    const socket = await connect(f);
    const monitor = await redis.monitor();
    let writes = 0;
    monitor.on('monitor', (_time: string, args: string[]) => {
      const command = String(args[0]).toLowerCase();
      if ((command === 'hset' || command === 'hdel') && args[1] === f.key) writes++;
    });
    try {
      for (let i = 1; i <= 9; i++) {
        tell(socket, { conversationId: uuidv7() });
        await pause(20);
      }
      tell(socket, { conversationId: null });
      await pause(1_200);
      expect(writes).toBeGreaterThan(0);
      expect(writes).toBeLessThanOrEqual(2);
      expect(await fields(f.key)).toEqual({}); // the latest (null) was written last
      expect(socket.connected).toBe(true);
    } finally {
      monitor.disconnect();
    }
  });

  it('a failed write is reported as REALTIME_PRESENCE_FAILED; the socket lives', async () => {
    const f = await fresh();
    await redis.set(f.key, 'not-a-hash', 'PX', 60_000); // HSET on it fails (WRONGTYPE)
    try {
      const socket = await connect(f);
      tell(socket, { conversationId: uuidv7() });
      const logs = await until(
        async () => h.logs(),
        (l) => l.includes('REALTIME_PRESENCE_FAILED'),
      );
      expect(logs).toContain('REALTIME_PRESENCE_FAILED');
      expect(await redis.get(f.key)).toBe('not-a-hash');
      await pause(200);
      expect(socket.connected).toBe(true);
      await expect(waitDisconnect(socket, 100)).rejects.toThrow('still connected');
    } finally {
      await redis.del(f.key);
    }
  });
});
