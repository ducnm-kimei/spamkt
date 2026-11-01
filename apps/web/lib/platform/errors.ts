// Failures of the platform tenant API as a key under `platform.tenants.errors` (stable ApiProblem
// codes, never server text).
import { PLATFORM_TENANT_ERROR_CODES as C } from '@spamkt/shared';
import { ApiError } from '../api/client';

export type PlatformErrorKey =
  | 'slugTaken'
  | 'slugReserved'
  | 'planUnknown'
  | 'domainTaken'
  | 'invalid'
  | 'forbidden'
  | 'stateConflict'
  | 'domainProtected'
  | 'domainLimit'
  | 'domainDefault'
  | 'ownerNotInvited'
  | 'generic';

export function platformErrorKey(error: unknown): PlatformErrorKey {
  if (!(error instanceof ApiError)) return 'generic';
  switch (error.code) {
    case C.PROVISION_TENANT_EXISTS:
      return 'slugTaken';
    case C.PROVISION_SLUG_RESERVED:
      return 'slugReserved';
    case C.PROVISION_PLAN_UNKNOWN:
      return 'planUnknown';
    case C.PROVISION_DOMAIN_TAKEN:
    case C.DOMAIN_TAKEN:
      return 'domainTaken';
    case C.DOMAIN_PROTECTED:
      return 'domainProtected';
    case C.DOMAIN_LIMIT_REACHED:
      return 'domainLimit';
    case C.DOMAIN_IS_DEFAULT:
      return 'domainDefault';
    case C.TENANT_STATE_CONFLICT:
      return 'stateConflict';
    case C.OWNER_NOT_INVITED:
      return 'ownerNotInvited';
    case C.PROVISION_ARGUMENT_INVALID:
      return 'invalid';
  }
  if (error.status === 403) return 'forbidden';
  if (error.status === 400 || error.status === 422) return 'invalid';
  return 'generic';
}
