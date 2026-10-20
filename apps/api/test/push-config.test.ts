// Development-only VAPID configuration (S0-11a): optional, validated, private key file-only, never
// read outside development and never serialised. Keys are generated locally; nothing contacts a
// push service.
import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inspect } from 'node:util';
import { afterAll, describe, expect, it, vi } from 'vitest';
import {
  ApiConfigModule,
  ConfigError,
  type Env,
  loadApiConfig,
} from '../src/platform/config/config.module.js';
import { parsePushConfig } from '../src/platform/config/push.js';

function vapidPair(): { publicKey: string; privateKey: string } {
  const jwk = generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).privateKey.export({
    format: 'jwk',
  });
  const point = Buffer.concat([
    Buffer.from([4]),
    Buffer.from(jwk.x as string, 'base64url'),
    Buffer.from(jwk.y as string, 'base64url'),
  ]);
  return { publicKey: point.toString('base64url'), privateKey: jwk.d as string };
}

const PAIR = vapidPair();
const OTHER = vapidPair();
const dir = mkdtempSync(join(tmpdir(), 'spamkt-vapid-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const file = (name: string, content: string) => {
  const path = join(dir, name);
  writeFileSync(path, content, { mode: 0o600 });
  return path;
};
const PRIVATE_FILE = file('vapid-private', `${PAIR.privateKey}\n`);

const base: Env = { NODE_ENV: 'development', DB_PASSWORD: 'db-dev' };
const push: Env = {
  PUSH_VAPID_PUBLIC_KEY: PAIR.publicKey,
  PUSH_VAPID_SUBJECT: 'mailto:dev@example.com',
  PUSH_VAPID_PRIVATE_KEY_FILE: PRIVATE_FILE,
};

function configError(env: Env): ConfigError {
  try {
    loadApiConfig(env);
  } catch (error) {
    expect(error).toBeInstanceOf(ConfigError);
    const text = `${(error as Error).message} ${JSON.stringify(error)} ${inspect(error)}`;
    for (const secret of [PAIR.privateKey, OTHER.privateKey]) expect(text).not.toContain(secret);
    return error as ConfigError;
  }
  throw new Error('expected a ConfigError');
}

describe('loadApiConfig: development VAPID', () => {
  it('starts without push when nothing is set', () => {
    expect(loadApiConfig(base).push).toBeUndefined();
    expect(loadApiConfig({ ...base, PUSH_VAPID_PUBLIC_KEY: '' }).push).toBeUndefined();
  });

  it('reads the public key, subject and private key file (trimmed)', () => {
    const config = loadApiConfig({ ...base, ...push, PUSH_VAPID_SUBJECT: ' https://spa.example ' });
    expect({ ...config.push, privateKey: config.push?.privateKey() }).toEqual({
      publicKey: PAIR.publicKey,
      subject: 'https://spa.example',
      privateKey: PAIR.privateKey,
    });
  });

  it('keeps the private key out of JSON, inspect, copies and the Nest provider value', () => {
    const config = loadApiConfig({ ...base, ...push });
    const module = ApiConfigModule.forRoot(config);
    const provided = (module.providers?.[0] as { useValue: typeof config }).useValue;
    expect(Object.isFrozen(provided.push)).toBe(true);
    expect(provided.push?.privateKey()).toBe(PAIR.privateKey);
    const copies = [
      JSON.stringify(config),
      JSON.stringify({ ...config.push }),
      inspect(config, { depth: 10, showHidden: true }),
      inspect(provided, { depth: 10, showHidden: true }),
      String(config.push?.privateKey),
    ];
    for (const text of copies) expect(text).not.toContain(PAIR.privateKey);
  });

  it.each([
    ['PUSH_VAPID_PUBLIC_KEY', ['PUSH_VAPID_SUBJECT', 'PUSH_VAPID_PRIVATE_KEY_FILE']],
    ['PUSH_VAPID_SUBJECT', ['PUSH_VAPID_PUBLIC_KEY']],
    ['PUSH_VAPID_PRIVATE_KEY_FILE', ['PUSH_VAPID_SUBJECT']],
  ])('lists the missing names of a partial set (%s set)', (_c, absent) => {
    const env: Record<string, string | undefined> = { ...base, ...push };
    for (const name of absent) env[name] = '';
    const error = configError(env);
    expect({ missing: error.missing, invalid: error.invalid }).toEqual({
      missing: absent,
      invalid: [],
    });
  });

  it.each([
    ['padded', `${PAIR.publicKey}=`],
    ['standard base64 alphabet', Buffer.from(PAIR.publicKey, 'base64url').toString('base64')],
    ['too short', PAIR.publicKey.slice(0, 86)],
    ['compressed-point prefix', Buffer.alloc(65, 2).toString('base64url')],
  ])('rejects a %s public key, naming it only', (_c, value) => {
    const error = configError({ ...base, ...push, PUSH_VAPID_PUBLIC_KEY: value });
    expect(error.invalid).toEqual(['PUSH_VAPID_PUBLIC_KEY']);
    expect(error.message).not.toContain(value);
  });

  it.each(['dev@example.com', 'mailto:nobody', 'http://spa.example', 'https://u:p@spa.example'])(
    'rejects the subject %j',
    (subject) => {
      expect(configError({ ...base, ...push, PUSH_VAPID_SUBJECT: subject }).invalid).toEqual([
        'PUSH_VAPID_SUBJECT',
      ]);
    },
  );

  it.each([
    ['a missing file', () => join(dir, 'missing')],
    ['a directory', () => dir],
    ['a malformed key', () => file('malformed', 'not-a-key')],
    ['a zero scalar', () => file('zero', Buffer.alloc(32).toString('base64url'))],
    ['an oversized file', () => file('large', `${PAIR.privateKey}\n${'x'.repeat(2048)}`)],
  ])('rejects %s as PUSH_VAPID_PRIVATE_KEY_FILE without fs details', (_c, path) => {
    const location = path();
    const error = configError({ ...base, ...push, PUSH_VAPID_PRIVATE_KEY_FILE: location });
    expect(error.invalid).toEqual(['PUSH_VAPID_PRIVATE_KEY_FILE']);
    expect(error.message).not.toMatch(/ENOENT|EISDIR|spamkt-vapid/);
  });

  it('rejects a private key that does not belong to the public key', () => {
    const mismatched = file('other', OTHER.privateKey);
    const error = configError({ ...base, ...push, PUSH_VAPID_PRIVATE_KEY_FILE: mismatched });
    expect(error.invalid).toEqual(['PUSH_VAPID_PRIVATE_KEY_FILE']);
    expect(error.message).toContain(
      'PUSH_VAPID_PRIVATE_KEY_FILE (does not match PUSH_VAPID_PUBLIC_KEY)',
    );
  });

  it.each(['development', 'test', 'production'])(
    'refuses and scrubs an inline PUSH_VAPID_PRIVATE_KEY (NODE_ENV=%s)',
    (nodeEnv) => {
      const env: Record<string, string | undefined> = {
        ...base,
        NODE_ENV: nodeEnv,
        PUSH_VAPID_PRIVATE_KEY: PAIR.privateKey,
      };
      const error = (() => {
        try {
          loadApiConfig(env, { scrubSecrets: true });
        } catch (caught) {
          return caught as ConfigError;
        }
        throw new Error('expected a ConfigError');
      })();
      expect(error.invalid).toContain('PUSH_VAPID_PRIVATE_KEY');
      expect(error.message).toContain(
        'PUSH_VAPID_PRIVATE_KEY (only PUSH_VAPID_PRIVATE_KEY_FILE is accepted)',
      );
      expect(error.message).not.toContain(PAIR.privateKey);
      expect(env).not.toHaveProperty('PUSH_VAPID_PRIVATE_KEY');
    },
  );
});

describe('VAPID outside development', () => {
  it.each([{ NODE_ENV: 'test' }, { NODE_ENV: 'production' }, { NODE_ENV: '' }, {}])(
    'never reads the file nor requires anything (%j)',
    (nodeEnv) => {
      const readFile = vi.fn(() => PAIR.privateKey);
      const env = { ...push, PUSH_VAPID_PUBLIC_KEY: 'invalid', ...nodeEnv };
      const development = env.NODE_ENV === 'development';
      expect(parsePushConfig(env, development, readFile)).toEqual({ ok: true, value: undefined });
      expect(parsePushConfig({}, development, readFile)).toEqual({ ok: true, value: undefined });
      expect(readFile).not.toHaveBeenCalled();
    },
  );

  it('ignores even an unreadable file path in test', () => {
    const env = { ...base, ...push, NODE_ENV: 'test', PUSH_VAPID_PRIVATE_KEY_FILE: '/nonexistent' };
    expect(loadApiConfig(env).push).toBeUndefined();
  });

  it('reads the file exactly once in development', () => {
    const readFile = vi.fn(() => `${PAIR.privateKey}\n`);
    const result = parsePushConfig(push, true, readFile);
    expect(result.ok && result.value?.privateKey()).toBe(PAIR.privateKey);
    expect(readFile).toHaveBeenCalledTimes(1);
  });
});
