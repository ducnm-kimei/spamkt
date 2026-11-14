// @vitest-environment jsdom
// S3-19c (US-PUSH-02, -08, -09; brainstorm §3.4; invariants 2, 7, 10): the push queries and the
// browser-push hook. The API is a scripted fetch (mockApi); Notification and the service worker are
// fakes, and enablePush itself is replaced so no subscription is ever attempted.
import { QueryClient } from '@tanstack/react-query';
import { act, cleanup, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useTenantProfile } from '../lib/tenant/queries';
import { enablePush } from '../lib/push/device';
import {
  PUSH_KEYS,
  useBrowserPush,
  useSavePushSettings,
  useSetPushPrivacy,
} from '../lib/push/queries';
import { json, mockApi, renderScreen } from './helpers/api-harness';

vi.mock('../lib/push/device', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/push/device')>()),
  enablePush: vi.fn(() => new Promise(() => undefined)), // stays pending: the lock is held
}));

const VAPID = 'B'.repeat(87);
const SETTINGS = {
  pushEnabled: true,
  kindsDisabled: ['queue'],
  quietEnabled: true,
  quietStart: '22:00',
  quietEnd: '07:00',
} as const;

const newClient = () => new QueryClient({ defaultOptions: { queries: { retry: false } } });

/** Renders `hook` inside the signed-in providers and exposes its latest value. */
function renderHookInScreen<T>(hook: () => T, client = newClient()) {
  const result: { current?: T } = {};
  function Probe() {
    result.current = hook();
    return null;
  }
  renderScreen(<Probe />, client);
  return { result: result as { current: T }, client };
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.mocked(enablePush).mockClear();
  Reflect.deleteProperty(navigator, 'serviceWorker');
});

describe('useSavePushSettings', () => {
  it('PUTs all five fields and puts the answer in the cache', async () => {
    const saved = { ...SETTINGS, quietStart: '21:30' };
    const calls = mockApi((c) =>
      c.path === '/push/settings' && c.method === 'PUT' ? json(saved) : json({}),
    );
    const { result, client } = renderHookInScreen(() => useSavePushSettings());
    await act(() => result.current.mutateAsync({ ...SETTINGS, kindsDisabled: ['queue'] }));
    const put = calls.filter((c) => c.method === 'PUT');
    expect(put).toEqual([
      { method: 'PUT', path: '/push/settings', search: '', body: { ...SETTINGS } },
    ]);
    expect(client.getQueryData(PUSH_KEYS.settings)).toEqual(saved);
  });
});

describe('useSetPushPrivacy', () => {
  it('PATCHes /tenant { pushPrivacy: false } and reads the tenant again', async () => {
    const calls = mockApi((c) =>
      c.path === '/tenant' ? json({ settings: { pushPrivacy: c.method !== 'PATCH' } }) : json({}),
    );
    const { result } = renderHookInScreen(() => ({
      privacy: useSetPushPrivacy(),
      tenant: useTenantProfile(),
    }));
    await waitFor(() => expect(result.current.tenant.isSuccess).toBe(true));
    await act(() => result.current.privacy.mutateAsync(false));
    await waitFor(() =>
      expect(calls.filter((c) => c.path === '/tenant').map((c) => c.method)).toEqual([
        'GET',
        'PATCH',
        'GET',
      ]),
    );
    expect(calls.find((c) => c.method === 'PATCH')?.body).toEqual({ pushPrivacy: false });
  });
});

describe('useBrowserPush', () => {
  const requestPermission = vi.fn(async () => 'granted' as NotificationPermission);
  const getSubscription = vi.fn(async () => null);

  beforeEach(() => {
    requestPermission.mockClear();
    vi.stubGlobal('Notification', { permission: 'default', requestPermission });
    vi.stubGlobal('PushManager', class {});
    Object.defineProperty(navigator, 'serviceWorker', {
      configurable: true,
      value: { ready: Promise.resolve({ pushManager: { getSubscription } }) },
    });
  });

  it('reads support and the subscription on mount without asking for permission', async () => {
    mockApi(() => json({ items: [], vapidPublicKey: null }));
    const { result } = renderHookInScreen(() => useBrowserPush());
    await waitFor(() => expect(result.current.state.subscribed).toBe(false));
    expect(result.current.state.screen).not.toBeNull();
    expect(requestPermission).not.toHaveBeenCalled();
    expect(enablePush).not.toHaveBeenCalled();
  });

  it('runs one action at a time: two enable taps start enablePush once', async () => {
    mockApi(() => json({ items: [], vapidPublicKey: VAPID }));
    const { result } = renderHookInScreen(() => useBrowserPush());
    await waitFor(() => expect(result.current.state.subscribed).toBe(false));
    act(() => {
      void result.current.enable(VAPID);
      void result.current.enable(VAPID);
    });
    expect(enablePush).toHaveBeenCalledTimes(1);
    expect(result.current.state.pending).toBe('enable');
  });
});
