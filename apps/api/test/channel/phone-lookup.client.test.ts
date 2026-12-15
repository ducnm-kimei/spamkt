// S11-01c: the core's phone-lookup client on real Postgres (RLS, spa_app) and Redis; this test plays
// the gateway on the lookup keys. There is no endpoint, so the tenant and eligibility cases below
// stand in for 403/404. Synthetic numbers only; no Zalo (invariant 10).
import {
  ZALO_LOOKUP_COMMAND_TTL_S,
  ZALO_LOOKUP_WAIT_MS,
  zaloLookupCommandKey,
  zaloLookupReplyKey,
  zaloLookupRequestSchema,
  type ChannelKind,
  type ZaloLookupRequest,
} from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { Redis } from 'ioredis';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { branches, users } from '../../src/db/schema/index.js';
import {
  createChannelAccount,
  markChannelAccountRemoved,
} from '../../src/modules/channel/channel-account.repository.js';
import {
  PhoneLookupClient,
  PhoneLookupInputError,
  requestPhoneLookup,
} from '../../src/modules/channel/phone-lookup.client.js';
import { syncPlatformChannelHealth } from '../../src/modules/channel/platform-health-sync.js';
import { closeDatabase, withTenant } from '../../src/platform/db/index.js';
import { connection } from '../support/core-ingest.js';
import { createTestTenant } from '../support/tenant-fixture.js';

const PHONE = '+84912345678';
const redis = new Redis(connection);
redis.on('error', () => undefined);

type Account = { tenantId: string; channelAccountId: string };
const keys = new Set<string>();

async function account(
  options: { kind?: ChannelKind; connected?: boolean } = {},
): Promise<Account> {
  const tenantId = await createTestTenant(`Lookup ${uuidv7()}`);
  const branchId = uuidv7();
  const createdBy = uuidv7();
  await withTenant(tenantId, async (tx) => {
    await tx.insert(branches).values({ id: branchId, tenantId, name: `Branch ${branchId}` });
    await tx.insert(users).values({
      id: createdBy,
      tenantId,
      fullName: `Owner ${createdBy}`,
      email: `${createdBy}@example.vn`,
    });
  });
  const kind = options.kind ?? 'zalo_personal';
  const made = await withTenant(tenantId, (tx) =>
    createChannelAccount(tx, { tenantId, branchId, createdBy, kind }, 1),
  );
  if (!made.ok) throw new Error('FIXTURE_ACCOUNT_REFUSED');
  const created = { tenantId, channelAccountId: made.id };
  if (options.connected ?? true) await setSession(created, 'connected');
  keys.add(zaloLookupCommandKey(made.id));
  return created;
}

async function setSession(a: Account, state: 'connected' | 'disconnected') {
  await withTenant(a.tenantId, async (tx) => {
    await tx.execute(sql`UPDATE channel_accounts SET session_state = ${state},
      status_changed_at = now() WHERE id = ${a.channelAccountId}`);
    await syncPlatformChannelHealth(tx, a.channelAccountId);
  });
}

const queued = (channelAccountId: string) => redis.llen(zaloLookupCommandKey(channelAccountId));

/** The gateway's side: the one queued command of the account, with the TTL it was queued with. */
async function takeCommand(channelAccountId: string) {
  const key = zaloLookupCommandKey(channelAccountId);
  await vi.waitFor(async () => expect(await redis.llen(key)).toBe(1), {
    timeout: 5_000,
    interval: 10,
  });
  const ttl = await redis.ttl(key);
  const command = zaloLookupRequestSchema.parse(JSON.parse((await redis.rpop(key))!));
  keys.add(zaloLookupReplyKey(command.channelAccountId, command.requestId));
  return { ttl, command };
}

async function answerRaw(command: ZaloLookupRequest, value: string) {
  await redis.set(zaloLookupReplyKey(command.channelAccountId, command.requestId), value, 'EX', 30);
}

const answer = (command: ZaloLookupRequest, outcome: Record<string, unknown>) =>
  answerRaw(
    command,
    JSON.stringify({
      tenantId: command.tenantId,
      channelAccountId: command.channelAccountId,
      phone: command.phone,
      ...outcome,
    }),
  );

const FOUND = { status: 'found', uid: 'uid-1', globalId: 'global-1' } as const;

/** Runs one lookup with the test as gateway, answering it with `outcome`. */
async function roundTrip(a: Account, outcome: Record<string, unknown>, phone = PHONE) {
  const pending = requestPhoneLookup(redis, { ...a, phone });
  const taken = await takeCommand(a.channelAccountId);
  await answer(taken.command, outcome);
  return { ...taken, reply: await pending };
}

let a: Account;
beforeAll(async () => {
  a = await account();
});
afterEach(async () => {
  vi.restoreAllMocks();
  if (keys.size > 0) await redis.del(...keys);
});
afterAll(async () => {
  try {
    await redis.quit();
  } finally {
    await closeDatabase();
  }
});

describe('requestPhoneLookup input', () => {
  it.each([
    ['a phone that is not one', { phone: 'not-a-phone' }],
    ['a too short phone', { phone: '0912' }],
    ['an extra uid', { uid: 'uid-1' }],
    ['an extra globalId', { globalId: 'global-1' }],
    ['an extra customerId', { customerId: uuidv7() }],
    ['a tenant id that is not a uuid', { tenantId: 'tenant-1' }],
  ])('throws a sanitized error for %s and queues nothing', async (_name, override) => {
    const duplicate = vi.spyOn(redis, 'duplicate');
    const input = { ...a, phone: PHONE, ...override };
    const error = await requestPhoneLookup(redis, input).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(PhoneLookupInputError);
    expect(error).toMatchObject({
      code: 'PHONE_LOOKUP_INPUT_INVALID',
      message: 'invalid phone lookup input',
    });
    expect((error as Error).cause).toBeUndefined();
    expect(JSON.stringify(error)).not.toContain(input.phone);
    expect(duplicate).not.toHaveBeenCalled();
    expect(await queued(a.channelAccountId)).toBe(0);
  });

  it.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY])(
    'does no I/O for waitMs %s',
    async (waitMs) => {
      const duplicate = vi.spyOn(redis, 'duplicate');
      const reply = await requestPhoneLookup(redis, { ...a, phone: PHONE }, waitMs);
      expect(reply.result).toEqual({ ...a, phone: PHONE, status: 'failed', reason: 'timeout' });
      expect(duplicate).not.toHaveBeenCalled();
      expect(await queued(a.channelAccountId)).toBe(0);
    },
  );
});

describe('requestPhoneLookup command', () => {
  it.each([
    ['0912345678', PHONE],
    ['+16502530000', '+16502530000'],
  ])('queues %s as %s, short-lived and bounded by the deadline', async (typed, canonical) => {
    const before = Date.now();
    const pending = requestPhoneLookup(redis, { ...a, phone: typed }, 60_000);
    const after = Date.now(); // the client read its entry time in between
    const { ttl, command } = await takeCommand(a.channelAccountId);
    expect(command).toMatchObject({ version: 1, ...a, phone: canonical });
    expect(ttl).toBeGreaterThan(0);
    expect(ttl).toBeLessThanOrEqual(ZALO_LOOKUP_COMMAND_TTL_S);
    // Entry + 10 s, whatever longer the caller asks for.
    expect(command.notAfter).toBeGreaterThanOrEqual(before + ZALO_LOOKUP_WAIT_MS);
    expect(command.notAfter).toBeLessThanOrEqual(after + ZALO_LOOKUP_WAIT_MS);
    await answer(command, FOUND);
    await expect(pending).resolves.toEqual({
      requestId: command.requestId,
      result: { ...a, phone: canonical, ...FOUND },
    });
  });

  it('lowercases the ids, matching the gateway reply', async () => {
    const upper = {
      tenantId: a.tenantId.toUpperCase(),
      channelAccountId: a.channelAccountId.toUpperCase(),
    };
    const pending = requestPhoneLookup(redis, { ...upper, phone: PHONE });
    const { command } = await takeCommand(a.channelAccountId);
    expect(command).toMatchObject(a);
    await answer(command, FOUND);
    expect((await pending).result).toEqual({ ...a, phone: PHONE, ...FOUND });
  });

  it('is what the injectable client runs', async () => {
    const pending = new PhoneLookupClient(redis).lookup({ ...a, phone: PHONE });
    const { command } = await takeCommand(a.channelAccountId);
    await answer(command, FOUND);
    expect((await pending).result).toEqual({ ...a, phone: PHONE, ...FOUND });
  });
});

describe('requestPhoneLookup eligibility', () => {
  const notConnected = async (input: Account, commandAccount = input.channelAccountId) => {
    const duplicate = vi.spyOn(redis, 'duplicate');
    const reply = await requestPhoneLookup(redis, { ...input, phone: PHONE });
    expect(reply.result).toEqual({ ...input, phone: PHONE, status: 'not_connected' });
    expect(duplicate).not.toHaveBeenCalled();
    expect(await queued(commandAccount)).toBe(0);
  };

  it("refuses another tenant's account", async () => {
    const other = await account();
    await notConnected({ tenantId: a.tenantId, channelAccountId: other.channelAccountId });
  });

  it('refuses an unknown account', async () => {
    await notConnected({ tenantId: a.tenantId, channelAccountId: uuidv7() });
  });

  it('refuses a disconnected account', async () => {
    await notConnected(await account({ connected: false }));
  });

  it('refuses a connected account of another kind', async () => {
    await notConnected(await account({ kind: 'zalo_oa' }));
  });

  it('refuses a stopped account', async () => {
    const stopped = await account();
    await withTenant(stopped.tenantId, (tx) =>
      tx.execute(sql`UPDATE channel_accounts SET desired_state = 'stopped'
        WHERE id = ${stopped.channelAccountId}`),
    );
    await notConnected(stopped);
  });

  it('refuses a removed account', async () => {
    const removed = await account();
    await withTenant(removed.tenantId, (tx) =>
      markChannelAccountRemoved(tx, removed.channelAccountId),
    );
    await notConnected(removed);
  });

  it.each<[string, (x: Account) => Promise<unknown>]>([
    [
      'removed',
      (x) => withTenant(x.tenantId, (tx) => markChannelAccountRemoved(tx, x.channelAccountId)),
    ],
    ['disconnected', (x) => setSession(x, 'disconnected')],
  ])('drops the gateway answer of an account %s meanwhile', async (_name, change) => {
    const changed = await account();
    const pending = requestPhoneLookup(redis, { ...changed, phone: PHONE });
    const { command } = await takeCommand(changed.channelAccountId);
    await change(changed);
    await answer(command, FOUND);
    expect((await pending).result).toEqual({ ...changed, phone: PHONE, status: 'not_connected' });
  });
});

describe('requestPhoneLookup reply', () => {
  it.each([
    FOUND,
    { status: 'found', uid: 'uid-2', globalId: null },
    { status: 'not_found' },
    { status: 'blocked' },
    { status: 'rate_limited' },
    { status: 'not_connected' },
    { status: 'failed', reason: 'provider_error' },
    { status: 'failed', reason: 'malformed_result' },
    { status: 'failed', reason: 'quota_unavailable' },
    { status: 'failed', reason: 'timeout' },
  ])('passes %j through unchanged', async (outcome) => {
    const { command, reply } = await roundTrip(a, outcome);
    expect(reply).toEqual({
      requestId: command.requestId,
      result: { ...a, phone: PHONE, ...outcome },
    });
  });

  const MALFORMED = { status: 'failed', reason: 'malformed_result' } as const;

  it.each([
    ['another tenant', { ...FOUND, tenantId: uuidv7() }],
    ['another account', { ...FOUND, channelAccountId: uuidv7() }],
    ['another phone', { ...FOUND, phone: '+84987654321' }],
    ['a found answer without a uid', { status: 'found', globalId: null }],
    ['an unknown status', { status: 'maybe' }],
  ])('refuses a reply for %s', async (_name, outcome) => {
    const { reply } = await roundTrip(a, outcome);
    expect(reply.result).toEqual({ ...a, phone: PHONE, ...MALFORMED });
  });

  it('refuses a reply that is not JSON', async () => {
    const pending = requestPhoneLookup(redis, { ...a, phone: PHONE });
    const { command } = await takeCommand(a.channelAccountId);
    await answerRaw(command, '{"status":');
    expect((await pending).result).toEqual({ ...a, phone: PHONE, ...MALFORMED });
  });
});

describe('requestPhoneLookup without an answer', () => {
  const WAIT_MS = 2_000; // room for the eligibility query on a loaded machine
  const timedOut = () => ({ ...a, phone: PHONE, status: 'failed', reason: 'timeout' });

  /** The per-call connection, to check that it was disconnected. */
  function connections(template: Redis) {
    const opened: Redis[] = [];
    const duplicate = template.duplicate.bind(template);
    vi.spyOn(template, 'duplicate').mockImplementation((options) => {
      const conn = duplicate(options);
      vi.spyOn(conn, 'disconnect');
      opened.push(conn);
      return conn;
    });
    return () => {
      expect(opened).toHaveLength(1);
      expect(opened[0]!.disconnect).toHaveBeenCalled();
    };
  }

  it('times out and closes its connection when nothing answers', async () => {
    const closed = connections(redis);
    const reply = await requestPhoneLookup(redis, { ...a, phone: PHONE }, WAIT_MS);
    expect(reply.result).toEqual(timedOut());
    closed();
  });

  it('never reads the reply of another request', async () => {
    const closed = connections(redis);
    const pending = requestPhoneLookup(redis, { ...a, phone: PHONE }, WAIT_MS);
    const { command } = await takeCommand(a.channelAccountId);
    const other = { ...command, requestId: uuidv7() };
    keys.add(zaloLookupReplyKey(other.channelAccountId, other.requestId));
    await answer(other, FOUND);
    expect((await pending).result).toEqual(timedOut());
    expect(await redis.exists(zaloLookupReplyKey(a.channelAccountId, other.requestId))).toBe(1);
    closed();
  });

  it('leaves a late reply unread', async () => {
    const pending = requestPhoneLookup(redis, { ...a, phone: PHONE }, WAIT_MS);
    const { command } = await takeCommand(a.channelAccountId);
    expect((await pending).result).toEqual(timedOut());
    await answer(command, FOUND);
    expect(await redis.exists(zaloLookupReplyKey(a.channelAccountId, command.requestId))).toBe(1);
  });

  it('gives timeout when the command cannot be pushed', async () => {
    const closed = connections(redis);
    await redis.set(zaloLookupCommandKey(a.channelAccountId), 'not a list', 'EX', 30);
    const reply = await requestPhoneLookup(redis, { ...a, phone: PHONE }, WAIT_MS);
    expect(reply.result).toEqual(timedOut());
    closed();
  });

  it('gives timeout, never an error, when Redis is down', async () => {
    const down = new Redis({ host: '127.0.0.1', port: 1, lazyConnect: true });
    down.on('error', () => undefined);
    try {
      const closed = connections(down);
      const reply = await requestPhoneLookup(down, { ...a, phone: PHONE }, WAIT_MS);
      expect(reply.result).toEqual(timedOut());
      closed();
    } finally {
      down.disconnect();
    }
  });
});
