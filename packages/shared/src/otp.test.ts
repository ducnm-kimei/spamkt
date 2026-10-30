// Login OTP contracts (S1-11a): strict shapes, six-digit codes, stable error codes.
import { describe, expect, it } from 'vitest';
import {
  effectiveLoginOtpMode,
  LOGIN_OTP_MODES,
  OTP_CHALLENGE_MAX_LIFETIME_MINUTES,
  OTP_ERROR_CODES,
  OTP_MAX_ATTEMPTS,
  OTP_MAX_RESENDS,
  errorCodeSchema,
  loginOtpModeSchema,
  loginOtpRequiredResponseSchema,
  loginOtpSettingsRequestSchema,
  otpCodeSchema,
  otpResendRequestSchema,
  otpVerifyRequestSchema,
} from './index.ts';

const challengeId = '0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b';

describe('login OTP contracts', () => {
  it('keeps the limits the DB CHECKs use (0018 migration: 5, 3, 15 minutes)', () => {
    expect([OTP_MAX_ATTEMPTS, OTP_MAX_RESENDS, OTP_CHALLENGE_MAX_LIFETIME_MINUTES]).toEqual([
      5, 3, 15,
    ]);
  });

  it('accepts only six decimal digits, leading zeroes kept', () => {
    for (const ok of ['000000', '012345', '999999'])
      expect(otpCodeSchema.safeParse(ok).success).toBe(true);
    for (const bad of ['12345', '1234567', '12345a', ' 12345', '123456\n', 123456, null]) {
      expect(otpCodeSchema.safeParse(bad).success).toBe(false);
    }
  });

  it('rejects unknown fields and bad ids on every request', () => {
    expect(otpVerifyRequestSchema.safeParse({ challengeId, code: '012345' }).success).toBe(true);
    expect(otpResendRequestSchema.safeParse({ challengeId }).success).toBe(true);
    for (const extra of ['tenantId', 'userId', 'redirect']) {
      expect(
        otpVerifyRequestSchema.safeParse({ challengeId, code: '012345', [extra]: 'x' }).success,
      ).toBe(false);
      expect(otpResendRequestSchema.safeParse({ challengeId, [extra]: 'x' }).success).toBe(false);
    }
    expect(otpVerifyRequestSchema.safeParse({ challengeId: 'nope', code: '012345' }).success).toBe(
      false,
    );
    expect(otpResendRequestSchema.safeParse({}).success).toBe(false);
  });

  it('effectiveLoginOtpMode fails closed', () => {
    expect(
      [undefined, null, {}, { loginOtp: null }, { loginOtp: 'off' }, { loginOtp: 'on' }].map(
        effectiveLoginOtpMode,
      ),
    ).toEqual(['off', 'off', 'off', 'off', 'off', 'on']);
    for (const bad of ['off', [], 0, { loginOtp: 'totp' }, { loginOtp: 1 }]) {
      expect(effectiveLoginOtpMode(bad)).toBe('on');
    }
  });

  it('knows only the off and on modes', () => {
    expect(LOGIN_OTP_MODES).toEqual(['off', 'on']);
    expect(loginOtpModeSchema.safeParse('totp').success).toBe(false);
    expect(loginOtpSettingsRequestSchema.safeParse({ loginOtp: 'on' }).success).toBe(true);
    expect(loginOtpSettingsRequestSchema.safeParse({ loginOtp: 'on', other: 1 }).success).toBe(
      false,
    );
  });

  it('shapes the otp_required outcome without any token', () => {
    const body = { status: 'otp_required', challengeId, expiresAt: '2026-10-30T10:00:00.000Z' };
    expect(loginOtpRequiredResponseSchema.safeParse(body).success).toBe(true);
    expect(loginOtpRequiredResponseSchema.safeParse({ ...body, accessToken: 'x' }).success).toBe(
      false,
    );
  });

  it('keeps stable, valid error codes', () => {
    for (const code of Object.values(OTP_ERROR_CODES))
      expect(errorCodeSchema.safeParse(code).success).toBe(true);
  });
});
