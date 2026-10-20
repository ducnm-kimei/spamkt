import { describe, expect, it } from 'vitest';
import { GatewayConfigError, loadGatewayConfig, MAX_ACCOUNTS } from './config.js';

const T = '0199f000-0000-7000-8000-000000000001';
const A = '0199f000-0000-7000-8000-0000000000a1';
const B = '0199f000-0000-7000-8000-0000000000b2';
const DEV = { NODE_ENV: 'development' };

function configError(env: Record<string, string | undefined>): GatewayConfigError {
  try {
    loadGatewayConfig(env);
  } catch (err) {
    expect(err).toBeInstanceOf(GatewayConfigError);
    return err as GatewayConfigError;
  }
  throw new Error('expected a GatewayConfigError');
}

describe('loadGatewayConfig', () => {
  it('defaults to production with no accounts and no session files', () => {
    expect(loadGatewayConfig({})).toEqual({
      nodeEnv: 'production',
      logLevel: 'info',
      accounts: [],
      dataDir: null,
      credentialsKeyFile: null,
    });
    expect(loadGatewayConfig({ NODE_ENV: '' }).nodeEnv).toBe('production');
  });

  it('trims NODE_ENV and, as the API, refuses a whitespace-only one instead of production', () => {
    expect(loadGatewayConfig({ NODE_ENV: ' development\n' }).nodeEnv).toBe('development');
    expect(loadGatewayConfig({ NODE_ENV: '\ttest ' }).nodeEnv).toBe('test');
    expect(loadGatewayConfig({ NODE_ENV: ' production ' }).nodeEnv).toBe('production');
    for (const NODE_ENV of [' ', '\t\n']) {
      expect(Object.keys(configError({ NODE_ENV }).reasons)).toEqual(['NODE_ENV']);
    }
  });

  it('reads LOG_LEVEL in any case, as the API does', () => {
    expect(loadGatewayConfig({ ...DEV, LOG_LEVEL: 'DEBUG' }).logLevel).toBe('debug');
    expect(loadGatewayConfig({ ...DEV, LOG_LEVEL: ' Warn ' }).logLevel).toBe('warn');
    expect(Object.keys(configError({ ...DEV, LOG_LEVEL: 'VERBOSE' }).reasons)).toEqual([
      'LOG_LEVEL',
    ]);
  });

  it('reads development accounts as scope only and a default data directory', () => {
    const accounts = JSON.stringify([
      { tenantId: T, channelAccountId: A },
      { tenantId: T, channelAccountId: B, kind: 'zalo_personal' },
    ]);
    const config = loadGatewayConfig({ ...DEV, ZALO_ACCOUNTS: accounts, LOG_LEVEL: 'debug' });
    expect(config).toEqual({
      nodeEnv: 'development',
      logLevel: 'debug',
      accounts: [
        { tenantId: T, channelAccountId: A, kind: 'zalo_personal' },
        { tenantId: T, channelAccountId: B, kind: 'zalo_personal' },
      ],
      dataDir: '/data',
      credentialsKeyFile: null,
    });
    expect(Object.isFrozen(config)).toBe(true);
    expect(Object.isFrozen(config.accounts)).toBe(true);
    expect(loadGatewayConfig({ NODE_ENV: 'test', ZALO_DATA_DIR: '/x/../zalo/' }).dataDir).toBe(
      '/zalo/',
    );
  });

  it('trims values like the API does, so `/data ` is the mounted volume, not another path', () => {
    expect(loadGatewayConfig({ ...DEV, ZALO_DATA_DIR: ' /data \n' }).dataDir).toBe('/data');
    expect(loadGatewayConfig({ ...DEV, LOG_LEVEL: ' warn ' }).logLevel).toBe('warn');
    const err = configError({ ...DEV, ZALO_DATA_DIR: ' data/ ' });
    expect(Object.keys(err.reasons)).toEqual(['ZALO_DATA_DIR']);
  });

  it('reads the credential key file path (trimmed, absolute), never a key value', () => {
    const path = ' /run/secrets/zalo_credentials_key\n';
    expect(loadGatewayConfig({ ...DEV, ZALO_CREDENTIALS_KEY_FILE: path }).credentialsKeyFile).toBe(
      '/run/secrets/zalo_credentials_key',
    );
    const err = configError({ ...DEV, ZALO_CREDENTIALS_KEY_FILE: 'REVWLU9OTFk=' });
    expect(Object.keys(err.reasons)).toEqual(['ZALO_CREDENTIALS_KEY_FILE']);
    expect(err.message).not.toContain('REVWLU9OTFk');
    const inline = configError({ ...DEV, ZALO_CREDENTIALS_KEY: 'REVWLU9OTFk=' });
    expect(Object.keys(inline.reasons)).toEqual(['ZALO_CREDENTIALS_KEY']); // unknown: refused
  });

  it('lowercases account UUIDs, so a case difference is neither a new account nor a duplicate', () => {
    const upper = { tenantId: T.toUpperCase(), channelAccountId: A.toUpperCase() };
    const env = { ...DEV, ZALO_ACCOUNTS: JSON.stringify([upper]) };
    expect(loadGatewayConfig(env).accounts).toEqual([
      { tenantId: T, channelAccountId: A, kind: 'zalo_personal' },
    ]);
    const twice = JSON.stringify([upper, { tenantId: T, channelAccountId: A }]);
    expect(configError({ ...DEV, ZALO_ACCOUNTS: twice }).reasons).toHaveProperty('ZALO_ACCOUNTS');
  });

  it.each([
    ['a cookie', { tenantId: T, channelAccountId: A, cookie: [{ key: 'zpw_sek', value: 's' }] }],
    ['an imei', { tenantId: T, channelAccountId: A, imei: 'imei-secret' }],
    ['credentials', { tenantId: T, channelAccountId: A, credentials: { userAgent: 'x' } }],
    ['a missing tenant', { channelAccountId: A }],
    ['a non-UUID account id (path traversal)', { tenantId: T, channelAccountId: '../../etc' }],
    ['the unimplemented zalo_oa kind', { tenantId: T, channelAccountId: A, kind: 'zalo_oa' }],
  ])('rejects an account with %s, without echoing it', (_, account) => {
    const raw = JSON.stringify([account]);
    const err = configError({ ...DEV, ZALO_ACCOUNTS: raw });
    expect(Object.keys(err.reasons)).toEqual(['ZALO_ACCOUNTS']);
    expect(err.message).toContain('ZALO_ACCOUNTS');
    for (const secret of ['zpw_sek', 'imei-secret', '../../etc', A]) {
      expect(err.message).not.toContain(secret);
    }
  });

  it.each([
    ['malformed JSON (whose parse error would quote it)', '{"cookie":"zpw_sek=SECRET"'],
    ['an object instead of a list', JSON.stringify({ tenantId: T, channelAccountId: A })],
    [
      'a duplicate account',
      JSON.stringify([0, 0].map(() => ({ tenantId: T, channelAccountId: A }))),
    ],
    [
      'too many accounts',
      JSON.stringify(
        Array.from({ length: MAX_ACCOUNTS + 1 }, (_, i) => ({
          tenantId: T,
          channelAccountId: `0199f000-0000-7000-8000-${String(i).padStart(12, '0')}`,
        })),
      ),
    ],
  ])('rejects ZALO_ACCOUNTS with %s', (_, raw) => {
    const err = configError({ ...DEV, ZALO_ACCOUNTS: raw });
    expect(Object.keys(err.reasons)).toEqual(['ZALO_ACCOUNTS']);
    expect(err.message).not.toContain('SECRET');
    expect(err.message).not.toContain('Unexpected');
  });

  it('refuses any unknown ZALO_* variable: secrets never come from the environment', () => {
    const err = configError({ ...DEV, ZALO_COOKIE: 'zpw_sek=SECRET', ZALO_IMEI: 'imei-SECRET' });
    expect(Object.keys(err.reasons)).toEqual(['ZALO_COOKIE', 'ZALO_IMEI']);
    expect(err.message).not.toContain('SECRET');
    expect(err.code).toBe('CONFIG_INVALID');
  });

  it('refuses development-only file storage and env accounts in production', () => {
    const accounts = JSON.stringify([{ tenantId: T, channelAccountId: A }]);
    for (const NODE_ENV of [undefined, '', 'production']) {
      const err = configError({
        NODE_ENV,
        ZALO_ACCOUNTS: accounts,
        ZALO_DATA_DIR: '/data',
        ZALO_CREDENTIALS_KEY_FILE: '/run/secrets/zalo_credentials_key',
      });
      expect(Object.keys(err.reasons)).toEqual([
        'ZALO_ACCOUNTS',
        'ZALO_DATA_DIR',
        'ZALO_CREDENTIALS_KEY_FILE',
      ]);
    }
    // A blank value is unset, as in development: a `${ZALO_DATA_DIR:-}` passthrough starts.
    const blanks = { ZALO_ACCOUNTS: '', ZALO_DATA_DIR: ' ', ZALO_COOKIE: '' };
    expect(loadGatewayConfig({ NODE_ENV: 'production', ...blanks })).toMatchObject({
      accounts: [],
      dataDir: null,
    });
    expect(loadGatewayConfig({ ...DEV, ...blanks }).dataDir).toBe('/data');
  });

  it('lists every invalid variable at once, by name only', () => {
    const err = configError({
      NODE_ENV: 'staging-0901234567',
      LOG_LEVEL: 'verbose-0901234567',
      ZALO_DATA_DIR: 'relative/0901234567',
    });
    // An unknown NODE_ENV counts as production, which also refuses ZALO_DATA_DIR.
    expect(Object.keys(err.reasons)).toEqual(['NODE_ENV', 'LOG_LEVEL', 'ZALO_DATA_DIR']);
    expect(err.message).not.toContain('0901234567');
    expect(
      Object.keys(configError({ ...DEV, ZALO_DATA_DIR: 'relative/0901234567' }).reasons),
    ).toEqual(['ZALO_DATA_DIR']);
    expect(configError({ ...DEV, ZALO_DATA_DIR: 'relative/0901234567' }).message).not.toContain(
      '0901234567',
    );
  });
});
