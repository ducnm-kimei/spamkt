// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AuthProvider, useAuthSession, useAuthStatus } from '../lib/auth/auth-provider';
import type { AuthSession } from '../lib/auth/session';
import { mockApi } from './helpers/api-harness';

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  Reflect.deleteProperty(navigator, 'serviceWorker');
});

function Probe() {
  const status = useAuthStatus();
  const session = useAuthSession();
  return (
    <>
      <p>{status}</p>
      <button onClick={() => session.establish('T')}>login</button>
      <button onClick={() => session.end()}>end</button>
    </>
  );
}

describe('AuthProvider', () => {
  it('follows the session status and drops cached data at every change of identity', () => {
    const client = new QueryClient();
    client.setQueryData(['tenant', 'a'], 'secret');
    render(
      <QueryClientProvider client={client}>
        <AuthProvider>
          <Probe />
        </AuthProvider>
      </QueryClientProvider>,
    );
    expect(screen.getByText('unknown')).toBeTruthy();
    act(() => screen.getByText('login').click());
    expect(screen.getByText('authenticated')).toBeTruthy();
    expect(client.getQueryData(['tenant', 'a'])).toBeUndefined();
    client.setQueryData(['tenant', 'b'], 'more');
    act(() => screen.getByText('end').click());
    expect(screen.getByText('anonymous')).toBeTruthy();
    expect(client.getQueryData(['tenant', 'b'])).toBeUndefined();
  });

  it('refuses to be used outside the provider', () => {
    expect(() => render(<Probe />)).toThrow(/AuthProvider/);
  });
});

// S3-19d (US-PUSH-08; brainstorm §3.5; invariants 7, 10, WSM lesson 9): the tenant provider drops
// this browser's push subscription before the server logout; the Super Admin one never touches it.
describe('AuthProvider logout and browser push', () => {
  function Capture({ onSession }: { onSession: (session: AuthSession) => void }) {
    onSession(useAuthSession());
    return null;
  }

  function mount(kind?: 'tenant' | 'platform'): AuthSession {
    let session: AuthSession | undefined;
    render(
      <QueryClientProvider client={new QueryClient()}>
        <AuthProvider kind={kind}>
          <Capture onSession={(s) => (session = s)} />
        </AuthProvider>
      </QueryClientProvider>,
    );
    session!.establish('T');
    return session!;
  }

  /** A fake service worker whose subscription records when it is dropped. No real push service. */
  function fakeWorker(order: string[], getSubscription?: () => Promise<unknown>) {
    const unsubscribe = vi.fn(async () => {
      order.push('unsubscribe');
      return true;
    });
    const ready = vi.fn(() =>
      Promise.resolve({
        pushManager: { getSubscription: getSubscription ?? (async () => ({ unsubscribe })) },
      }),
    );
    Object.defineProperty(navigator, 'serviceWorker', {
      configurable: true,
      get: () => ({
        get ready() {
          return ready();
        },
      }),
    });
    return { unsubscribe, ready };
  }

  it('tenant: unsubscribes the browser before POST /auth/logout', async () => {
    const order: string[] = [];
    mockApi((call) => {
      order.push(`${call.method} ${call.path}`);
      return undefined;
    });
    const { unsubscribe } = fakeWorker(order);
    const session = mount();
    await act(() => session.logout());
    expect(unsubscribe).toHaveBeenCalledOnce();
    expect(order).toEqual(['unsubscribe', 'POST /auth/logout']);
    expect(session.getStatus()).toBe('anonymous');
  });

  it('platform: never touches navigator.serviceWorker', async () => {
    const order: string[] = [];
    mockApi((call) => {
      order.push(`${call.method} ${call.path}`);
      return undefined;
    });
    const touched = vi.fn();
    Object.defineProperty(navigator, 'serviceWorker', {
      configurable: true,
      get: () => {
        touched();
        return undefined;
      },
    });
    const session = mount('platform');
    await act(() => session.logout());
    expect(touched).not.toHaveBeenCalled();
    expect(order).toEqual(['POST /platform/auth/logout']);
    expect(session.getStatus()).toBe('anonymous');
  });

  it('tenant: a hanging getSubscription does not hold the logout past 2 s', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const order: string[] = [];
    mockApi((call) => {
      order.push(`${call.method} ${call.path}`);
      return undefined;
    });
    fakeWorker(order, () => new Promise(() => undefined));
    const session = mount();
    let done = false;
    const pending = session.logout().then(() => (done = true));
    await act(() => vi.advanceTimersByTimeAsync(2_000));
    await act(() => pending);
    expect(done).toBe(true);
    expect(order).toEqual(['POST /auth/logout']);
    expect(session.getStatus()).toBe('anonymous');
  });

  it('tenant: no service worker (unsupported browser) still logs out', async () => {
    const calls = mockApi(() => undefined);
    const session = mount();
    await act(() => session.logout());
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual(['POST /auth/logout']);
    expect(session.getStatus()).toBe('anonymous');
  });
});
