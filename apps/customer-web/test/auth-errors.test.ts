// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { ApiError, NETWORK_ERROR } from '../lib/portal/public';
import { classifyAuthError, type AuthErrorKind } from '../lib/portal/auth-errors';

interface Expected {
  kind: AuthErrorKind;
  messageKey: string;
  retryAfterSeconds?: number;
}

const cases: [string, unknown, Expected][] = [
  [
    '400 BAD_REQUEST',
    new ApiError(400, 'BAD_REQUEST'),
    { kind: 'phone', messageKey: 'auth.error.phone' },
  ],
  [
    'PORTAL_PROOF_INVALID',
    new ApiError(400, 'PORTAL_PROOF_INVALID'),
    { kind: 'proof', messageKey: 'auth.error.proof' },
  ],
  [
    'PORTAL_LOGIN_FAILED',
    new ApiError(401, 'PORTAL_LOGIN_FAILED'),
    { kind: 'login', messageKey: 'auth.error.login' },
  ],
  [
    'PORTAL_SESSION_INVALID',
    new ApiError(401, 'PORTAL_SESSION_INVALID'),
    { kind: 'session', messageKey: 'auth.error.session' },
  ],
  [
    '429 without retryAfterSeconds',
    new ApiError(429, 'RATE_LIMITED'),
    { kind: 'rateLimited', messageKey: 'auth.error.rateLimited', retryAfterSeconds: 60 },
  ],
  ['503', new ApiError(503, 'HTTP_503'), { kind: 'busy', messageKey: 'auth.error.busy' }],
  [
    'PORTAL_TERMS_OUTDATED',
    new ApiError(409, 'PORTAL_TERMS_OUTDATED'),
    { kind: 'termsOutdated', messageKey: 'auth.error.termsOutdated' },
  ],
  [
    'PORTAL_REGISTER_UNAVAILABLE',
    new ApiError(409, 'PORTAL_REGISTER_UNAVAILABLE'),
    { kind: 'registerUnavailable', messageKey: 'auth.error.registerUnavailable' },
  ],
  [
    'PORTAL_ACCOUNT_EXISTS',
    new ApiError(409, 'PORTAL_ACCOUNT_EXISTS'),
    { kind: 'accountExists', messageKey: 'auth.error.accountExists' },
  ],
  [
    '404 PORTAL_UNAVAILABLE',
    new ApiError(404, 'PORTAL_UNAVAILABLE'),
    { kind: 'unavailable', messageKey: 'unavailable.title' },
  ],
  ['status 0', new ApiError(0, NETWORK_ERROR), { kind: 'network', messageKey: 'errors.network' }],
  ['non-ApiError', new Error('x'), { kind: 'generic', messageKey: 'errors.generic' }],
  [
    'unknown 409 code',
    new ApiError(409, 'UNKNOWN_CODE'),
    { kind: 'generic', messageKey: 'errors.generic' },
  ],
];

describe('classifyAuthError', () => {
  it.each(cases)('classifies %s', (_name, error, expected) => {
    expect(classifyAuthError(error)).toEqual(expected);
  });

  it('uses the server retryAfterSeconds for 429', () => {
    expect(classifyAuthError(new ApiError(429, 'RATE_LIMITED', 12))).toEqual({
      kind: 'rateLimited',
      messageKey: 'auth.error.rateLimited',
      retryAfterSeconds: 12,
    });
  });
});
