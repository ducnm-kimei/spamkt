// The core phone lookup command path, gateway end (S11-01b): real Valkey from Compose, a fake
// supervisor (no child, no zca-js). Random account and tenant UUIDs isolate runs.
import { randomUUID } from 'node:crypto';
import type { Redis } from 'ioredis';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  type PhoneLookupRequest,
  type PhoneLookupResult,
  ZALO_LOOKUP_COMMAND_TTL_S,
  ZALO_LOOKUP_REPLY_TTL_S,
  ZALO_LOOKUP_WAIT_MS,
  zaloLookupCommandKey,
  zaloLookupReplyKey,
} from '@spamkt/shared';
import { eventually } from '@spamkt/shared/testing/eventually';
import { connectRedis } from '../stream.js';
import { createGatewayLogger } from '../logger.js';
import {
  LOOKUP_MAX_INFLIGHT,
  LOOKUP_MAX_INFLIGHT_PER_ACCOUNT,
  LookupServer,
} from './lookup-server.js';

const {
  REDIS_HOST = 'redis',
  REDIS_PORT = '6379',
  REDIS_DB = '0',
  REDIS_PASSWORD = '',
} = process.env;
const auth = REDIS_PASSWORD ? `:${encodeURIComponent(REDIS_PASSWORD)}@` : '';
const PHONE = '+84912345678';
let redis: Redis;
const keys = new Set<string>();
const servers: LookupServer[] = [];
const logs: string[] = [];
beforeAll(async () => {
  redis = await connectRedis(`redis://${auth}${REDIS_HOST}:${REDIS_PORT}/${REDIS_DB}`);
});
afterEach(async () => {
  for (const server of servers.splice(0)) await server.close();
  if (keys.size) await redis.del(...keys);
  keys.clear();
  // Neither a phone nor a UID ever reaches the log.
  for (const secret of ['+84', '912345678', 'PRIVATE']) expect(logs.join('')).not.toContain(secret);
  logs.length = 0;
});
afterAll(() => redis?.disconnect());

type Request = PhoneLookupRequest;
const found = (r: Request): PhoneLookupResult => ({
  ...r,
  status: 'found',
  uid: `PRIVATE-UID-${r.channelAccountId.slice(0, 4)}`,
  globalId: null,
});

async function setup(accountCount = 1) {
  const tenantId = randomUUID();
  const accounts = Array.from({ length: accountCount }, () => randomUUID());
  const channelAccountId = accounts[0]!;
  for (const id of accounts) keys.add(zaloLookupCommandKey(id));
  const listing = new Map<string, { tenantId: string; desiredState: 'running' | 'stopped' }>(
    accounts.map((id) => [id, { tenantId, desiredState: 'running' }]),
  );
  const sessions = new Map<string, { tenantId: string; generation: number } | null>(
    accounts.map((id) => [id, { tenantId, generation: 1 }]),
  );
  const supervisor = {
    listed: (id: string) => listing.get(id),
    session: vi.fn((id: string) => sessions.get(id) ?? null),
    lookup: vi.fn<(r: Request, generation: number, notAfter: number) => Promise<PhoneLookupResult>>(
      async (r) => found(r),
    ),
  };
  const server = new LookupServer(
    redis,
    supervisor,
    createGatewayLogger('trace', { write: (line: string) => void logs.push(line) }),
    { blockSeconds: 0.2, drainMs: 100 },
  );
  servers.push(server);
  server.setAccounts(accounts);
  await server.start();
  const command = (over: Record<string, unknown> = {}) => ({
    version: 1,
    requestId: randomUUID(),
    tenantId,
    channelAccountId,
    phone: PHONE,
    notAfter: Date.now() + ZALO_LOOKUP_WAIT_MS,
    ...over,
  });
  const push = async (value: unknown, account: string = channelAccountId) => {
    const key = zaloLookupCommandKey(account);
    await redis.lpush(key, typeof value === 'string' ? value : JSON.stringify(value));
    await redis.expire(key, ZALO_LOOKUP_COMMAND_TTL_S);
  };
  const replyKey = (c: { channelAccountId: string; requestId: string }) => {
    const key = zaloLookupReplyKey(c.channelAccountId, c.requestId);
    keys.add(key);
    return key;
  };
  const reply = async (c: { channelAccountId: string; requestId: string }) => {
    const key = replyKey(c);
    const raw = await eventually(async () => {
      const value = await redis.get(key);
      expect(value).not.toBeNull();
      return value!;
    });
    return JSON.parse(raw) as PhoneLookupResult;
  };
  const ask = async (over: Record<string, unknown> = {}) => {
    const c = command(over);
    await push(c, c.channelAccountId as string);
    return reply(c as { channelAccountId: string; requestId: string });
  };
  const logged = (code: string) => eventually(async () => expect(logs.join('')).toContain(code));
  return {
    ...{ server, supervisor, listing, sessions, tenantId, channelAccountId, accounts },
    ...{ command, push, reply, replyKey, ask, logged },
  };
}

describe('LookupServer', () => {
  it('replies with the trusted tuple in a short-lived box keyed by ids only', async () => {
    const s = await setup();
    const c = s.command({ phone: '0912345678' }); // VN is the default region
    await s.push(c);
    await expect(s.reply(c)).resolves.toEqual(
      found({ tenantId: s.tenantId, channelAccountId: s.channelAccountId, phone: PHONE }),
    );
    const key = s.replyKey(c);
    expect(key).not.toContain('912345678');
    const ttl = await redis.ttl(key);
    expect(ttl).toBeGreaterThan(ZALO_LOOKUP_REPLY_TTL_S - 10);
    expect(ttl).toBeLessThanOrEqual(ZALO_LOOKUP_REPLY_TTL_S);
    const [request, generation, notAfter] = s.supervisor.lookup.mock.calls[0]!;
    expect(request.phone).toBe(PHONE);
    expect(generation).toBe(1);
    expect(notAfter).toBeLessThanOrEqual(Date.now() + ZALO_LOOKUP_WAIT_MS);
  });

  it('caps the deadline at 10 s, whatever notAfter says', async () => {
    const s = await setup();
    await s.ask({ notAfter: Date.now() + 3_600_000 });
    expect(s.supervisor.lookup.mock.calls[0]![2]).toBeLessThanOrEqual(
      Date.now() + ZALO_LOOKUP_WAIT_MS,
    );
  });

  it.each<[string, () => string | Record<string, unknown>]>([
    ['not JSON', () => '{' + PHONE],
    ['another version', () => ({ version: 2 })],
    ['a bad phone', () => ({ phone: 'PRIVATE-nope' })],
    ['a bad request id', () => ({ requestId: 'x' })],
    ['an extra key', () => ({ extra: 1 })],
    ['an oversized payload', () => ({ phone: '0'.repeat(2_000) })],
  ])('drops %s before the session, the cache and the lookup', async (_name, over) => {
    const s = await setup();
    const value = over();
    await s.push(typeof value === 'string' ? value : s.command(value));
    await s.logged('LOOKUP_COMMAND_INVALID');
    expect(s.supervisor.session).not.toHaveBeenCalled();
    expect(s.supervisor.lookup).not.toHaveBeenCalled();
  });

  it('drops an expired command', async () => {
    const s = await setup();
    await s.push(s.command({ notAfter: Date.now() - 1 }));
    await s.logged('LOOKUP_COMMAND_EXPIRED');
    expect(s.supervisor.lookup).not.toHaveBeenCalled();
  });

  it('refuses another tenant, another account and a stopped account, even on a warm cache', async () => {
    const s = await setup(2);
    await s.ask();
    await s.push(s.command({ tenantId: randomUUID() }));
    await s.logged('LOOKUP_COMMAND_FOREIGN');
    await s.push(s.command({ channelAccountId: s.accounts[1] }), s.channelAccountId);
    s.listing.set(s.channelAccountId, { tenantId: s.tenantId, desiredState: 'stopped' });
    const stopped = s.command();
    await s.push(stopped);
    await eventually(async () =>
      expect(logs.filter((l) => l.includes('LOOKUP_COMMAND_FOREIGN'))).toHaveLength(3),
    );
    await expect(redis.get(s.replyKey(stopped))).resolves.toBeNull();
    expect(s.supervisor.lookup).toHaveBeenCalledOnce();
  });

  it('serves a hit without a lookup, but only while the session is live', async () => {
    const s = await setup();
    await s.ask();
    await expect(s.ask()).resolves.toMatchObject({ status: 'found' });
    expect(s.supervisor.lookup).toHaveBeenCalledOnce();
    s.sessions.set(s.channelAccountId, null);
    await expect(s.ask()).resolves.toMatchObject({ status: 'not_connected', phone: PHONE });
    s.sessions.set(s.channelAccountId, { tenantId: s.tenantId, generation: 2 });
    await expect(s.ask()).resolves.toMatchObject({ status: 'found' });
    expect(s.supervisor.lookup).toHaveBeenCalledTimes(2);
  });

  it('keeps accounts apart for the same phone, and invalidates one of them only', async () => {
    const s = await setup(2);
    const [a, b] = s.accounts as [string, string];
    const first = await s.ask();
    const second = await s.ask({ channelAccountId: b });
    expect(first).toMatchObject({ uid: `PRIVATE-UID-${a.slice(0, 4)}`, channelAccountId: a });
    expect(second).toMatchObject({ uid: `PRIVATE-UID-${b.slice(0, 4)}`, channelAccountId: b });
    s.server.invalidate(a);
    await s.ask();
    await s.ask({ channelAccountId: b });
    expect(s.supervisor.lookup).toHaveBeenCalledTimes(3);
  });

  it('answers not_connected when the session changed while the lookup ran', async () => {
    const s = await setup();
    s.supervisor.lookup.mockImplementationOnce(async (r) => {
      s.sessions.set(s.channelAccountId, { tenantId: s.tenantId, generation: 2 });
      return found(r);
    });
    await expect(s.ask()).resolves.toMatchObject({ status: 'not_connected' });
    await expect(s.ask()).resolves.toMatchObject({ status: 'found' }); // not cached under 2
    expect(s.supervisor.lookup).toHaveBeenCalledTimes(2);
  });

  it('bounds intake per account and leaves the rest in Redis', async () => {
    const s = await setup();
    const gate = Promise.withResolvers<void>();
    s.supervisor.lookup.mockImplementation(async (r) => (await gate.promise, found(r)));
    const commands = Array.from({ length: LOOKUP_MAX_INFLIGHT_PER_ACCOUNT + 2 }, (_, i) =>
      s.command({ phone: `+8491234560${i}` }),
    );
    for (const c of commands) await s.push(c);
    const key = zaloLookupCommandKey(s.channelAccountId);
    await eventually(async () => expect(await redis.llen(key)).toBe(2));
    expect(s.supervisor.lookup).toHaveBeenCalledTimes(LOOKUP_MAX_INFLIGHT_PER_ACCOUNT);
    gate.resolve();
    for (const c of commands) await s.reply(c);
    expect(LOOKUP_MAX_INFLIGHT).toBe(16);
  });

  it('gives a freed slot to a waiting account, not to the first listed one again', async () => {
    const s = await setup(5);
    const busy = s.accounts.slice(0, 4);
    const waiting = s.accounts[4]!;
    const release = new Map<string, () => void>(); // one held lookup per account
    s.supervisor.lookup.mockImplementation((r) => {
      const gate = Promise.withResolvers<void>();
      release.set(r.channelAccountId, () => gate.resolve());
      return gate.promise.then(() => found(r));
    });
    const ask = async (account: string, i: number) => {
      const c = s.command({ channelAccountId: account, phone: `+8491234560${i}` });
      s.replyKey(c);
      await s.push(c, account);
    };
    for (const account of busy)
      for (let i = 0; i <= LOOKUP_MAX_INFLIGHT_PER_ACCOUNT; i++) await ask(account, i);
    await eventually(async () =>
      expect(s.supervisor.lookup).toHaveBeenCalledTimes(LOOKUP_MAX_INFLIGHT),
    );
    await ask(waiting, 0);
    release.get(busy[0]!)!();
    await eventually(async () =>
      expect(s.supervisor.lookup).toHaveBeenCalledTimes(LOOKUP_MAX_INFLIGHT + 1),
    );
    expect(s.supervisor.lookup.mock.calls.at(-1)![0].channelAccountId).toBe(waiting);
    await expect(redis.llen(zaloLookupCommandKey(busy[0]!))).resolves.toBe(1);
  });

  it('notes a reply Redis refused and keeps serving', async () => {
    const s = await setup();
    const set = vi.spyOn(redis, 'set').mockRejectedValueOnce(new Error(PHONE));
    await s.push(s.command());
    await s.logged('LOOKUP_REPLY_FAILED');
    set.mockRestore();
    await expect(s.ask()).resolves.toMatchObject({ status: 'found' });
  });

  it('close() drains within its bound and writes no reply afterwards', async () => {
    const s = await setup();
    const gate = Promise.withResolvers<void>();
    s.supervisor.lookup.mockImplementation(async (r) => (await gate.promise, found(r)));
    const c = s.command();
    await s.push(c);
    await eventually(async () => expect(s.supervisor.lookup).toHaveBeenCalled());
    await s.server.close();
    await s.server.close(); // idempotent
    gate.resolve();
    await new Promise((resolve) => setTimeout(resolve, 50));
    await expect(redis.get(s.replyKey(c))).resolves.toBeNull();
  });
});
