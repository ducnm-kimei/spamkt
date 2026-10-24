// Stable API error codes (definition-of-done §4): the `code` of every application/problem+json
// response, which the web app translates. This is NOT an exhaustive union: apps/api derives a code
// from any 4xx/5xx status title (409 Conflict → CONFLICT) and AppException accepts any business
// code matching ERROR_CODE_PATTERN, so modules add their own codes without editing this file.
import { z } from 'zod';

/** Same rule as apps/api's AppException check: upper snake case, 2-64 characters. */
export const ERROR_CODE_PATTERN = /^[A-Z][A-Z0-9_]{1,63}$/;

export const errorCodeSchema = z.string().regex(ERROR_CODE_PATTERN);
export type ErrorCode = z.infer<typeof errorCodeSchema>;

/**
 * Catalogue of the standard codes the API may return (some are not used by any endpoint yet), so the
 * web app can translate them. Other status-derived codes (errorCodeForStatus) and business codes stay
 * valid `ErrorCode`s.
 */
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
  /** 404: the request's Host names no tenant (unknown or malformed: indistinguishable). */
  TENANT_NOT_FOUND: 'TENANT_NOT_FOUND',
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
  /** 401 login: wrong password, unknown identifier, other tenant, invited, disabled, locked or
   * suspended, all alike (issue #194): never says which. */
  AUTH_INVALID_CREDENTIALS: 'AUTH_INVALID_CREDENTIALS',
  /** 429 login: too many failed attempts from this address; Retry-After gives the wait. */
  AUTH_TOO_MANY_ATTEMPTS: 'AUTH_TOO_MANY_ATTEMPTS',
  /** 401: no, invalid or revoked access token, or one of another tenant. */
  AUTH_UNAUTHENTICATED: 'AUTH_UNAUTHENTICATED',
  /** 401: the access token expired; the client refreshes and retries once. */
  AUTH_TOKEN_EXPIRED: 'AUTH_TOKEN_EXPIRED',
  /** 401 refresh: missing, unknown, expired, reused or revoked refresh token; log in again. */
  AUTH_REFRESH_INVALID: 'AUTH_REFRESH_INVALID',
} as const satisfies Record<string, ErrorCode>;

export type ApiErrorCode = (typeof API_ERROR_CODES)[keyof typeof API_ERROR_CODES];

// Reason phrases of the 4xx/5xx statuses Node's http.STATUS_CODES names (apps/api titles problems
// with Node's table; a test keeps the two equal). Kept here so browsers need no node:http.
const STATUS_TITLES: Readonly<Record<number, string>> = Object.freeze({
  400: 'Bad Request',
  401: 'Unauthorized',
  402: 'Payment Required',
  403: 'Forbidden',
  404: 'Not Found',
  405: 'Method Not Allowed',
  406: 'Not Acceptable',
  407: 'Proxy Authentication Required',
  408: 'Request Timeout',
  409: 'Conflict',
  410: 'Gone',
  411: 'Length Required',
  412: 'Precondition Failed',
  413: 'Payload Too Large',
  414: 'URI Too Long',
  415: 'Unsupported Media Type',
  416: 'Range Not Satisfiable',
  417: 'Expectation Failed',
  418: "I'm a Teapot",
  421: 'Misdirected Request',
  422: 'Unprocessable Entity',
  423: 'Locked',
  424: 'Failed Dependency',
  425: 'Too Early',
  426: 'Upgrade Required',
  428: 'Precondition Required',
  429: 'Too Many Requests',
  431: 'Request Header Fields Too Large',
  451: 'Unavailable For Legal Reasons',
  500: 'Internal Server Error',
  501: 'Not Implemented',
  502: 'Bad Gateway',
  503: 'Service Unavailable',
  504: 'Gateway Timeout',
  505: 'HTTP Version Not Supported',
  506: 'Variant Also Negotiates',
  507: 'Insufficient Storage',
  508: 'Loop Detected',
  509: 'Bandwidth Limit Exceeded',
  510: 'Not Extended',
  511: 'Network Authentication Required',
});

/**
 * The `code` of a problem without a business code: the status title in upper snake case
 * (502 Bad Gateway → BAD_GATEWAY), an unnamed 4xx → CLIENT_ERROR, 500, an unnamed 5xx or a status
 * outside 400-599 (sent as 500) → INTERNAL_ERROR.
 */
export function errorCodeForStatus(status: number): ErrorCode {
  if (!Number.isInteger(status) || status < 400 || status > 599 || status === 500) {
    return API_ERROR_CODES.INTERNAL_ERROR;
  }
  const title = STATUS_TITLES[status];
  if (title === undefined) {
    return status < 500 ? API_ERROR_CODES.CLIENT_ERROR : API_ERROR_CODES.INTERNAL_ERROR;
  }
  return title.toUpperCase().replace(/[^A-Z0-9]+/g, '_');
}
