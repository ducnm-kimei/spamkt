// Login OTP contracts (S1-11a; US-TEN-04, Q-05 (d)): the optional second step after a correct
// password, off by default and unavailable at runtime until a real channel is approved. Strict
// shapes: the tenant comes from the resolved Host and the user from the stored challenge, so no
// field can name either. The code is six digits, lives only in transient memory and the channel's
// delivery; it is never stored, logged, audited or returned. Challenge ids are short-lived bearer
// capabilities: never log them.
import { z } from 'zod';
import type { ErrorCode } from './errors.ts';

export const OTP_CODE_LENGTH = 6;
/** Six decimal digits, leading zeroes kept (a string, never a number). */
export const OTP_CODE_PATTERN = /^[0-9]{6}$/;
export const otpCodeSchema = z.string().regex(OTP_CODE_PATTERN);

/** Seconds a code is valid from creation or from a resend; the whole challenge ends at 15 minutes. */
export const OTP_CODE_TTL_SECONDS = 5 * 60;
export const OTP_CHALLENGE_MAX_LIFETIME_SECONDS = 15 * 60;
/** Single source of the challenge limits; the DB CHECKs (otp_challenges) use the same values. */
export const OTP_CHALLENGE_MAX_LIFETIME_MINUTES = OTP_CHALLENGE_MAX_LIFETIME_SECONDS / 60;
/** Wrong codes before the challenge is cancelled. */
export const OTP_MAX_ATTEMPTS = 5;
/** Resends per challenge. */
export const OTP_MAX_RESENDS = 3;
/** Resends per user in a rolling window, on top of the per-challenge cap (anti password-restart). */
export const OTP_RESEND_WINDOW_SECONDS = 15 * 60;

/** `tenants.settings.loginOtp`: absent means 'off'; an invalid explicit value is an error, never a bypass. */
export const LOGIN_OTP_MODES = ['off', 'on'] as const;
export const loginOtpModeSchema = z.enum(LOGIN_OTP_MODES);
export type LoginOtpMode = (typeof LOGIN_OTP_MODES)[number];

/**
 * The effective login OTP mode of a stored `tenants.settings` value. Fails closed: only an absent
 * settings/loginOtp (or null) or a valid 'off' is 'off'; a non-object settings or an invalid value is 'on'.
 */
export function effectiveLoginOtpMode(settings: unknown): LoginOtpMode {
  if (settings === undefined || settings === null) return 'off';
  if (typeof settings !== 'object' || Array.isArray(settings)) return 'on';
  const mode = (settings as Record<string, unknown>).loginOtp;
  if (mode === undefined || mode === null) return 'off';
  const parsed = loginOtpModeSchema.safeParse(mode);
  return parsed.success && parsed.data === 'off' ? 'off' : 'on';
}

/** PATCH /api/tenant/login-otp body. */
export const loginOtpSettingsRequestSchema = z.strictObject({ loginOtp: loginOtpModeSchema });
export type LoginOtpSettingsRequest = z.infer<typeof loginOtpSettingsRequestSchema>;

/** POST /api/auth/otp/verify body (public). */
export const otpVerifyRequestSchema = z.strictObject({
  challengeId: z.uuid(),
  code: otpCodeSchema,
});
export type OtpVerifyRequest = z.infer<typeof otpVerifyRequestSchema>;

/** POST /api/auth/otp/resend body (public). */
export const otpResendRequestSchema = z.strictObject({ challengeId: z.uuid() });
export type OtpResendRequest = z.infer<typeof otpResendRequestSchema>;

/** Login outcome when OTP is on and the password was right: no session or token exists yet. The
 * password-only success response is unchanged. */
export const loginOtpRequiredResponseSchema = z.strictObject({
  status: z.literal('otp_required'),
  challengeId: z.uuid(),
  expiresAt: z.iso.datetime(),
});
export type LoginOtpRequiredResponse = z.infer<typeof loginOtpRequiredResponseSchema>;

/** Business error codes of the OTP step (errors.ts: modules own their codes). */
export const OTP_ERROR_CODES = {
  /** 401 verify/resend: unknown, foreign, expired, consumed, stale, exhausted or wrong, all alike. */
  OTP_INVALID: 'OTP_INVALID',
  /** 503: OTP is on but no channel is available, or enabling it while none is. */
  OTP_CHANNEL_UNAVAILABLE: 'OTP_CHANNEL_UNAVAILABLE',
  /** 429 resend: the per-challenge or per-user resend budget is spent. */
  OTP_RESEND_LIMIT: 'OTP_RESEND_LIMIT',
} as const satisfies Record<string, ErrorCode>;
export type OtpErrorCode = (typeof OTP_ERROR_CODES)[keyof typeof OTP_ERROR_CODES];
