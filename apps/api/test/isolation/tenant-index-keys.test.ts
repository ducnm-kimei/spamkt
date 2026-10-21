// tenant_index_keys and the index-key operations of TenantKeyRepository (S0-06e1) against the
// Compose Postgres as spa_app only. Fixtures go through withTenant; the bypass probes use the
// short-lived connections of test/support/db.ts. Each test creates its own tenants and reads only
// those.
//
// Leftover rows: spa_app has no DELETE on tenant_index_keys or tenant_encryption_keys, so a tenant
// that got a key stays in the test database; only tenants without keys are removed. They are random
// UUID v7 tenants that RLS hides from every other tenant, so no assertion assumes an empty table.
//
// Permission cases (definition-of-done §5): own-tenant access succeeds and foreign rows stay
// invisible and unwritable (below); 403/404 do not apply because this infrastructure repository has
// no endpoint, permission or Scope.
import { randomBytes } from 'node:crypto';
import { inspect } from 'node:util';
import { eq, or, sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import {
  branches,
  tenantEncryptionKeys,
  tenantIndexKeys,
  tenants,
} from '../../src/db/schema/index.js';
import {
  TenantKeyError,
  TenantKeyRepository,
  type WrappedIndexKeyMaterial,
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
/** RLS WITH CHECK violation and insufficient_privilege share this SQLSTATE. */
const DENIED = '42501';
const KCV = '0123456789abcdef';
const INDEX_KCV = 'abcdef0123456789';
const created: string[] = [];

/** Fresh material, as CryptoService wraps it before calling createIndexKey (outside the lock). */
const material = (): WrappedIndexKeyMaterial => ({
  masterKeyVersion: 1,
  masterKeyKcv: KCV,
  wrappedIndexKey: randomBytes(60),
  indexKeyKcv: INDEX_KCV,
});

async function createTenant(name: string): Promise<string> {
  const id = uuidv7();
  created.push(id);
  await withTenant(id, async (tx) => {
    await tx.insert(tenants).values({ id, tenantId: id, name });
  });
  return id;
}

async function tenantWithIndexKey(name: string): Promise<string> {
  const id = await createTenant(name);
  await withTenant(id, (tx) => repo.createIndexKey(tx, id, material()));
  return id;
}

/** The wrapped index key tenant `id` itself sees, as hex, or undefined. */
const storedKeyOf = (id: string) =>
  withTenant(id, async (tx) => (await repo.findIndexKey(tx, id))?.wrappedIndexKey.toString('hex'));

/** Runs `fn` in a READ ONLY transaction of `id`: any write or lock-taking insert fails (25006). */
const readOnly = <T>(id: string, fn: (tx: Tx) => Promise<T>) =>
  withTenant(id, async (tx) => {
    await tx.execute(sql`SET TRANSACTION READ ONLY`);
    return fn(tx);
  });

const keyLocks = (tx: Tx) =>
  tx.execute<{ n: number }>(
    sql`SELECT count(*)::int AS n FROM pg_locks WHERE pid = pg_backend_pid()
        AND locktype = 'advisory' AND classid = ${ADVISORY_LOCK_NAMESPACE.TENANT_KEY_VERSION}`,
  );

afterEach(async () => {
  const ids = [...created];
  const results = await Promise.allSettled(
    ids.map((id) =>
      withTenant(id, async (tx) => {
        await tx.delete(branches).where(eq(branches.tenantId, id));
        const [dek] = await tx
          .select({ id: tenantEncryptionKeys.id })
          .from(tenantEncryptionKeys)
          .where(eq(tenantEncryptionKeys.tenantId, id))
          .limit(1);
        const [index] = await tx
          .select({ id: tenantIndexKeys.id })
          .from(tenantIndexKeys)
          .where(eq(tenantIndexKeys.tenantId, id));
        if (!dek && !index) await tx.delete(tenants).where(eq(tenants.id, id));
      }),
    ),
  );
  ids.forEach((id, i) => {
    if (results[i]!.status === 'fulfilled') created.splice(created.indexOf(id), 1);
  });
  const errors = results.flatMap((r) => (r.status === 'rejected' ? [r.reason] : []));
  if (errors.length > 0) throw new AggregateError(errors, 'index key fixture cleanup failed');
});

afterAll(closeDatabase);

/** Transaction of `tenantId` that runs `take`, then stays open until `release()`. */
function holdOpen<T>(tenantId: string, take: (tx: Tx) => Promise<T>) {
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  let signal!: (value: T) => void;
  const signalled = new Promise<T>((resolve) => (signal = resolve));
  const done = withTenant(tenantId, async (tx) => {
    signal(await take(tx));
    await held;
  });
  const ended = done.then(() => {
    throw new Error('the holder ended before taking its step');
  });
  ended.catch(() => undefined);
  return { taken: Promise.race([signalled, ended]), release, done };
}

/**
 * Polls pg_locks until some backend waits for the key lock of `tenantId` (the two-int4 advisory
 * lock of lockTenant: classid = namespace, objid = hashtext(id) as unsigned, objsubid = 2), so a
 * key lock awaited by another test file running in parallel cannot end the wait early. Fails
 * after 5 s.
 */
async function waitForUngrantedKeyLock(tenantId: string): Promise<void> {
  const deadline = Date.now() + 5_000;
  await onFreshConnection(async (query) => {
    for (;;) {
      const [row] = await query(
        `SELECT count(*)::int AS n FROM pg_locks
          WHERE locktype = 'advisory' AND classid = $1 AND objsubid = 2
            AND objid::bigint = (hashtext($2)::bigint & 4294967295) AND NOT granted`,
        [ADVISORY_LOCK_NAMESPACE.TENANT_KEY_VERSION, tenantId],
      );
      if ((row!.n as number) > 0) return;
      if (Date.now() > deadline) throw new Error('no transaction waited for the key lock');
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  });
}

describe('index keys: own tenant', () => {
  it('creates the key once; later calls return it and discard their own material', async () => {
    const a = await createTenant('Spa A');
    expect(await withTenant(a, (tx) => repo.findIndexKey(tx, a))).toBeUndefined();
    const own = material();
    const first = await withTenant(a, (tx) => repo.createIndexKey(tx, a, own));
    expect(first.created).toBe(true);
    expect(first.key).toMatchObject({
      tenantId: a,
      masterKeyVersion: 1,
      masterKeyKcv: KCV,
      indexKeyKcv: INDEX_KCV,
    });
    expect(first.key.wrappedIndexKey.equals(own.wrappedIndexKey)).toBe(true);

    const second = await withTenant(a, (tx) =>
      repo.createIndexKey(tx, a.toUpperCase(), material()),
    );
    expect(second).toEqual({ key: first.key, created: false });
    expect(await withTenant(a, (tx) => repo.findIndexKey(tx, a.toUpperCase()))).toEqual(first.key);
  });

  it('createIndexKey is the write path: it takes the key lock, also when a key exists', async () => {
    const a = await tenantWithIndexKey('Spa A');
    const stored = await storedKeyOf(a);
    const seen = await withTenant(a, async (tx) => {
      const { created } = await repo.createIndexKey(tx, a, material());
      return { created, locks: (await keyLocks(tx)).rows[0]!.n };
    });
    expect(seen).toEqual({ created: false, locks: 1 });
    expect(await storedKeyOf(a)).toBe(stored);
  });

  it('findIndexKey never locks or writes: READ ONLY works and a held key lock does not block', async () => {
    const a = await tenantWithIndexKey('Spa A');
    const b = await createTenant('Spa B');
    const seen = await readOnly(a, async (tx) => ({
      key: (await repo.findIndexKey(tx, a))?.tenantId,
      locks: (await keyLocks(tx)).rows[0]!.n,
    }));
    expect(seen).toEqual({ key: a, locks: 0 });
    expect(await readOnly(b, (tx) => repo.findIndexKey(tx, b))).toBeUndefined();
    // createIndexKey, by contrast, is a write path: it fails in READ ONLY (insert, 25006).
    expect(
      await failureOf(() => readOnly(b, (tx) => repo.createIndexKey(tx, b, material()))),
    ).toMatchObject({ code: 'TENANT_KEY_DB_FAILED', sqlState: '25006' });

    const holder = holdOpen(a, (tx) => repo.lockTenant(tx, a));
    try {
      await holder.taken;
      const timeout = new Promise<'blocked'>((resolve) => setTimeout(resolve, 2_000, 'blocked'));
      const read = withTenant(a, (tx) => repo.findIndexKey(tx, a));
      const result = await Promise.race([read, timeout]);
      expect(result).not.toBe('blocked');
      expect(result).toMatchObject({ tenantId: a });
    } finally {
      holder.release();
      await holder.done;
    }
  });

  it('participates in the caller transaction: rollback leaves no key, and is never reused', async () => {
    const a = await createTenant('Spa A');
    const failure = new Error('later step failed');
    let rolledBack = '';
    const run = withTenant(a, async (tx) => {
      const { key } = await repo.createIndexKey(tx, a, material());
      rolledBack = key.wrappedIndexKey.toString('hex');
      throw failure;
    });
    await expect(run).rejects.toBe(failure);
    expect(await storedKeyOf(a)).toBeUndefined();
    await withTenant(a, (tx) => repo.createIndexKey(tx, a, material()));
    const stored = await storedKeyOf(a);
    expect(stored).toBeDefined();
    expect(stored).not.toBe(rolledBack);
  });

  it('inserts nothing and takes no lock for invalid material', async () => {
    const a = await createTenant('Spa A');
    const good = material();
    const invalid: WrappedIndexKeyMaterial[] = [
      { ...good, masterKeyVersion: 0 },
      { ...good, masterKeyVersion: 2_147_483_648 },
      { ...good, masterKeyKcv: 'ABCDEF0123456789' },
      { ...good, wrappedIndexKey: Buffer.alloc(0) },
      { ...good, indexKeyKcv: '' },
      { ...good, wrappedIndexKey: 'not a buffer' as unknown as Buffer },
    ];
    for (const m of invalid) {
      const locks = await withTenant(a, async (tx) => {
        const error = await failureOf(() => repo.createIndexKey(tx, a, m));
        expect(error).toBeInstanceOf(TenantKeyError);
        expect(error).toMatchObject({ code: 'TENANT_KEY_INVALID_MATERIAL' });
        return (await keyLocks(tx)).rows[0]!.n;
      });
      expect(locks).toBe(0);
    }
    expect(await storedKeyOf(a)).toBeUndefined();
  });

  it('never stores a key under a master older than the newest DEK (4a), checked under the lock', async () => {
    const a = await createTenant('Spa A');
    const dek = (masterKeyVersion: number) => async () => ({
      masterKeyVersion,
      masterKeyKcv: KCV,
      wrappedDek: randomBytes(60),
      dekKcv: KCV,
    });
    await withTenant(a, (tx) => repo.appendVersion(tx, a, dek(1)));
    await withTenant(a, (tx) => repo.appendVersion(tx, a, dek(2)));
    expect(await withTenant(a, (tx) => repo.latestVersion(tx, a, true))).toMatchObject({
      keyVersion: 2,
      hasIndexKey: false,
    });
    // Without withIndex there is no EXISTS: the record carries no hasIndexKey at all.
    const plain = await withTenant(a, (tx) => repo.latestVersion(tx, a));
    expect(plain).toMatchObject({ keyVersion: 2 });
    expect(plain).not.toHaveProperty('hasIndexKey');
    const error = await failureOf(() =>
      withTenant(a, (tx) => repo.createIndexKey(tx, a, material())),
    );
    expect(error).toBeInstanceOf(TenantKeyError);
    expect(error).toMatchObject({ code: 'TENANT_KEY_MASTER_OUTDATED' });
    expect(await storedKeyOf(a)).toBeUndefined();
    const newer = { ...material(), masterKeyVersion: 2 };
    const { created: stored } = await withTenant(a, (tx) => repo.createIndexKey(tx, a, newer));
    expect(stored).toBe(true);
    expect(await withTenant(a, (tx) => repo.latestVersion(tx, a, true))).toMatchObject({
      hasIndexKey: true,
    });
    // An existing key still wins over any material, whatever its master version.
    const kept = await withTenant(a, (tx) => repo.createIndexKey(tx, a, material()));
    expect(kept).toMatchObject({ created: false, key: { masterKeyVersion: 2 } });
  });

  it('enforces one key per tenant and valid columns (constraints)', async () => {
    const a = await tenantWithIndexKey('Spa A');
    const b = await createTenant('Spa B');
    const insert = (id: string, values: Partial<typeof tenantIndexKeys.$inferInsert> = {}) =>
      withTenant(id, (tx) =>
        tx.insert(tenantIndexKeys).values({
          tenantId: id,
          masterKeyVersion: 1,
          masterKeyKcv: KCV,
          wrappedIndexKeyEnc: randomBytes(8),
          indexKeyKcv: INDEX_KCV,
          ...values,
        }),
      );
    expect(await sqlState(insert(a))).toBe('23505'); // a second key for the same tenant
    expect(await sqlState(insert(b, { masterKeyVersion: 0 }))).toBe('23514');
    expect(await sqlState(insert(b, { masterKeyKcv: 'abc' }))).toBe('23514');
    expect(await sqlState(insert(b, { indexKeyKcv: 'ABCDEF0123456789' }))).toBe('23514');
    expect(await sqlState(insert(b, { wrappedIndexKeyEnc: Buffer.alloc(0) }))).toBe('23514');
    expect(await storedKeyOf(b)).toBeUndefined();
    const missing = uuidv7();
    expect(await sqlState(insert(missing))).toBe('23503');
    const viaRepo = await failureOf(() =>
      withTenant(missing, (tx) => repo.createIndexKey(tx, missing, material())),
    );
    expect(viaRepo).toMatchObject({ code: 'TENANT_KEY_TENANT_MISSING' });
  });
});

describe('index keys: concurrency', () => {
  it('concurrent first use creates exactly one key; every caller gets it', async () => {
    const a = await createTenant('Spa A');
    const results = await Promise.all(
      Array.from({ length: 8 }, () =>
        withTenant(a, async (tx) => {
          const result = await repo.createIndexKey(tx, a, material());
          await tx.execute(sql`SELECT pg_sleep(0.01)`); // hold the lock while others queue
          return result;
        }),
      ),
    );
    expect(results.filter((r) => r.created)).toHaveLength(1);
    expect(new Set(results.map((r) => r.key.id)).size).toBe(1);
    expect(await storedKeyOf(a)).toBe(results[0]!.key.wrappedIndexKey.toString('hex'));
  });

  it('rereads after waiting for the lock: the key committed meanwhile wins', async () => {
    const a = await createTenant('Spa A');
    const holder = holdOpen(a, (tx) => repo.createIndexKey(tx, a, material()));
    const late = material();
    let second: Promise<{ created: boolean; key: { id: string } }> | undefined;
    let first: { key: { id: string } } | undefined;
    try {
      first = await holder.taken;
      second = withTenant(a, (tx) => repo.createIndexKey(tx, a, late));
      await waitForUngrantedKeyLock(a); // second waits on the lock the creator still holds
    } finally {
      holder.release();
      await holder.done;
    }
    const result = await second!;
    expect(result.created).toBe(false);
    expect(result.key.id).toBe(first!.key.id);
    expect(await storedKeyOf(a)).not.toBe(late.wrappedIndexKey.toString('hex'));
  });
});

describe('index keys: tenant A cannot touch tenant B', () => {
  it('rejects a tenant id that differs from the transaction tenant, before any query', async () => {
    const a = await tenantWithIndexKey('Spa A');
    const b = await createTenant('Spa B');
    const calls: Array<(tx: Tx) => Promise<unknown>> = [
      (tx) => repo.findIndexKey(tx, b),
      (tx) => repo.createIndexKey(tx, b, material()),
      // The tenant is checked before the material: wrong tenant + invalid material is a mismatch.
      (tx) => repo.createIndexKey(tx, b, { ...material(), masterKeyVersion: 0 }),
      (tx) => repo.findIndexKey(tx, 'not-a-uuid'),
    ];
    for (const call of calls) {
      const error = await failureOf(() => withTenant(a, call));
      expect(error).toBeInstanceOf(TenantKeyError);
      expect(error).toMatchObject({ code: 'TENANT_KEY_CONTEXT_MISMATCH' });
      expect((error as Error).message).not.toMatch(/[0-9a-f]{8}-/i);
    }
    expect(await storedKeyOf(b)).toBeUndefined();
  });

  it('does not see B key through raw SQL, even by id or tenant_id', async () => {
    const a = await tenantWithIndexKey('Spa A');
    const b = await tenantWithIndexKey('Spa B');
    const bKey = await withTenant(b, (tx) => repo.findIndexKey(tx, b));
    const seen = await withTenant(a, async (tx) => ({
      all: await tx.select().from(tenantIndexKeys),
      byId: await tx.select().from(tenantIndexKeys).where(eq(tenantIndexKeys.id, bKey!.id)),
      byTenant: await tx.select().from(tenantIndexKeys).where(eq(tenantIndexKeys.tenantId, b)),
    }));
    expect(seen.all.map((k) => k.tenantId)).toEqual([a]);
    expect(seen.byId).toEqual([]);
    expect(seen.byTenant).toEqual([]);
  });

  it('cannot insert a key carrying B tenant_id (WITH CHECK), nor update or delete B key', async () => {
    const a = await createTenant('Spa A');
    const b = await tenantWithIndexKey('Spa B');
    const before = await storedKeyOf(b);
    // Thunks, run one at a time: an eagerly created rejected promise would be unhandled meanwhile.
    const attempts = [
      () =>
        withTenant(a, (tx) =>
          tx.insert(tenantIndexKeys).values({
            tenantId: b,
            masterKeyVersion: 1,
            masterKeyKcv: KCV,
            wrappedIndexKeyEnc: randomBytes(8),
            indexKeyKcv: INDEX_KCV,
          }),
        ),
      () =>
        withTenant(a, (tx) => tx.delete(tenantIndexKeys).where(eq(tenantIndexKeys.tenantId, b))),
    ];
    for (const attempt of attempts) expect(await sqlState(attempt())).toBe(DENIED);
    // spa_app may UPDATE the rewrap columns (owner decision 1(a) on #79), but RLS hides B's row:
    // the rewrap matches nothing, by tenant_id or by id. The rewrap is consistent (all three wrap
    // columns, higher version), so it is RLS and not the update trigger that stops it.
    const bId = (await withTenant(b, (tx) => repo.findIndexKey(tx, b)))!.id;
    const rewrapped = await withTenant(a, (tx) =>
      tx
        .update(tenantIndexKeys)
        .set({
          wrappedIndexKeyEnc: Buffer.from('hacked'),
          masterKeyVersion: 9,
          masterKeyKcv: 'fedcba9876543210',
        })
        .where(or(eq(tenantIndexKeys.tenantId, b), eq(tenantIndexKeys.id, bId)))
        .returning({ id: tenantIndexKeys.id }),
    );
    expect(rewrapped).toEqual([]);
    expect(await storedKeyOf(b)).toBe(before);
    expect(await storedKeyOf(a)).toBeUndefined();
  });
});

describe('index keys: fail closed', () => {
  it('fails without tenant context (fresh spa_app connection, populated table)', async () => {
    await tenantWithIndexKey('Spa A');
    // 42704: unrecognized configuration parameter "app.tenant_id".
    const q = (text: string) => onFreshConnection((query) => query(text));
    expect(await sqlState(q('SELECT count(*) FROM tenant_index_keys'))).toBe('42704');
  });

  it('rejects a failed query with a TenantKeyError free of SQL, ids and key material', async () => {
    const a = await createTenant('Spa A');
    const wrapped = randomBytes(60);
    const kcv = 'fedcba9876543210';
    // An uncommitted raw insert (no tenant lock) makes createIndexKey's insert wait on the unique
    // index until its statement_timeout cancels it (57014).
    const holder = holdOpen(a, (tx) =>
      tx.insert(tenantIndexKeys).values({
        tenantId: a,
        masterKeyVersion: 1,
        masterKeyKcv: KCV,
        wrappedIndexKeyEnc: randomBytes(8),
        indexKeyKcv: INDEX_KCV,
      }),
    );
    let error: unknown;
    try {
      await holder.taken;
      error = await failureOf(() =>
        withTenant(a, async (tx) => {
          await tx.execute(sql`SET LOCAL statement_timeout = '300ms'`);
          return repo.createIndexKey(tx, a, {
            masterKeyVersion: 1,
            masterKeyKcv: kcv,
            wrappedIndexKey: wrapped,
            indexKeyKcv: INDEX_KCV,
          });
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
      for (const secret of [a, kcv, wrapped.toString('hex'), 'tenant_index_keys', 'insert']) {
        expect(text.toLowerCase()).not.toContain(secret.toLowerCase());
      }
    }
  });

  it('keeps the DbAccessError of a settled tx (TX_SETTLED), unwrapped', async () => {
    const a = await createTenant('Spa A');
    let leaked: Tx | undefined;
    await withTenant(a, async (tx) => {
      leaked = tx;
    });
    for (const run of [
      () => repo.findIndexKey(leaked!, a),
      () => repo.createIndexKey(leaked!, a, material()),
    ]) {
      const error = await failureOf(run);
      expect(error).toBeInstanceOf(DbAccessError);
      expect(error).toMatchObject({ code: 'TX_SETTLED' });
    }
  });
});
