// tenant_encryption_keys and TenantKeyRepository (S0-06b) against the Compose Postgres as spa_app
// only. Fixtures go through withTenant; the bypass probes use the short-lived connections of
// test/support/db.ts. Each test creates its own tenants and reads only those.
//
// Leftover rows: spa_app has no DELETE on tenant_encryption_keys (owner decision 20/10 on #39) and
// tests have no migrator credentials (compose.yaml), so a tenant that got a key stays in the test
// database with its keys; only tenants without keys are removed. They are random UUID v7 tenants
// that RLS hides from every other tenant, so no assertion may depend on an empty table.
//
// Permission cases (definition-of-done §5): own-tenant access succeeds and foreign rows stay
// invisible (below); 403/404 do not apply because this infrastructure repository has no endpoint,
// permission or Scope.
//
// Interim (owner decision on #23/#24): spa_app may still INSERT/DELETE tenants, so fixtures create
// tenants as spa_app inside withTenant(newId). S0-09 moves tenant creation to the platform role.
import { randomBytes } from 'node:crypto';
import { inspect } from 'node:util';
import { eq, sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { branches, tenantEncryptionKeys, tenants } from '../../src/db/schema/index.js';
import {
  TenantKeyError,
  TenantKeyRepository,
  toTenantKeyError,
  type WrappedKeyMaterial,
} from '../../src/platform/crypto/tenant-key.repository.js';
import {
  ADVISORY_LOCK_NAMESPACE,
  closeDatabase,
  DbAccessError,
  withTenant,
  type Tx,
} from '../../src/platform/db/index.js';
import { failureOf, onFreshConnection, sqlState } from '../support/db.js';

const repo = new TenantKeyRepository();
const RLS_VIOLATION = '42501';
/** insufficient_privilege: a missing grant reports the same SQLSTATE as an RLS violation. */
const NO_PRIVILEGE = '42501';
const KCV = '0123456789abcdef';
const DEK_KCV = 'abcdef0123456789';
const created: string[] = [];

const material = (): Promise<WrappedKeyMaterial> =>
  Promise.resolve({
    masterKeyVersion: 1,
    masterKeyKcv: KCV,
    wrappedDek: randomBytes(64),
    dekKcv: DEK_KCV,
  });

async function createTenant(name: string): Promise<string> {
  const id = uuidv7();
  created.push(id);
  await withTenant(id, async (tx) => {
    await tx.insert(tenants).values({ id, tenantId: id, name });
  });
  return id;
}

/** Tenant with `count` key versions. */
async function tenantWithKeys(name: string, count = 1): Promise<string> {
  const id = await createTenant(name);
  for (let i = 0; i < count; i += 1) {
    await withTenant(id, (tx) => repo.appendVersion(tx, id, material));
  }
  return id;
}

/** What tenant `id` itself sees in tenant_encryption_keys (version:wrapped hex). */
const keysOf = (id: string) =>
  withTenant(id, async (tx) =>
    (await repo.listVersions(tx, id)).map((k) => `${k.keyVersion}:${k.wrappedDek.toString('hex')}`),
  );

afterEach(async () => {
  const ids = [...created];
  const results = await Promise.allSettled(
    ids.map((id) =>
      withTenant(id, async (tx) => {
        await tx.delete(branches).where(eq(branches.tenantId, id));
        const [key] = await tx
          .select({ id: tenantEncryptionKeys.id })
          .from(tenantEncryptionKeys)
          .where(eq(tenantEncryptionKeys.tenantId, id))
          .limit(1);
        if (!key) await tx.delete(tenants).where(eq(tenants.id, id));
      }),
    ),
  );
  ids.forEach((id, i) => {
    if (results[i]!.status === 'fulfilled') created.splice(created.indexOf(id), 1);
  });
  const errors = results.flatMap((r) => (r.status === 'rejected' ? [r.reason] : []));
  if (errors.length > 0) throw new AggregateError(errors, 'tenant key fixture cleanup failed');
});

afterAll(closeDatabase);

/**
 * Opens a transaction of `tenantId` that runs `take` (which takes the lock) and then stays open
 * until `release()`. `taken` resolves with what `take` returned, or rejects if `take` fails or the
 * transaction ends first, so a failure never leaves the test waiting.
 */
function holdTenantLock<T>(tenantId: string, take: (tx: Tx) => Promise<T>) {
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  let signal!: (value: T) => void;
  const signalled = new Promise<T>((resolve) => (signal = resolve));
  const done = withTenant(tenantId, async (tx) => {
    signal(await take(tx));
    await held;
  });
  const ended = done.then(() => {
    throw new Error('the lock holder ended before taking the lock');
  });
  ended.catch(() => undefined); // observed through `taken`; never an unhandled rejection
  return { taken: Promise.race([signalled, ended]), release, done };
}

/** Polls pg_locks until some backend waits for a tenant key-version lock; fails after 5 s. */
async function waitForUngrantedKeyLock(): Promise<void> {
  const deadline = Date.now() + 5_000;
  await onFreshConnection(async (query) => {
    for (;;) {
      const [row] = await query(
        `SELECT count(*)::int AS n FROM pg_locks
          WHERE locktype = 'advisory' AND classid = $1 AND NOT granted`,
        [ADVISORY_LOCK_NAMESPACE.TENANT_KEY_VERSION],
      );
      if ((row!.n as number) > 0) return;
      if (Date.now() > deadline) throw new Error('no transaction waited for the key-version lock');
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  });
}

describe('TenantKeyRepository: own tenant', () => {
  it('appends versions 1, 2, 3 and reads them in order', async () => {
    const a = await createTenant('Spa A');
    const wrapped: string[] = [];
    const seenVersions: number[] = [];
    for (let i = 0; i < 3; i += 1) {
      const row = await withTenant(a, (tx) =>
        repo.appendVersion(tx, a, async (keyVersion) => {
          seenVersions.push(keyVersion);
          const m = await material();
          wrapped.push(m.wrappedDek.toString('hex'));
          return m;
        }),
      );
      expect(row).toMatchObject({ tenantId: a, keyVersion: i + 1, masterKeyVersion: 1 });
      expect(row.masterKeyKcv).toBe(KCV);
      expect(row.dekKcv).toBe(DEK_KCV);
    }
    expect(seenVersions).toEqual([1, 2, 3]);
    expect(await keysOf(a)).toEqual(wrapped.map((w, i) => `${i + 1}:${w}`));
    const [latest, second, missing, zero] = await withTenant(a, async (tx) => [
      await repo.latestVersion(tx, a),
      await repo.findVersion(tx, a, 2),
      await repo.findVersion(tx, a, 4),
      await repo.findVersion(tx, a, 0),
    ]);
    expect(latest?.keyVersion).toBe(3);
    expect(second?.wrappedDek.toString('hex')).toBe(wrapped[1]);
    expect(second?.wrappedDek).toBeInstanceOf(Buffer);
    expect(second?.dekKcv).toBe(DEK_KCV);
    expect(latest?.dekKcv).toBe(DEK_KCV);
    expect([missing, zero]).toEqual([undefined, undefined]);
  });

  it('returns nothing for a tenant without keys', async () => {
    const a = await createTenant('Spa A');
    const seen = await withTenant(a, async (tx) => ({
      list: await repo.listVersions(tx, a),
      latest: await repo.latestVersion(tx, a),
    }));
    expect(seen).toEqual({ list: [], latest: undefined });
  });

  it('accepts the tenant id in upper case (same UUID)', async () => {
    const a = await tenantWithKeys('Spa A');
    const rows = await withTenant(a, (tx) => repo.listVersions(tx, a.toUpperCase()));
    expect(rows.map((r) => r.keyVersion)).toEqual([1]);
  });

  it('participates in the caller transaction: rollback leaves no key', async () => {
    const a = await tenantWithKeys('Spa A');
    const before = await keysOf(a);
    const failure = new Error('later step failed');
    const run = withTenant(a, async (tx) => {
      const row = await repo.appendVersion(tx, a, material);
      expect(row.keyVersion).toBe(2);
      throw failure;
    });
    await expect(run).rejects.toBe(failure);
    expect(await keysOf(a)).toEqual(before);
    // The rolled-back version number is reused: nothing was committed.
    const next = await withTenant(a, (tx) => repo.appendVersion(tx, a, material));
    expect(next.keyVersion).toBe(2);
  });

  it('inserts nothing when build rejects or returns invalid material', async () => {
    const a = await createTenant('Spa A');
    const failure = new Error('wrap failed');
    const rejecting = withTenant(a, (tx) =>
      repo.appendVersion(tx, a, () => Promise.reject(failure)),
    );
    await expect(rejecting).rejects.toBe(failure);
    const invalid: WrappedKeyMaterial[] = [
      { masterKeyVersion: 0, masterKeyKcv: KCV, wrappedDek: randomBytes(8), dekKcv: DEK_KCV },
      {
        masterKeyVersion: 1,
        masterKeyKcv: 'ABCDEF0123456789',
        wrappedDek: randomBytes(8),
        dekKcv: DEK_KCV,
      },
      { masterKeyVersion: 1, masterKeyKcv: KCV, wrappedDek: Buffer.alloc(0), dekKcv: DEK_KCV },
      {
        masterKeyVersion: 1,
        masterKeyKcv: KCV,
        wrappedDek: randomBytes(8),
        dekKcv: 'ABCDEF0123456789',
      },
      { masterKeyVersion: 1, masterKeyKcv: KCV, wrappedDek: randomBytes(8), dekKcv: '' },
    ];
    for (const m of invalid) {
      const error = await failureOf(() =>
        withTenant(a, (tx) => repo.appendVersion(tx, a, () => Promise.resolve(m))),
      );
      expect(error).toBeInstanceOf(TenantKeyError);
      expect(error).toMatchObject({ code: 'TENANT_KEY_INVALID_MATERIAL' });
    }
    expect(await keysOf(a)).toEqual([]);
  });

  it('returns undefined for a version beyond int4 and keeps the transaction usable', async () => {
    const a = await tenantWithKeys('Spa A');
    const found = await withTenant(a, async (tx) => ({
      tooBig: await repo.findVersion(tx, a, 2_147_483_648),
      unsafe: await repo.findVersion(tx, a, Number.MAX_SAFE_INTEGER + 2),
      fraction: await repo.findVersion(tx, a, 1.5),
      after: (await repo.findVersion(tx, a, 1))?.keyVersion, // tx not aborted (no 22003)
    }));
    expect(found).toEqual({ tooBig: undefined, unsafe: undefined, fraction: undefined, after: 1 });
  });

  it('rejects a key version that is not positive, or duplicated, or a bad dek_kcv (constraints)', async () => {
    const a = await tenantWithKeys('Spa A');
    const insert = (keyVersion: number, dekKcv = DEK_KCV) =>
      withTenant(a, (tx) =>
        tx.insert(tenantEncryptionKeys).values({
          tenantId: a,
          keyVersion,
          masterKeyVersion: 1,
          masterKeyKcv: KCV,
          wrappedDekEnc: randomBytes(8),
          dekKcv,
        }),
      );
    expect(await sqlState(insert(0))).toBe('23514');
    expect(await sqlState(insert(-1))).toBe('23514');
    expect(await sqlState(insert(1))).toBe('23505');
    expect(await sqlState(insert(2, 'ABCDEF0123456789'))).toBe('23514');
    expect(await sqlState(insert(2, 'abc'))).toBe('23514');
  });

  it('rejects a key of a tenant that does not exist (composite FK)', async () => {
    const missing = uuidv7();
    const insert = withTenant(missing, (tx) =>
      tx.insert(tenantEncryptionKeys).values({
        tenantId: missing,
        keyVersion: 1,
        masterKeyVersion: 1,
        masterKeyKcv: KCV,
        wrappedDekEnc: randomBytes(8),
        dekKcv: DEK_KCV,
      }),
    );
    expect(await sqlState(insert)).toBe('23503');
    const lock = await failureOf(() =>
      withTenant(missing, (tx) => repo.appendVersion(tx, missing, material)),
    );
    expect(lock).toMatchObject({ code: 'TENANT_KEY_TENANT_MISSING' });
  });
});

describe('TenantKeyRepository: concurrency', () => {
  it('serializes concurrent first use and rotation into unique, gap-free versions', async () => {
    const a = await createTenant('Spa A');
    const b = await createTenant('Spa B');
    const append = (id: string) =>
      withTenant(id, (tx) =>
        repo.appendVersion(tx, id, async (keyVersion) => {
          await tx.execute(sql`SELECT pg_sleep(0.01)`); // hold the lock while others queue
          return { ...(await material()), masterKeyVersion: keyVersion };
        }),
      );
    // 8 per tenant, interleaved; more than the 10-connection pool, so some also queue for a client.
    const rows = await Promise.all(Array.from({ length: 16 }, (_, i) => append(i % 2 ? b : a)));
    for (const id of [a, b]) {
      const versions = rows.filter((r) => r.tenantId === id).map((r) => r.keyVersion);
      expect(versions.sort((x, y) => x - y)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
      const stored = await withTenant(id, (tx) => repo.listVersions(tx, id));
      expect(stored.map((r) => r.keyVersion)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
      // build saw the version it was inserted under.
      expect(stored.every((r) => r.masterKeyVersion === r.keyVersion)).toBe(true);
    }
  });

  it('uses an advisory lock: FK inserts of the tenant do not wait for it', async () => {
    const a = await tenantWithKeys('Spa A');
    const holder = holdTenantLock(a, async (tx) => {
      const id = await repo.lockTenant(tx, a.toUpperCase());
      const { rows } = await tx.execute<{ n: number }>(
        sql`SELECT count(*)::int AS n FROM pg_locks WHERE pid = pg_backend_pid()
            AND locktype = 'advisory' AND classid = ${ADVISORY_LOCK_NAMESPACE.TENANT_KEY_VERSION}`,
      );
      return { id, locks: rows[0]!.n };
    });
    try {
      // The canonical id is returned; this transaction holds exactly one key-version lock.
      expect(await holder.taken).toEqual({ id: a, locks: 1 });
      // The branches FK check takes FOR KEY SHARE on the tenant row; a row lock would block it.
      const insert = withTenant(a, (tx) =>
        tx.insert(branches).values({ tenantId: a, name: 'CN 1' }).returning({ id: branches.id }),
      );
      const timeout = new Promise<'blocked'>((resolve) => setTimeout(resolve, 2_000, 'blocked'));
      const result = await Promise.race([insert, timeout]);
      expect(result).not.toBe('blocked');
      expect(result).toHaveLength(1);
    } finally {
      holder.release();
      await holder.done;
    }
  });

  it('maps a tenant deleted while appendVersion waits for the lock to TENANT_KEY_TENANT_MISSING', async () => {
    const a = await createTenant('Spa A'); // no keys and no branches, so it can be deleted
    const holder = holdTenantLock(a, (tx) => repo.lockTenant(tx, a));
    let second: Promise<unknown> | undefined;
    try {
      await holder.taken;
      // Its lock statement (and existence check) started while the tenant still existed.
      second = failureOf(() => withTenant(a, (tx) => repo.appendVersion(tx, a, material)));
      await waitForUngrantedKeyLock();
      await withTenant(a, (tx) => tx.delete(tenants).where(eq(tenants.id, a)));
    } finally {
      holder.release();
      await holder.done;
    }
    const error = await second;
    expect(error).toBeInstanceOf(TenantKeyError);
    expect(error).toMatchObject({ code: 'TENANT_KEY_TENANT_MISSING' });
    expect((error as Error).message).not.toContain(a);
  });

  it('holds the tenant lock until the caller transaction ends', async () => {
    const a = await tenantWithKeys('Spa A');
    const order: string[] = [];
    const holder = holdTenantLock(a, (tx) => repo.lockTenant(tx, a));
    let second: Promise<void> | undefined;
    try {
      await holder.taken;
      second = withTenant(a, async (tx) => {
        const row = await repo.appendVersion(tx, a, material);
        order.push(`second appends v${row.keyVersion}`);
      });
      await waitForUngrantedKeyLock(); // second is queued on the advisory lock
      expect(order).toEqual([]);
      order.push('first commits');
    } finally {
      holder.release();
      await Promise.all([holder.done, second]);
    }
    expect(order).toEqual(['first commits', 'second appends v2']);
  });
});

describe('TenantKeyRepository: tenant A cannot touch tenant B', () => {
  it('rejects a tenant id that differs from the transaction tenant, before any query', async () => {
    const a = await tenantWithKeys('Spa A');
    const b = await tenantWithKeys('Spa B');
    const before = await keysOf(b);
    const calls: Array<(tx: Tx) => Promise<unknown>> = [
      (tx) => repo.listVersions(tx, b),
      (tx) => repo.findVersion(tx, b, 1),
      (tx) => repo.latestVersion(tx, b),
      (tx) => repo.lockTenant(tx, b),
      (tx) => repo.appendVersion(tx, b, material),
      (tx) => repo.listVersions(tx, 'not-a-uuid'),
    ];
    for (const call of calls) {
      const error = await failureOf(() => withTenant(a, call));
      expect(error).toBeInstanceOf(TenantKeyError);
      expect(error).toMatchObject({ code: 'TENANT_KEY_CONTEXT_MISMATCH' });
      expect((error as Error).message).not.toMatch(/[0-9a-f]{8}-/i);
    }
    expect(await keysOf(b)).toEqual(before);
  });

  it('does not see B keys, even by id or tenant_id', async () => {
    const a = await tenantWithKeys('Spa A');
    const b = await tenantWithKeys('Spa B');
    const [bKey] = await withTenant(b, (tx) => repo.listVersions(tx, b));
    const seen = await withTenant(a, async (tx) => ({
      all: await tx.select().from(tenantEncryptionKeys),
      byId: await tx
        .select()
        .from(tenantEncryptionKeys)
        .where(eq(tenantEncryptionKeys.id, bKey!.id)),
      byTenant: await tx
        .select()
        .from(tenantEncryptionKeys)
        .where(eq(tenantEncryptionKeys.tenantId, b)),
    }));
    expect(seen.all.map((k) => k.tenantId)).toEqual([a]);
    expect(seen.byId).toEqual([]);
    expect(seen.byTenant).toEqual([]);
  });

  it('rewraps zero B keys and cannot delete any key; B keys unchanged', async () => {
    const a = await tenantWithKeys('Spa A');
    const b = await tenantWithKeys('Spa B', 2);
    const before = await keysOf(b);
    const touched = await withTenant(a, (tx) =>
      tx
        .update(tenantEncryptionKeys)
        .set({ wrappedDekEnc: Buffer.from('hacked') })
        .where(eq(tenantEncryptionKeys.tenantId, b))
        .returning(),
    );
    expect(touched).toEqual([]);
    // No DELETE privilege at all (42501 before RLS), for B's keys as for A's own.
    const remove = withTenant(a, (tx) =>
      tx.delete(tenantEncryptionKeys).where(eq(tenantEncryptionKeys.tenantId, b)),
    );
    expect(await sqlState(remove)).toBe(NO_PRIVILEGE);
    expect(await keysOf(b)).toEqual(before);
  });

  it('cannot insert a key carrying B tenant_id (WITH CHECK)', async () => {
    const a = await createTenant('Spa A');
    const b = await createTenant('Spa B');
    const insert = withTenant(a, (tx) =>
      tx.insert(tenantEncryptionKeys).values({
        tenantId: b,
        keyVersion: 1,
        masterKeyVersion: 1,
        masterKeyKcv: KCV,
        wrappedDekEnc: randomBytes(8),
        dekKcv: DEK_KCV,
      }),
    );
    expect(await sqlState(insert)).toBe(RLS_VIOLATION);
    expect(await keysOf(b)).toEqual([]);
  });

  // 42501 from the column grant (no UPDATE of tenant_id), which also holds without it (WITH CHECK).
  it('cannot move its own key to B (UPDATE tenant_id)', async () => {
    const a = await tenantWithKeys('Spa A');
    const b = await createTenant('Spa B');
    const beforeA = await keysOf(a);
    const move = withTenant(a, (tx) =>
      tx
        .update(tenantEncryptionKeys)
        .set({ tenantId: b })
        .where(eq(tenantEncryptionKeys.tenantId, a)),
    );
    expect(await sqlState(move)).toBe(RLS_VIOLATION);
    expect(await keysOf(a)).toEqual(beforeA);
    expect(await keysOf(b)).toEqual([]);
  });
});

describe('toTenantKeyError', () => {
  it.each([
    { name: 'pg error 23503', error: Object.assign(new Error('fk'), { code: '23503' }) },
    {
      name: 'driver error with cause 23503',
      error: new Error('query', { cause: { code: '23503' } }),
    },
  ])('maps $name to TENANT_KEY_TENANT_MISSING', ({ error }) => {
    expect(toTenantKeyError(error)).toMatchObject({
      code: 'TENANT_KEY_TENANT_MISSING',
      sqlState: '23503',
    });
  });

  it.each([
    {
      name: 'unique violation',
      error: Object.assign(new Error('dup'), { code: '23505' }),
      state: '23505',
    },
    {
      name: 'wrapped check violation',
      error: new Error('q', { cause: { code: '23514' } }),
      state: '23514',
    },
    { name: 'plain error', error: new Error('Query read timeout'), state: undefined },
    { name: 'undefined', error: undefined, state: undefined },
    {
      name: 'socket errno',
      error: Object.assign(new Error('pipe'), { code: 'EPIPE' }),
      state: undefined,
    },
  ])('maps $name to TENANT_KEY_DB_FAILED without the original', ({ error, state }) => {
    const mapped = toTenantKeyError(error);
    expect(mapped).toBeInstanceOf(TenantKeyError);
    expect(mapped).toMatchObject({ code: 'TENANT_KEY_DB_FAILED', sqlState: state });
    expect(mapped.cause).toBeUndefined();
  });

  it.each([
    { name: 'DbAccessError', error: new DbAccessError('TX_ABORTED') },
    { name: 'TenantKeyError', error: new TenantKeyError('TENANT_KEY_CONTEXT_MISMATCH') },
  ])('keeps $name unchanged', ({ error }) => {
    expect(toTenantKeyError(error)).toBe(error);
  });

  it('unwraps a DbAccessError that the driver wrapped as cause', () => {
    const access = new DbAccessError('TX_SETTLED');
    expect(toTenantKeyError(new Error('Failed query', { cause: access }))).toBe(access);
  });
});

describe('TenantKeyRepository: fail closed', () => {
  it('fails without tenant context (fresh spa_app connection, populated table)', async () => {
    await tenantWithKeys('Spa A');
    // 42704: unrecognized configuration parameter "app.tenant_id".
    const q = (text: string) => onFreshConnection((query) => query(text));
    expect(await sqlState(q('SELECT count(*) FROM tenant_encryption_keys'))).toBe('42704');
    // A write spa_app holds a grant for (UPDATE of updated_at), so the probe is not a privilege error.
    expect(await sqlState(q('UPDATE tenant_encryption_keys SET updated_at = now()'))).toBe('42704');
  });

  it('rejects a failed query with a TenantKeyError free of SQL, ids and key material', async () => {
    const a = await tenantWithKeys('Spa A');
    const kcv = 'fedcba9876543210';
    const wrappedDek = randomBytes(64);
    // Holds key_version 2 uncommitted (no tenant lock), so appendVersion's insert of v2 waits on
    // the unique index until its statement_timeout cancels it (57014).
    const holder = holdTenantLock(a, (tx) =>
      tx.insert(tenantEncryptionKeys).values({
        tenantId: a,
        keyVersion: 2,
        masterKeyVersion: 1,
        masterKeyKcv: KCV,
        wrappedDekEnc: randomBytes(8),
        dekKcv: DEK_KCV,
      }),
    );
    let error: unknown;
    try {
      await holder.taken;
      error = await failureOf(() =>
        withTenant(a, async (tx) => {
          await tx.execute(sql`SET LOCAL statement_timeout = '300ms'`);
          return repo.appendVersion(tx, a, () =>
            Promise.resolve({
              masterKeyVersion: 1,
              masterKeyKcv: kcv,
              wrappedDek,
              dekKcv: DEK_KCV,
            }),
          );
        }),
      );
    } finally {
      holder.release();
      await holder.done;
    }
    expect(error).toBeInstanceOf(TenantKeyError);
    expect(error).toMatchObject({ code: 'TENANT_KEY_DB_FAILED', sqlState: '57014' });
    expect((error as Error).cause).toBeUndefined();
    const texts = [(error as Error).message, String(error), inspect(error), JSON.stringify(error)];
    for (const text of texts) {
      for (const secret of [
        a,
        kcv,
        wrappedDek.toString('hex'),
        'tenant_encryption_keys',
        'insert',
      ]) {
        expect(text.toLowerCase()).not.toContain(secret.toLowerCase());
      }
    }
  });

  it('keeps the DbAccessError of a settled tx (TX_SETTLED), unwrapped', async () => {
    const a = await tenantWithKeys('Spa A');
    let leaked: Tx | undefined;
    await withTenant(a, async (tx) => {
      leaked = tx;
    });
    for (const run of [
      () => repo.listVersions(leaked!, a),
      () => repo.appendVersion(leaked!, a, material),
    ]) {
      const error = await failureOf(run);
      expect(error).toBeInstanceOf(DbAccessError);
      expect(error).toMatchObject({ code: 'TX_SETTLED' });
    }
  });

  it('keeps the TX_ABORTED of withTenant when a caller swallows a key error', async () => {
    const a = await tenantWithKeys('Spa A');
    const run = withTenant(a, async (tx) => {
      await repo
        .appendVersion(tx, a, () =>
          Promise.resolve({
            masterKeyVersion: 1,
            masterKeyKcv: KCV,
            wrappedDek: randomBytes(8),
            dekKcv: DEK_KCV,
          }),
        )
        .then(() =>
          tx.insert(tenantEncryptionKeys).values({
            tenantId: a,
            keyVersion: 2, // duplicate of the version just appended
            masterKeyVersion: 1,
            masterKeyKcv: KCV,
            wrappedDekEnc: randomBytes(8),
            dekKcv: DEK_KCV,
          }),
        )
        .catch(() => null);
    });
    expect(await sqlState(run)).toBe('TX_ABORTED');
    expect((await keysOf(a)).map((k) => k.split(':')[0])).toEqual(['1']);
  });
});
