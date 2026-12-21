'use client';
// Browser API client of the customer app (ADR 0002). Only relative /api/portal/* paths: the tenant
// is the Host of the page (CLAUDE.md invariant 1), and spaId/tenantId are never read or sent. No
// module state holds a request, a token or a client, so no two renders share one.
import { PORTAL_ERROR_CODES, problemSchema } from '@spamkt/shared';
import { QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query';
import createClient, { type Middleware } from 'openapi-fetch';
import { useState, type ReactNode } from 'react';
import type { paths } from '../api/schema';
import { HOME_API_PATH } from './home-path';

export { HOME_API_PATH };

/** A failed portal call: `code` names the failure; the response body never reaches `message`. */
export class ApiError extends Error {
  override readonly name = 'ApiError';
  constructor(
    readonly status: number,
    readonly code: string,
    readonly retryAfterSeconds?: number,
  ) {
    super(`Portal request failed: ${status} ${code}`);
  }
}

/** Fetch never answered (offline, captive portal): the request has no HTTP status. */
export const NETWORK_ERROR = 'NETWORK_ERROR';
/** A 2xx whose body is not the JSON the operation promises (e.g. a proxy's HTML page). */
export const INVALID_RESPONSE = 'INVALID_RESPONSE';

/** The published home view of the spa behind the page's Host. */
export type PublicHome =
  paths['/portal/public/home']['get']['responses'][200]['content']['application/json'];
/** One published branch; the branches view is the public source of its contact, the home has none. */
export type PublicBranch =
  paths['/portal/public/branches']['get']['responses'][200]['content']['application/json']['branches'][number];
/** One published branch with its hours, closures of the next 30 days and services there. */
export type PublicBranchDetail =
  paths['/portal/public/branches/{id}']['get']['responses'][200]['content']['application/json'];
/** One published service package (the home block and the list; the detail has the same shape). */
export type PublicPackage =
  paths['/portal/public/packages']['get']['responses'][200]['content']['application/json']['packages'][number];

/** '+842812345678' -> '02812345678' for display; any other number is shown unchanged. */
export function nationalPhone(e164: string): string {
  return e164.startsWith('+84') ? `0${e164.slice(3)}` : e164;
}

/** What every openapi-fetch call resolves to. */
interface FetchResult<T> {
  data?: T;
  error?: unknown;
  response: Response;
}

/**
 * openapi-fetch parses a 2xx body with JSON.parse, which throws a bare SyntaxError on an HTML page;
 * that becomes ApiError(INVALID_RESPONSE) here, before `call` can mistake it for a network failure.
 * The body itself never goes into the error.
 */
const rejectNonJsonSuccess: Middleware = {
  async onResponse({ response }) {
    if (!response.ok || response.status === 204) return;
    const text = await response.clone().text();
    if (text === '') throw new ApiError(response.status, INVALID_RESPONSE);
    try {
      JSON.parse(text);
    } catch {
      throw new ApiError(response.status, INVALID_RESPONSE);
    }
  },
};

/** A fresh client per call, its base resolved against the page's origin; tests inject their fetch. */
export function portalClient(fetchImpl?: typeof fetch) {
  const client = createClient<paths>({
    baseUrl: new URL('/api', window.location.origin).href,
    fetch: fetchImpl,
  });
  client.use(rejectNonJsonSuccess);
  return client;
}

function retryAfterOf(response: Response): number | undefined {
  if (response.status !== 429 && response.status !== 503) return undefined;
  const header = response.headers.get('retry-after');
  if (header === null || !/^\d+$/.test(header)) return undefined;
  const seconds = Number(header);
  return seconds >= 1 && seconds <= 3600 ? seconds : undefined;
}

async function requestResult<T>(run: () => Promise<FetchResult<T>>): Promise<FetchResult<T>> {
  let result: FetchResult<T>;
  try {
    result = await run();
  } catch (error) {
    throw error instanceof ApiError ? error : new ApiError(0, NETWORK_ERROR);
  }
  if (!result.response.ok) {
    const parsed = problemSchema.safeParse(result.error);
    throw new ApiError(
      result.response.status,
      parsed.success ? parsed.data.code : `HTTP_${result.response.status}`,
      retryAfterOf(result.response),
    );
  }
  return result;
}

/** The data of a successful call, or an ApiError; a problem body is kept only as its code. */
export async function call<T>(run: () => Promise<FetchResult<T>>): Promise<T> {
  const { data, response } = await requestResult(run);
  if (data === undefined) throw new ApiError(response.status, INVALID_RESPONSE);
  return data;
}

/** A call whose success has no body (204); failures surface the same ApiError as `call`. */
export async function callVoid(run: () => Promise<FetchResult<unknown>>): Promise<void> {
  await requestResult(run);
}

/** Cache keys of the public portal: one per view, none per tenant (the Host already decided it). */
export const PUBLIC_KEYS = {
  home: ['portal', 'public', 'home'] as const,
  branches: ['portal', 'public', 'branches'] as const,
  branch: (id: string) => ['portal', 'public', 'branch', id] as const,
  packages: ['portal', 'public', 'packages'] as const,
  package: (id: string) => ['portal', 'public', 'package', id] as const,
  products: ['portal', 'public', 'products'] as const,
};

export function usePublicHome() {
  return useQuery({
    queryKey: PUBLIC_KEYS.home,
    queryFn: () => call(() => portalClient().GET('/portal/public/home')),
    // The layout never unmounts, so refetch on focus is how a changed colour reaches an open tab or resumed PWA; the 30 s stale window still applies.
    refetchOnWindowFocus: true,
  });
}

/** The published branches with their contact, fetched only while `enabled`. */
export function usePublicBranches(enabled: boolean) {
  return useQuery({
    queryKey: PUBLIC_KEYS.branches,
    enabled,
    queryFn: () => call(() => portalClient().GET('/portal/public/branches')),
  });
}

/** The published service packages of the spa, fetched only while `enabled`. */
export function usePublicPackages(enabled: boolean) {
  return useQuery({
    queryKey: PUBLIC_KEYS.packages,
    enabled,
    queryFn: () => call(() => portalClient().GET('/portal/public/packages')),
  });
}

/** One published package by a lower-case id; the id only travels in the path. */
export function usePublicPackage(id: string) {
  return useQuery({
    queryKey: PUBLIC_KEYS.package(id),
    queryFn: () =>
      call(() => portalClient().GET('/portal/public/packages/{id}', { params: { path: { id } } })),
  });
}

/** The retail products the spa chose to show. */
export function usePublicProducts() {
  return useQuery({
    queryKey: PUBLIC_KEYS.products,
    queryFn: () => call(() => portalClient().GET('/portal/public/products')),
  });
}

/** Every published branch with its contact (the branch list and the contact sheet). */
export function useBranches() {
  return usePublicBranches(true);
}

/** One published branch by a lower-case id; the id only travels in the path, never in a query. */
export function useBranch(id: string) {
  return useQuery({
    queryKey: PUBLIC_KEYS.branch(id),
    queryFn: () =>
      call(() => portalClient().GET('/portal/public/branches/{id}', { params: { path: { id } } })),
  });
}

/** How the UI answers each failure of a public view. */
export type PublicErrorKind = 'unavailable' | 'notFound' | 'rateLimited' | 'network' | 'generic';

export function publicErrorKind(error: unknown): PublicErrorKind {
  if (!(error instanceof ApiError)) return 'generic';
  if (error.status === 404)
    return error.code === PORTAL_ERROR_CODES.PORTAL_UNAVAILABLE ? 'unavailable' : 'notFound';
  if (error.status === 429) return 'rateLimited';
  if (error.status === 0) return 'network';
  return 'generic';
}

/**
 * Retries a query's first failures. A 4xx answers the same way again, and an offline device
 * (status 0) stays offline for seconds, so neither retries: the error shows with a Retry button.
 */
export const MAX_QUERY_RETRIES = 2;

export function shouldRetryQuery(failureCount: number, error: unknown): boolean {
  if (
    error instanceof ApiError &&
    (error.status === 0 || (error.status >= 400 && error.status < 500))
  )
    return false;
  return failureCount < MAX_QUERY_RETRIES;
}

export function createPortalQueryClient(): QueryClient {
  return new QueryClient({
    defaultOptions: {
      // Public data rendered moments ago is not refetched on every focus or mount; a 5xx retries
      // with TanStack's default exponential backoff so a struggling API is not hit again at once.
      queries: {
        retry: shouldRetryQuery,
        staleTime: 30_000,
        refetchOnWindowFocus: false,
      },
    },
  });
}

/** One QueryClient per mounted provider, never at module level; nothing is persisted. */
export function PortalQueryProvider({ children }: Readonly<{ children: ReactNode }>) {
  const [client] = useState(createPortalQueryClient);
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}

/** 1850000 -> "1.850.000 ₫" (vi-VN groups thousands with dots). */
export function formatVnd(vnd: number): string {
  return `${new Intl.NumberFormat('vi-VN').format(vnd)} ₫`;
}
