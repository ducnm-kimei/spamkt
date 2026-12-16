// S11-03a: customer portal auth wire contract (no database).
import {
  PORTAL_AUTH_ERROR_CODES,
  PORTAL_SESSION_COOKIE,
  PORTAL_SESSION_COOKIE_PATH,
  PORTAL_SESSION_TTL_SECONDS,
  portalAuthLoginRequestSchema,
  portalAuthResetRequestSchema,
  portalAuthStartRequestSchema,
  portalAuthStartResponseSchema,
  portalAuthVerifyRequestSchema,
  portalAuthVerifyResponseSchema,
  portalMeResponseSchema,
} from '@spamkt/shared';
import { describe, expect, it } from 'vitest';

const ticket = 'A'.repeat(43);
const password = 'a long enough password';
const valid = {
  start: { phone: '0901234567', purpose: 'register' },
  startResponse: { status: 'accepted' },
  verify: { phone: '0901234567', purpose: 'reset', code: '123456' },
  verifyResponse: { ticket, purpose: 'reset', expiresAt: '2026-12-16T10:00:00.000Z' },
  login: { phone: '0901234567', password },
  reset: { ticket, password },
  me: {
    account: { phoneMasked: '09xx xxx 567', termsVersion: 'v1' },
    customer: { displayName: null },
  },
};
const cases = [
  ['start request', portalAuthStartRequestSchema, valid.start, { phone: 'x'.repeat(33) }],
  ['start response', portalAuthStartResponseSchema, valid.startResponse, { status: 'ok' }],
  ['verify request', portalAuthVerifyRequestSchema, valid.verify, { code: '12345' }],
  [
    'verify response',
    portalAuthVerifyResponseSchema,
    valid.verifyResponse,
    { ticket: 'A'.repeat(42) },
  ],
  ['login request', portalAuthLoginRequestSchema, valid.login, { phone: '' }],
  ['reset request', portalAuthResetRequestSchema, valid.reset, { password: 'short' }],
  [
    'me response',
    portalMeResponseSchema,
    valid.me,
    { account: { phoneMasked: 1, termsVersion: 'v1' } },
  ],
] as const;

describe('portal auth contract', () => {
  it.each(cases)(
    '%s accepts a valid body, rejects an unknown key and a bad field',
    (_n, schema, ok, bad) => {
      expect(schema.safeParse(ok).success).toBe(true);
      expect(schema.safeParse({ ...ok, extra: 1 }).success).toBe(false);
      expect(schema.safeParse({ ...ok, ...bad }).success).toBe(false);
    },
  );

  it('refuses unknown keys inside nested objects of the me response', () => {
    expect(
      portalMeResponseSchema.safeParse({
        ...valid.me,
        account: { ...valid.me.account, extra: 1 },
      }).success,
    ).toBe(false);
  });

  it('trims the phone and refuses an unknown purpose', () => {
    expect(
      portalAuthStartRequestSchema.parse({ ...valid.start, phone: ' 0901234567 ' }).phone,
    ).toBe('0901234567');
    expect(
      portalAuthStartRequestSchema.safeParse({ ...valid.start, purpose: 'login' }).success,
    ).toBe(false);
  });

  it('pins the cookie, its path, the 90-day lifetime and the error codes', () => {
    expect(PORTAL_SESSION_COOKIE).toBe('spa_portal');
    expect(PORTAL_SESSION_COOKIE_PATH).toBe('/api/portal');
    expect(PORTAL_SESSION_TTL_SECONDS).toBe(90 * 24 * 3600);
    for (const [key, value] of Object.entries(PORTAL_AUTH_ERROR_CODES)) expect(value).toBe(key);
  });
});
