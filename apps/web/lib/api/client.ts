// Typed client of apps/api. Paths and bodies come only from schema.d.ts (generated from
// apps/api/openapi.json by `make gen`); there are no handwritten endpoint methods.
//
// createApiClient returns a new client each time and nothing is kept in module state: no tenant
// header, token or cookie lives here, so server rendering never shares one request's credentials.
import { errorCodeForStatus, problemSchema, type Problem } from '@spamkt/shared';
import createClient, { type Client } from 'openapi-fetch';
import type { paths } from './schema';

/**
 * Caddy routes /api/* to the API with the prefix stripped (deploy/docker/Caddyfile), so the operation
 * /healthz is fetched at /api/healthz. Relative, so it only works in the browser; server code passes
 * an absolute base URL.
 */
export const API_BASE_URL = '/api';

/** Same header as apps/api's REQUEST_ID_HEADER. */
const REQUEST_ID_HEADER = 'X-Request-Id';

export interface ApiClientOptions {
  /** Prefix of every operation path; a trailing slash is ignored. Defaults to API_BASE_URL. */
  baseUrl?: string;
  /** fetch implementation (tests, server rendering); defaults to the global fetch. */
  fetch?: typeof globalThis.fetch;
}

export type ApiClient = Client<paths>;

export function createApiClient(options: ApiClientOptions = {}): ApiClient {
  return createClient<paths>({
    baseUrl: options.baseUrl ?? API_BASE_URL,
    ...(options.fetch ? { fetch: options.fetch } : {}),
  });
}

/**
 * A failed API call. `code` and `requestId` come from the application/problem+json body when it is a
 * valid Problem; otherwise (a proxy error page, a body that is not a Problem) `code` is derived from
 * the status like apps/api does, `requestId` comes from the X-Request-Id header (empty without one)
 * and `problem` is null. The raw body is never kept: it may echo request data.
 */
export class ApiError extends Error {
  override readonly name = 'ApiError';
  readonly status: number;
  readonly code: string;
  readonly requestId: string;
  readonly problem: Problem | null;

  constructor(status: number, problem: Problem | null, requestId: string) {
    const code = problem?.code ?? errorCodeForStatus(status);
    super(`API request failed: ${status} ${code}`);
    this.status = status;
    this.code = code;
    this.requestId = problem?.requestId || requestId;
    this.problem = problem;
  }

  static fromResponse(response: Response, body: unknown): ApiError {
    const parsed = problemSchema.safeParse(body);
    const problem = parsed.success && parsed.data.status === response.status ? parsed.data : null;
    return new ApiError(response.status, problem, response.headers.get(REQUEST_ID_HEADER) ?? '');
  }
}

/** What every openapi-fetch call resolves to. */
interface FetchResult {
  data?: unknown;
  error?: unknown;
  response: Response;
}

type SuccessData<Result extends FetchResult> = Exclude<Result['data'], undefined>;

/**
 * The data of a successful call, or an ApiError for any non-2xx response. Network failures reject
 * with fetch's own error. For an operation without a response body, read `response` directly.
 *
 * @example const { status } = await unwrap(createApiClient().GET('/healthz'));
 */
export async function unwrap<Result extends FetchResult>(
  call: Promise<Result>,
): Promise<SuccessData<Result>> {
  const result = await call;
  if (!result.response.ok) throw ApiError.fromResponse(result.response, result.error);
  return result.data as SuccessData<Result>;
}
