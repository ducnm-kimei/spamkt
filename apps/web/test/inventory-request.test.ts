import { QueryClient } from '@tanstack/react-query';
import { describe, expect, it, vi } from 'vitest';
import { ApiError, createApiClient, unwrap } from '../lib/api/client';
import { AuthSession } from '../lib/auth/session';
import { runInventoryRequest } from '../lib/inventory/queries';

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

describe('runInventoryRequest', () => {
  it('returns the original result when the identity generation stays the same', async () => {
    const ready = deferred();
    const value = { items: [{ id: 'current-service' }] };
    const pending = runInventoryRequest({ identityGeneration: () => 7 }, async () => {
      await ready.promise;
      return value;
    });
    const assertion = expect(pending).resolves.toBe(value);
    ready.resolve();
    await assertion;
  });

  it('rethrows the original error when the identity generation stays the same', async () => {
    const ready = deferred();
    const error = new Error('CURRENT_REQUEST_FAILED');
    const pending = runInventoryRequest({ identityGeneration: () => 7 }, async () => {
      await ready.promise;
      throw error;
    });
    const assertion = expect(pending).rejects.toBe(error);
    ready.resolve();
    await assertion;
  });

  it.each(['replacement', 'logout'] as const)(
    'rejects a delayed success with AbortError after identity %s',
    async (change) => {
      const session = new AuthSession();
      session.establish('first-test-identity');
      const ready = deferred();
      const pending = runInventoryRequest(session, async () => {
        await ready.promise;
        return { serviceId: 'previous-identity-service' };
      });
      const assertion = expect(pending).rejects.toMatchObject({ name: 'AbortError' });
      if (change === 'replacement') session.establish('second-test-identity');
      else session.end();
      ready.resolve();
      await assertion;
    },
  );

  it.each(['replacement', 'logout'] as const)(
    'replaces a delayed error with AbortError after identity %s',
    async (change) => {
      const session = new AuthSession();
      session.establish('first-test-identity');
      const ready = deferred();
      const pending = runInventoryRequest(session, async () => {
        await ready.promise;
        throw new Error('PREVIOUS_IDENTITY_FORBIDDEN');
      });
      const assertion = expect(pending).rejects.toMatchObject({ name: 'AbortError' });
      if (change === 'replacement') session.establish('second-test-identity');
      else session.end();
      ready.resolve();
      await assertion;
    },
  );

  it('captures the identity generation before invoking the request callback', async () => {
    const session = new AuthSession();
    session.establish('first-test-identity');
    await expect(
      runInventoryRequest(session, async () => {
        session.establish('second-test-identity');
        return { serviceId: 'previous-identity-service' };
      }),
    ).rejects.toMatchObject({ name: 'AbortError' });
  });
});

describe('inventory configuration request isolation', () => {
  it.each([403, 404, 409, 503])(
    'preserves a current %s error for explicit UI handling',
    async (status) => {
      const session = new AuthSession();
      session.establish('settings-current');
      const error = new ApiError(status, null, 'test-request');
      await expect(
        runInventoryRequest(session, async () => {
          throw error;
        }),
      ).rejects.toBe(error);
    },
  );

  it.each([403, 404, 409, 503])(
    'converts old-identity %s into AbortError before current cache can be filled',
    async (status) => {
      const session = new AuthSession();
      session.establish('settings-old');
      const oldGeneration = session.identityGeneration();
      const ready = deferred();
      const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      const key = ['inventory', 'settings', oldGeneration] as const;
      const pending = client.fetchQuery({
        queryKey: key,
        queryFn: () =>
          runInventoryRequest(session, async () => {
            await ready.promise;
            throw new ApiError(status, null, 'old-request');
          }),
      });
      const assertion = expect(pending).rejects.toMatchObject({ name: 'AbortError' });
      session.establish('settings-new');
      const currentKey = ['inventory', 'settings', session.identityGeneration()] as const;
      client.setQueryData(currentKey, { expiryAlertDays: 180, version: 9 });
      ready.resolve();
      await assertion;
      expect(client.getQueryData(key)).toBeUndefined();
      expect(client.getQueryData(currentKey)).toEqual({ expiryAlertDays: 180, version: 9 });
      expect(client.getQueryState(currentKey)?.isInvalidated).toBe(false);
      client.clear();
    },
  );

  it('passes the real query AbortSignal to the generated settings client and ignores a late cancelled response', async () => {
    const session = new AuthSession();
    session.establish('settings-transport');
    const ready = deferred();
    const requests: Request[] = [];
    const api = createApiClient({
      baseUrl: 'https://spa.invalid/api',
      fetch: async (input, init) => {
        requests.push(new Request(input, init));
        await ready.promise;
        return new Response(
          JSON.stringify({
            autoDeductEnabled: false,
            autoDeductEnabledAt: null,
            expiryAlertDays: 7,
            requireSecondApprover: false,
            version: 0,
          }),
          { headers: { 'Content-Type': 'application/json' } },
        );
      },
    });
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const key = ['inventory', 'settings', session.identityGeneration()] as const;
    const pending = client.fetchQuery({
      queryKey: key,
      queryFn: ({ signal }) =>
        runInventoryRequest(session, () => unwrap(api.GET('/inventory/settings', { signal }))),
    });
    const assertion = expect(pending).rejects.toBeDefined();
    await vi.waitFor(() => expect(requests).toHaveLength(1));
    await client.cancelQueries({ queryKey: key });
    expect(requests).toHaveLength(1);
    expect(requests[0]!.signal.aborted).toBe(true);
    ready.resolve();
    await assertion;
    expect(client.getQueryData(key)).toBeUndefined();
    client.clear();
  });
});

describe('alert and pending-issue request transport', () => {
  type Captured = { method: string; url: URL; body: string; contentType: string | null };
  function transport(respond: (request: Request) => Response | Promise<Response>) {
    const captured: Captured[] = [];
    const requests: Request[] = [];
    const api = createApiClient({
      baseUrl: 'https://spa.invalid/api',
      fetch: async (input, init) => {
        const request = new Request(input, init);
        requests.push(request);
        captured.push({
          method: request.method,
          url: new URL(request.url),
          body: await request.clone().text(),
          contentType: request.headers.get('Content-Type'),
        });
        return respond(request);
      },
    });
    return { api, captured, requests };
  }
  const issueId = '0190b2c0-0000-7000-8000-000000000060';
  const resolved = {
    id: issueId,
    appointmentId: '0190b2c0-0000-7000-8000-000000000061',
    branchId: '0190b2c0-0000-7000-8000-000000000002',
    productId: '0190b2c0-0000-7000-8000-000000000040',
    productCode: 'VT01',
    productName: 'Tinh chất',
    baseUnit: 'ml',
    warehouseId: null,
    shortageQuantity: '2.000',
    reasonCode: 'no_default_warehouse',
    sourceDocumentId: null,
    createdAt: '2026-12-01T01:00:00Z',
    resolution: null,
  };
  const ok = (body: unknown) =>
    new Response(JSON.stringify(body), { headers: { 'Content-Type': 'application/json' } });

  it('sends the generated retry as a POST with no body and no query', async () => {
    const { api, captured } = transport(() => ok(resolved));
    await unwrap(
      api.POST('/inventory/pending-issues/{id}/retry', { params: { path: { id: issueId } } }),
    );
    expect(captured).toHaveLength(1);
    expect(captured[0]!.method).toBe('POST');
    expect(captured[0]!.url.pathname).toBe(`/api/inventory/pending-issues/${issueId}/retry`);
    expect(captured[0]!.url.search).toBe('');
    expect(captured[0]!.body).toBe('');
  });

  it('sends the generated dismissal with exactly the reason', async () => {
    const { api, captured } = transport(() => ok(resolved));
    await unwrap(
      api.POST('/inventory/pending-issues/{id}/dismiss', {
        params: { path: { id: issueId } },
        body: { reason: '  Khách đổi dịch vụ  ' },
      }),
    );
    expect(JSON.parse(captured[0]!.body)).toStrictEqual({ reason: '  Khách đổi dịch vụ  ' });
    expect(captured[0]!.url.search).toBe('');
  });

  it.each([
    ['alerts', '/inventory/alerts'],
    ['pending issues', '/inventory/pending-issues'],
  ] as const)(
    'passes the query AbortSignal for %s and never caches a cancelled late page',
    async (_label, path) => {
      const session = new AuthSession();
      session.establish('alerts-transport');
      const ready = deferred();
      const { api, requests } = transport(async () => {
        await ready.promise;
        return ok({
          counts: { lowStock: 1, expiring: 0, expired: 0, pendingIssues: 0 },
          items: [],
          nextCursor: null,
        });
      });
      const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      const key = ['inventory', 'operations', path, session.identityGeneration()] as const;
      const pending = client.fetchQuery({
        queryKey: key,
        queryFn: ({ signal }) =>
          // Each branch keeps its generated response type; the query only proves cancellation.
          runInventoryRequest(session, (): Promise<unknown> =>
            path === '/inventory/alerts'
              ? unwrap(
                  api.GET(path, { params: { query: { kind: 'low_stock', limit: 50 } }, signal }),
                )
              : unwrap(api.GET(path, { params: { query: { status: 'open', limit: 50 } }, signal })),
          ),
      });
      const assertion = expect(pending).rejects.toBeDefined();
      await vi.waitFor(() => expect(requests).toHaveLength(1));
      await client.cancelQueries({ queryKey: key });
      expect(requests[0]!.signal.aborted).toBe(true);
      ready.resolve();
      await assertion;
      expect(client.getQueryData(key)).toBeUndefined();
      client.clear();
    },
  );

  it.each(['success', 'forbidden'] as const)(
    'turns a previous-identity retry %s into AbortError',
    async (outcome) => {
      const session = new AuthSession();
      session.establish('pending-old');
      const ready = deferred();
      const { api } = transport(async () => {
        await ready.promise;
        return outcome === 'success'
          ? ok(resolved)
          : new Response(
              JSON.stringify({
                type: 'about:blank',
                title: 'x',
                status: 403,
                code: 'PERMISSION_DENIED',
              }),
              { status: 403, headers: { 'Content-Type': 'application/json' } },
            );
      });
      const pending = runInventoryRequest(session, () =>
        unwrap(
          api.POST('/inventory/pending-issues/{id}/retry', { params: { path: { id: issueId } } }),
        ),
      );
      const assertion = expect(pending).rejects.toMatchObject({ name: 'AbortError' });
      session.establish('pending-new');
      ready.resolve();
      await assertion;
    },
  );
});
