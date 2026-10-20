// KeyProvider over the validated configuration: Nest injection by the abstract token, version
// handling, defensive copies, and that neither the provider nor its errors disclose the master key.
import { inspect } from 'node:util';
import 'reflect-metadata';
import { Injectable, Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { describe, expect, it } from 'vitest';
import { ApiConfigModule, loadApiConfig } from '../../src/platform/config/config.module.js';
import {
  ConfigKeyProvider,
  KEY_PROVIDER,
  KeyProvider,
  KeyProviderError,
  dekCheckValue,
  keyCheckValue,
} from '../../src/platform/crypto/key-provider.js';

// Fake 32-byte master key (test only).
const KEY_TEXT = 'sentinel-Master-Key-7c1d-0123456';
const KEY = Buffer.from(KEY_TEXT).toString('base64');
const KEY_FORMS = [KEY_TEXT, KEY, Buffer.from(KEY_TEXT).toString('hex')];

const config = loadApiConfig({
  NODE_ENV: 'test', // inline keys are development/test only
  DB_HOST: 'db',
  DB_NAME: 'spamkt',
  DB_PASSWORD: 'unused-by-provider',
  CRYPTO_MASTER_KEY: KEY,
  CRYPTO_MASTER_KEY_VERSION: '3',
});

describe('ConfigKeyProvider', () => {
  const provider = new ConfigKeyProvider(config);

  it('serves the configured key under its version', async () => {
    expect(provider.currentVersion()).toBe(3);
    const key = await provider.masterKey(3);
    expect(key.toString()).toBe(KEY_TEXT);
    expect(key).toHaveLength(32);
    // Its own allocation, not a slice of Node's shared Buffer pool.
    expect(key.buffer.byteLength).toBe(32);
  });

  it('zeroes the copy it fingerprints in the constructor', () => {
    const copies: Buffer[] = [];
    const masterKey = () => {
      const copy = config.crypto.masterKey();
      copies.push(copy);
      return copy;
    };
    const spied = new ConfigKeyProvider({ ...config, crypto: { ...config.crypto, masterKey } });
    expect(spied.currentVersion()).toBe(3);
    expect(copies).toHaveLength(1);
    expect(copies[0]?.every((byte) => byte === 0)).toBe(true);
  });

  it('returns a fresh copy each time, so zeroing one never affects the next', async () => {
    const first = await provider.masterKey(3);
    first.fill(0);
    expect((await provider.masterKey(3)).toString()).toBe(KEY_TEXT);
    expect(await provider.masterKey(3)).not.toBe(await provider.masterKey(3));
  });

  it.each([0, 1, 2, 4, Number.NaN])('rejects unknown version %s with a stable code', async (v) => {
    const error = await provider.masterKey(v).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(KeyProviderError);
    expect(error).toMatchObject({ code: 'CRYPTO_MASTER_KEY_UNKNOWN' });
    expect(String(error)).toMatch(/configured for the requested version/);
    const text = `${JSON.stringify(error)}${String(error)}${inspect(error, { showHidden: true })}`;
    for (const form of KEY_FORMS) expect(text).not.toContain(form);
  });

  it('never discloses the key through JSON, spreads, keys or inspection', () => {
    const texts = [
      JSON.stringify(provider),
      JSON.stringify({ nested: { provider } }),
      JSON.stringify({ ...provider }),
      String(provider),
      `${Object.keys(provider).join()}${Object.getOwnPropertyNames(provider).join()}`,
      inspect(provider, { depth: 10, showHidden: true }),
      inspect(provider, { depth: 10, showHidden: true, customInspect: false }),
    ];
    for (const text of texts) for (const form of KEY_FORMS) expect(text).not.toContain(form);
    expect(JSON.parse(JSON.stringify(provider))).toEqual({ provider: 'config', version: 3 });
  });
});

describe('fingerprint (key check value)', () => {
  const withKey = (text: string, version = '3') =>
    new ConfigKeyProvider(
      loadApiConfig({
        NODE_ENV: 'test', // inline keys are development/test only
        DB_HOST: 'db',
        DB_NAME: 'spamkt',
        DB_PASSWORD: 'unused-by-provider',
        CRYPTO_MASTER_KEY: Buffer.from(text).toString('base64'),
        CRYPTO_MASTER_KEY_VERSION: version,
      }),
    );

  it('is stable for the same key, whatever the version', async () => {
    const kcv = await withKey(KEY_TEXT).fingerprint(3);
    expect(kcv).toMatch(/^[0-9a-f]{16}$/);
    expect(await withKey(KEY_TEXT).fingerprint(3)).toBe(kcv);
    expect(await withKey(KEY_TEXT, '7').fingerprint(7)).toBe(kcv);
    expect(keyCheckValue(Buffer.from(KEY_TEXT))).toBe(kcv);
  });

  it('differs for a different key under the same version', async () => {
    const other = await withKey('sentinel-Other-Key-0000-01234567').fingerprint(3);
    expect(other).not.toBe(await withKey(KEY_TEXT).fingerprint(3));
  });

  it('never equals or contains the key bytes in any encoding', async () => {
    const kcv = await withKey(KEY_TEXT).fingerprint(3);
    const key = Buffer.from(KEY_TEXT);
    for (const form of [...KEY_FORMS, key.subarray(0, 8).toString('hex')]) {
      expect(form).not.toContain(kcv);
      expect(kcv).not.toContain(form);
    }
  });

  it('dekCheckValue: deterministic 8-byte hex, domain-separated from the master-key KCV', () => {
    const dek = Buffer.from(KEY_TEXT);
    const value = dekCheckValue(dek);
    expect(value).toMatch(/^[0-9a-f]{16}$/);
    expect(dekCheckValue(Buffer.from(KEY_TEXT))).toBe(value);
    expect(value).not.toBe(keyCheckValue(dek));
    expect(dekCheckValue(Buffer.from('sentinel-Other-Key-0000-01234567'))).not.toBe(value);
    expect(dek.toString('hex')).not.toContain(value);
  });

  it('rejects an unknown version like masterKey', async () => {
    await expect(withKey(KEY_TEXT).fingerprint(1)).rejects.toMatchObject({
      code: 'CRYPTO_MASTER_KEY_UNKNOWN',
    });
  });

  it('has a stable mismatch error code for S0-06b', () => {
    const error = new KeyProviderError('CRYPTO_MASTER_KEY_MISMATCH');
    expect(error.message).toMatch(/does not match/);
  });
});

describe('KEY_PROVIDER (Nest)', () => {
  it('injects the configured provider through the abstract KeyProvider token', async () => {
    @Injectable()
    class Consumer {
      constructor(readonly keys: KeyProvider) {}
    }
    @Module({ providers: [KEY_PROVIDER, Consumer] })
    class Feature {}

    const app = await NestFactory.createApplicationContext(
      { module: Feature, imports: [ApiConfigModule.forRoot(config)] },
      { logger: false, abortOnError: false },
    );
    try {
      const keys = app.get(Consumer).keys;
      expect(keys).toBeInstanceOf(ConfigKeyProvider);
      expect(keys).toBe(app.get(KeyProvider));
      expect((await keys.masterKey(keys.currentVersion())).toString()).toBe(KEY_TEXT);
    } finally {
      await app.close();
    }
  });
});
