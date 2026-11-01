// Typed client of apps/api. Paths and bodies come only from schema.d.ts (generated from
// apps/api/openapi.json by `make gen`); there are no handwritten endpoint methods.
//
// createApiClient returns a new client each time and nothing is kept in module state: no tenant
// header, token or cookie lives here, so server rendering never shares one request's credentials.
import {
  errorCodeForStatus,
  problemSchema,
  REQUEST_ID_HEADER,
  type ErrorCode,
  type Problem,
} from '@spamkt/shared';
import createClient, { type Client, type Middleware } from 'openapi-fetch';
import type { paths } from './schema';

/**
 * Caddy routes /api/* to the API with the prefix stripped (deploy/docker/Caddyfile), so the operation
 * /healthz is fetched at /api/healthz. Relative: the browser resolves it against the page's origin.
 */
export const API_BASE_URL = '/api';

/** ApiError code of a 2xx response whose body is not JSON (e.g. a proxy's HTML page) or is empty. */
export const INVALID_RESPONSE: ErrorCode = 'INVALID_RESPONSE';

export interface ApiClientOptions {
  /**
   * Prefix of every operation path; a trailing slash is ignored. Defaults to API_BASE_URL. In the
   * browser a relative value is resolved against the page's origin. On the server (no `window`:
   * server components, route handlers, SSR of a client component) there is no page to resolve
   * against, so it must be an absolute http(s) URL or createApiClient throws.
   */
  baseUrl?: string;
  /** fetch implementation (tests, server rendering); defaults to the global fetch. */
  fetch?: typeof globalThis.fetch;
}

export type ApiClient = Client<paths>;

export function createApiClient(options: ApiClientOptions = {}): ApiClient {
  const client = createClient<paths>({
    baseUrl: resolveBaseUrl(options.baseUrl ?? API_BASE_URL),
    fetch: options.fetch,
  });
  client.use(rejectNonJsonSuccess);
  return client;
}

function resolveBaseUrl(baseUrl: string): string {
  if (typeof window !== 'undefined') return new URL(baseUrl, window.location.origin).href;
  if (/^https?:\/\//i.test(baseUrl)) return baseUrl;
  throw new Error(
    `createApiClient: baseUrl must be an absolute http(s) URL on the server, got "${baseUrl}"`,
  );
}

/**
 * openapi-fetch parses a 2xx body with JSON.parse, which throws a bare SyntaxError on an HTML page,
 * and calls response.json() on an empty body without Content-Length: 0 (e.g. chunked), which throws
 * too. Turn both into an ApiError first; the body itself never goes into the error. 204 and HEAD have
 * no body by definition and are left to unwrap.
 */
const rejectNonJsonSuccess: Middleware = {
  async onResponse({ request, response }) {
    if (!response.ok || response.status === 204 || request.method === 'HEAD') return;
    const text = await response.clone().text();
    if (text === '') throw ApiError.fromResponse(response, null, INVALID_RESPONSE);
    try {
      JSON.parse(text);
    } catch {
      throw ApiError.fromResponse(response, null, INVALID_RESPONSE);
    }
  },
};

/**
 * A failed API call. `code` and `requestId` come from the application/problem+json body when it is a
 * valid Problem; otherwise (a proxy error page, a body that is not a Problem) `code` is derived from
 * the status like apps/api does, `requestId` comes from the X-Request-Id header (empty without one)
 * and `problem` is null. A 2xx without a JSON body gets `code` INVALID_RESPONSE. The raw body is
 * never kept: it may echo request data.
 */
export class ApiError extends Error {
  override readonly name = 'ApiError';
  readonly status: number;
  readonly code: ErrorCode;
  readonly requestId: string;
  readonly problem: Problem | null;
  /** Seconds from a Retry-After header in whole seconds (429, 503), else null. */
  readonly retryAfterSeconds: number | null;

  constructor(
    status: number,
    problem: Problem | null,
    requestId: string,
    code: ErrorCode = problem?.code ?? errorCodeForStatus(status),
    retryAfterSeconds: number | null = null,
  ) {
    super(`API request failed: ${status} ${code}`);
    this.status = status;
    this.code = code;
    this.requestId = problem?.requestId || requestId;
    this.problem = problem;
    this.retryAfterSeconds = retryAfterSeconds;
  }

  static fromResponse(response: Response, body: unknown, code?: ErrorCode): ApiError {
    const parsed = problemSchema.safeParse(body);
    const problem = parsed.success && parsed.data.status === response.status ? parsed.data : null;
    return new ApiError(
      response.status,
      problem,
      response.headers.get(REQUEST_ID_HEADER) ?? '',
      code,
      parseRetryAfter(response.headers.get('Retry-After')),
    );
  }
}

/** Retry-After as whole seconds (the HTTP-date form is not used by apps/api), capped at a day. */
function parseRetryAfter(value: string | null): number | null {
  if (value === null || !/^\d{1,6}$/.test(value.trim())) return null;
  return Math.min(Number(value), 86_400);
}

/** What every openapi-fetch call resolves to. */
interface FetchResult {
  data?: unknown;
  error?: unknown;
  response: Response;
}

type SuccessData<Result extends FetchResult> = Exclude<Result['data'], undefined>;

/**
 * The data of a successful call, or an ApiError: for any non-2xx response, and (code
 * INVALID_RESPONSE) for a 2xx without a JSON body, including an empty one or a 204. Network failures
 * reject with fetch's own error. For an operation without a response body, read `response` directly.
 *
 * @example const { status } = await unwrap(createApiClient().GET('/healthz'));
 */
export async function unwrap<Result extends FetchResult>(
  call: Promise<Result>,
): Promise<SuccessData<Result>> {
  const { data, error, response } = await call;
  if (!response.ok) throw ApiError.fromResponse(response, error);
  if (data === undefined) throw ApiError.fromResponse(response, null, INVALID_RESPONSE);
  return data as SuccessData<Result>;
}
