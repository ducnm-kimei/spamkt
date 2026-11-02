// HTTP helpers shared by every controller (S1-16p; moved out of me-sessions.controller.ts): a path id
// that is not a UUID is a 400, and an unreachable database is a quiet 503 with Retry-After.
import { API_ERROR_CODES } from '@spamkt/shared';
import { z } from 'zod';
import {
  isDatabaseUnavailable,
  SESSION_CHECK_RETRY_AFTER_S,
} from '../../modules/auth/auth.guard.js';
import { AppException } from '../errors/problem.filter.js';

const uuid = z.uuid();
/** A path id that is not a UUID is a malformed request (400), not a lookup. */
export function uuidParam(value: string): string {
  if (!uuid.safeParse(value).success) throw new AppException(400, API_ERROR_CODES.BAD_REQUEST);
  return value.toLowerCase();
}

/** An unreachable database is a quiet 503 + Retry-After, as in AuthGuard; other errors pass. */
export const guarded = <T>(work: Promise<T>): Promise<T> =>
  work.catch((error: unknown) => {
    throw isDatabaseUnavailable(error)
      ? new AppException(503, API_ERROR_CODES.SERVICE_UNAVAILABLE, undefined, {
          retryAfter: SESSION_CHECK_RETRY_AFTER_S,
          quiet: true,
        })
      : error;
  });
