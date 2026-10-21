// CryptoService (S0-06c) against the Compose Postgres as spa_app. Every call runs inside the
// caller's withTenant transaction; fixtures are created through withTenant (cleanup: see afterEach).
// Covers: round trips, rotation keeping old ciphertext readable, exact-version decryption, wrong
// master key / DEK, tenant-swapped envelopes, blind indexes, concurrent first use and rotation,
// rollback and the absence of any process-local key cache.
//
// Interim (owner decision on #23/#24): spa_app may still INSERT/DELETE tenants; S0-09 changes that.
import { randomBytes } from 'node:crypto';
import { inspect } from 'node:util';
import { eq, sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { branches, tenants } from '../../src/db/schema/index.js';
import { loadApiConfig } from '../../src/platform/config/config.module.js';
import { CryptoService } from '../../src/platform/crypto/crypto.service.js';
import { CryptoError, MAX_PLAINTEXT_BYTES, open } from '../../src/platform/crypto/envelope.js';
import { ConfigKeyProvider, KeyProvider } from '../../src/platform/crypto/key-provider.js';
import { Sensitive } from '../../src/platform/crypto/sensitive.js';
import {
  TenantKeyError,
  TenantKeyRepository,
} from '../../src/platform/crypto/tenant-key.repository.js';
import { closeDatabase, type Tx, withTenant } from '../../src/platform/db/index.js';
import { failureOf } from '../support/db.js';

const SENTINEL = 'SENTINEL-cookie-zalo-0987654321';
/** Where the test ciphertext is "stored" (AAD binding, envelope.ts convention). */
const ROW = `channel_accounts.session_enc:${uuidv7()}`;
const repo = new TenantKeyRepository();

function providerWith(keyText: string, version = 1): ConfigKeyProvider {
  return new ConfigKeyProvider(
    loadApiConfig({
      NODE_ENV: 'test',
      DB_HOST: 'db',
      DB_NAME: 'spamkt',
      DB_PASSWORD: 'unused-by-crypto',
      CRYPTO_MASTER_KEY: Buffer.from(keyText).toString('base64'),
      CRYPTO_MASTER_KEY_VERSION: String(version),
    }),
  );
}
const MASTER_TEXT = 'test-only-master-key-s0-06c-0001';
const service = new CryptoService(providerWith(MASTER_TEXT), repo);

const created: string[] = [];
async function createTenant(): Promise<string> {
  const id = uuidv7();
  created.push(id);
  await withTenant(id, async (tx) => {
    await tx.insert(tenants).values({ id, tenantId: id, name: `crypto ${id}` });
  });
  return id;
}

const versionsOf = (id: string) =>
  withTenant(id, async (tx) => (await repo.listVersions(tx, id)).map((k) => k.keyVersion));
const encrypt = (id: string, text: string | Buffer, svc = service, binding = ROW) =>
  withTenant(id, (tx) => svc.encrypt(tx, id, binding, new Sensitive(Buffer.from(text))));
const decrypt = (id: string, envelope: Buffer, svc = service, binding = ROW) =>
  withTenant(id, async (tx) => (await svc.decrypt(tx, id, binding, envelope)).reveal());
/** Runs `fn` in a READ ONLY transaction: any write (a key append) fails with 25006. */
const readOnly = <T>(id: string, fn: (tx: Tx) => Promise<T>) =>
  withTenant(id, async (tx) => {
    await tx.execute(sql`SET TRANSACTION READ ONLY`);
    return fn(tx);
  });
const index = (id: string, value: string) =>
  withTenant(id, (tx) => service.blindIndex(tx, id, new Sensitive(value)));

async function expectCode(run: () => Promise<unknown>, type: unknown, code: string) {
  const error = await failureOf(run);
  expect(error).toBeInstanceOf(type);
  expect(error).toMatchObject({ code });
  const text = `${String(error)}${JSON.stringify(error)}${inspect(error, { showHidden: true })}`;
  expect(text).not.toContain(SENTINEL);
  expect(text).not.toContain(MASTER_TEXT);
}

// Leftover rows: spa_app has no DELETE on tenant_encryption_keys (owner decision 20/10 on #39) and
// tests have no migrator credentials, so a tenant that got a key stays in the test database with
// its keys; only branches and tenants without keys are removed. RLS hides them from every other
// tenant, and every assertion reads only the test's own tenants (never an empty-table count).
afterEach(async () => {
  const ids = created.splice(0);
  await Promise.all(
    ids.map((id) =>
      withTenant(id, async (tx) => {
        await tx.delete(branches).where(eq(branches.tenantId, id));
        if ((await repo.latestVersion(tx, id)) === undefined) {
          await tx.delete(tenants).where(eq(tenants.id, id));
        }
      }),
    ),
  );
});

afterAll(closeDatabase);

describe('encrypt / decrypt', () => {
  it.each([
    ['empty', Buffer.alloc(0)],
    ['unicode', Buffer.from('Da nhạy cảm, dị ứng: retinol 🌿', 'utf8')],
    ['binary', randomBytes(2048)],
  ])('round-trips %s data and creates version 1 on first use', async (_name, plaintext) => {
    const id = await createTenant();
    const envelope = await encrypt(id, plaintext);
    expect(envelope.readUInt32BE(0)).toBe(1);
    expect((await decrypt(id, envelope)).equals(plaintext)).toBe(true);
    expect(await versionsOf(id)).toEqual([1]);
  });

  it('stores only wrapped DEKs, bound to their version', async () => {
    const id = await createTenant();
    await withTenant(id, (tx) => service.initialize(tx, id));
    const [row] = await withTenant(id, (tx) => repo.listVersions(tx, id));
    expect(row!.wrappedDek.readUInt32BE(0)).toBe(1);
    expect(row!.wrappedDek).toHaveLength(4 + 12 + 32 + 16);
    expect(row!.masterKeyKcv).toMatch(/^[0-9a-f]{16}$/);
    // The DEK is bound to its real column (wrapped_dek_enc) and version.
    const ctx = { purpose: 'dek' as const, tenantId: id };
    const binding = 'tenant_encryption_keys.wrapped_dek_enc:1';
    expect(open(Buffer.from(MASTER_TEXT), { ...ctx, binding }, row!.wrappedDek)).toHaveLength(32);
  });

  it('initialize is idempotent', async () => {
    const id = await createTenant();
    expect(await withTenant(id, (tx) => service.initialize(tx, id))).toBe(1);
    expect(await withTenant(id, (tx) => service.initialize(tx, id))).toBe(1);
    expect(await versionsOf(id)).toEqual([1]);
  });

  it('does all work in the caller transaction (encrypt + decrypt in one withTenant)', async () => {
    const id = await createTenant();
    const out = await withTenant(id, async (tx) => {
      const envelope = await service.encrypt(tx, id, ROW, new Sensitive(Buffer.from(SENTINEL)));
      return (await service.decrypt(tx, id, ROW, envelope)).reveal().toString();
    });
    expect(out).toBe(SENTINEL);
  });

  it('binds the ciphertext to its binding: another row or column fails authentication', async () => {
    const id = await createTenant();
    const envelope = await encrypt(id, SENTINEL);
    const otherRow = `channel_accounts.session_enc:${uuidv7()}`;
    await expectCode(
      () => decrypt(id, envelope, service, otherRow),
      CryptoError,
      'CRYPTO_AUTH_FAILED',
    );
    const otherColumn = ROW.replace('session_enc', 'cookie_enc');
    await expectCode(
      () => decrypt(id, envelope, service, otherColumn),
      CryptoError,
      'CRYPTO_AUTH_FAILED',
    );
    const upperId = ROW.replace(/:.*$/, (rowId) => rowId.toUpperCase());
    expect((await decrypt(id, envelope, service, upperId)).toString()).toBe(SENTINEL);
  });

  it.each([
    ['missing', null],
    ['without a row id', 'channel_accounts.session_enc'],
    ['with an undefined row id', 'channel_accounts.session_enc:undefined'],
    ['upper-case scope', 'Channel_accounts.session_enc:1'],
  ])('rejects a binding %s before any key work', async (_n, binding) => {
    const id = await createTenant();
    const bad = binding as unknown as string;
    await expectCode(
      () => encrypt(id, SENTINEL, service, bad),
      CryptoError,
      'CRYPTO_INPUT_INVALID',
    );
    expect(await versionsOf(id)).toEqual([]);
    const envelope = await encrypt(id, SENTINEL);
    await expectCode(
      () => decrypt(id, envelope, service, bad),
      CryptoError,
      'CRYPTO_INPUT_INVALID',
    );
  });

  it('stores the DEK check value and rejects a DEK that does not match it', async () => {
    const id = await createTenant();
    const envelope = await encrypt(id, SENTINEL);
    const [row] = await withTenant(id, (tx) => repo.listVersions(tx, id));
    expect(row!.dekKcv).toMatch(/^[0-9a-f]{16}$/);
    expect(row!.dekKcv).not.toBe(row!.masterKeyKcv);
    const swapped = new TenantKeyRepository();
    vi.spyOn(swapped, 'findVersion').mockResolvedValue({ ...row!, dekKcv: '0123456789abcdef' });
    const svc = new CryptoService(providerWith(MASTER_TEXT), swapped);
    await expectCode(() => decrypt(id, envelope, svc), CryptoError, 'CRYPTO_DEK_UNWRAP_FAILED');
  });
});

describe('rotation', () => {
  it('advances the version and keeps old ciphertext decryptable', async () => {
    const id = await createTenant();
    const v1 = await encrypt(id, 'old secret');
    expect(await withTenant(id, (tx) => service.rotate(tx, id))).toBe(2);
    const v2 = await encrypt(id, 'new secret');
    expect(v2.readUInt32BE(0)).toBe(2);
    expect(await withTenant(id, (tx) => service.rotate(tx, id))).toBe(3);
    expect((await decrypt(id, v1)).toString()).toBe('old secret');
    expect((await decrypt(id, v2)).toString()).toBe('new secret');
    expect(await versionsOf(id)).toEqual([1, 2, 3]);
  });

  it('decrypts with exactly the header version: tampered or unknown versions fail', async () => {
    const id = await createTenant();
    const envelope = await encrypt(id, SENTINEL);
    await withTenant(id, (tx) => service.rotate(tx, id));
    const relabelled = Buffer.from(envelope);
    relabelled.writeUInt32BE(2, 0); // a version the tenant has, but not the sealing one
    await expectCode(() => decrypt(id, relabelled), CryptoError, 'CRYPTO_AUTH_FAILED');
    const unknown = Buffer.from(envelope);
    unknown.writeUInt32BE(99, 0);
    await expectCode(() => decrypt(id, unknown), CryptoError, 'CRYPTO_KEY_VERSION_UNKNOWN');
    const zero = Buffer.from(envelope);
    zero.writeUInt32BE(0, 0);
    await expectCode(() => decrypt(id, zero), CryptoError, 'CRYPTO_ENVELOPE_MALFORMED');
  });

  it.each([
    ['nonce', 6],
    ['ciphertext', 20],
    ['tag', -1],
  ])('rejects a modified %s', async (_name, at) => {
    const id = await createTenant();
    const envelope = Buffer.from(await encrypt(id, SENTINEL));
    const i = at < 0 ? envelope.length + at : at;
    envelope[i] = envelope[i]! ^ 0x80;
    await expectCode(() => decrypt(id, envelope), CryptoError, 'CRYPTO_AUTH_FAILED');
  });

  it('rejects a truncated envelope', async () => {
    const id = await createTenant();
    const envelope = await encrypt(id, SENTINEL);
    await expectCode(
      () => decrypt(id, envelope.subarray(0, 20)),
      CryptoError,
      'CRYPTO_ENVELOPE_MALFORMED',
    );
    await expectCode(
      () => decrypt(id, envelope.subarray(0, -1)),
      CryptoError,
      'CRYPTO_AUTH_FAILED',
    );
  });
});

describe('wrong keys and tenants', () => {
  it('rejects an envelope of another tenant (own DEK, other tenant AAD)', async () => {
    const [a, b] = [await createTenant(), await createTenant()];
    await encrypt(b, 'b has a v1 too');
    const fromA = await encrypt(a, SENTINEL);
    await expectCode(() => decrypt(b, fromA), CryptoError, 'CRYPTO_AUTH_FAILED');
  });

  it('rejects a replaced master key under the same version (key check value)', async () => {
    const id = await createTenant();
    const envelope = await encrypt(id, SENTINEL);
    const other = new CryptoService(providerWith('another-test-master-key-s0-06c-2'), repo);
    await expectCode(() => decrypt(id, envelope, other), CryptoError, 'CRYPTO_MASTER_KEY_MISMATCH');
  });

  it('rejects a master key that disagrees with its fingerprint, and stores nothing', async () => {
    const id = await createTenant();
    const envelope = await encrypt(id, SENTINEL);
    const real = providerWith(MASTER_TEXT);
    const lying = new (class extends KeyProvider {
      currentVersion() {
        return 1;
      }
      fingerprint(v: number) {
        return real.fingerprint(v);
      }
      masterKey() {
        return Promise.resolve(randomBytes(32));
      }
    })();
    await expectCode(
      () => decrypt(id, envelope, new CryptoService(lying, repo)),
      CryptoError,
      'CRYPTO_MASTER_KEY_MISMATCH',
    );
    const fresh = await createTenant();
    await expectCode(
      () => encrypt(fresh, SENTINEL, new CryptoService(lying, repo)),
      CryptoError,
      'CRYPTO_MASTER_KEY_MISMATCH',
    );
    await expectCode(
      () => withTenant(id, (tx) => new CryptoService(lying, repo).rotate(tx, id)),
      CryptoError,
      'CRYPTO_MASTER_KEY_MISMATCH',
    );
    expect(await versionsOf(fresh)).toEqual([]);
    expect(await versionsOf(id)).toEqual([1]);
  });

  it('reports a stored DEK that fails authentication as CRYPTO_DEK_UNWRAP_FAILED', async () => {
    const id = await createTenant();
    const envelope = await encrypt(id, SENTINEL);
    const [row] = await withTenant(id, (tx) => repo.listVersions(tx, id));
    const wrappedDek = Buffer.from(row!.wrappedDek);
    wrappedDek[20] = wrappedDek[20]! ^ 0x80;
    const tampered = new TenantKeyRepository();
    vi.spyOn(tampered, 'findVersion').mockResolvedValue({ ...row!, wrappedDek });
    const svc = new CryptoService(providerWith(MASTER_TEXT), tampered);
    await expectCode(() => decrypt(id, envelope, svc), CryptoError, 'CRYPTO_DEK_UNWRAP_FAILED');
  });

  it.each([
    ['masterKey', { masterKey: () => Promise.reject(new Error(`KMS ${SENTINEL}`)) }],
    ['fingerprint', { fingerprint: () => Promise.reject(new Error(`KMS ${SENTINEL}`)) }],
    [
      'currentVersion',
      {
        currentVersion: () => {
          throw new Error(`KMS ${SENTINEL}`);
        },
      },
    ],
  ])('maps a foreign %s error to CRYPTO_KEY_PROVIDER_FAILED, without detail', async (_n, fail) => {
    const id = await createTenant();
    const envelope = await encrypt(id, SENTINEL);
    const provider = Object.assign(providerWith(MASTER_TEXT), fail);
    const svc = new CryptoService(provider, repo);
    await expectCode(() => encrypt(id, SENTINEL, svc), CryptoError, 'CRYPTO_KEY_PROVIDER_FAILED');
    if (!('currentVersion' in fail)) {
      await expectCode(() => decrypt(id, envelope, svc), CryptoError, 'CRYPTO_KEY_PROVIDER_FAILED');
    }
    const error = await failureOf(() => encrypt(id, SENTINEL, svc));
    expect(error).not.toHaveProperty('cause');
  });

  it('rejects a master key version the provider does not hold', async () => {
    const id = await createTenant();
    const envelope = await encrypt(id, SENTINEL);
    const v2 = new CryptoService(
      new ConfigKeyProvider(
        loadApiConfig({
          NODE_ENV: 'test',
          DB_HOST: 'db',
          DB_NAME: 'spamkt',
          DB_PASSWORD: 'unused',
          CRYPTO_MASTER_KEY: Buffer.from(MASTER_TEXT).toString('base64'),
          CRYPTO_MASTER_KEY_VERSION: '2',
        }),
      ),
      repo,
    );
    await expectCode(() => decrypt(id, envelope, v2), CryptoError, 'CRYPTO_MASTER_KEY_UNKNOWN');
  });

  it('refuses a tenant id that is not the transaction tenant', async () => {
    const [a, b] = [await createTenant(), await createTenant()];
    const error = await failureOf(() =>
      withTenant(a, (tx) => service.encrypt(tx, b, ROW, new Sensitive(Buffer.from(SENTINEL)))),
    );
    expect(error).toBeInstanceOf(CryptoError);
    expect(error).toMatchObject({ code: 'CRYPTO_TENANT_CONTEXT_MISMATCH' });
    expect(await versionsOf(b)).toEqual([]);
  });

  it('rejects a tenant without a tenant row as CRYPTO_TENANT_MISSING', async () => {
    const ghost = uuidv7();
    await expectCode(() => encrypt(ghost, SENTINEL), CryptoError, 'CRYPTO_TENANT_MISSING');
  });

  it('keeps sqlState only on CRYPTO_KEY_STORE_FAILED (not on a foreign-key TENANT_MISSING)', async () => {
    const id = await createTenant();
    const failing = new TenantKeyRepository();
    vi.spyOn(failing, 'appendVersion').mockRejectedValue(
      new TenantKeyError('TENANT_KEY_TENANT_MISSING', '23503'),
    );
    const svc = new CryptoService(providerWith(MASTER_TEXT), failing);
    const error = await failureOf(() => withTenant(id, (tx) => svc.rotate(tx, id)));
    expect(error).toBeInstanceOf(CryptoError);
    expect(error).toMatchObject({ code: 'CRYPTO_TENANT_MISSING', sqlState: undefined });
  });

  /** A provider that serves `key` (and the real fingerprint, or `kcv`) for version 1. */
  const fakeProvider = (key: () => Buffer, kcv?: string) => {
    const real = providerWith(MASTER_TEXT);
    return new (class extends KeyProvider {
      currentVersion() {
        return 1;
      }
      fingerprint(v: number) {
        return kcv === undefined ? real.fingerprint(v) : Promise.resolve(kcv);
      }
      masterKey() {
        return Promise.resolve(key());
      }
    })();
  };

  it.each([
    ['16 bytes', () => randomBytes(16)],
    ['33 bytes', () => randomBytes(33)],
    ['a string', () => 'x'.repeat(32) as unknown as Buffer],
  ])('reports a %s master key as CRYPTO_MASTER_KEY_INVALID, not a bad DEK', async (_n, key) => {
    const id = await createTenant();
    const envelope = await encrypt(id, SENTINEL);
    const broken = new CryptoService(fakeProvider(key), repo);
    await expectCode(() => decrypt(id, envelope, broken), CryptoError, 'CRYPTO_MASTER_KEY_INVALID');
    await expectCode(
      () => withTenant(id, (tx) => broken.rotate(tx, id)),
      CryptoError,
      'CRYPTO_MASTER_KEY_INVALID',
    );
    const fresh = await createTenant();
    await expectCode(
      () => encrypt(fresh, SENTINEL, broken),
      CryptoError,
      'CRYPTO_MASTER_KEY_INVALID',
    );
    expect(await versionsOf(fresh)).toEqual([]);
  });

  it.each([
    ['undefined', undefined],
    ['a number', 42],
    ['not hex', 'not-hex'],
    ['upper-case hex', 'ABCDEF0123456789'],
    ['too short', 'abcdef'],
  ])('reports a %s key check value as CRYPTO_MASTER_KEY_INVALID on decrypt', async (_n, kcv) => {
    const id = await createTenant();
    const envelope = await encrypt(id, SENTINEL);
    const real = await providerWith(MASTER_TEXT).masterKey(1);
    const provider = fakeProvider(() => Buffer.from(real));
    vi.spyOn(provider, 'fingerprint').mockResolvedValue(kcv as string);
    const broken = new CryptoService(provider, repo);
    await expectCode(() => decrypt(id, envelope, broken), CryptoError, 'CRYPTO_MASTER_KEY_INVALID');
    await expectCode(
      () => withTenant(id, (tx) => broken.rotate(tx, id)),
      CryptoError,
      'CRYPTO_MASTER_KEY_INVALID',
    );
    real.fill(0);
  });

  it('accepts a 32-byte Uint8Array master key (KMS SDK shape) and zeroes the original', async () => {
    const id = await createTenant();
    const real = await providerWith(MASTER_TEXT).masterKey(1);
    const served: Uint8Array[] = [];
    const kms = new CryptoService(
      fakeProvider(() => {
        const key = new Uint8Array(real);
        served.push(key);
        return key as Buffer;
      }),
      repo,
    );
    const envelope = await encrypt(id, SENTINEL, kms);
    expect((await decrypt(id, envelope)).toString()).toBe(SENTINEL);
    expect((await decrypt(id, envelope, kms)).toString()).toBe(SENTINEL);
    expect(served.length).toBeGreaterThan(0);
    for (const key of served) expect(key.every((b) => b === 0)).toBe(true);
    // The copy has its own 32-byte allocation, never a slice of Node's shared Buffer pool.
    const copy = await (kms as unknown as { masterKey(v: number): Promise<Buffer> }).masterKey(1);
    expect(Buffer.isBuffer(copy)).toBe(true);
    expect(copy.byteOffset).toBe(0);
    expect(copy.buffer.byteLength).toBe(32);
    expect(copy.equals(real)).toBe(true);
    copy.fill(0);
    real.fill(0);
  });

  it.each([
    ['a 16-byte Buffer', () => randomBytes(16)],
    ['a 16-byte Uint8Array', () => new Uint8Array(randomBytes(16))],
    ['a 32-byte Uint16Array', () => Uint16Array.from(randomBytes(16))],
  ])('zeroes a rejected master key given as %s', async (_n, make) => {
    const id = await createTenant();
    const envelope = await encrypt(id, SENTINEL);
    const served: ArrayBufferView[] = [];
    const broken = new CryptoService(
      fakeProvider(() => {
        const key = make();
        served.push(key);
        return key as Buffer;
      }),
      repo,
    );
    await expectCode(() => decrypt(id, envelope, broken), CryptoError, 'CRYPTO_MASTER_KEY_INVALID');
    expect(served).toHaveLength(1);
    const bytes = new Uint8Array(served[0]!.buffer, served[0]!.byteOffset, served[0]!.byteLength);
    expect(bytes.every((b) => b === 0)).toBe(true);
  });

  it('reports an invalid key check value from the provider as CRYPTO_MASTER_KEY_INVALID', async () => {
    const id = await createTenant();
    const broken = new CryptoService(
      fakeProvider(() => randomBytes(32), 'not-hex'),
      repo,
    );
    await expectCode(() => encrypt(id, SENTINEL, broken), CryptoError, 'CRYPTO_MASTER_KEY_INVALID');
    expect(await versionsOf(id)).toEqual([]);
  });
});

describe('master key version change', () => {
  const v2 = new CryptoService(providerWith('test-only-master-key-s0-06d-v002', 2), repo);

  it('encrypt appends a DEK under the new master key; old ciphertext needs the old one', async () => {
    const id = await createTenant();
    const old = await encrypt(id, 'old secret');
    const fresh = await encrypt(id, SENTINEL, v2);
    expect(fresh.readUInt32BE(0)).toBe(2);
    const rows = await withTenant(id, (tx) => repo.listVersions(tx, id));
    expect(rows.map((k) => [k.keyVersion, k.masterKeyVersion])).toEqual([
      [1, 1],
      [2, 2],
    ]);
    expect((await decrypt(id, fresh, v2)).toString()).toBe(SENTINEL);
    expect((await encrypt(id, 'again', v2)).readUInt32BE(0)).toBe(2);
    // No rewrap here: DEK v1 still needs master key v1, which v2 does not hold.
    await expectCode(() => decrypt(id, old, v2), CryptoError, 'CRYPTO_MASTER_KEY_UNKNOWN');
    expect((await decrypt(id, old)).toString()).toBe('old secret');
  });

  it('concurrent encrypts after the switch append exactly one version', async () => {
    const id = await createTenant();
    await encrypt(id, 'old secret');
    const envelopes = await Promise.all(
      Array.from({ length: 8 }, (_, i) => encrypt(id, `m${i}`, v2)),
    );
    expect(await versionsOf(id)).toEqual([1, 2]);
    for (const [i, e] of envelopes.entries()) {
      expect(e.readUInt32BE(0)).toBe(2);
      expect((await decrypt(id, e, v2)).toString()).toBe(`m${i}`);
    }
  });

  it('uses the DEK it appended without another KeyProvider call under the lock', async () => {
    const id = await createTenant();
    await encrypt(id, 'old secret');
    const provider = providerWith('test-only-master-key-s0-06d-v002', 2);
    const masterKey = vi.spyOn(provider, 'masterKey');
    const fingerprint = vi.spyOn(provider, 'fingerprint');
    const fresh = await encrypt(id, SENTINEL, new CryptoService(provider, repo));
    expect(fresh.readUInt32BE(0)).toBe(2);
    expect(masterKey).toHaveBeenCalledTimes(1);
    expect(fingerprint).toHaveBeenCalledTimes(1);
  });

  it('never appends for an older master key (rollback): v2 data stays CRYPTO_MASTER_KEY_UNKNOWN', async () => {
    const id = await createTenant();
    const old = await encrypt(id, 'old secret');
    const fresh = await encrypt(id, SENTINEL, v2);
    expect(await versionsOf(id)).toEqual([1, 2]);
    // The provider is back on master key v1, older than the one wrapping DEK v2.
    await expectCode(() => encrypt(id, 'after rollback'), CryptoError, 'CRYPTO_MASTER_KEY_UNKNOWN');
    await expectCode(() => decrypt(id, fresh), CryptoError, 'CRYPTO_MASTER_KEY_UNKNOWN');
    expect(await withTenant(id, (tx) => service.initialize(tx, id))).toBe(2);
    expect(await versionsOf(id)).toEqual([1, 2]);
    expect((await decrypt(id, old)).toString()).toBe('old secret');
    expect((await decrypt(id, fresh, v2)).toString()).toBe(SENTINEL);
  });

  it('initialize never appends after a master key upgrade (only creates version 1)', async () => {
    const id = await createTenant();
    await encrypt(id, 'old secret');
    expect(await withTenant(id, (tx) => v2.initialize(tx, id))).toBe(1);
    expect(await versionsOf(id)).toEqual([1]);
  });

  it('rotate refuses under a master key older than the newest DEK (rollback)', async () => {
    const id = await createTenant();
    await encrypt(id, 'old secret');
    await encrypt(id, SENTINEL, v2);
    await expectCode(
      () => withTenant(id, (tx) => service.rotate(tx, id)),
      CryptoError,
      'CRYPTO_MASTER_KEY_OUTDATED',
    );
    const rows = await withTenant(id, (tx) => repo.listVersions(tx, id));
    expect(rows.map((k) => [k.keyVersion, k.masterKeyVersion])).toEqual([
      [1, 1],
      [2, 2],
    ]);
  });

  it('a loser of a race to a newer master key fails fast, with no KeyProvider call under the lock', async () => {
    const id = await createTenant();
    await encrypt(id, 'old secret', v2); // DEK v1 under master key v2
    const provider = providerWith(MASTER_TEXT);
    const calls = [vi.spyOn(provider, 'fingerprint'), vi.spyOn(provider, 'masterKey')];
    const stale = new TenantKeyRepository(); // read "no DEK yet" before the other commit
    vi.spyOn(stale, 'latestVersion').mockResolvedValueOnce(undefined);
    const lock = vi.spyOn(stale, 'lockTenant');
    await expectCode(
      () => encrypt(id, SENTINEL, new CryptoService(provider, stale)),
      CryptoError,
      'CRYPTO_MASTER_KEY_OUTDATED',
    );
    // One fetch each, both before the lock; none after it (no unwrap of the newer DEK).
    for (const call of calls) {
      expect(call).toHaveBeenCalledTimes(1);
      expect(call.mock.invocationCallOrder[0]).toBeLessThan(lock.mock.invocationCallOrder[0]!);
    }
    expect(await versionsOf(id)).toEqual([1]);
  });

  it('a loser of the upgrade race appends over a DEK wrapped under an older master key', async () => {
    const id = await createTenant();
    await encrypt(id, 'old secret');
    const [v1Row] = await withTenant(id, (tx) => repo.listVersions(tx, id));
    // DEK v2 committed under master key v1 after this call read "v1 is the newest".
    await withTenant(id, (tx) => service.rotate(tx, id));
    const stale = new TenantKeyRepository();
    vi.spyOn(stale, 'latestVersion').mockResolvedValueOnce(v1Row);
    const envelope = await encrypt(
      id,
      SENTINEL,
      new CryptoService(providerWith('test-only-master-key-s0-06d-v002', 2), stale),
    );
    expect(envelope.readUInt32BE(0)).toBe(3);
    const rows = await withTenant(id, (tx) => repo.listVersions(tx, id));
    expect(rows.map((k) => [k.keyVersion, k.masterKeyVersion])).toEqual([
      [1, 1],
      [2, 1],
      [3, 2],
    ]);
    expect((await decrypt(id, envelope, v2)).toString()).toBe(SENTINEL);
  });
});

describe('blindIndex', () => {
  it('is equal within a tenant, different across tenants, and stable after rotation', async () => {
    const [a, b] = [await createTenant(), await createTenant()];
    for (const id of [a, b]) await withTenant(id, (tx) => service.initialize(tx, id));
    const phone = '+84912345678';
    const first = await index(a, phone);
    expect(first).toMatch(/^[0-9a-f]{64}$/);
    expect(first).not.toContain(phone);
    expect(await index(a, phone)).toBe(first);
    expect(await index(a, '+84912345679')).not.toBe(first);
    expect(await index(b, phone)).not.toBe(first);
    await withTenant(a, (tx) => service.rotate(tx, a));
    await withTenant(a, (tx) => service.rotate(tx, a));
    expect(await index(a, phone)).toBe(first);
  });

  it.each([
    ['empty', ''],
    ['too long', 'x'.repeat(1025)],
  ])('rejects %s input', async (_name, value) => {
    const id = await createTenant();
    await expectCode(() => index(id, value), CryptoError, 'CRYPTO_INPUT_INVALID');
  });

  it('never creates a key: a tenant without one gets null ("no match"), even READ ONLY', async () => {
    const id = await createTenant();
    expect(await index(id, '+84912345678')).toBeNull();
    const lookup = (tx: Tx) => service.blindIndex(tx, id, new Sensitive('+84912345678'));
    expect(await readOnly(id, lookup)).toBeNull();
    // The transaction is still usable afterwards (nothing was written or attempted).
    const usable = await readOnly(id, async (tx) => {
      expect(await lookup(tx)).toBeNull();
      return (await tx.execute<{ one: number }>(sql`SELECT 1 AS one`)).rows[0]!.one;
    });
    expect(usable).toBe(1);
    expect(await versionsOf(id)).toEqual([]);
    // Only encrypt creates the key; then the lookup works in a READ ONLY transaction too.
    await encrypt(id, SENTINEL);
    expect(await readOnly(id, lookup)).toBe(await index(id, '+84912345678'));
    expect(await versionsOf(id)).toEqual([1]);
  });
});

describe('input type checks', () => {
  it.each([
    ['a raw Buffer', Buffer.from(SENTINEL)],
    ['a raw string', SENTINEL],
    ['a look-alike object', { reveal: () => Buffer.from(SENTINEL) }],
    ['null', null],
  ])('encrypt and blindIndex reject %s as CRYPTO_INPUT_INVALID', async (_name, value) => {
    const id = await createTenant();
    const raw = value as unknown as Sensitive<Buffer> & Sensitive<string>;
    await expectCode(
      () => withTenant(id, (tx) => service.encrypt(tx, id, ROW, raw)),
      CryptoError,
      'CRYPTO_INPUT_INVALID',
    );
    await expectCode(
      () => withTenant(id, (tx) => service.blindIndex(tx, id, raw)),
      CryptoError,
      'CRYPTO_INPUT_INVALID',
    );
    expect(await versionsOf(id)).toEqual([]);
  });
});

describe('input checked before any key work', () => {
  it.each([
    ['an oversized Buffer', () => new Sensitive(Buffer.alloc(MAX_PLAINTEXT_BYTES + 1))],
    ['a Sensitive string', () => new Sensitive(SENTINEL)],
  ])('encrypt rejects %s without a DEK or provider call', async (_n, make) => {
    const id = await createTenant();
    const provider = providerWith(MASTER_TEXT);
    const calls = [
      vi.spyOn(provider, 'currentVersion'),
      vi.spyOn(provider, 'fingerprint'),
      vi.spyOn(provider, 'masterKey'),
    ];
    const svc = new CryptoService(provider, repo);
    await expectCode(
      () => withTenant(id, (tx) => svc.encrypt(tx, id, ROW, make() as Sensitive<Buffer>)),
      CryptoError,
      'CRYPTO_INPUT_INVALID',
    );
    for (const call of calls) expect(call).not.toHaveBeenCalled();
    expect(await versionsOf(id)).toEqual([]);
  });

  it('wipes the revealed plaintext copy after sealing', async () => {
    const id = await createTenant();
    const reveal = vi.spyOn(Sensitive.prototype, 'reveal');
    try {
      await encrypt(id, SENTINEL);
      const copy = reveal.mock.results[0]!.value as Buffer;
      expect(copy.every((b) => b === 0)).toBe(true);
    } finally {
      reveal.mockRestore();
    }
  });

  it('accepts a Sensitive Uint8Array and wipes every revealed copy, also on invalid input', async () => {
    const id = await createTenant();
    const bytes = new Uint8Array(Buffer.from(SENTINEL));
    const reveal = vi.spyOn(Sensitive.prototype, 'reveal');
    let envelope: Buffer;
    try {
      envelope = await withTenant(id, (tx) => service.encrypt(tx, id, ROW, new Sensitive(bytes)));
      const big = new Sensitive(new Uint8Array(MAX_PLAINTEXT_BYTES + 1).fill(1));
      await expectCode(
        () => withTenant(id, (tx) => service.encrypt(tx, id, ROW, big)),
        CryptoError,
        'CRYPTO_INPUT_INVALID',
      );
      await expectCode(
        () => withTenant(id, (tx) => service.encrypt(tx, id, 'bad', new Sensitive(bytes))),
        CryptoError,
        'CRYPTO_INPUT_INVALID',
      );
      const copies = reveal.mock.results.map((r) => r.value as Uint8Array);
      expect(copies.length).toBeGreaterThanOrEqual(3);
      for (const copy of copies) expect(copy.every((b) => b === 0)).toBe(true);
    } finally {
      reveal.mockRestore();
    }
    expect((await decrypt(id, envelope)).toString()).toBe(SENTINEL);
  });
});

describe('key store faults', () => {
  it('turns a failed key query into CRYPTO_KEY_STORE_FAILED with only the SQLSTATE', async () => {
    const id = await createTenant();
    const envelope = await encrypt(id, SENTINEL);
    const failing = new TenantKeyRepository();
    vi.spyOn(failing, 'findVersion').mockRejectedValue(
      new TenantKeyError('TENANT_KEY_DB_FAILED', '40001'),
    );
    const svc = new CryptoService(providerWith(MASTER_TEXT), failing);
    await expectCode(() => decrypt(id, envelope, svc), CryptoError, 'CRYPTO_KEY_STORE_FAILED');
    const error = await failureOf(() => decrypt(id, envelope, svc));
    expect(error).toMatchObject({ sqlState: '40001' });
  });

  it('never lets the internal "existing DEK" signal escape when the re-read finds nothing', async () => {
    const id = await createTenant();
    await withTenant(id, (tx) => service.initialize(tx, id));
    const hiding = new TenantKeyRepository();
    vi.spyOn(hiding, 'latestVersion').mockResolvedValue(undefined);
    const svc = new CryptoService(providerWith(MASTER_TEXT), hiding);
    await expectCode(() => encrypt(id, SENTINEL, svc), CryptoError, 'CRYPTO_KEY_STORE_FAILED');
    expect(await versionsOf(id)).toEqual([1]);
  });
});

describe('concurrency and rollback', () => {
  it('concurrent first use creates exactly one version', async () => {
    const id = await createTenant();
    const envelopes = await Promise.all(Array.from({ length: 8 }, (_, i) => encrypt(id, `m${i}`)));
    expect(await versionsOf(id)).toEqual([1]);
    for (const [i, e] of envelopes.entries())
      expect((await decrypt(id, e)).toString()).toBe(`m${i}`);
  });

  it('concurrent rotations give unique monotonic versions and lose no key', async () => {
    const id = await createTenant();
    const encrypted = await encrypt(id, 'before');
    const versions = await Promise.all(
      Array.from({ length: 8 }, () => withTenant(id, (tx) => service.rotate(tx, id))),
    );
    expect([...versions].sort((x, y) => x - y)).toEqual([2, 3, 4, 5, 6, 7, 8, 9]);
    expect(await versionsOf(id)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
    expect((await decrypt(id, encrypted)).toString()).toBe('before');
  });

  it('rolled-back initialization and rotation leave nothing, and nothing is cached', async () => {
    const id = await createTenant();
    const rollback = new Error('rollback');
    let lost: Buffer | undefined;
    await expect(
      withTenant(id, async (tx) => {
        lost = await service.encrypt(tx, id, ROW, new Sensitive(Buffer.from(SENTINEL)));
        throw rollback;
      }),
    ).rejects.toBe(rollback);
    expect(await versionsOf(id)).toEqual([]);

    // Version 1 is created again with a fresh DEK: the rolled-back ciphertext must not decrypt.
    const kept = await encrypt(id, 'kept');
    expect(lost!.readUInt32BE(0)).toBe(1);
    await expectCode(() => decrypt(id, lost!), CryptoError, 'CRYPTO_AUTH_FAILED');

    let lostV2: Buffer | undefined;
    await expect(
      withTenant(id, async (tx) => {
        expect(await service.rotate(tx, id)).toBe(2);
        lostV2 = await service.encrypt(tx, id, ROW, new Sensitive(Buffer.from(SENTINEL)));
        throw rollback;
      }),
    ).rejects.toBe(rollback);
    expect(await versionsOf(id)).toEqual([1]);
    await expectCode(() => decrypt(id, lostV2!), CryptoError, 'CRYPTO_KEY_VERSION_UNKNOWN');
    expect(await withTenant(id, (tx) => service.rotate(tx, id))).toBe(2);
    await expectCode(() => decrypt(id, lostV2!), CryptoError, 'CRYPTO_AUTH_FAILED');
    expect((await decrypt(id, kept)).toString()).toBe('kept');
  });
});
