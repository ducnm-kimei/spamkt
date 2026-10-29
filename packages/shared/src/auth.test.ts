// Login contracts (S1-07c): identifier normalisation as users stores it, the login body schema and
// the password-creation policy.
import { describe, expect, it } from 'vitest';
import {
  AUTH_ERROR_CODES,
  accessTokenResponseSchema,
  ERROR_CODE_PATTERN,
  isAcceptablePassword,
  isWellFormedText,
  utf8ByteLength,
  E164_PHONE_PATTERN,
  loginRequestSchema,
  normalizeEmail,
  normalizePhone,
  parseLoginIdentifier,
  PASSWORD_MAX_BYTES,
  passwordPolicyIssues,
} from './index.ts';

describe('normalizePhone', () => {
  it('turns Vietnamese national and international forms into one E.164 number', () => {
    for (const input of [
      '0912345678',
      '0912 345 678',
      '091.234.5678',
      '(091) 234-5678',
      '+84912345678',
      '+84 912 345 678',
      ' 0912345678 ',
      '０９１２３４５６７８', // full-width digits (NFKC)
    ])
      expect(normalizePhone(input), input).toBe('+84912345678');
    expect(normalizePhone('+84 28 1234 5678')).toBe('+842812345678'); // landline
    expect(normalizePhone('+1 650 253 0000')).toBe('+16502530000'); // other country, with +
  });

  it('refuses what is not one valid phone number', () => {
    for (const input of [
      '',
      '123',
      '0281234567', // too short for a VN landline
      '0912345678 ext 12',
      'call 0912345678',
      '0912345678a',
      '+84912345678;+84912345679',
      '+0912345678',
      '9'.repeat(40),
    ])
      expect(normalizePhone(input), input).toBeUndefined();
  });

  it('only ever returns the users.phone_e164 form', () => {
    for (const input of ['0912345678', '+84 28 1234 5678', '+44 20 7946 0958'])
      expect(normalizePhone(input)).toMatch(E164_PHONE_PATTERN);
  });
});

describe('normalizeEmail and parseLoginIdentifier', () => {
  it('trims and lower-cases emails, refusing malformed or over-long ones', () => {
    expect(normalizeEmail('  Owner@Spa.VN ')).toBe('owner@spa.vn');
    expect(normalizeEmail('ｏｗｎｅｒ＠ｓｐａ．ｖｎ')).toBe('owner@spa.vn'); // full-width (NFKC)
    // 254 code points is the limit (char_length), even when they take two UTF-16 units each.
    expect(normalizeEmail(`${'😀'.repeat(247)}@spa.vn`)).toBe(`${'😀'.repeat(247)}@spa.vn`);
    expect(normalizeEmail(`${'😀'.repeat(248)}@spa.vn`)).toBeUndefined();
    for (const bad of [
      'owner',
      'a@b@c',
      'a b@spa.vn',
      '@spa.vn',
      'owner@',
      `${'a'.repeat(250)}@b.vn`,
    ])
      expect(normalizeEmail(bad), bad).toBeUndefined();
  });

  it('reads an @ as an email and anything else as a phone', () => {
    expect(parseLoginIdentifier('Owner@Spa.vn')).toEqual({ kind: 'email', email: 'owner@spa.vn' });
    expect(parseLoginIdentifier('owner＠spa.vn')).toEqual({ kind: 'email', email: 'owner@spa.vn' });
    expect(parseLoginIdentifier('0912 345 678')).toEqual({
      kind: 'phone',
      phoneE164: '+84912345678',
    });
    for (const bad of ['nguyenvana', '0912@', '12', ''])
      expect(parseLoginIdentifier(bad)).toBeUndefined();
  });
});

describe('loginRequestSchema', () => {
  it('keeps the password exactly as typed and bounds sizes only', () => {
    const body = { identifier: '0912345678', password: '  Mật khẩu  ' };
    expect(loginRequestSchema.parse(body)).toEqual(body);
    // An unknown identifier form is not a 400: the API answers it as a failed login.
    expect(loginRequestSchema.safeParse({ identifier: 'nguyenvana', password: 'x' }).success).toBe(
      true,
    );
  });

  it('accepts any password the API can verify, even one the creation policy refuses', () => {
    for (const password of ['short', 'đ'.repeat(PASSWORD_MAX_BYTES / 2), 'x'.repeat(64)])
      expect(loginRequestSchema.safeParse({ identifier: 'a@b.vn', password }).success).toBe(true);
  });

  it('refuses empty, oversized or malformed passwords, extra keys and missing fields', () => {
    const bad: unknown[] = [
      { identifier: 'a@b.vn', password: '' },
      { identifier: 'a@b.vn', password: `${'đ'.repeat(PASSWORD_MAX_BYTES / 2)}x` }, // 1025 bytes
      { identifier: 'a@b.vn', password: 'pass\uD83Dword' }, // lone surrogate
      { identifier: '', password: 'x' },
      { identifier: 'a'.repeat(255), password: 'x' },
      { identifier: 'a@b.vn', password: 'x', tenantId: '0190e2b0-0000-7000-8000-000000000000' },
      { identifier: 'a@b.vn' },
      { identifier: 1, password: 'x' },
    ];
    for (const body of bad) expect(loginRequestSchema.safeParse(body).success).toBe(false);
  });

  it('describes the access-token response', () => {
    const ok = { accessToken: 'a.b.c', tokenType: 'Bearer', expiresIn: 900 };
    expect(accessTokenResponseSchema.parse(ok)).toEqual(ok);
    expect(accessTokenResponseSchema.safeParse({ ...ok, refreshToken: 'x' }).success).toBe(false);
  });
});

describe('passwordPolicyIssues', () => {
  const account = { phoneE164: '+84912345678', email: 'owner@spa.vn' };

  it('allows 10+ characters with no upper limit below 64', () => {
    expect(passwordPolicyIssues('mười kí tự', account)).toEqual([]); // 10 code points
    expect(passwordPolicyIssues('😀'.repeat(10), account)).toEqual([]); // code points, not UTF-16
    expect(passwordPolicyIssues('x'.repeat(200), account)).toEqual([]);
  });

  it('refuses short, oversized, malformed and identifier-equal passwords', () => {
    expect(passwordPolicyIssues('ngắn', account)).toEqual(['PASSWORD_TOO_SHORT']);
    expect(passwordPolicyIssues('x'.repeat(PASSWORD_MAX_BYTES + 1))).toEqual(['PASSWORD_TOO_LONG']);
    expect(passwordPolicyIssues('pass\uDE00word-long')).toEqual(['PASSWORD_MALFORMED']);
    for (const same of ['0912345678', '0912 345 678', '+84912345678', 'Owner@Spa.vn'])
      expect(passwordPolicyIssues(same, account), same).toContain('PASSWORD_MATCHES_IDENTIFIER');
    expect(passwordPolicyIssues('0912345678', {})).toEqual([]);
  });
});

describe('auth error codes', () => {
  it('are stable, upper snake case codes', () => {
    for (const code of Object.values(AUTH_ERROR_CODES)) expect(code).toMatch(ERROR_CODE_PATTERN);
    expect(AUTH_ERROR_CODES).toEqual({
      AUTH_INVALID_CREDENTIALS: 'AUTH_INVALID_CREDENTIALS',
      AUTH_TOO_MANY_ATTEMPTS: 'AUTH_TOO_MANY_ATTEMPTS',
      AUTH_UNAUTHENTICATED: 'AUTH_UNAUTHENTICATED',
      AUTH_TOKEN_EXPIRED: 'AUTH_TOKEN_EXPIRED',
      AUTH_REFRESH_INVALID: 'AUTH_REFRESH_INVALID',
      CURRENT_PASSWORD_INVALID: 'CURRENT_PASSWORD_INVALID',
      PASSWORD_POLICY: 'PASSWORD_POLICY',
      PASSWORD_UNCHANGED: 'PASSWORD_UNCHANGED',
      PASSWORD_CHANGED_CONCURRENTLY: 'PASSWORD_CHANGED_CONCURRENTLY',
    });
  });
});

describe('text helpers (no ES2024 String.prototype.isWellFormed)', () => {
  it('detect lone surrogates the way isWellFormed does', () => {
    const samples = [
      '',
      'abc',
      'Mật khẩu',
      '😀',
      'a😀b',
      '\uD83D',
      '\uDE00',
      'a\uD83Db',
      '\uDE00\uD83D',
      '😀\uD83D',
    ];
    for (const text of samples)
      expect(isWellFormedText(text), JSON.stringify(text)).toBe(text.isWellFormed());
  });

  it('count UTF-8 bytes like an encoder', () => {
    for (const text of ['', 'abc', 'đ', 'Mật khẩu', '😀', '€'.repeat(5)])
      expect(utf8ByteLength(text)).toBe(new TextEncoder().encode(text).length);
  });

  it('isAcceptablePassword is the login schema and PasswordService limit', () => {
    expect(isAcceptablePassword('x')).toBe(true);
    expect(isAcceptablePassword('đ'.repeat(PASSWORD_MAX_BYTES / 2))).toBe(true);
    for (const bad of ['', 'đ'.repeat(PASSWORD_MAX_BYTES / 2) + 'x', 'a\uD83D', 42, undefined])
      expect(isAcceptablePassword(bad)).toBe(false);
  });
});

describe('loginRequestSchema trimming', () => {
  it('trims the identifier before bounding it, in code points', () => {
    const email = `${'a'.repeat(247)}@spa.vn`; // 254
    expect(loginRequestSchema.parse({ identifier: ` ${email} `, password: 'x' }).identifier).toBe(
      email,
    );
    expect(
      loginRequestSchema.safeParse({ identifier: `${'😀'.repeat(247)}@spa.vn`, password: 'x' })
        .success,
    ).toBe(true);
    expect(loginRequestSchema.safeParse({ identifier: '   ', password: 'x' }).success).toBe(false);
  });
});
