// RBAC version read once per realtime event (S18-21a): a version just read from PostgreSQL with
// rbacVersion lets effectivePermissions return a cache entry matching BOTH revision and epoch
// without opening a transaction; any mismatch, miss, another tenant's entry or a failed version
// read falls back to the database unchanged. No DB: fake Redis, an injected transaction counter and
// a pass-through withTenant for liveRecipients.
import type { EffectivePermissions } from '@spamkt/shared';
import { v7 as uuidv7 } from 'uuid';
import { describe, expect, it, vi } from 'vitest';
import { liveRecipients } from '../../src/modules/realtime/recipients.js';
import {
  PermissionCache,
  type PermissionCacheRedis,
} from '../../src/modules/rbac/permission-cache.js';
import {
  PermissionsService,
  type TenantTransaction,
} from '../../src/modules/rbac/permissions.service.js';
import type { Tx } from '../../src/platform/db/index.js';

vi.mock('../../src/platform/db/index.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/platform/db/index.js')>();
  return {
    ...actual,
    withTenant: <T>(_tenantId: string, fn: (tx: Tx) => Promise<T>): Promise<T> => fn({} as Tx),
  };
});
vi.mock('../../src/modules/auth/sessions.repository.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../src/modules/auth/sessions.repository.js')>();
  return {
    ...actual,
    liveSessionIds: async (
      _tx: Tx,
      pairs: readonly { readonly sub: string; readonly sid: string }[],
    ): Promise<Set<string>> => new Set(pairs.map((p) => p.sid)),
  };
});

const ALL = { all: true, branchIds: [], assigned: false, own: false };
/** A valid entry no loader would compute for this fixture: seeing it proves the cache answered. */
const PLANTED: EffectivePermissions = { isOwner: true, permissions: { 'report.view': ALL } };
const EMPTY: EffectivePermissions = { isOwner: false, permissions: {} };
const VERSION_ROW = { revision: '7', epoch: '1:1' };
const USER_ROW = {
  revision: '7',
  epoch: '1:1',
  fresh: false,
  userStatus: 'active',
  assignments: [],
  activeBranchIds: [],
};

function fakeCache() {
  const values = new Map<string, string>();
  const get = vi.fn(async (key: string) => values.get(key) ?? null);
  const set = vi.fn(async (key: string, value: string) => {
    values.set(key, value);
    return 'OK';
  });
  const del = vi.fn(async (...keys: string[]) => {
    let removed = 0;
    for (const key of keys) if (values.delete(key)) removed++;
    return removed;
  });
  const redis = { get, set, del } as unknown as PermissionCacheRedis;
  return { cache: new PermissionCache(redis), get, set };
}

function dbReturning(row: unknown): { db: TenantTransaction; calls: () => number } {
  let calls = 0;
  const db: TenantTransaction = async (_tenantId, fn) => {
    calls++;
    const tx = { execute: async () => ({ rows: [row] }) } as unknown as Tx;
    return fn(tx);
  };
  return { db, calls: () => calls };
}

function dbRejecting(error: Error): { db: TenantTransaction; calls: () => number } {
  let calls = 0;
  const db: TenantTransaction = async () => {
    calls++;
    throw error;
  };
  return { db, calls: () => calls };
}

const ids = () => ({ tenantId: uuidv7(), otherTenant: uuidv7(), userId: uuidv7() });

describe('PermissionsService with a caller-read RBAC version', () => {
  it('serves a cache entry matching revision and epoch without opening a transaction', async () => {
    const { tenantId, userId } = ids();
    const { cache } = fakeCache();
    const { db, calls } = dbReturning(USER_ROW);
    const service = new PermissionsService(cache, db);
    expect(
      await cache.write(tenantId, userId, { revision: 7, epoch: '1:1', effective: PLANTED }),
    ).toBe(true);
    expect(
      await service.effectivePermissions(tenantId, userId, { revision: 7, epoch: '1:1' }),
    ).toEqual(PLANTED);
    expect(calls()).toBe(0);
  });

  it('reloads from the DB when the version revision advanced (revoked grants)', async () => {
    const { tenantId, userId } = ids();
    const { cache } = fakeCache();
    const { db, calls } = dbReturning(USER_ROW);
    const service = new PermissionsService(cache, db);
    await cache.write(tenantId, userId, { revision: 7, epoch: '1:1', effective: PLANTED });
    const result = await service.effectivePermissions(tenantId, userId, {
      revision: 8,
      epoch: '1:1',
    });
    expect(calls()).toBe(1);
    expect(result).toEqual(EMPTY);
  });

  it('reloads from the DB when only the epoch differs', async () => {
    const { tenantId, userId } = ids();
    const { cache } = fakeCache();
    const { db, calls } = dbReturning(USER_ROW);
    const service = new PermissionsService(cache, db);
    await cache.write(tenantId, userId, { revision: 7, epoch: '1:1', effective: PLANTED });
    const result = await service.effectivePermissions(tenantId, userId, {
      revision: 7,
      epoch: '2:2',
    });
    expect(calls()).toBe(1);
    expect(result).not.toEqual(PLANTED);
    expect(result).toEqual(EMPTY);
  });

  it('reloads from the DB on a cache miss', async () => {
    const { tenantId, userId } = ids();
    const { cache } = fakeCache();
    const { db, calls } = dbReturning(USER_ROW);
    const service = new PermissionsService(cache, db);
    expect(
      await service.effectivePermissions(tenantId, userId, { revision: 7, epoch: '1:1' }),
    ).toEqual(EMPTY);
    expect(calls()).toBe(1);
  });

  it("never uses another tenant's entry for the same user id", async () => {
    const { tenantId, otherTenant, userId } = ids();
    const { cache } = fakeCache();
    const { db, calls } = dbReturning(USER_ROW);
    const service = new PermissionsService(cache, db);
    await cache.write(otherTenant, userId, { revision: 7, epoch: '1:1', effective: PLANTED });
    const result = await service.effectivePermissions(tenantId, userId, {
      revision: 7,
      epoch: '1:1',
    });
    expect(calls()).toBe(1);
    expect(result).not.toEqual(PLANTED);
    expect(result).toEqual(EMPTY);
  });

  it('answers undefined and writes nothing for an unknown user', async () => {
    const { tenantId, userId } = ids();
    const { cache, set } = fakeCache();
    const { db, calls } = dbReturning({ ...USER_ROW, userStatus: null });
    const service = new PermissionsService(cache, db);
    expect(
      await service.effectivePermissions(tenantId, userId, { revision: 7, epoch: '1:1' }),
    ).toBeUndefined();
    expect(calls()).toBe(1);
    expect(set).not.toHaveBeenCalled();
  });

  it('reads the RBAC version once and parses revision and epoch', async () => {
    const { tenantId } = ids();
    const { db, calls } = dbReturning(VERSION_ROW);
    const service = new PermissionsService(fakeCache().cache, db);
    expect(await service.rbacVersion(tenantId)).toEqual({ revision: 7, epoch: '1:1' });
    expect(calls()).toBe(1);
  });

  it('propagates a DB failure when reading the RBAC version', async () => {
    const { tenantId } = ids();
    const { db } = dbRejecting(new Error('db down'));
    const service = new PermissionsService(fakeCache().cache, db);
    await expect(service.rbacVersion(tenantId)).rejects.toThrow('db down');
  });
});

describe('liveRecipients with one RBAC version per event', () => {
  const plan = async () => [{ visible: async () => true }];
  const logger = { warn: () => undefined } as never;

  it('reads the version once for 21 cached users and keeps every recipient', async () => {
    const tenantId = uuidv7();
    const users = Array.from({ length: 21 }, () => uuidv7());
    const candidates = new Map(users.map((userId) => [userId, new Set([uuidv7()])]));
    const { cache } = fakeCache();
    for (const userId of users) {
      expect(
        await cache.write(tenantId, userId, { revision: 7, epoch: '1:1', effective: PLANTED }),
      ).toBe(true);
    }
    const { db, calls } = dbReturning(VERSION_ROW);
    const service = new PermissionsService(cache, db);
    const result = await liveRecipients(
      { permissions: service, logger },
      tenantId,
      candidates,
      plan,
    );
    expect(calls()).toBe(1);
    expect(result.recipients).toHaveLength(1);
    const got = result.recipients[0]!;
    expect([...got.keys()].sort()).toEqual([...users].sort());
    for (const userId of users) expect(got.get(userId)).toEqual(candidates.get(userId));
  });

  it('rejects and reads no cache entry when reading the version fails', async () => {
    const tenantId = uuidv7();
    const userId = uuidv7();
    const candidates = new Map([[userId, new Set([uuidv7()])]]);
    const fake = fakeCache();
    const { db } = dbRejecting(new Error('db down'));
    const service = new PermissionsService(fake.cache, db);
    await expect(
      liveRecipients({ permissions: service, logger }, tenantId, candidates, plan),
    ).rejects.toThrow('db down');
    expect(fake.get).not.toHaveBeenCalled();
  });

  it('reads nothing when there are no candidates', async () => {
    const tenantId = uuidv7();
    const { db, calls } = dbReturning(VERSION_ROW);
    const service = new PermissionsService(fakeCache().cache, db);
    expect(
      await liveRecipients({ permissions: service, logger }, tenantId, new Map(), plan),
    ).toEqual({ audiences: [], recipients: [], dead: [] });
    expect(calls()).toBe(0);
  });
});
