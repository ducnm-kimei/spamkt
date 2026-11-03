import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  aad,
  CryptoError,
  dekCheckValue,
  DEV_MASTER_KEY,
  keyCheckValue,
  type MasterKeySource,
  open,
  openStoredDek,
  parseCryptoConfig,
  readKeyVersion,
  seal,
} from './index.ts';

const tenantId = '11111111-1111-4111-8111-111111111111';
const rowId = '22222222-2222-4222-8222-222222222222';
const context = {
  purpose: 'data' as const,
  tenantId,
  binding: `channel_accounts.session_enc:${rowId}`,
};

// Each UTF-8 ASCII part has a uint32 BE length: label 18 (0x12), purpose 4,
// tenant 36 (0x24), version 1, binding 29 + 36 = 65 (0x41).
// Hex bytes are written out independently of aad()/lengthPrefixed().
const AAD_HEX =
  '000000127370616d6b742d656e76656c6f70652d7631' +
  '0000000464617461' +
  '0000002431313131313131312d313131312d343131312d383131312d313131313131313131313131' +
  '0000000131' +
  '000000416368616e6e656c5f6163636f756e74732e73657373696f6e5f656e633a' +
  '32323232323232322d323232322d343232322d383232322d323232323232323232323232';

function expectCode(work: () => unknown, code: CryptoError['code']) {
  expect(work).toThrow(CryptoError);
  expect(work).toThrow(expect.objectContaining({ code }));
}

describe('shared envelope codec', () => {
  it('keeps the fixed AAD vector and round-trips a fixed key', () => {
    expect(aad(context, 1).toString('hex')).toBe(AAD_HEX);
    const key = Buffer.alloc(32, 7);
    const plaintext = Buffer.from('test-only session');
    const envelope = seal(key, { ...context, keyVersion: 1 }, plaintext);
    expect(readKeyVersion(envelope)).toBe(1);
    expect(open(key, context, envelope)).toEqual(plaintext);
    key.fill(0);
  });

  it('rejects another binding, another tenant and a truncated envelope', () => {
    const key = Buffer.alloc(32, 7);
    const envelope = seal(key, { ...context, keyVersion: 1 }, Buffer.from('session'));
    for (const changed of [
      { ...context, binding: `channel_accounts.session_enc:${tenantId}` },
      { ...context, tenantId: rowId },
    ]) {
      expectCode(() => open(key, changed, envelope), 'CRYPTO_AUTH_FAILED');
    }
    expectCode(() => open(key, context, envelope.subarray(0, 12)), 'CRYPTO_ENVELOPE_MALFORMED');
    key.fill(0);
  });
});

function storedFixture() {
  const master = Buffer.alloc(32, 7);
  const dek = Buffer.alloc(32, 9);
  const record = {
    keyVersion: 1,
    masterKeyVersion: 2,
    masterKeyKcv: keyCheckValue(master),
    dekKcv: dekCheckValue(dek),
    wrappedDek: seal(
      master,
      {
        purpose: 'dek',
        tenantId,
        keyVersion: 1,
        binding: 'tenant_encryption_keys.wrapped_dek_enc:1',
      },
      dek,
    ),
  };
  master.fill(0);
  const material = new Uint8Array(32).fill(7);
  const source: MasterKeySource = {
    currentVersion: () => 2,
    masterKey: () => Promise.resolve(material),
    fingerprint: () => Promise.resolve(record.masterKeyKcv),
  };
  return { source, record, dek, material };
}

describe('openStoredDek', () => {
  it('opens a stored DEK and wipes the provider Uint8Array', async () => {
    const { source, record, dek, material } = storedFixture();
    const opened = await openStoredDek(source, tenantId, record);
    expect(opened).toEqual(dek);
    expect(material).toEqual(new Uint8Array(32));
    opened.fill(0);
    dek.fill(0);
  });

  it.each([
    ['fingerprint', 'CRYPTO_MASTER_KEY_MISMATCH'],
    ['malformed fingerprint', 'CRYPTO_MASTER_KEY_INVALID'],
    ['short key', 'CRYPTO_MASTER_KEY_INVALID'],
    ['wrong key', 'CRYPTO_MASTER_KEY_MISMATCH'],
    ['DEK KCV', 'CRYPTO_DEK_UNWRAP_FAILED'],
  ] as const)('rejects %s', async (fault, code) => {
    const { source, record, dek } = storedFixture();
    const short = new Uint8Array(31).fill(7);
    if (fault === 'fingerprint') source.fingerprint = () => Promise.resolve('0000000000000000');
    if (fault === 'malformed fingerprint') source.fingerprint = () => Promise.resolve('invalid');
    if (fault === 'short key') source.masterKey = () => Promise.resolve(short);
    if (fault === 'wrong key') source.masterKey = () => Promise.resolve(Buffer.alloc(32, 8));
    if (fault === 'DEK KCV') record.dekKcv = '0000000000000000';
    const failure = openStoredDek(source, tenantId, record);
    await expect(failure).rejects.toBeInstanceOf(CryptoError);
    await expect(failure).rejects.toMatchObject({ code });
    if (fault === 'short key') expect(short).toEqual(new Uint8Array(31));
    dek.fill(0);
  });
});

describe('shared master-key loader', () => {
  it('keeps the development fallback', () => {
    const result = parseCryptoConfig({}, false);
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error('expected development config');
    const key = result.value.masterKey();
    expect(key.toString('base64')).toBe(DEV_MASTER_KEY);
    key.fill(0);
  });

  it('refuses production inline keys and public dev keys from a file', () => {
    expect(parseCryptoConfig({ CRYPTO_MASTER_KEY: DEV_MASTER_KEY }, true)).toMatchObject({
      ok: false,
      invalid: ['CRYPTO_MASTER_KEY'],
    });
    const dir = mkdtempSync(join(tmpdir(), 'shared-crypto-'));
    try {
      const path = join(dir, 'public-dev-key');
      writeFileSync(path, DEV_MASTER_KEY);
      expect(
        parseCryptoConfig({ CRYPTO_MASTER_KEY_FILE: path, CRYPTO_MASTER_KEY_VERSION: '1' }, true),
      ).toMatchObject({ ok: false, invalid: ['CRYPTO_MASTER_KEY_FILE'] });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
