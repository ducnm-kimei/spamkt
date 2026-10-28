// Super Admin authentication contracts (S1-15i; US-ADM-01, Q-16 (a)), shared by the API (S1-15j,
// S1-15m) and the Super Admin web app (S1-21). One login request carries email, password AND the
// TOTP code (TOTP is mandatory: there is no password-only step and no partial session). Its own
// error codes, so the web app never mixes the platform surface with a tenant's. A failed login
// never says which factor was wrong.
import { z } from 'zod';
import { accessTokenResponseSchema, EMAIL_MAX_LENGTH, passwordSchema } from './auth.ts';
import type { ErrorCode } from './errors.ts';

/** Business error codes of Super Admin authentication. */
export const PLATFORM_AUTH_ERROR_CODES = {
  /** 401 login: wrong email, password or TOTP code, a replayed code, a disabled or locked
   * account, all alike: never says which. */
  PLATFORM_AUTH_INVALID_CREDENTIALS: 'PLATFORM_AUTH_INVALID_CREDENTIALS',
  /** 429 login: too many failed attempts from this address; Retry-After gives the wait. */
  PLATFORM_AUTH_TOO_MANY_ATTEMPTS: 'PLATFORM_AUTH_TOO_MANY_ATTEMPTS',
  /** 401: no, invalid or revoked platform access token (a tenant token is invalid here). */
  PLATFORM_AUTH_UNAUTHENTICATED: 'PLATFORM_AUTH_UNAUTHENTICATED',
  /** 401: the platform access token expired; the client refreshes and retries once. */
  PLATFORM_AUTH_TOKEN_EXPIRED: 'PLATFORM_AUTH_TOKEN_EXPIRED',
  /** 401 refresh: missing, unknown, expired, reused or revoked refresh token; log in again. */
  PLATFORM_AUTH_REFRESH_INVALID: 'PLATFORM_AUTH_REFRESH_INVALID',
} as const satisfies Record<string, ErrorCode>;
export type PlatformAuthErrorCode =
  (typeof PLATFORM_AUTH_ERROR_CODES)[keyof typeof PLATFORM_AUTH_ERROR_CODES];

/** Digits of a TOTP code (RFC 6238 default; the API's TOTP_DIGITS). */
export const PLATFORM_TOTP_DIGITS = 6;

/**
 * POST /api/platform/auth/login body. The email is only bounded here: the API normalises it
 * (normalizeEmail) and a malformed one fails like a wrong one, not as a validation error. The
 * password follows the login rule (passwordSchema: never trimmed). The code is exactly
 * PLATFORM_TOTP_DIGITS ASCII digits.
 */
export const platformLoginRequestSchema = z.strictObject({
  email: z
    .string()
    .trim()
    .min(1)
    .refine((v) => [...v].length <= EMAIL_MAX_LENGTH),
  password: passwordSchema,
  totpCode: z.string().regex(new RegExp(`^[0-9]{${PLATFORM_TOTP_DIGITS}}$`)),
});
export type PlatformLoginRequest = z.infer<typeof platformLoginRequestSchema>;

/** Successful platform login or refresh: the same shape as the tenant one (the refresh token
 * travels only in the platform cookie). */
export const platformAccessTokenResponseSchema = accessTokenResponseSchema;
export type PlatformAccessTokenResponse = z.infer<typeof platformAccessTokenResponseSchema>;
