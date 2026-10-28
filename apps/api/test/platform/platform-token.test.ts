// Super Admin access tokens and request contracts (S1-15i): the closed platform claim set, its own
// key and audience, and that tenant and platform tokens never verify as each other, testing wrong
// key, audience, claims, expiry and algorithm independently. No database.
import { createSecretKey, randomBytes } from 'node:crypto';
import {
  PLATFORM_AUTH_ERROR_CODES,
  PLATFORM_TOTP_DIGITS,
  platformAccessTokenResponseSchema,
  platformLoginRequestSchema,
} from '@spamkt/shared';
import { decodeJwt, decodeProtectedHeader, SignJWT } from 'jose';
import { v7 as uuidv7 } from 'uuid';
import { describe, expect, it } from 'vitest';
import {
  PLATFORM_ACCESS_TOKEN_AUDIENCE,
  PlatformTokenService,
  signPlatformAccessToken,
  verifyPlatformAccessToken,
} from '../../src/modules/platform/auth/platform-token.service.js';
import { PlatformKeyConfigError } from '../../src/modules/platform/auth/platform-key-provider.js';
import { TOTP_DIGITS } from '../../src/modules/platform/auth/totp.service.js';
import {
  AccessTokenError,
  signAccessToken,
  verifyAccessToken,
} from '../../src/modules/auth/token.service.js';
import { loadApiConfig } from '../../src/platform/config/config.module.js';

const config = loadApiConfig({ NODE_ENV: 'test', DB_PASSWORD: 'x' }, { scrubSecrets: false });
const platform = config.platformAuth!;
const tenant = config.auth!;
const NOW = Date.UTC(2026, 9, 25, 3, 0, 0);
const iat = Math.floor(NOW / 1000);
const subject = { sub: uuidv7(), sid: uuidv7() };

/** A token with any header, claims and key, to test each rule alone. */
const craft = async (
  claims: Record<string, unknown>,
  { key = platform.jwtSecret, alg = 'HS256', typ = 'JWT' } = {},
) =>
  new SignJWT(claims)
    .setProtectedHeader({ alg, typ })
    .sign(alg === 'HS512' ? createSecretKey(randomBytes(64)) : key);
const valid = { aud: 'platform', ...subject, iat, exp: iat + 900 };
const reason = async (
  token: unknown,
  verify = verifyPlatformAccessToken,
  auth: object = platform,
) => {
  try {
    await (verify as (a: object, t: unknown, n: number) => Promise<unknown>)(auth, token, NOW);
  } catch (error) {
    expect(error).toBeInstanceOf(AccessTokenError);
    return (error as AccessTokenError).reason;
  }
  return 'valid';
};

describe('platform access token', () => {
  it('signs exactly aud=platform, sub, sid, iat and exp = iat + 15 min with HS256', async () => {
    const token = await signPlatformAccessToken(platform, subject, NOW);
    expect(decodeProtectedHeader(token)).toEqual({ alg: 'HS256', typ: 'JWT' });
    expect(decodeJwt(token)).toEqual(valid);
    expect(PLATFORM_ACCESS_TOKEN_AUDIENCE).toBe('platform');
    expect(await verifyPlatformAccessToken(platform, token, NOW)).toEqual({
      ...subject,
      iat,
      exp: iat + 900,
    });
    expect(await reason(await craft(valid))).toBe('valid');
  });

  it('refuses a subject that is not lower-case UUIDs', async () => {
    for (const bad of [
      { sub: 'root', sid: uuidv7() },
      { sub: uuidv7().toUpperCase(), sid: uuidv7() },
      { sub: uuidv7(), sid: '' },
    ]) {
      await expect(signPlatformAccessToken(platform, bad, NOW)).rejects.toThrow(TypeError);
    }
  });

  it('a tenant token is refused here, and a platform token by the tenant verification', async () => {
    const tenantToken = await signAccessToken(tenant, { tid: uuidv7(), ...subject }, NOW);
    expect(await reason(tenantToken)).toBe('invalid');
    const platformToken = await signPlatformAccessToken(platform, subject, NOW);
    expect(await reason(platformToken, verifyAccessToken as never, tenant)).toBe('invalid');
  });

  it.each([
    ['the tenant key', () => craft(valid, { key: tenant.jwtSecret })],
    ['another key', () => craft(valid, { key: createSecretKey(randomBytes(32)) })],
    ['audience tenant', () => craft({ ...valid, aud: 'tenant' })],
    ['an audience list', () => craft({ ...valid, aud: ['platform', 'tenant'] })],
    ['no audience', () => craft({ ...valid, aud: undefined })],
    ['a tenant claim (tid)', () => craft({ ...valid, tid: uuidv7() })],
    ['any other claim', () => craft({ ...valid, role: 'owner' })],
    ['no sid', () => craft({ ...valid, sid: undefined })],
    ['an upper-case sub', () => craft({ ...valid, sub: subject.sub.toUpperCase() })],
    ['a 16-minute lifetime', () => craft({ ...valid, exp: iat + 960 })],
    ['an iat in the future', () => craft({ ...valid, iat: iat + 60, exp: iat + 960 })],
    ['HS512', () => craft(valid, { alg: 'HS512' })],
    ['typ other than JWT', () => craft(valid, { typ: 'at+jwt' })],
  ] as const)('refuses a token with %s', async (_, make) => {
    expect(await reason(await make())).toBe('invalid');
  });

  it('reports expiry as expired (within the clock tolerance it is still valid)', async () => {
    const token = await signPlatformAccessToken(platform, subject, NOW - 900_000 - 4_000);
    expect(await reason(token)).toBe('valid');
    const old = await signPlatformAccessToken(platform, subject, NOW - 900_000 - 6_000);
    expect(await reason(old)).toBe('expired');
  });

  it('refuses alg none, malformed and oversized input without parsing it', async () => {
    const none = `${Buffer.from('{"alg":"none","typ":"JWT"}').toString('base64url')}.${Buffer.from(
      JSON.stringify(valid),
    ).toString('base64url')}.`;
    for (const token of [none, '', 'a.b.c', 42, null, 'x'.repeat(1025)]) {
      expect(await reason(token)).toBe('invalid');
    }
  });

  it('PlatformTokenService binds the platform settings and refuses without them', async () => {
    const service = new PlatformTokenService(config);
    expect(await service.verify(await service.sign(subject, NOW), NOW)).toMatchObject(subject);
    expect(() => new PlatformTokenService({ ...config, platformAuth: undefined })).toThrow(
      PlatformKeyConfigError,
    );
  });
});

describe('platform login contract', () => {
  const body = { email: 'root@example.vn', password: 'Mật-khẩu-đủ-dài-01', totpCode: '012345' };

  it('requires email, password and the 6-digit code in one request', () => {
    expect(platformLoginRequestSchema.parse({ ...body, email: ' root@example.vn ' })).toEqual(body);
    for (const bad of [
      { email: body.email, password: body.password },
      { ...body, totpCode: '12345' },
      { ...body, totpCode: '1234567' },
      { ...body, totpCode: '１２３４５６' },
      { ...body, totpCode: 123456 },
      { ...body, email: '' },
      { ...body, email: `${'a'.repeat(250)}@x.vn` },
      { ...body, password: '' },
      { ...body, tenantId: uuidv7() },
    ]) {
      expect(platformLoginRequestSchema.safeParse(bad).success).toBe(false);
    }
    expect(platformLoginRequestSchema.parse({ ...body, password: ' a b ' }).password).toBe(' a b ');
  });

  it('asks for as many digits as the API verifies', () => {
    expect(PLATFORM_TOTP_DIGITS).toBe(TOTP_DIGITS);
  });

  it('answers with a bearer access token only', () => {
    const ok = { accessToken: 'a.b.c', tokenType: 'Bearer', expiresIn: 900 };
    expect(platformAccessTokenResponseSchema.parse(ok)).toEqual(ok);
    for (const bad of [
      { ...ok, refreshToken: 'x' },
      { ...ok, tokenType: 'bearer' },
      { ...ok, expiresIn: 0 },
    ]) {
      expect(platformAccessTokenResponseSchema.safeParse(bad).success).toBe(false);
    }
  });

  it('has error codes of its own', () => {
    expect(
      Object.values(PLATFORM_AUTH_ERROR_CODES).every((c) => c.startsWith('PLATFORM_AUTH_')),
    ).toBe(true);
  });
});
