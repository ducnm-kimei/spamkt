import { describe, expect, it } from 'vitest';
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
