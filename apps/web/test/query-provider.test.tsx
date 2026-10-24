// @vitest-environment jsdom
// S1-17a: TanStack Query defaults (lib/query-provider.tsx) and the query-key convention
// (lib/query-keys.ts). Query functions are local fakes; nothing reaches the API.
import { QueryClient, useQuery, useQueryClient } from '@tanstack/react-query';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../lib/api/client';
import { identityQueryKey, scopedQueryKey, type QueryScope } from '../lib/query-keys';
import {
  createQueryClient,
  MAX_QUERY_RETRIES,
  QueryProvider,
  shouldRetryQuery,
} from '../lib/query-provider';

afterEach(() => {
  cleanup();
  localStorage.clear();
  sessionStorage.clear();
});

const apiError = (status: number) => new ApiError(status, null, 'req-1');

describe('shouldRetryQuery', () => {
  it.each([400, 401, 403, 404, 409, 422, 429])('never retries an API %i', (status) => {
    expect(shouldRetryQuery(0, apiError(status))).toBe(false);
  });

  it('retries network failures and 5xx a bounded number of times', () => {
    for (const error of [new TypeError('Failed to fetch'), apiError(500), apiError(503)]) {
      for (let count = 0; count < MAX_QUERY_RETRIES; count++) {
        expect(shouldRetryQuery(count, error)).toBe(true);
      }
      expect(shouldRetryQuery(MAX_QUERY_RETRIES, error)).toBe(false);
    }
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

  it('does not retry a 403 and persists nothing to browser storage', async () => {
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
    render(
      <QueryProvider>
        <Queries />
      </QueryProvider>,
    );
    await waitFor(() => expect(screen.getByText('error Spa A')).toBeTruthy());
    expect(forbidden).toHaveBeenCalledTimes(1);
    expect(localStorage).toHaveLength(0);
    expect(sessionStorage).toHaveLength(0);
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
