// S34-02a: the server-side result of a staff phone lookup. The fake Redis is a Map that records the
// arguments of every `set`; sealing and hashing are the real ones.
import type { Redis } from 'ioredis';
import { v7 as uuidv7 } from 'uuid';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  LOOKUP_MISS_TTL_S,
  LOOKUP_TICKET_LIFE_MS,
  LOOKUP_TICKET_TTL_S,
  type LookupTicket,
  putLookupTicket,
  readLookupMiss,
  readLookupTicket,
  rememberLookupMiss,
} from '../../src/modules/chat/outreach/lookup-ticket.js';

const NOW = Date.parse('2026-12-25T03:00:00.000Z');

function fakeRedis() {
  const store = new Map<string, string>();
  const sets: unknown[][] = [];
  const gets: string[] = [];
  const client = {
    get: async (key: string) => {
      gets.push(key);
      return store.get(key) ?? null;
    },
    set: async (key: string, value: string, ...rest: unknown[]) => {
      sets.push([key, value, ...rest]);
      store.set(key, value);
      return 'OK';
    },
  };
  return { store, sets, gets, redis: client as unknown as Pick<Redis, 'get' | 'set'> };
}

const makeTicket = (over: Partial<LookupTicket> = {}): LookupTicket => ({
  tenantId: uuidv7(),
  userId: uuidv7(),
  channelAccountId: uuidv7(),
  customerId: uuidv7(),
  phone: '+84912345678',
  uid: '7281930465512',
  globalId: 'GLOBALIDSENTINEL42',
  displayName: 'Nguyễn Thị Hoa',
  expiresAt: NOW + LOOKUP_TICKET_LIFE_MS,
  ...over,
});

let fake: ReturnType<typeof fakeRedis>;
beforeEach(() => {
  fake = fakeRedis();
});

describe('lookup ticket', () => {
  it('gives its owner the same ticket back and lives 20 minutes in Redis', async () => {
    const ticket = makeTicket();
    const code = await putLookupTicket(fake.redis, ticket);
    expect(code).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(await readLookupTicket(fake.redis, ticket, code, NOW)).toEqual({ kind: 'ok', ticket });
    expect(LOOKUP_TICKET_TTL_S).toBe(1200);
    expect(fake.sets).toEqual([[expect.any(String), expect.any(String), 'EX', 1200]]);
  });

  it('keeps null fields and compares ids in any case', async () => {
    const ticket = makeTicket({ customerId: null, globalId: null, displayName: null });
    const code = await putLookupTicket(fake.redis, {
      ...ticket,
      tenantId: ticket.tenantId.toUpperCase(),
      userId: ticket.userId.toUpperCase(),
      channelAccountId: ticket.channelAccountId.toUpperCase(),
    });
    const upper = {
      tenantId: ticket.tenantId.toUpperCase(),
      userId: ticket.userId.toUpperCase(),
    };
    for (const owner of [ticket, upper]) {
      expect(await readLookupTicket(fake.redis, owner, code, NOW)).toEqual({ kind: 'ok', ticket });
    }
  });

  it('is missing for another user, another tenant and another code', async () => {
    const ticket = makeTicket();
    const code = await putLookupTicket(fake.redis, ticket);
    const otherCode = await putLookupTicket(fakeRedis().redis, ticket);
    const { tenantId, userId } = ticket;
    for (const [owner, asked] of [
      [{ tenantId, userId: uuidv7() }, code],
      [{ tenantId: uuidv7(), userId }, code],
      [{ tenantId, userId }, otherCode],
    ] as const) {
      expect(await readLookupTicket(fake.redis, owner, asked, NOW)).toEqual({ kind: 'missing' });
    }
  });

  it('is missing when its value was copied under the key of another tenant', async () => {
    const ticket = makeTicket();
    const code = await putLookupTicket(fake.redis, ticket);
    const [[key, value]] = [...fake.store] as [[string, string]];
    const tenantId = uuidv7();
    fake.store.set(key.replace(ticket.tenantId, tenantId), value);
    const owner = { tenantId, userId: ticket.userId };
    expect(await readLookupTicket(fake.redis, owner, code, NOW)).toEqual({ kind: 'missing' });
  });

  it('is missing for a malformed code, without asking Redis', async () => {
    const ticket = makeTicket();
    const code = await putLookupTicket(fake.redis, ticket);
    for (const bad of ['', code.slice(1), `${code}a`, `${code.slice(1)}*`, `${code}\n`]) {
      expect(await readLookupTicket(fake.redis, ticket, bad, NOW)).toEqual({ kind: 'missing' });
    }
    expect(fake.gets).toEqual([]);
  });

  it('expires for its owner exactly at expiresAt', async () => {
    const ticket = makeTicket();
    const code = await putLookupTicket(fake.redis, ticket);
    const at = (now: number) => readLookupTicket(fake.redis, ticket, code, now);
    expect((await at(ticket.expiresAt - 1)).kind).toBe('ok');
    expect(await at(ticket.expiresAt)).toEqual({ kind: 'expired' });
  });

  it('is missing, not expired, for another user after expiresAt', async () => {
    const ticket = makeTicket();
    const code = await putLookupTicket(fake.redis, ticket);
    const other = { tenantId: ticket.tenantId, userId: uuidv7() };
    expect(await readLookupTicket(fake.redis, other, code, ticket.expiresAt)).toEqual({
      kind: 'missing',
    });
  });

  it('is missing for a tampered value or one that is not base64', async () => {
    const ticket = makeTicket();
    const code = await putLookupTicket(fake.redis, ticket);
    const [[key, value]] = [...fake.store] as [[string, string]];
    const bytes = Buffer.from(value, 'base64');
    const middle = Math.floor(bytes.length / 2);
    bytes.writeUInt8(bytes.readUInt8(middle) ^ 1, middle);
    for (const bad of [bytes.toString('base64'), '*** not base64 ***', '']) {
      fake.store.set(key, bad);
      expect(await readLookupTicket(fake.redis, ticket, code, NOW)).toEqual({ kind: 'missing' });
    }
  });

  it('leaves no phone, uid, globalId, name or code in Redis', async () => {
    const ticket = makeTicket();
    const code = await putLookupTicket(fake.redis, ticket);
    const [[key, value]] = [...fake.store] as [[string, string]];
    const stored = [key, value, Buffer.from(value, 'base64').toString('utf8')].join('\n');
    const secrets = [ticket.phone, '912345678', ticket.uid, ticket.globalId, ticket.displayName];
    for (const secret of [...secrets, code]) expect(stored).not.toContain(secret);
  });

  it('gives two codes to the same ticket', async () => {
    const ticket = makeTicket();
    const first = await putLookupTicket(fake.redis, ticket);
    const second = await putLookupTicket(fake.redis, ticket);
    expect(second).not.toBe(first);
    expect(fake.store.size).toBe(2);
  });

  it('refuses a malformed ticket with an error that carries no input', async () => {
    const bad = makeTicket({ userId: 'USER-SENTINEL' });
    await expect(putLookupTicket(fake.redis, bad)).rejects.toThrow(
      /^the lookup ticket is invalid$/,
    );
    expect(fake.sets).toEqual([]);
  });

  it('throws a Redis failure to the caller', async () => {
    const down = async () => {
      throw new Error('redis down');
    };
    const redis = { get: down, set: down } as unknown as Pick<Redis, 'get' | 'set'>;
    const ticket = makeTicket();
    await expect(putLookupTicket(redis, ticket)).rejects.toThrow('redis down');
    const code = await putLookupTicket(fake.redis, ticket);
    await expect(readLookupTicket(redis, ticket, code, NOW)).rejects.toThrow('redis down');
  });
});

describe('lookup miss', () => {
  const key = () => ({
    tenantId: uuidv7(),
    channelAccountId: uuidv7(),
    bidx: Buffer.alloc(32, 7),
  });

  it.each(['not_found', 'blocked'] as const)('remembers %s for 10 minutes', async (status) => {
    const miss = key();
    await rememberLookupMiss(fake.redis, miss, status);
    expect(await readLookupMiss(fake.redis, miss)).toBe(status);
    expect(LOOKUP_MISS_TTL_S).toBe(600);
    expect(fake.sets).toEqual([[expect.any(String), status, 'EX', 600]]);
  });

  it('is null for another account, tenant or phone, and for an unknown value', async () => {
    const miss = key();
    await rememberLookupMiss(fake.redis, miss, 'blocked');
    for (const other of [
      { ...miss, channelAccountId: uuidv7() },
      { ...miss, tenantId: uuidv7() },
      { ...miss, bidx: Buffer.alloc(32, 8) },
    ]) {
      expect(await readLookupMiss(fake.redis, other)).toBeNull();
    }
    for (const stored of fake.store.keys()) fake.store.set(stored, 'found');
    expect(await readLookupMiss(fake.redis, miss)).toBeNull();
  });
});
