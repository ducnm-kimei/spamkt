// Independent blind-index root (S0-06e3, owner decisions 1(c), 2(b), 3, 5(a) on #43) against the
// Compose Postgres as spa_app, with real ConfigKeyProvider instances loaded through loadApiConfig
// (the retained keyring from a file, as in production). Covers: tokens independent of every DEK and
// stable across rotation, master-key change and restart; only encrypt/initialize create the root;
// read-only lookups; sanitized unwrap failures; wiping of every temporary key; initialize never
// appending a DEK once one exists, whatever the master-key order of a concurrent writer.
//
// Leftover rows: spa_app has no DELETE on the key tables and tenants are created as spa_platform
// and retained (test/support/tenant-fixture.ts, S1-03d), so they stay in the test database (random
// UUID v7 tenants hidden by RLS); no assertion reads another tenant's rows.
import { createHmac, hkdfSync, randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inspect } from 'node:util';
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadApiConfig } from '../../src/platform/config/config.module.js';
import { CryptoService } from '../../src/platform/crypto/crypto.service.js';
import { CryptoError, open, seal } from '../../src/platform/crypto/envelope.js';
import { indexKeyCheckValue } from '../../src/platform/crypto/index-key.js';
import { ConfigKeyProvider } from '../../src/platform/crypto/key-provider.js';
import { Sensitive } from '../../src/platform/crypto/sensitive.js';
import {
  type TenantIndexKeyRecord,
  TenantKeyRepository,
} from '../../src/platform/crypto/tenant-key.repository.js';
import {
  ADVISORY_LOCK_NAMESPACE,
  closeDatabase,
  type Tx,
  withTenant,
} from '../../src/platform/db/index.js';
import { failureOf, onFreshConnection } from '../support/db.js';
import { createTestTenant } from '../support/tenant-fixture.js';

/** Every 32-byte buffer from randomBytes, every open() result and HKDF output (wipe checks). */
const secrets = vi.hoisted(() => ({ list: [] as Uint8Array[] }));
vi.mock('node:crypto', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:crypto')>();
  const randomBytes = ((size: number, ...rest: []) => {
    const out = real.randomBytes(size, ...rest);
    if (size === 32) secrets.list.push(out);
    return out;
  }) as typeof real.randomBytes;
  const hkdfSync = ((...args: Parameters<typeof real.hkdfSync>) => {
    const out = real.hkdfSync(...args);
    secrets.list.push(new Uint8Array(out));
    return out;
  }) as typeof real.hkdfSync;
  return { ...real, default: { ...real, randomBytes, hkdfSync }, randomBytes, hkdfSync };
});
vi.mock('../../src/platform/crypto/envelope.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../src/platform/crypto/envelope.js')>();
  const open: typeof real.open = (...args) => {
    const out = real.open(...args);
    secrets.list.push(out);
    return out;
  };
  return { ...real, open };
});
vi.mock('@spamkt/shared/crypto', async (importOriginal) => {
  const real = await importOriginal<typeof import('@spamkt/shared/crypto')>();
  const open: typeof real.open = (...args) => {
    const out = real.open(...args);
    secrets.list.push(out);
    return out;
  };
  return { ...real, open };
});
// openStoredDek imports this leaf directly: replacing only the barrel export cannot intercept it.
vi.mock('../../../../packages/shared/src/crypto/envelope.ts', async (importOriginal) => {
  const real =
    await importOriginal<typeof import('../../../../packages/shared/src/crypto/envelope.ts')>();
  const open: typeof real.open = (...args) => {
    const out = real.open(...args);
    secrets.list.push(out); // retain the actual buffer, so a missing caller wipe still fails
    return out;
  };
  return { ...real, open };
});

// Fake 32-byte master keys (test only).
const MASTER_1 = 'test-only-master-key-s0-06e3-v01';
const MASTER_2 = 'test-only-master-key-s0-06e3-v02';
const IMPOSTOR = 'test-only-master-key-s0-06e3-bad';
const PHONE = '+84912345678';
const ROW = `channel_accounts.session_enc:${uuidv7()}`;
const repo = new TenantKeyRepository();
const b64 = (text: string) => Buffer.from(text).toString('base64');

const dir = mkdtempSync(join(tmpdir(), 'spamkt-index-key-it-'));
afterAll(async () => {
  rmSync(dir, { recursive: true, force: true });
  await closeDatabase();
});
beforeEach(() => {
  secrets.list.length = 0;
});
let files = 0;
function keyringFile(ring: Record<string, string>): string {
  const path = join(dir, `keyring-${++files}.json`);
  writeFileSync(path, JSON.stringify(ring), { mode: 0o600 });
  return path;
}

/** A fresh process's provider, loaded from the environment like production. */
function providerWith(master: string, version = 1, keyring?: string): ConfigKeyProvider {
  return new ConfigKeyProvider(
    loadApiConfig({
      NODE_ENV: 'test',
      DB_HOST: 'db',
      DB_NAME: 'spamkt',
      DB_PASSWORD: 'unused-by-crypto',
      CRYPTO_MASTER_KEY: b64(master),
      CRYPTO_MASTER_KEY_VERSION: String(version),
      CRYPTO_MASTER_KEYRING_FILE: keyring,
    }),
  );
}
const serviceWith = (master: string, version = 1, keyring?: string, keys = repo) =>
  new CryptoService(providerWith(master, version, keyring), keys);
const v1 = serviceWith(MASTER_1);

const createTenant = () => createTestTenant('index');
const encrypt = (svc: CryptoService, id: string, text = 'secret') =>
  withTenant(id, (tx) => svc.encrypt(tx, id, ROW, new Sensitive(Buffer.from(text))));
const index = (svc: CryptoService, id: string, value = PHONE) =>
  withTenant(id, (tx) => svc.blindIndex(tx, id, new Sensitive(value)));
const initialize = (svc: CryptoService, id: string) =>
  withTenant(id, (tx) => svc.initialize(tx, id));
const rotate = (svc: CryptoService, id: string) => withTenant(id, (tx) => svc.rotate(tx, id));
const indexKeyOf = (id: string) => withTenant(id, (tx) => repo.findIndexKey(tx, id));
const deks = (id: string) =>
  withTenant(id, async (tx) =>
    (await repo.listVersions(tx, id)).map((k) => [k.keyVersion, k.masterKeyVersion]),
  );
const keyLocks = async (tx: Tx) =>
  (
    await tx.execute<{ n: number }>(
      sql`SELECT count(*)::int AS n FROM pg_locks WHERE pid = pg_backend_pid()
          AND locktype = 'advisory' AND classid = ${ADVISORY_LOCK_NAMESPACE.TENANT_KEY_VERSION}`,
    )
  ).rows[0]!.n;
const allWiped = () => secrets.list.every((b) => b.every((byte) => byte === 0));

async function expectCode(run: () => Promise<unknown>, code: string) {
  const error = await failureOf(run);
  expect(error).toBeInstanceOf(CryptoError);
  expect(error).toMatchObject({ code });
  expect((error as Error).cause).toBeUndefined();
  const text = `${String(error)}${JSON.stringify(error)}${inspect(error, { showHidden: true })}`;
  for (const leak of [PHONE, MASTER_1, MASTER_2, IMPOSTOR, b64(MASTER_1), b64(MASTER_2)]) {
    expect(text).not.toContain(leak);
  }
}

/** Transaction of `tenantId` that runs `take`, then stays open until `release()`. */
function holdOpen<T>(tenantId: string, take: (tx: Tx) => Promise<T>) {
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  let signal!: (value: T) => void;
  const taken = new Promise<T>((resolve) => (signal = resolve));
  const done = withTenant(tenantId, async (tx) => {
    signal(await take(tx));
    await held;
  });
  return { taken, release, done };
}

/** Polls pg_locks until a backend waits for the key lock of `tenantId` (as lockTenant takes it). */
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

describe('independent index root', () => {
  it('is random, wrapped under its own purpose and binding, and not derived from any DEK', async () => {
    const id = await createTenant();
    await encrypt(v1, id);
    const key = (await indexKeyOf(id))!;
    expect(key).toMatchObject({ tenantId: id, masterKeyVersion: 1 });
    const master = Buffer.from(MASTER_1);
    const binding = `tenant_index_keys.wrapped_index_key_enc:${id}`;
    const dekBinding = 'tenant_encryption_keys.wrapped_dek_enc:1';
    const asRoot = { purpose: 'index' as const, tenantId: id, binding };
    const asDek = { purpose: 'dek' as const, tenantId: id, binding: dekBinding };
    const root = open(master, asRoot, key.wrappedIndexKey);
    expect(root).toHaveLength(32);
    expect(indexKeyCheckValue(root)).toBe(key.indexKeyKcv);
    const [dekRow] = await withTenant(id, (tx) => repo.listVersions(tx, id));
    // A wrapped root never opens as a DEK and a wrapped DEK never as a root: the purpose alone
    // separates them (same binding on both sides), and so does the binding alone.
    const authFailed = { code: 'CRYPTO_AUTH_FAILED' };
    for (const [wrapped, ctx] of [
      [key.wrappedIndexKey, asDek],
      [key.wrappedIndexKey, { ...asDek, binding }],
      [key.wrappedIndexKey, { ...asRoot, binding: dekBinding }],
      [dekRow!.wrappedDek, asRoot],
      [dekRow!.wrappedDek, { ...asRoot, binding: dekBinding }],
      [dekRow!.wrappedDek, { ...asDek, binding }],
    ] as const) {
      expect(await failureOf(() => open(master, ctx, wrapped))).toMatchObject(authFailed);
    }
    const dek = open(master, asDek, dekRow!.wrappedDek);
    expect(dek.equals(root)).toBe(false);
    // The token no longer comes from DEK version 1 (the S0-06d derivation).
    const salt = Buffer.from(id, 'utf8');
    const legacyKey = Buffer.from(
      hkdfSync('sha256', dek, salt, 'spamkt-blind-index-v1\0phone', 32),
    );
    const legacy = createHmac('sha256', legacyKey).update(PHONE, 'utf8').digest('hex');
    const token = await index(v1, id);
    expect(token).toMatch(/^[0-9a-f]{64}$/);
    expect(token).not.toBe(legacy);
  });

  it('gives equal tokens within a tenant, different ones across tenants and values', async () => {
    const [a, b] = [await createTenant(), await createTenant()];
    for (const id of [a, b]) expect(await initialize(v1, id)).toBe(1);
    const first = await index(v1, a);
    expect(first).not.toContain(PHONE);
    expect(await index(v1, a)).toBe(first);
    expect(await index(v1, a, '+84912345679')).not.toBe(first);
    expect(await index(v1, b)).not.toBe(first);
    // Tenant A cannot ask for B's token from its own transaction.
    await expectCode(
      () => withTenant(a, (tx) => v1.blindIndex(tx, b, new Sensitive(PHONE))),
      'CRYPTO_TENANT_CONTEXT_MISMATCH',
    );
  });

  it('stays stable across DEK rotation, a master-key change with a retained keyring, and restart', async () => {
    const id = await createTenant();
    await encrypt(v1, id);
    const token = await index(v1, id);
    await rotate(v1, id);
    await rotate(v1, id);
    expect(await index(v1, id)).toBe(token);

    const ring = keyringFile({ '1': b64(MASTER_1) });
    const v2 = serviceWith(MASTER_2, 2, ring);
    await encrypt(v2, id); // appends DEK v4 under master 2; the root keeps master 1
    expect(await deks(id)).toEqual([
      [1, 1],
      [2, 1],
      [3, 1],
      [4, 2],
    ]);
    expect(await index(v2, id)).toBe(token);
    expect(await index(serviceWith(MASTER_2, 2, ring), id)).toBe(token); // a restarted process
    expect((await indexKeyOf(id))!.masterKeyVersion).toBe(1);
  });
});

describe('only encrypt and initialize create the root', () => {
  it('rotate and decrypt never create it; blindIndex returns null until encrypt does', async () => {
    const id = await createTenant();
    expect(await rotate(v1, id)).toBe(1); // DEK-only tenant
    expect(await indexKeyOf(id)).toBeUndefined();
    expect(await index(v1, id)).toBeNull();
    const envelope = await encrypt(v1, id);
    const created = (await indexKeyOf(id))!;
    expect(await deks(id)).toEqual([[1, 1]]);
    await withTenant(id, (tx) => v1.decrypt(tx, id, ROW, envelope));
    await encrypt(v1, id);
    expect(await indexKeyOf(id)).toEqual(created);
    expect(await index(v1, id)).toMatch(/^[0-9a-f]{64}$/);
  });

  it('initialize creates a missing root on a DEK-only tenant without appending a DEK', async () => {
    const id = await createTenant();
    await rotate(v1, id);
    await rotate(v1, id);
    const v2 = serviceWith(MASTER_2, 2, keyringFile({ '1': b64(MASTER_1) }));
    expect(await initialize(v2, id)).toBe(2);
    expect(await deks(id)).toEqual([
      [1, 1],
      [2, 1],
    ]);
    expect((await indexKeyOf(id))!.masterKeyVersion).toBe(2);
    expect(await index(v2, id)).toMatch(/^[0-9a-f]{64}$/);
  });

  it('blindIndex reads only: no lock, no write, also in READ ONLY transactions', async () => {
    const empty = await createTenant();
    const dekOnly = await createTenant();
    await rotate(v1, dekOnly);
    const ready = await createTenant();
    await initialize(v1, ready);
    const expected = await index(v1, ready);
    const spied = new TenantKeyRepository();
    const writes = [
      vi.spyOn(spied, 'createIndexKey'),
      vi.spyOn(spied, 'appendVersion'),
      vi.spyOn(spied, 'lockTenant'),
    ];
    const svc = serviceWith(MASTER_1, 1, undefined, spied);
    for (const [id, token] of [
      [empty, null],
      [dekOnly, null],
      [ready, expected],
    ] as const) {
      const seen = await withTenant(id, async (tx) => {
        await tx.execute(sql`SET TRANSACTION READ ONLY`);
        const result = await svc.blindIndex(tx, id, new Sensitive(PHONE));
        return { result, locks: await keyLocks(tx) };
      });
      expect(seen).toEqual({ result: token, locks: 0 });
    }
    for (const write of writes) expect(write).not.toHaveBeenCalled();
    expect(await indexKeyOf(empty)).toBeUndefined();
    expect(await indexKeyOf(dekOnly)).toBeUndefined();
  });
});

describe('cost of encrypt (one query, one master fetch)', () => {
  /** Runs encrypt on `id`, returning the SQL statements it sent and its KeyProvider call counts. */
  async function traced(id: string, provider = providerWith(MASTER_1), keys = repo) {
    const calls = {
      currentVersion: vi.spyOn(provider, 'currentVersion'),
      fingerprint: vi.spyOn(provider, 'fingerprint'),
      masterKey: vi.spyOn(provider, 'masterKey'),
    };
    const svc = new CryptoService(provider, keys);
    const statements: string[] = [];
    await withTenant(id, async (tx) => {
      // The connection under this transaction's Drizzle session (withTenant's guarded client).
      type Client = { query: (q: string | { text: string }) => unknown };
      const { client } = (tx as unknown as { session: { client: Client } }).session;
      const spy = vi.spyOn(client, 'query');
      try {
        await svc.encrypt(tx, id, ROW, new Sensitive(Buffer.from('x')));
      } finally {
        for (const [q] of spy.mock.calls) {
          statements.push(typeof q === 'string' ? q : q.text);
        }
        spy.mockRestore();
      }
    });
    const counts = Object.fromEntries(
      Object.entries(calls).map(([name, call]) => [name, call.mock.calls.length]),
    );
    return { statements, counts };
  }

  it('steady state: one key query (tenant check + latestVersion), no index-key query', async () => {
    const id = await createTenant();
    await initialize(v1, id);
    const spied = new TenantKeyRepository();
    const others = (['findIndexKey', 'createIndexKey', 'lockTenant', 'appendVersion'] as const).map(
      (name) => vi.spyOn(spied, name),
    );
    const { statements, counts } = await traced(id, providerWith(MASTER_1), spied);
    expect(statements).toHaveLength(2);
    expect(statements[0]).toContain("current_setting('app.tenant_id')");
    expect(statements[1]).toMatch(/from "tenant_encryption_keys"/);
    // tenant_index_keys appears only inside latestVersion's EXISTS, never as its own statement.
    expect(statements.filter((q) => /^\s*select[^(]*from "tenant_index_keys"/i.test(q))).toEqual(
      [],
    );
    for (const other of others) expect(other).not.toHaveBeenCalled();
    expect(counts).toEqual({ currentVersion: 1, fingerprint: 1, masterKey: 1 });
  });

  it('a DEK without a root: the root is created, with one fetch of each provider value', async () => {
    const id = await createTenant();
    await rotate(v1, id); // pre-e3 data: a DEK but no root
    const { counts } = await traced(id);
    expect(counts).toEqual({ currentVersion: 1, fingerprint: 1, masterKey: 1 });
    expect((await indexKeyOf(id))!.masterKeyVersion).toBe(1);
    expect(await deks(id)).toEqual([[1, 1]]);
    expect(await index(v1, id)).toMatch(/^[0-9a-f]{64}$/);
  });

  it('a master upgrade with no root: one fetch serves the new DEK and the new root', async () => {
    const id = await createTenant();
    await rotate(v1, id);
    const ring = keyringFile({ '1': b64(MASTER_1) });
    const { counts, statements } = await traced(id, providerWith(MASTER_2, 2, ring));
    expect(counts).toEqual({ currentVersion: 1, fingerprint: 1, masterKey: 1 });
    // Only the first read asks for the root; the reads under the lock (appendDek, createIndexKey)
    // select the newest DEK without the EXISTS.
    const newest = statements.filter((q) => /order by "tenant_encryption_keys"/i.test(q));
    expect(newest.length).toBeGreaterThanOrEqual(3);
    expect(newest.filter((q) => /exists \(select 1 from "tenant_index_keys"/i.test(q))).toEqual([
      newest[0],
    ]);
    expect(await deks(id)).toEqual([
      [1, 1],
      [2, 2],
    ]);
    expect((await indexKeyOf(id))!.masterKeyVersion).toBe(2);
  });
});

describe('4(a) for the index root', () => {
  it('an older-master process never stores the root; a current-master process then does', async () => {
    const id = await createTenant();
    const ring = keyringFile({ '1': b64(MASTER_1) });
    const v2 = serviceWith(MASTER_2, 2, ring);
    expect(await rotate(v2, id)).toBe(1); // DEK v1 under master 2, no root
    // A process whose current master is 1 while its keyring still holds 2.
    const provider = providerWith(MASTER_2, 2, ring);
    vi.spyOn(provider, 'currentVersion').mockReturnValue(1);
    const older = new CryptoService(provider, repo);
    await expectCode(() => encrypt(older, id), 'CRYPTO_MASTER_KEY_OUTDATED');
    await expectCode(() => initialize(older, id), 'CRYPTO_MASTER_KEY_OUTDATED');
    // Under the lock too: a stale "no DEK" read reaches createIndexKey through the 'create' path.
    const stale = new TenantKeyRepository();
    vi.spyOn(stale, 'latestVersion').mockResolvedValueOnce(undefined);
    const create = vi.spyOn(stale, 'createIndexKey');
    await expectCode(
      () => initialize(new CryptoService(provider, stale), id),
      'CRYPTO_MASTER_KEY_OUTDATED',
    );
    expect(create).toHaveBeenCalledOnce();
    expect(await indexKeyOf(id)).toBeUndefined();
    expect(await deks(id)).toEqual([[1, 2]]);

    await encrypt(v2, id);
    expect((await indexKeyOf(id))!.masterKeyVersion).toBe(2);
    expect(await deks(id)).toEqual([[1, 2]]);
    expect(await index(v2, id)).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe('master-key faults', () => {
  it('a missing historical master is CRYPTO_MASTER_KEY_UNKNOWN and creates no replacement', async () => {
    const id = await createTenant();
    await encrypt(v1, id);
    const before = await indexKeyOf(id);
    const forgot = serviceWith(MASTER_2, 2);
    await expectCode(() => index(forgot, id), 'CRYPTO_MASTER_KEY_UNKNOWN');
    await encrypt(forgot, id); // a new DEK under master 2, but the root is never replaced
    await expectCode(() => index(forgot, id), 'CRYPTO_MASTER_KEY_UNKNOWN');
    expect(await indexKeyOf(id)).toEqual(before);
  });

  it('other material under the same version is CRYPTO_MASTER_KEY_MISMATCH', async () => {
    const id = await createTenant();
    await initialize(v1, id);
    const before = await indexKeyOf(id);
    const replaced = serviceWith(MASTER_2, 2, keyringFile({ '1': b64(IMPOSTOR) }));
    await expectCode(() => index(replaced, id), 'CRYPTO_MASTER_KEY_MISMATCH');
    await expectCode(() => index(serviceWith(IMPOSTOR, 1), id), 'CRYPTO_MASTER_KEY_MISMATCH');
    expect(await indexKeyOf(id)).toEqual(before);
  });
});

describe('damaged roots', () => {
  /** A service whose repository returns `tamper(stored row)` as the tenant's index key. */
  async function lookupWith(id: string, tamper: (k: TenantIndexKeyRecord) => TenantIndexKeyRecord) {
    const stored = (await indexKeyOf(id))!;
    const swapped = new TenantKeyRepository();
    vi.spyOn(swapped, 'findIndexKey').mockResolvedValue(tamper(stored));
    return () => index(serviceWith(MASTER_1, 1, undefined, swapped), id);
  }
  const master = Buffer.from(MASTER_1);
  const sealRoot = (
    id: string,
    root: Buffer,
    binding = `tenant_index_keys.wrapped_index_key_enc:${id}`,
    purpose: 'dek' | 'index' = 'index',
  ) => seal(master, { purpose, tenantId: id, keyVersion: 1, binding }, root);

  it.each([
    [
      'a flipped ciphertext byte',
      (k: TenantIndexKeyRecord) => {
        const w = Buffer.from(k.wrappedIndexKey);
        w[20]! ^= 1;
        return { ...k, wrappedIndexKey: w };
      },
    ],
    [
      'another header version',
      (k: TenantIndexKeyRecord) => {
        const w = Buffer.from(k.wrappedIndexKey);
        w.writeUInt32BE(2, 0);
        return { ...k, wrappedIndexKey: w };
      },
    ],
    [
      'a root sealed under the DEK binding',
      (k: TenantIndexKeyRecord) => {
        const root = randomBytes(32);
        const w = sealRoot(k.tenantId, root, 'tenant_encryption_keys.wrapped_dek_enc:1');
        return { ...k, wrappedIndexKey: w, indexKeyKcv: indexKeyCheckValue(root) };
      },
    ],
    [
      'a root sealed as a DEK under its own binding',
      (k: TenantIndexKeyRecord) => {
        const root = randomBytes(32);
        const w = sealRoot(k.tenantId, root, undefined, 'dek');
        return { ...k, wrappedIndexKey: w, indexKeyKcv: indexKeyCheckValue(root) };
      },
    ],
    [
      'a 31-byte root',
      (k: TenantIndexKeyRecord) => ({
        ...k,
        wrappedIndexKey: sealRoot(k.tenantId, randomBytes(31)),
      }),
    ],
    [
      'another root than its check value',
      (k: TenantIndexKeyRecord) => ({
        ...k,
        wrappedIndexKey: sealRoot(k.tenantId, randomBytes(32)),
      }),
    ],
  ])('rejects %s as CRYPTO_INDEX_KEY_UNWRAP_FAILED and wipes keys', async (_n, tamper) => {
    const id = await createTenant();
    await initialize(v1, id);
    const run = await lookupWith(id, tamper);
    secrets.list.length = 0;
    await expectCode(run, 'CRYPTO_INDEX_KEY_UNWRAP_FAILED');
    expect(allWiped()).toBe(true);
  });

  it("rejects another tenant's wrapped root", async () => {
    const [a, b] = [await createTenant(), await createTenant()];
    for (const id of [a, b]) await initialize(v1, id);
    const bKey = (await indexKeyOf(b))!;
    const run = await lookupWith(a, (k) => ({
      ...k,
      wrappedIndexKey: bKey.wrappedIndexKey,
      indexKeyKcv: bKey.indexKeyKcv,
    }));
    await expectCode(run, 'CRYPTO_INDEX_KEY_UNWRAP_FAILED');
  });
});

describe('secret wiping', () => {
  it('zeroes master keys, roots, DEKs and derived keys after creation and lookup', async () => {
    const id = await createTenant();
    const provider = providerWith(MASTER_1);
    const masters: Buffer[] = [];
    const real = provider.masterKey.bind(provider);
    vi.spyOn(provider, 'masterKey').mockImplementation(async (v) => {
      const key = await real(v);
      masters.push(key);
      return key;
    });
    const svc = new CryptoService(provider, repo);
    await encrypt(svc, id);
    await encrypt(svc, id); // steady state opens a stored DEK through shared openStoredDek
    expect(await index(svc, id)).toMatch(/^[0-9a-f]{64}$/);
    expect(masters.length).toBeGreaterThan(0);
    expect(secrets.list.length).toBeGreaterThan(2); // DEK, root, unwraps, HKDF output
    for (const key of masters) expect(key.every((byte) => byte === 0)).toBe(true);
    expect(allWiped()).toBe(true);
  });
});

describe('initialize never appends once a DEK exists', () => {
  it.each([
    ['an older', MASTER_1, 1, MASTER_2, 2],
    ['a newer', MASTER_2, 2, MASTER_1, 1],
  ])('returns 1 after %s-master writer commits v1 while it waits', async (_n, wm, wv, im, iv) => {
    const id = await createTenant();
    const ring = keyringFile({ '1': b64(MASTER_1) });
    const writer = wv === 2 ? serviceWith(wm, wv, ring) : serviceWith(wm, wv);
    const provider = iv === 2 ? providerWith(im, iv, ring) : providerWith(im, iv);
    const spied = new TenantKeyRepository();
    const lock = vi.spyOn(spied, 'lockTenant');
    const calls = [vi.spyOn(provider, 'masterKey'), vi.spyOn(provider, 'fingerprint')];
    const holder = holdOpen(id, (tx) =>
      writer.encrypt(tx, id, ROW, new Sensitive(Buffer.from('x'))),
    );
    let result: Promise<number> | undefined;
    try {
      await holder.taken;
      result = initialize(new CryptoService(provider, spied), id);
      await waitForUngrantedKeyLock(id);
    } finally {
      holder.release();
      await holder.done;
    }
    expect(await result!).toBe(1);
    expect(await deks(id)).toEqual([[1, wv]]);
    expect((await indexKeyOf(id))!.masterKeyVersion).toBe(wv); // the writer's root won
    // Every KeyProvider call came before the first lock; none while waiting or holding it.
    const firstLock = lock.mock.invocationCallOrder[0]!;
    for (const call of calls) {
      for (const order of call.mock.invocationCallOrder) expect(order).toBeLessThan(firstLock);
    }
  });

  it('returns the newest version of a rotated tenant, also when its first read saw nothing', async () => {
    const id = await createTenant();
    await initialize(v1, id);
    await rotate(v1, id);
    await rotate(v1, id);
    const v2 = serviceWith(MASTER_2, 2, keyringFile({ '1': b64(MASTER_1) }));
    expect(await initialize(v2, id)).toBe(3);
    const stale = new TenantKeyRepository();
    vi.spyOn(stale, 'latestVersion').mockResolvedValueOnce(undefined);
    const unwraps = vi.spyOn(stale, 'findVersion');
    const svc = serviceWith(MASTER_2, 2, keyringFile({ '1': b64(MASTER_1) }), stale);
    expect(await initialize(svc, id)).toBe(3);
    expect(unwraps).not.toHaveBeenCalled();
    expect(await deks(id)).toEqual([
      [1, 1],
      [2, 1],
      [3, 1],
    ]);
  });
});

describe('concurrency and rollback', () => {
  it('concurrent encrypt and initialize create exactly one DEK and one root', async () => {
    const id = await createTenant();
    await Promise.all(
      Array.from({ length: 8 }, (_, i) => (i % 2 ? encrypt(v1, id, `m${i}`) : initialize(v1, id))),
    );
    expect(await deks(id)).toEqual([[1, 1]]);
    expect(await indexKeyOf(id)).toBeDefined();
    expect(new Set(await Promise.all([index(v1, id), index(v1, id)])).size).toBe(1);
  });

  it('rollback removes the new DEK and root together; the next root is fresh (no cache)', async () => {
    const id = await createTenant();
    const rollback = new Error('rollback');
    let lost: string | null = null;
    await expect(
      withTenant(id, async (tx) => {
        await v1.encrypt(tx, id, ROW, new Sensitive(Buffer.from('x')));
        lost = await v1.blindIndex(tx, id, new Sensitive(PHONE));
        throw rollback;
      }),
    ).rejects.toBe(rollback);
    expect(lost).toMatch(/^[0-9a-f]{64}$/);
    expect(await deks(id)).toEqual([]);
    expect(await indexKeyOf(id)).toBeUndefined();
    expect(await index(v1, id)).toBeNull();
    await encrypt(v1, id);
    expect(await index(v1, id)).not.toBe(lost);
  });
});
