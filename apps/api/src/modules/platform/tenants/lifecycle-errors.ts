// Fixed refusals of the tenant lifecycle definers (migration 0028) as HTTP errors (S1-16k). The
// definers raise a fixed code as the message (never a value); it is found anywhere in the cause
// chain of the driver error. Anything not listed here (including a context mismatch or an unknown
// admin, which are server faults) stays unmapped and surfaces as a 500 with no detail.
import { API_ERROR_CODES, PLATFORM_TENANT_ERROR_CODES } from '@spamkt/shared';
import { AppException } from '../../../platform/errors/problem.filter.js';
import { chainFacts } from '../../../platform/errors/error-chain.js';

const C = PLATFORM_TENANT_ERROR_CODES;
const BY_MESSAGE: Readonly<Record<string, readonly [number, string]>> = Object.freeze({
  TENANT_NOT_FOUND: [404, API_ERROR_CODES.NOT_FOUND],
  DOMAIN_NOT_FOUND: [404, API_ERROR_CODES.NOT_FOUND],
  TENANT_STATE_CONFLICT: [409, C.TENANT_STATE_CONFLICT],
  DOMAIN_TAKEN: [409, C.DOMAIN_TAKEN],
  DOMAIN_IS_DEFAULT: [409, C.DOMAIN_IS_DEFAULT],
  OWNER_NOT_INVITED: [409, C.OWNER_NOT_INVITED],
  DOMAIN_PROTECTED: [422, C.DOMAIN_PROTECTED],
  DOMAIN_LIMIT_REACHED: [422, C.DOMAIN_LIMIT_REACHED],
  PROVISION_PLAN_UNKNOWN: [422, C.PROVISION_PLAN_UNKNOWN],
  PLATFORM_ARGUMENT_INVALID: [400, API_ERROR_CODES.BAD_REQUEST],
});

/** The AppException for a definer refusal, or undefined for any other failure. */
export function lifecycleException(error: unknown): AppException | undefined {
  if (error instanceof AppException) return error;
  for (const message of chainFacts(error).messages) {
    if (Object.hasOwn(BY_MESSAGE, message)) {
      const [status, code] = BY_MESSAGE[message]!;
      return new AppException(status, code);
    }
  }
  return undefined;
}
