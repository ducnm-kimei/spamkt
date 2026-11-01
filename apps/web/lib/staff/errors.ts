// Staff-call failures as a message key under `staff.errors`. The screens never show server text;
// they pick a catalog message by the stable ApiProblem code (DoD §4).
import { ROLE_ERROR_CODES, STAFF_ERROR_CODES } from '@spamkt/shared';
import { ApiError } from '../api/client';

export type StaffErrorKey =
  | 'identifierTaken'
  | 'quota'
  | 'subscription'
  | 'escalation'
  | 'ownerChainWide'
  | 'lastOwner'
  | 'changed'
  | 'notFound'
  | 'forbidden'
  | 'selfTarget'
  | 'invalid'
  | 'generic';

export function staffErrorKey(error: unknown): StaffErrorKey {
  if (!(error instanceof ApiError)) return 'generic';
  switch (error.code) {
    case STAFF_ERROR_CODES.USER_IDENTIFIER_TAKEN:
      return 'identifierTaken';
    case STAFF_ERROR_CODES.USER_QUOTA_EXCEEDED:
      return 'quota';
    case STAFF_ERROR_CODES.SUBSCRIPTION_MISSING:
      return 'subscription';
    case STAFF_ERROR_CODES.LAST_OWNER:
      return 'lastOwner';
    case ROLE_ERROR_CODES.ROLE_ESCALATION:
      return 'escalation';
    case 'OWNER_ROLE_CHAIN_WIDE_ONLY':
      return 'ownerChainWide';
    case 'ASSIGNMENTS_CHANGED':
      return 'changed';
    case 'SELF_TARGET':
      return 'selfTarget';
  }
  if (error.status === 404) return 'notFound';
  if (error.status === 403) return 'forbidden';
  if (error.status === 400 || error.code === 'INVALID_ASSIGNMENTS') return 'invalid';
  return 'generic';
}
