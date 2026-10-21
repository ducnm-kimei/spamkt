// Master-key change with a retained keyring (S0-06e2) against the Compose Postgres as spa_app:
// real ConfigKeyProvider instances loaded through loadApiConfig, the keyring from a file as in
// production. Data stored under master 1 stays readable (and phone lookup stable) once master 2 is
// current and master 1 is retained; without it the error is CRYPTO_MASTER_KEY_UNKNOWN, with other
// material under version 1 it is CRYPTO_MASTER_KEY_MISMATCH. No rewrap, no extra grant: reading old
// data works in a READ ONLY transaction.
//
// Leftover rows: as in crypto.integration.test.ts (spa_app cannot delete tenant keys).
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inspect } from 'node:util';
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, describe, expect, it } from 'vitest';
import { tenants } from '../../src/db/schema/index.js';
import { loadApiConfig } from '../../src/platform/config/config.module.js';
import { CryptoService } from '../../src/platform/crypto/crypto.service.js';
import { CryptoError } from '../../src/platform/crypto/envelope.js';
import { ConfigKeyProvider } from '../../src/platform/crypto/key-provider.js';
import { Sensitive } from '../../src/platform/crypto/sensitive.js';
import { TenantKeyRepository } from '../../src/platform/crypto/tenant-key.repository.js';
import { closeDatabase, withTenant } from '../../src/platform/db/index.js';
import { failureOf } from '../support/db.js';

// Fake 32-byte master keys (test only).
const MASTER_1 = 'test-only-master-key-s0-06e2-v01';
const MASTER_2 = 'test-only-master-key-s0-06e2-v02';
const IMPOSTOR = 'test-only-master-key-s0-06e2-bad';
const SENTINEL = 'SENTINEL-cookie-zalo-s0-06e2-0987';
const PHONE = '0987654321';
const ROW = `channel_accounts.session_enc:${uuidv7()}`;
const repo = new TenantKeyRepository();
const b64 = (text: string) => Buffer.from(text).toString('base64');

const dir = mkdtempSync(join(tmpdir(), 'spamkt-keyring-it-'));
afterAll(async () => {
  rmSync(dir, { recursive: true, force: true });
  await closeDatabase();
});
let files = 0;
function keyringFile(ring: Record<string, string>): string {
  const path = join(dir, `keyring-${++files}.json`);
  writeFileSync(path, JSON.stringify(ring), { mode: 0o600 });
  return path;
}

/** A fresh process's view: a new provider (and service) loaded from the environment. */
function serviceWith(master: string, version: number, keyring?: string): CryptoService {
  const config = loadApiConfig({
    NODE_ENV: 'test',
    DB_HOST: 'db',
    DB_NAME: 'spamkt',
    DB_PASSWORD: 'unused-by-crypto',
    CRYPTO_MASTER_KEY: b64(master),
    CRYPTO_MASTER_KEY_VERSION: String(version),
    CRYPTO_MASTER_KEYRING_FILE: keyring,
  });
  return new CryptoService(new ConfigKeyProvider(config), repo);
}

async function createTenant(): Promise<string> {
  const id = uuidv7();
  await withTenant(id, async (tx) => {
    await tx.insert(tenants).values({ id, tenantId: id, name: `keyring ${id}` });
  });
  return id;
}
const encrypt = (svc: CryptoService, id: string, text: string) =>
  withTenant(id, (tx) => svc.encrypt(tx, id, ROW, new Sensitive(Buffer.from(text))));
const decryptIn = (svc: CryptoService, id: string, envelope: Buffer, readOnly = false) =>
  withTenant(id, async (tx) => {
    if (readOnly) await tx.execute(sql`SET TRANSACTION READ ONLY`);
    return (await svc.decrypt(tx, id, ROW, envelope)).reveal().toString();
  });
const index = (svc: CryptoService, id: string) =>
  withTenant(id, (tx) => svc.blindIndex(tx, id, new Sensitive(PHONE)));
const masterVersions = (id: string) =>
  withTenant(id, async (tx) => (await repo.listVersions(tx, id)).map((k) => k.masterKeyVersion));

async function expectCode(run: () => Promise<unknown>, code: string) {
  const error = await failureOf(run);
  expect(error).toBeInstanceOf(CryptoError);
  expect(error).toMatchObject({ code });
  const text = `${String(error)}${JSON.stringify(error)}${inspect(error, { showHidden: true })}`;
  for (const leak of [
    SENTINEL,
    PHONE,
    MASTER_1,
    MASTER_2,
    IMPOSTOR,
    b64(MASTER_1),
    b64(MASTER_2),
  ]) {
    expect(text).not.toContain(leak);
  }
}

describe('master-key change with a retained keyring', () => {
  it('keeps old data readable and the phone lookup stable, also after a restart', async () => {
    const id = await createTenant();
    const before = serviceWith(MASTER_1, 1);
    const old = await encrypt(before, id, SENTINEL);
    const token = await index(before, id);
    expect(token).toMatch(/^[0-9a-f]{64}$/);

    // Separate deployment job: master 2 current, master 1 retained in the keyring file.
    const ring = keyringFile({ '1': b64(MASTER_1) });
    const after = serviceWith(MASTER_2, 2, ring);
    expect(await decryptIn(after, id, old, true)).toBe(SENTINEL);
    const fresh = await encrypt(after, id, `${SENTINEL}-v2`);
    // New keys are wrapped only with the current master; the old DEK keeps master 1.
    expect(await masterVersions(id)).toEqual([1, 2]);
    expect(await index(after, id)).toBe(token);

    const restarted = serviceWith(MASTER_2, 2, ring);
    expect(await decryptIn(restarted, id, old, true)).toBe(SENTINEL);
    expect(await decryptIn(restarted, id, fresh, true)).toBe(`${SENTINEL}-v2`);
    expect(await index(restarted, id)).toBe(token);

    // Rolling back to a master-1-only process after master-2 writes is unsafe (lifecycle doc).
    await expectCode(() => decryptIn(before, id, fresh), 'CRYPTO_MASTER_KEY_UNKNOWN');
  });

  it('fails with CRYPTO_MASTER_KEY_UNKNOWN when the referenced master is not retained', async () => {
    const id = await createTenant();
    const old = await encrypt(serviceWith(MASTER_1, 1), id, SENTINEL);
    const forgot = serviceWith(MASTER_2, 2);
    await expectCode(() => decryptIn(forgot, id, old, true), 'CRYPTO_MASTER_KEY_UNKNOWN');
    await expectCode(() => index(forgot, id), 'CRYPTO_MASTER_KEY_UNKNOWN');
    const otherVersion = serviceWith(MASTER_2, 3, keyringFile({ '2': b64(IMPOSTOR) }));
    await expectCode(() => decryptIn(otherVersion, id, old, true), 'CRYPTO_MASTER_KEY_UNKNOWN');
    expect(await masterVersions(id)).toEqual([1]);
  });

  it('fails with CRYPTO_MASTER_KEY_MISMATCH when other material is retained under the version', async () => {
    const id = await createTenant();
    const old = await encrypt(serviceWith(MASTER_1, 1), id, SENTINEL);
    const replaced = serviceWith(MASTER_2, 2, keyringFile({ '1': b64(IMPOSTOR) }));
    await expectCode(() => decryptIn(replaced, id, old, true), 'CRYPTO_MASTER_KEY_MISMATCH');
    await expectCode(() => index(replaced, id), 'CRYPTO_MASTER_KEY_MISMATCH');
    expect(await masterVersions(id)).toEqual([1]);
  });
});
