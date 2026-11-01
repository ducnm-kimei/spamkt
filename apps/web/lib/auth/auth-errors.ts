// What an auth-call failure means for the screen. The screens never show the server's words: they
// pick a message from the Vietnamese catalog by `kind`. Login is deliberately vague (US-TEN-01):
// wrong password, unknown user, locked, disabled and suspended tenant all read "invalid".
import { AUTH_ERROR_CODES, OTP_ERROR_CODES, PLATFORM_AUTH_ERROR_CODES } from '@spamkt/shared';
import { ApiError } from '../api/client';

export type AuthErrorKind =
  | 'invalid' // 401 AUTH_INVALID_CREDENTIALS / OTP_INVALID
  | 'tooMany' // 429 AUTH_TOO_MANY_ATTEMPTS
  | 'resendLimit' // 429 OTP_RESEND_LIMIT
  | 'unknownHost' // 404 TENANT_NOT_FOUND
  | 'unavailable'; // everything else, including a network failure

export interface AuthFailure {
  readonly kind: AuthErrorKind;
  /** Whole minutes to wait (at least 1) for `tooMany` when the server said how long. */
  readonly minutes: number | null;
}

export function describeAuthError(error: unknown): AuthFailure {
  if (!(error instanceof ApiError)) return { kind: 'unavailable', minutes: null };
  switch (error.code) {
    case AUTH_ERROR_CODES.AUTH_INVALID_CREDENTIALS:
    case PLATFORM_AUTH_ERROR_CODES.PLATFORM_AUTH_INVALID_CREDENTIALS:
    case OTP_ERROR_CODES.OTP_INVALID:
      return { kind: 'invalid', minutes: null };
    case AUTH_ERROR_CODES.AUTH_TOO_MANY_ATTEMPTS:
    case PLATFORM_AUTH_ERROR_CODES.PLATFORM_AUTH_TOO_MANY_ATTEMPTS:
      return {
        kind: 'tooMany',
        minutes:
          error.retryAfterSeconds === null
            ? null
            : Math.max(1, Math.ceil(error.retryAfterSeconds / 60)),
      };
    case OTP_ERROR_CODES.OTP_RESEND_LIMIT:
      return { kind: 'resendLimit', minutes: null };
    case 'TENANT_NOT_FOUND':
      return { kind: 'unknownHost', minutes: null };
    default:
      return { kind: 'unavailable', minutes: null };
  }
}
