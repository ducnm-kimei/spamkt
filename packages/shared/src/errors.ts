// Stable API error codes (definition-of-done §4): the `code` of every application/problem+json
// response, which the web app translates. This is NOT an exhaustive union: apps/api derives a code
// from any 4xx/5xx status title (409 Conflict → CONFLICT) and AppException accepts any business
// code matching ERROR_CODE_PATTERN, so modules add their own codes without editing this file.
import { z } from 'zod';

/** Same rule as apps/api's AppException check: upper snake case, 2-64 characters. */
export const ERROR_CODE_PATTERN = /^[A-Z][A-Z0-9_]{1,63}$/;

export const errorCodeSchema = z.string().regex(ERROR_CODE_PATTERN);
export type ErrorCode = z.infer<typeof errorCodeSchema>;

/** Codes the API returns today. Other status-derived and business codes stay valid `ErrorCode`s. */
export const API_ERROR_CODES = {
  /** Any 500, an unknown 5xx, or an error the API does not own; details stay in the server log. */
  INTERNAL_ERROR: 'INTERNAL_ERROR',
  /** A 4xx status without a standard name. */
  CLIENT_ERROR: 'CLIENT_ERROR',
  /** GET /readyz: a dependency (Postgres, Redis) did not answer in time (503). */
  NOT_READY: 'NOT_READY',
  BAD_REQUEST: 'BAD_REQUEST',
  UNAUTHORIZED: 'UNAUTHORIZED',
  /** Missing functional permission (invariant 2). */
  FORBIDDEN: 'FORBIDDEN',
  /** Unknown route, or a record outside the user's scope or tenant (invariant 2): never 403. */
  NOT_FOUND: 'NOT_FOUND',
  METHOD_NOT_ALLOWED: 'METHOD_NOT_ALLOWED',
  CONFLICT: 'CONFLICT',
  PAYLOAD_TOO_LARGE: 'PAYLOAD_TOO_LARGE',
  UNSUPPORTED_MEDIA_TYPE: 'UNSUPPORTED_MEDIA_TYPE',
  UNPROCESSABLE_ENTITY: 'UNPROCESSABLE_ENTITY',
  TOO_MANY_REQUESTS: 'TOO_MANY_REQUESTS',
  BAD_GATEWAY: 'BAD_GATEWAY',
  /** Also the API shutting down (database pool closed). */
  SERVICE_UNAVAILABLE: 'SERVICE_UNAVAILABLE',
  GATEWAY_TIMEOUT: 'GATEWAY_TIMEOUT',
} as const satisfies Record<string, ErrorCode>;

export type ApiErrorCode = (typeof API_ERROR_CODES)[keyof typeof API_ERROR_CODES];
