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
