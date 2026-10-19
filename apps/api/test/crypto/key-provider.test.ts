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
} from '../../src/platform/crypto/key-provider.js';

// Fake 32-byte master key (test only).
const KEY_TEXT = 'sentinel-Master-Key-7c1d-0123456';
const KEY = Buffer.from(KEY_TEXT).toString('base64');
const KEY_FORMS = [KEY_TEXT, KEY, Buffer.from(KEY_TEXT).toString('hex')];

const config = loadApiConfig({
  NODE_ENV: 'production',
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
