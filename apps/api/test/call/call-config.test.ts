// S36-02a: optional LiveKit/TURN configuration. Secrets come from files only, an inline value is
// refused even when calls are off, and no error ever holds a secret. No database, no network.
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inspect } from 'node:util';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { CALL_INLINE_SECRETS, parseCallConfig } from '../../src/platform/config/calls.js';
import { ConfigError, type Env, loadApiConfig } from '../../src/platform/config/config.module.js';

const SECRET = 'livekit-test-secret-0123456789ab'; // exactly 32 characters
const SHORT = SECRET.slice(1); // 31
const TURN_TOKEN = 'cloudflare-turn-test-token';

const FILES: Readonly<Record<string, string>> = {
  '/s/livekit': ` ${SECRET}\n`,
  '/s/short': `${SHORT}\n`,
  '/s/blank': ' \n',
  '/s/turn': `${TURN_TOKEN}\n`,
};
const reader = () => vi.fn((path: string): string | undefined => FILES[path]);

const livekit: Env = { LIVEKIT_API_KEY: 'key1', LIVEKIT_API_SECRET_FILE: '/s/livekit' };
const turn: Env = { CF_TURN_KEY_ID: 'turn_Key-1', CF_TURN_API_TOKEN_FILE: '/s/turn' };

describe('parseCallConfig', () => {
  it.each<[string, Env]>([
    ['nothing set', {}],
    ['a blank key', { LIVEKIT_API_KEY: '  ', LIVEKIT_API_SECRET_FILE: '/s/livekit' }],
    ['a TURN pair without LiveKit', turn],
    ['blank inline secrets', { LIVEKIT_API_SECRET: ' ', CF_TURN_API_TOKEN: '' }],
  ])('is off with %s, and opens no file', (_name, env) => {
    const read = reader();
    expect(parseCallConfig(env, read)).toEqual({ ok: true, value: undefined });
    expect(read).not.toHaveBeenCalled();
  });

  it('reads the trimmed secret of 32 characters; no TURN pair leaves turn undefined', () => {
    const result = parseCallConfig(livekit, reader());
    if (!result.ok || result.value === undefined) throw new Error('expected a configuration');
    expect(result.value.apiKey).toBe('key1');
    expect(result.value.apiSecret()).toBe(SECRET);
    expect(result.value.turn).toBeUndefined();
  });

  it('reads the TURN pair; copies and JSON hold no secret', () => {
    const result = parseCallConfig({ ...livekit, ...turn }, reader());
    if (!result.ok || result.value === undefined) throw new Error('expected a configuration');
    expect(result.value.turn?.keyId).toBe('turn_Key-1');
    expect(result.value.turn?.apiToken()).toBe(TURN_TOKEN);
    const text = `${JSON.stringify(result.value)} ${inspect(result.value, { depth: null })}`;
    for (const secret of [SECRET, TURN_TOKEN]) expect(text).not.toContain(secret);
  });

  it.each<[string, Env, string[], string[]]>([
    [
      'a 31-character secret',
      { LIVEKIT_API_SECRET_FILE: '/s/short' },
      [],
      ['LIVEKIT_API_SECRET_FILE'],
    ],
    [
      'a blank secret file',
      { LIVEKIT_API_SECRET_FILE: '/s/blank' },
      [],
      ['LIVEKIT_API_SECRET_FILE'],
    ],
    [
      'an unreadable secret file',
      { LIVEKIT_API_SECRET_FILE: '/s/none' },
      [],
      ['LIVEKIT_API_SECRET_FILE'],
    ],
    ['no secret file', { LIVEKIT_API_SECRET_FILE: ' ' }, ['LIVEKIT_API_SECRET_FILE'], []],
    ['a TURN id without its file', { CF_TURN_KEY_ID: 'k' }, ['CF_TURN_API_TOKEN_FILE'], []],
    [
      'an unreadable TURN file',
      { CF_TURN_KEY_ID: 'k', CF_TURN_API_TOKEN_FILE: '/s/none' },
      [],
      ['CF_TURN_API_TOKEN_FILE'],
    ],
    ['a TURN id with a slash', { ...turn, CF_TURN_KEY_ID: 'a/b' }, [], ['CF_TURN_KEY_ID']],
    [
      'a TURN id of 129 characters',
      { ...turn, CF_TURN_KEY_ID: 'a'.repeat(129) },
      [],
      ['CF_TURN_KEY_ID'],
    ],
  ])('refuses %s', (_name, extra, missing, invalid) => {
    expect(parseCallConfig({ ...livekit, ...extra }, reader())).toEqual({
      ok: false,
      missing,
      invalid,
    });
  });

  it.each(CALL_INLINE_SECRETS)('refuses an inline %s, calls off or on', (name) => {
    const read = reader();
    const refused = { ok: false, missing: [], invalid: [name] };
    expect(parseCallConfig({ [name]: SECRET }, read)).toEqual(refused);
    expect(read).not.toHaveBeenCalled();
    expect(parseCallConfig({ ...livekit, ...turn, [name]: SECRET }, read)).toEqual(refused);
  });
});

describe('loadApiConfig: calls', () => {
  const dir = mkdtempSync(join(tmpdir(), 'spamkt-calls-'));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  const file = (name: string, content: string) => {
    const path = join(dir, name);
    writeFileSync(path, content, { mode: 0o600 });
    return path;
  };
  const base: Env = { NODE_ENV: 'development', DB_PASSWORD: 'db-dev' };

  it('starts without calls, and with them when the key and the file are given', () => {
    expect(loadApiConfig(base).calls).toBeUndefined();
    const config = loadApiConfig({
      ...base,
      LIVEKIT_API_KEY: 'key1',
      LIVEKIT_API_SECRET_FILE: file('livekit', `${SECRET}\n`),
    });
    expect(config.calls?.apiSecret()).toBe(SECRET);
    expect(`${JSON.stringify(config)} ${inspect(config, { depth: null })}`).not.toContain(SECRET);
  });

  it.each<[string, () => Env, string, string]>([
    [
      'a short secret file',
      () => ({ LIVEKIT_API_KEY: 'key1', LIVEKIT_API_SECRET_FILE: file('short', SHORT) }),
      SHORT,
      'LIVEKIT_API_SECRET_FILE',
    ],
    [
      'an inline LiveKit secret',
      () => ({ LIVEKIT_API_SECRET: SECRET }),
      SECRET,
      'LIVEKIT_API_SECRET',
    ],
    [
      'an inline TURN token',
      () => ({ CF_TURN_API_TOKEN: TURN_TOKEN }),
      TURN_TOKEN,
      'CF_TURN_API_TOKEN',
    ],
  ])('names the variable of %s, never its value', (_name, extra, secret, variable) => {
    let error: unknown;
    try {
      loadApiConfig({ ...base, ...extra() });
    } catch (caught) {
      error = caught;
    }
    if (!(error instanceof ConfigError)) throw new Error('expected a ConfigError');
    expect({ missing: error.missing, invalid: error.invalid }).toEqual({
      missing: [],
      invalid: [variable],
    });
    const text = `${error.message} ${JSON.stringify(error)} ${inspect(error)}`;
    expect(text).not.toContain(secret);
  });

  it('scrubs the inline secrets from the environment, also on failure', () => {
    const env: Record<string, string | undefined> = {
      ...base,
      LIVEKIT_API_SECRET: SECRET,
      CF_TURN_API_TOKEN: TURN_TOKEN,
    };
    expect(() => loadApiConfig(env, { scrubSecrets: true })).toThrow(ConfigError);
    for (const name of CALL_INLINE_SECRETS) expect(env).not.toHaveProperty(name);
  });
});
