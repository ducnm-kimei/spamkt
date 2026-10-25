// @vitest-environment jsdom
// S1-17a: TanStack Query defaults (lib/query-provider.tsx) and the query-key convention
// (lib/query-keys.ts). Query functions are local fakes; nothing reaches the API.
import { QueryClient, useQuery, useQueryClient } from '@tanstack/react-query';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { problemSchema } from '@spamkt/shared';
import manifest from '../package.json';
import { ApiError, INVALID_RESPONSE } from '../lib/api/client';
import { identityQueryKey, scopedQueryKey, type QueryScope } from '../lib/query-keys';
import {
  createQueryClient,
  isTransientError,
  MAX_QUERY_RETRIES,
  QueryProvider,
  resetQueryCache,
  shouldRetryQuery,
} from '../lib/query-provider';

afterEach(cleanup);

const apiError = (status: number) => new ApiError(status, null, 'req-1');
const zodError = () => {
  const parsed = problemSchema.safeParse({});
  if (parsed.success) throw new Error('unreachable');
  return parsed.error;
};

describe('retry policy', () => {
  it.each([
    ['network failure (Chromium)', new TypeError('Failed to fetch')],
    ['network failure (Firefox)', new TypeError('NetworkError when attempting to fetch resource.')],
    ['network failure (Safari)', new TypeError('Load failed')],
    ['network failure (undici)', new TypeError('fetch failed')],
    ['explicit NetworkError', Object.assign(new Error('offline'), { name: 'NetworkError' })],
    ['API 408', apiError(408)],
    ['API 429', apiError(429)],
    ['API 500', apiError(500)],
    ['API 503', apiError(503)],
  ])('retries a transient %s a bounded number of times', (_, error) => {
    expect(isTransientError(error)).toBe(true);
    for (let count = 0; count < MAX_QUERY_RETRIES; count++) {
      expect(shouldRetryQuery(count, error)).toBe(true);
    }
    expect(shouldRetryQuery(MAX_QUERY_RETRIES, error)).toBe(false);
  });

  it.each<[string, unknown]>([
    ...[400, 401, 403, 404, 409, 422].map((status): [string, unknown] => [
      `API ${status}`,
      apiError(status),
    ]),
    ['2xx without JSON (INVALID_RESPONSE)', new ApiError(200, null, 'req-1', INVALID_RESPONSE)],
    ['ZodError from a drifted schema', zodError()],
    ['SyntaxError', new SyntaxError('Unexpected token < in JSON')],
    ['TypeError from a bug', new TypeError("Cannot read properties of undefined (reading 'id')")],
    ['plain Error', new Error('boom')],
    ['non-error value', 'boom'],
  ])('never retries a %s', (_, error) => {
    expect(isTransientError(error)).toBe(false);
    expect(shouldRetryQuery(0, error)).toBe(false);
  });
});

describe('createQueryClient', () => {
  it('returns a new client each call, with mutation retries off', () => {
    const a = createQueryClient();
    expect(a).not.toBe(createQueryClient());
    const defaults = a.getDefaultOptions();
    expect(defaults.mutations?.retry).toBe(false);
    expect(defaults.queries?.retry).toBe(shouldRetryQuery);
  });

  it('has no persistence: the web app depends on no TanStack persister', () => {
    const deps = Object.keys({ ...manifest.dependencies, ...manifest.devDependencies });
    expect(deps.filter((name) => /persist/i.test(name))).toEqual([]);
  });
});

describe('resetQueryCache', () => {
  it('drops every cached entry and cancels queries in flight', async () => {
    const client = createQueryClient();
    const scope: QueryScope = { tenantId: 't1', userId: 'u1', branchId: null };
    client.setQueryData(scopedQueryKey(scope, 'customers'), ['A']);
    client.setQueryData(scopedQueryKey({ ...scope, userId: 'u2' }, 'customers'), ['B']);
    let signal: AbortSignal | undefined;
    const pending = client
      .fetchQuery({
        queryKey: scopedQueryKey(scope, 'slow'),
        queryFn: (context) => {
          signal = context.signal;
          return new Promise<string[]>(() => undefined);
        },
      })
      .catch((error: unknown) => error);
    await waitFor(() => expect(signal).toBeDefined());
    resetQueryCache(client);
    expect(signal?.aborted).toBe(true);
    await pending;
    expect(client.getQueryCache().getAll()).toEqual([]);
    expect(client.getMutationCache().getAll()).toEqual([]);
  });
});

describe('QueryProvider', () => {
  let seen: QueryClient[] = [];
  function Capture() {
    seen.push(useQueryClient());
    return null;
  }

  it('keeps one client per mounted provider, never shared between providers', () => {
    seen = [];
    const first = render(
      <QueryProvider>
        <Capture />
      </QueryProvider>,
    );
    first.rerender(
      <QueryProvider>
        <Capture />
      </QueryProvider>,
    );
    render(
      <QueryProvider>
        <Capture />
      </QueryProvider>,
    );
    expect(seen).toHaveLength(3);
    expect(seen[0]).toBe(seen[1]);
    expect(seen[2]).not.toBe(seen[0]);
  });

  it('does not retry a 403, and a remounted provider (a reload) starts empty', async () => {
    const forbidden = vi.fn(() => Promise.reject(apiError(403)));
    const ok = vi.fn(() => Promise.resolve({ name: 'Spa A' }));
    function Queries() {
      const denied = useQuery({ queryKey: ['denied'], queryFn: forbidden });
      const allowed = useQuery({ queryKey: ['allowed'], queryFn: ok });
      return (
        <p>
          {denied.status} {allowed.data?.name}
        </p>
      );
    }
    const first = render(
      <QueryProvider>
        <Queries />
      </QueryProvider>,
    );
    await waitFor(() => expect(screen.getByText('error Spa A')).toBeTruthy());
    expect(forbidden).toHaveBeenCalledTimes(1);
    first.unmount();
    seen = [];
    render(
      <QueryProvider>
        <Capture />
      </QueryProvider>,
    );
    expect(seen[0]?.getQueryCache().getAll()).toEqual([]);
  });
});

describe('query keys', () => {
  const scope: QueryScope = { tenantId: 't1', userId: 'u1', branchId: 'b1' };

  it('start with tenant, user and branch filter; null branch means all branches', () => {
    expect(scopedQueryKey(scope, 'customers', { q: 'an' })).toEqual([
      'tenant',
      't1',
      'user',
      'u1',
      'branch',
      'b1',
      'customers',
      { q: 'an' },
    ]);
    expect(scopedQueryKey({ ...scope, branchId: null }, 'customers')).toEqual([
      'tenant',
      't1',
      'user',
      'u1',
      'branch',
      '*',
      'customers',
    ]);
  });

  it('drop one identity by prefix and leave other tenants, users and nothing else', () => {
    const client = createQueryClient();
    const otherUser = { ...scope, userId: 'u2' };
    const otherTenant = { ...scope, tenantId: 't2' };
    for (const s of [scope, { ...scope, branchId: null }, otherUser, otherTenant]) {
      client.setQueryData(scopedQueryKey(s, 'customers'), []);
    }
    client.removeQueries({ queryKey: identityQueryKey(scope) });
    const left = client
      .getQueryCache()
      .getAll()
      .map((q) => q.queryKey);
    expect(left).toEqual([
      scopedQueryKey(otherUser, 'customers'),
      scopedQueryKey(otherTenant, 'customers'),
    ]);
  });
});
