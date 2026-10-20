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
import { LOG_CONFIG_REASONS } from '@spamkt/logger';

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

const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const UNREADABLE = 'unreadable: missing, not a regular file or too large';
const NOT_P256 = 'not a P-256 private key';

const base: Env = { NODE_ENV: 'development', DB_PASSWORD: 'db-dev' };
const push: Env = {
  PUSH_VAPID_PUBLIC_KEY: PAIR.publicKey,
  PUSH_VAPID_SUBJECT: 'mailto:dev@spa.vn',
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

  it('treats whitespace-only values as unset', () => {
    const blank = {
      PUSH_VAPID_PUBLIC_KEY: ' ',
      PUSH_VAPID_SUBJECT: '\t',
      PUSH_VAPID_PRIVATE_KEY_FILE: '  ',
    };
    expect(loadApiConfig({ ...base, ...blank }).push).toBeUndefined();
    for (const [name, value] of Object.entries(blank)) {
      expect(loadApiConfig({ ...base, [name]: value }).push).toBeUndefined();
    }
    const error = configError({ ...base, ...push, PUSH_VAPID_SUBJECT: '   ' });
    expect({ missing: error.missing, invalid: error.invalid }).toEqual({
      missing: ['PUSH_VAPID_SUBJECT'],
      invalid: [],
    });
  });

  it('trims every PUSH_VAPID_* value the same way (public key, subject, file path)', () => {
    const config = loadApiConfig({
      ...base,
      PUSH_VAPID_PUBLIC_KEY: ` ${PAIR.publicKey}\t`,
      PUSH_VAPID_SUBJECT: ' https://spa.example.vn ',
      PUSH_VAPID_PRIVATE_KEY_FILE: ` ${PRIVATE_FILE}\n`,
    });
    expect({ ...config.push, privateKey: config.push?.privateKey() }).toEqual({
      publicKey: PAIR.publicKey,
      subject: 'https://spa.example.vn/',
      privateKey: PAIR.privateKey,
    });
  });

  it('treats a blank inline PUSH_VAPID_PRIVATE_KEY as unset, like the other variables', () => {
    expect(loadApiConfig({ ...base, PUSH_VAPID_PRIVATE_KEY: '  ' }).push).toBeUndefined();
  });

  it('reports a blank key file as a malformed key, not as a missing file', () => {
    const error = configError({
      ...base,
      ...push,
      PUSH_VAPID_PRIVATE_KEY_FILE: file('blank', ' \n'),
    });
    expect(error.reasons).toEqual({ PUSH_VAPID_PRIVATE_KEY_FILE: 'not a 32-byte base64url key' });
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

  const PUSH_NAMES = ['PUSH_VAPID_PUBLIC_KEY', 'PUSH_VAPID_SUBJECT', 'PUSH_VAPID_PRIVATE_KEY_FILE'];
  it.each([
    [['PUSH_VAPID_PUBLIC_KEY']],
    [['PUSH_VAPID_SUBJECT']],
    [['PUSH_VAPID_PRIVATE_KEY_FILE']],
    [['PUSH_VAPID_PUBLIC_KEY', 'PUSH_VAPID_SUBJECT']],
    [['PUSH_VAPID_PUBLIC_KEY', 'PUSH_VAPID_PRIVATE_KEY_FILE']],
    [['PUSH_VAPID_SUBJECT', 'PUSH_VAPID_PRIVATE_KEY_FILE']],
  ])('lists the missing names of a partial set (only %j set)', (set) => {
    const env: Record<string, string | undefined> = { ...base };
    for (const name of set) env[name] = push[name];
    const error = configError(env);
    expect({ missing: error.missing, invalid: error.invalid }).toEqual({
      missing: PUSH_NAMES.filter((name) => !set.includes(name)),
      invalid: [],
    });
    // The developer sets the host-file variable in .env, so the message points there.
    const hint =
      'PUSH_VAPID_PRIVATE_KEY_FILE (set PUSH_VAPID_PRIVATE_KEY_HOST_FILE in .env and enable compose.push.yaml)';
    if (set.includes('PUSH_VAPID_PRIVATE_KEY_FILE')) expect(error.message).not.toContain(hint);
    else expect(error.message).toMatch(new RegExp(`missing [^;]*${escape(hint)}`));
  });

  it('validates the private key file on its own when the public key is absent', () => {
    const error = configError({
      ...base,
      PUSH_VAPID_PRIVATE_KEY_FILE: file('only-malformed', 'not-a-key'),
    });
    expect({ missing: error.missing, invalid: error.invalid }).toEqual({
      missing: ['PUSH_VAPID_PUBLIC_KEY', 'PUSH_VAPID_SUBJECT'],
      invalid: ['PUSH_VAPID_PRIVATE_KEY_FILE'],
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

  it.each([
    ['dev@example.com', 'must be mailto:<address> or an https:// URL'],
    ['mailto:nobody', 'must be mailto:<address> or an https:// URL'],
    ['mailto:dev@spa.vn?subject=x', 'must be mailto:<address> or an https:// URL'],
    ['http://spa.example', 'must be mailto:<address> or an https:// URL'],
    ['https://u:p@spa.example', 'must not contain credentials'],
    ['https://u@spa.example', 'must not contain credentials'],
    ['https://:hunter2@spa.example', 'must not contain credentials'],
  ])('rejects the subject %j with a reason, never the value', (subject, reason) => {
    const error = configError({ ...base, ...push, PUSH_VAPID_SUBJECT: subject });
    expect(error.invalid).toEqual(['PUSH_VAPID_SUBJECT']);
    expect(error.message).toContain(`PUSH_VAPID_SUBJECT (${reason})`);
    expect(error.message).not.toContain(subject);
    expect(error.message).not.toContain('hunter2');
  });

  it.each([
    'mailto:dev@localhost',
    'mailto:dev@LOCALHOST',
    'mailto:dev@spa.localhost',
    'mailto:dev@macbook.local',
    'mailto:dev@127.0.0.1',
    'mailto:dev@[127.0.0.1]',
    'mailto:dev@[::1]',
    'mailto:dev@10.0.0.5',
    'https://localhost',
    'https://localhost:3000/push',
    'https://demo.spa.localhost',
    'https://printer.local',
    'https://127.0.0.1',
    'https://127.1',
    'https://2130706433',
    'https://[::1]',
    'https://192.168.1.10:8443',
    'mailto:dev@spa.internal',
    'https://push.test',
    'mailto:a@x.example',
    'https://example',
    'mailto:a@x.invalid',
    'mailto:a@router.home.arpa',
    'https://nas.lan',
    'mailto:dev@box.localdomain',
    'https://SPA.Internal/contact',
    'mailto:dev@example.com',
    'mailto:dev@EXAMPLE.ORG',
    'https://example.net/push',
    'https://www.example.com',
    'mailto:dev@localhost.',
    'mailto:dev@bad_host.vn',
  ])('rejects the local, reserved or IP-literal subject %j', (subject) => {
    const error = configError({ ...base, ...push, PUSH_VAPID_SUBJECT: subject });
    expect(error.invalid).toEqual(['PUSH_VAPID_SUBJECT']);
    expect(error.message).toContain(
      'PUSH_VAPID_SUBJECT (must name a public host, not localhost, a reserved or local name or an IP address)',
    );
  });

  it.each([
    ['mailto:dev@Spa.Example.vn', 'mailto:dev@spa.example.vn'],
    ['https://push.spa.vn/contact', 'https://push.spa.vn/contact'],
    ['https://xn--spa-xyz.xn--p1ai', 'https://xn--spa-xyz.xn--p1ai/'],
    ['mailto:dev@testing.land', 'mailto:dev@testing.land'],
    ['https://example.com.vn', 'https://example.com.vn/'],
    ['https://myexample.com', 'https://myexample.com/'],
    ['https://internal.spa.vn', 'https://internal.spa.vn/'],
    // Internationalised domains (Vietnamese): accepted and stored in punycode.
    ['mailto:lan@spa-hoàmai.vn', 'mailto:lan@xn--spa-homai-v1a.vn'],
    ['mailto:lan@SPA-HOÀMAI.VN', 'mailto:lan@xn--spa-homai-v1a.vn'],
    ['https://spa-hoàmai.vn/lien-he', 'https://xn--spa-homai-v1a.vn/lien-he'],
    ['mailto:lan@spa.việtnam', 'mailto:lan@spa.xn--vitnam-jk8b'],
  ])('accepts the public subject %j (normalised to %j)', (subject, normalised) => {
    expect(loadApiConfig({ ...base, ...push, PUSH_VAPID_SUBJECT: subject }).push?.subject).toBe(
      normalised,
    );
  });

  it('rejects an internationalised reserved name after normalising it', () => {
    const error = configError({ ...base, ...push, PUSH_VAPID_SUBJECT: 'mailto:a@ví-dụ.example' });
    expect(error.invalid).toEqual(['PUSH_VAPID_SUBJECT']);
  });

  it('exposes the fixed reasons on the error (the startup log field), never values', () => {
    const error = configError({
      ...base,
      ...push,
      PUSH_VAPID_SUBJECT: 'mailto:dev@example.com',
      PUSH_VAPID_PRIVATE_KEY_FILE: file('other-reasons', OTHER.privateKey),
    });
    expect(error.reasons).toEqual({
      PUSH_VAPID_SUBJECT:
        'must name a public host, not localhost, a reserved or local name or an IP address',
      PUSH_VAPID_PRIVATE_KEY_FILE: 'does not match PUSH_VAPID_PUBLIC_KEY',
    });
    for (const reason of Object.values(error.reasons)) {
      expect(LOG_CONFIG_REASONS).toContain(reason);
    }
  });

  it.each([
    ['a missing file', () => join(dir, 'missing'), UNREADABLE],
    ['a directory', () => dir, UNREADABLE],
    ['a malformed key', () => file('malformed', 'not-a-key'), 'not a 32-byte base64url key'],
    ['a padded key', () => file('padded', `${PAIR.privateKey}=`), 'not a 32-byte base64url key'],
    ['a zero scalar', () => file('zero', Buffer.alloc(32).toString('base64url')), NOT_P256],
    [
      'a scalar above the order',
      () => file('max', Buffer.alloc(32, 0xff).toString('base64url')),
      NOT_P256,
    ],
    [
      'an oversized file',
      () => file('large', `${PAIR.privateKey}\n${'x'.repeat(2048)}`),
      UNREADABLE,
    ],
  ])(
    'rejects %s as PUSH_VAPID_PRIVATE_KEY_FILE with a reason, without fs details',
    (_c, path, reason) => {
      const location = path();
      const error = configError({ ...base, ...push, PUSH_VAPID_PRIVATE_KEY_FILE: location });
      expect(error.invalid).toEqual(['PUSH_VAPID_PRIVATE_KEY_FILE']);
      expect(error.message).toContain(`PUSH_VAPID_PRIVATE_KEY_FILE (${reason})`);
      expect(error.message).not.toMatch(/ENOENT|EISDIR|spamkt-vapid/);
    },
  );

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
