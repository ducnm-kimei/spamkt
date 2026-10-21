// KeyProvider over the validated configuration: Nest injection by the abstract token, version
// handling, defensive copies, and that neither the provider nor its errors disclose the master key.
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inspect } from 'node:util';
import 'reflect-metadata';
import { Injectable, Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { afterAll, describe, expect, it } from 'vitest';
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

describe('ConfigKeyProvider with a retained keyring', () => {
  // Fake retained 32-byte master keys (test only).
  const OLD_TEXT = 'sentinel-Retained-Key-1-01234567';
  const MID_TEXT = 'sentinel-Retained-Key-2-01234567';
  const LEAKS = [OLD_TEXT, MID_TEXT].flatMap((text) => {
    const bytes = Buffer.from(text);
    return [text, bytes.toString('base64'), bytes.toString('hex')];
  });
  const dir = mkdtempSync(join(tmpdir(), 'spamkt-keyring-'));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  const ringPath = join(dir, 'keyring.json');
  writeFileSync(
    ringPath,
    JSON.stringify({
      '1': Buffer.from(OLD_TEXT).toString('base64'),
      '2': Buffer.from(MID_TEXT).toString('base64'),
    }),
    { mode: 0o600 },
  );
  const ringConfig = loadApiConfig({
    NODE_ENV: 'test',
    DB_HOST: 'db',
    DB_NAME: 'spamkt',
    DB_PASSWORD: 'unused-by-provider',
    CRYPTO_MASTER_KEY: KEY,
    CRYPTO_MASTER_KEY_VERSION: '3',
    CRYPTO_MASTER_KEYRING_FILE: ringPath,
  });
  const provider = new ConfigKeyProvider(ringConfig);

  it('wraps only with the current version and serves the retained ones by version', async () => {
    expect(provider.currentVersion()).toBe(3);
    expect((await provider.masterKey(3)).toString()).toBe(KEY_TEXT);
    expect((await provider.masterKey(1)).toString()).toBe(OLD_TEXT);
    expect((await provider.masterKey(2)).toString()).toBe(MID_TEXT);
  });

  it('fingerprints every retained key with its own key check value', async () => {
    expect(await provider.fingerprint(1)).toBe(keyCheckValue(Buffer.from(OLD_TEXT)));
    expect(await provider.fingerprint(2)).toBe(keyCheckValue(Buffer.from(MID_TEXT)));
    expect(await provider.fingerprint(3)).toBe(keyCheckValue(Buffer.from(KEY_TEXT)));
    const all = await Promise.all([1, 2, 3].map((v) => provider.fingerprint(v)));
    expect(new Set(all).size).toBe(3);
  });

  it('hands out a fresh own-allocation copy of a retained key every time', async () => {
    const first = await provider.masterKey(1);
    expect({ length: first.length, bytes: first.buffer.byteLength }).toEqual({
      length: 32,
      bytes: 32,
    });
    first.fill(0);
    expect((await provider.masterKey(1)).toString()).toBe(OLD_TEXT);
    expect(await provider.masterKey(1)).not.toBe(await provider.masterKey(1));
  });

  it('zeroes every copy it fingerprints in the constructor', () => {
    const copies: Buffer[] = [];
    const track = (copy: Buffer | undefined) => {
      if (copy !== undefined) copies.push(copy);
      return copy;
    };
    const crypto = {
      ...ringConfig.crypto,
      masterKey: () => track(ringConfig.crypto.masterKey())!,
      historicalMasterKey: (v: number) => track(ringConfig.crypto.historicalMasterKey(v)),
    };
    new ConfigKeyProvider({ ...ringConfig, crypto });
    expect(copies).toHaveLength(3);
    for (const copy of copies) expect(copy.every((byte) => byte === 0)).toBe(true);
  });

  it('refuses a config that lists a retained version it cannot serve', () => {
    const crypto = { ...ringConfig.crypto, historicalMasterKey: () => undefined };
    expect(() => new ConfigKeyProvider({ ...ringConfig, crypto })).toThrow(KeyProviderError);
  });

  it.each([0, 4, 5, Number.NaN])('rejects version %s, absent from the keyring', async (v) => {
    for (const call of [() => provider.masterKey(v), () => provider.fingerprint(v)]) {
      const error = await call().then(
        () => undefined,
        (e: unknown) => e,
      );
      expect(error).toBeInstanceOf(KeyProviderError);
      expect(error).toMatchObject({ code: 'CRYPTO_MASTER_KEY_UNKNOWN' });
      const text = `${JSON.stringify(error)}${String(error)}${inspect(error, { showHidden: true })}`;
      for (const leak of [...LEAKS, ...KEY_FORMS]) expect(text).not.toContain(leak);
    }
  });

  it('never discloses a retained key through JSON, spreads, keys or inspection', () => {
    const texts = [
      JSON.stringify(provider),
      JSON.stringify({ ...provider }),
      `${Object.keys(provider).join()}${Object.getOwnPropertyNames(provider).join()}`,
      inspect(provider, { depth: 10, showHidden: true }),
      inspect(provider, { depth: 10, showHidden: true, customInspect: false }),
    ];
    for (const text of texts) for (const leak of LEAKS) expect(text).not.toContain(leak);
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
