import { PORTAL_AUTH_ERROR_CODES, PORTAL_ERROR_CODES } from '@spamkt/shared';
import { ApiError } from './public';

export type AuthErrorKind =
  | 'phone'
  | 'proof'
  | 'login'
  | 'session'
  | 'rateLimited'
  | 'busy'
  | 'termsOutdated'
  | 'registerUnavailable'
  | 'accountExists'
  | 'unavailable'
  | 'network'
  | 'generic';

export function classifyAuthError(error: unknown): {
  kind: AuthErrorKind;
  messageKey: string;
  retryAfterSeconds?: number;
} {
  if (!(error instanceof ApiError)) return { kind: 'generic', messageKey: 'errors.generic' };
  if (error.status === 400 && error.code === 'BAD_REQUEST')
    return { kind: 'phone', messageKey: 'auth.error.phone' };
  switch (error.code) {
    case PORTAL_AUTH_ERROR_CODES.PORTAL_PROOF_INVALID:
      return { kind: 'proof', messageKey: 'auth.error.proof' };
    case PORTAL_AUTH_ERROR_CODES.PORTAL_LOGIN_FAILED:
      return { kind: 'login', messageKey: 'auth.error.login' };
    case PORTAL_AUTH_ERROR_CODES.PORTAL_SESSION_INVALID:
      return { kind: 'session', messageKey: 'auth.error.session' };
    case PORTAL_AUTH_ERROR_CODES.PORTAL_TERMS_OUTDATED:
      return { kind: 'termsOutdated', messageKey: 'auth.error.termsOutdated' };
    case PORTAL_AUTH_ERROR_CODES.PORTAL_REGISTER_UNAVAILABLE:
      return { kind: 'registerUnavailable', messageKey: 'auth.error.registerUnavailable' };
    case PORTAL_AUTH_ERROR_CODES.PORTAL_ACCOUNT_EXISTS:
      return { kind: 'accountExists', messageKey: 'auth.error.accountExists' };
    case PORTAL_ERROR_CODES.PORTAL_UNAVAILABLE:
      if (error.status === 404) return { kind: 'unavailable', messageKey: 'unavailable.title' };
      break;
  }
  if (error.status === 429)
    return {
      kind: 'rateLimited',
      messageKey: 'auth.error.rateLimited',
      retryAfterSeconds: error.retryAfterSeconds ?? 60,
    };
  if (error.status === 503) return { kind: 'busy', messageKey: 'auth.error.busy' };
  if (error.status === 0) return { kind: 'network', messageKey: 'errors.network' };
  return { kind: 'generic', messageKey: 'errors.generic' };
}
