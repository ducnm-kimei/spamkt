// Credential-link contracts (S1-10a): strict shapes, canonical tokens, no overrides.
import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  CREDENTIAL_TOKEN_BYTES,
  CREDENTIAL_TOKEN_ERROR_CODES,
  CREDENTIAL_TOKEN_TTL_SECONDS,
  credentialLinkRequestSchema,
  credentialLinkResponseSchema,
  credentialTokenConsumeRequestSchema,
  credentialTokenSchema,
  errorCodeSchema,
} from './index.ts';

const token = () => randomBytes(CREDENTIAL_TOKEN_BYTES).toString('base64url');
const password = 'Mat-khau-dai-123!';

describe('credential token', () => {
  it('accepts every canonical 32-byte base64url token', () => {
    for (let i = 0; i < 200; i += 1)
      expect(credentialTokenSchema.safeParse(token()).success).toBe(true);
  });

  it('rejects wrong lengths, alphabets, padding and non-canonical trailing bits', () => {
    const good = token();
    const bad = [
      '',
      good.slice(1),
      `${good}A`,
      `${good.slice(0, 42)}B`, // non-zero padding bits: a second spelling of the same bytes
      `${good.slice(0, 42)}=`,
      `${good.slice(0, 10)}+${good.slice(11)}`,
      `${good.slice(0, 10)}/${good.slice(11)}`,
      ` ${good}`,
      `${good}\n`,
    ];
    for (const value of bad) expect(credentialTokenSchema.safeParse(value).success).toBe(false);
    expect(credentialTokenSchema.safeParse(123).success).toBe(false);
  });
});

describe('consume request', () => {
  it('takes only token and newPassword', () => {
    const body = { token: token(), newPassword: password };
    expect(credentialTokenConsumeRequestSchema.safeParse(body).success).toBe(true);
    for (const extra of ['tenantId', 'userId', 'purpose', 'redirect', 'origin', 'identifier']) {
      expect(credentialTokenConsumeRequestSchema.safeParse({ ...body, [extra]: 'x' }).success).toBe(
        false,
      );
    }
    expect(credentialTokenConsumeRequestSchema.safeParse({ token: body.token }).success).toBe(
      false,
    );
    expect(
      credentialTokenConsumeRequestSchema.safeParse({ ...body, newPassword: '' }).success,
    ).toBe(false);
  });
});

describe('issuance', () => {
  it('has an empty request: nothing may be overridden', () => {
    expect(credentialLinkRequestSchema.safeParse({}).success).toBe(true);
    for (const extra of ['tenantId', 'userId', 'purpose', 'redirect', 'origin', 'token']) {
      expect(credentialLinkRequestSchema.safeParse({ [extra]: 'x' }).success).toBe(false);
    }
  });

  it('returns a link ending in the token fragment, and an expiry, nothing else', () => {
    const ok = {
      link: `https://spa-a.spa.localhost/kich-hoat#${token()}`,
      expiresAt: new Date().toISOString(),
    };
    expect(credentialLinkResponseSchema.safeParse(ok).success).toBe(true);
    expect(credentialLinkResponseSchema.safeParse({ ...ok, token: token() }).success).toBe(false);
    expect(
      credentialLinkResponseSchema.safeParse({ ...ok, link: 'https://spa.vn/x' }).success,
    ).toBe(false);
    expect(
      credentialLinkResponseSchema.safeParse({ ...ok, link: `https://spa.vn/x?t=${token()}` })
        .success,
    ).toBe(false);
  });

  it('expires activation after 72 hours and reset after one hour', () => {
    expect(CREDENTIAL_TOKEN_TTL_SECONDS).toEqual({ activation: 259_200, password_reset: 3600 });
  });
});

describe('error codes', () => {
  it('are valid stable codes', () => {
    for (const code of Object.values(CREDENTIAL_TOKEN_ERROR_CODES)) {
      expect(errorCodeSchema.safeParse(code).success).toBe(true);
    }
  });
});
