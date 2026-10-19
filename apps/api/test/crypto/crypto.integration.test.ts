// CryptoService (S0-06c) against the Compose Postgres as spa_app. Every call runs inside the
// caller's withTenant transaction; fixtures are created through withTenant and removed afterwards.
// Covers: round trips, rotation keeping old ciphertext readable, exact-version decryption, wrong
// master key / DEK, tenant-swapped envelopes, blind indexes, concurrent first use and rotation,
// rollback and the absence of any process-local key cache.
//
// Interim (owner decision on #23/#24): spa_app may still INSERT/DELETE tenants; S0-09 changes that.
import { randomBytes } from 'node:crypto';
import { inspect } from 'node:util';
import { eq } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { tenantEncryptionKeys, tenants } from '../../src/db/schema/index.js';
import { loadApiConfig } from '../../src/platform/config/config.module.js';
import { CryptoService } from '../../src/platform/crypto/crypto.service.js';
import { CryptoError } from '../../src/platform/crypto/envelope.js';
import {
  ConfigKeyProvider,
  KeyProvider,
  KeyProviderError,
} from '../../src/platform/crypto/key-provider.js';
import { Sensitive } from '../../src/platform/crypto/sensitive.js';
import { TenantKeyRepository } from '../../src/platform/crypto/tenant-key.repository.js';
import { closeDatabase, withTenant } from '../../src/platform/db/index.js';
import { failureOf } from '../support/db.js';

const SENTINEL = 'SENTINEL-cookie-zalo-0987654321';
const repo = new TenantKeyRepository();

function providerWith(keyText: string): ConfigKeyProvider {
  return new ConfigKeyProvider(
    loadApiConfig({
      NODE_ENV: 'test',
      DB_HOST: 'db',
      DB_NAME: 'spamkt',
      DB_PASSWORD: 'unused-by-crypto',
      CRYPTO_MASTER_KEY: Buffer.from(keyText).toString('base64'),
      CRYPTO_MASTER_KEY_VERSION: '1',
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
const encrypt = (id: string, text: string | Buffer, svc = service) =>
  withTenant(id, (tx) => svc.encrypt(tx, id, new Sensitive(Buffer.from(text))));
const decrypt = (id: string, envelope: Buffer, svc = service) =>
  withTenant(id, async (tx) => (await svc.decrypt(tx, id, envelope)).reveal());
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

afterEach(async () => {
  const ids = created.splice(0);
  await Promise.all(
    ids.map((id) =>
      withTenant(id, async (tx) => {
        await tx.delete(tenantEncryptionKeys).where(eq(tenantEncryptionKeys.tenantId, id));
        await tx.delete(tenants).where(eq(tenants.id, id));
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
      const envelope = await service.encrypt(tx, id, new Sensitive(Buffer.from(SENTINEL)));
      return (await service.decrypt(tx, id, envelope)).reveal().toString();
    });
    expect(out).toBe(SENTINEL);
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
    await expectCode(
      () => decrypt(id, envelope, other),
      KeyProviderError,
      'CRYPTO_MASTER_KEY_MISMATCH',
    );
  });

  it('rejects a wrong master key that passes the fingerprint (wrapped DEK fails)', async () => {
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
      'CRYPTO_DEK_UNWRAP_FAILED',
    );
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
    await expectCode(
      () => decrypt(id, envelope, v2),
      KeyProviderError,
      'CRYPTO_MASTER_KEY_UNKNOWN',
    );
  });

  it('refuses a tenant id that is not the transaction tenant', async () => {
    const [a, b] = [await createTenant(), await createTenant()];
    const error = await failureOf(() =>
      withTenant(a, (tx) => service.encrypt(tx, b, new Sensitive(Buffer.from(SENTINEL)))),
    );
    expect(error).toMatchObject({ code: 'TENANT_KEY_CONTEXT_MISMATCH' });
    expect(await versionsOf(b)).toEqual([]);
  });
});

describe('blindIndex', () => {
  it('is equal within a tenant, different across tenants, and stable after rotation', async () => {
    const [a, b] = [await createTenant(), await createTenant()];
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
        lost = await service.encrypt(tx, id, new Sensitive(Buffer.from(SENTINEL)));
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
        lostV2 = await service.encrypt(tx, id, new Sensitive(Buffer.from(SENTINEL)));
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
