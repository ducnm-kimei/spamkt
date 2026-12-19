import type { ReactElement } from 'react';
import { expect, it, vi } from 'vitest';
import RootLayout from '../app/layout';
import { BASE_PATH } from '../next.config.mjs';
import { SW_URL } from '../tooling/build-sw.mjs';
import {
  PwaRegistration,
  SW_SCRIPT_URL,
  SW_SCOPE,
  UPDATE_CHECK_INTERVAL_MS,
  startServiceWorker,
  storageKey,
} from '../lib/pwa-registration';

vi.mock('next/headers', () => ({ headers: async () => new Headers() }));
vi.mock('../lib/brand-info.server', () => ({ getBrandInfo: async () => null }));

function environment(readyState: DocumentReadyState = 'loading') {
  const update = vi.fn().mockResolvedValue(undefined);
  const register = vi.fn().mockResolvedValue({ update });
  const document = Object.assign(new EventTarget(), {
    readyState,
    visibilityState: 'visible' as const,
  });
  const window = new EventTarget();
  const clock = { value: 0 };
  return {
    navigator: { serviceWorker: { register } },
    document,
    window,
    now: () => clock.value,
    register,
    update,
    clock,
  };
}
it('registers after load with an explicit customer scope and no HTTP cache', () => {
  const env = environment();
  startServiceWorker(env);
  expect(env.register).not.toHaveBeenCalled();
  env.window.dispatchEvent(new Event('load'));
  expect(env.register.mock.calls).toEqual([
    ['/khach/sw.js', { scope: '/khach/', updateViaCache: 'none' }],
  ]);
  expect(SW_SCRIPT_URL).toBe(BASE_PATH + SW_URL);
  expect(SW_SCOPE).toBe('/khach/');
});
it('is a no-op without service workers and removes load listeners on cleanup', () => {
  const env = environment();
  startServiceWorker({ ...env, navigator: {} })();
  const stop = startServiceWorker(env);
  stop();
  env.window.dispatchEvent(new Event('load'));
  expect(env.register).not.toHaveBeenCalled();
});
it('checks updates on a throttled visible resume and stops on cleanup', async () => {
  const env = environment('complete');
  const stop = startServiceWorker(env);
  await Promise.resolve();
  env.document.dispatchEvent(new Event('visibilitychange'));
  expect(env.update).not.toHaveBeenCalled();
  env.clock.value += UPDATE_CHECK_INTERVAL_MS;
  env.document.dispatchEvent(new Event('visibilitychange'));
  env.document.dispatchEvent(new Event('visibilitychange'));
  expect(env.update).toHaveBeenCalledOnce();
  stop();
  env.clock.value += UPDATE_CHECK_INTERVAL_MS;
  env.document.dispatchEvent(new Event('visibilitychange'));
  expect(env.update).toHaveBeenCalledOnce();
});
it('survives registration refusal', async () => {
  const env = environment('complete');
  env.register.mockRejectedValue(new Error('SecurityError'));
  const stop = startServiceWorker(env);
  await Promise.resolve();
  stop();
});
it('mounts registration once in the root body', async () => {
  const html = (await RootLayout({ children: 'page' })) as ReactElement<{
    children: ReactElement<{ children: ReactElement[] }>;
  }>;
  expect(
    html.props.children.props.children.filter((child) => child.type === PwaRegistration),
  ).toHaveLength(1);
});
it('namespaces storage keys', () => {
  expect(storageKey('install-dismissed')).toBe('khach:install-dismissed');
});
it.each(['a:b', '', 'UPPER', '../staff'])('rejects invalid storage key %s', (name) => {
  expect(() => storageKey(name)).toThrow();
});
