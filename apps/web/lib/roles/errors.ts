// Role-call failures as a message key under `roles.errors` (stable ApiProblem codes, no server text).
import { API_ERROR_CODES, ROLE_ERROR_CODES } from '@spamkt/shared';
import { ApiError } from '../api/client';

export type RoleErrorKey =
  | 'nameTaken'
  | 'inUse'
  | 'immutable'
  | 'escalation'
  | 'conflict'
  | 'invalidGrant'
  | 'forbidden'
  | 'notFound'
  | 'invalid'
  | 'generic';

export function roleErrorKey(error: unknown): RoleErrorKey {
  if (!(error instanceof ApiError)) return 'generic';
  switch (error.code) {
    case ROLE_ERROR_CODES.ROLE_NAME_TAKEN:
      return 'nameTaken';
    case ROLE_ERROR_CODES.ROLE_IN_USE:
      return 'inUse';
    case ROLE_ERROR_CODES.SYSTEM_ROLE_IMMUTABLE:
      return 'immutable';
    case ROLE_ERROR_CODES.ROLE_ESCALATION:
      return 'escalation';
    case ROLE_ERROR_CODES.VERSION_CONFLICT:
      return 'conflict';
    case ROLE_ERROR_CODES.INVALID_GRANT:
      return 'invalidGrant';
  }
  if (error.status === 403) return 'forbidden';
  if (error.status === 404) return 'notFound';
  if (error.status === 400 || error.code === API_ERROR_CODES.BAD_REQUEST) return 'invalid';
  return 'generic';
}
