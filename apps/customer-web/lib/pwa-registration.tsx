'use client';
import { useEffect } from 'react';

export const SW_SCRIPT_URL = '/khach/sw.js';
export const SW_SCOPE = '/khach/';
export const STORAGE_PREFIX = 'khach:';
export const UPDATE_CHECK_INTERVAL_MS = 60 * 60 * 1000;

export function storageKey(name: string): string {
  if (!/^[a-z0-9-]+$/.test(name)) throw new Error('Invalid customer storage key');
  return STORAGE_PREFIX + name;
}

export interface RegistrationEnv {
  readonly navigator: { readonly serviceWorker?: Pick<ServiceWorkerContainer, 'register'> };
  readonly document: Pick<Document, 'readyState' | 'visibilityState'> &
    Pick<EventTarget, 'addEventListener' | 'removeEventListener'>;
  readonly window: Pick<EventTarget, 'addEventListener' | 'removeEventListener'>;
  readonly now?: () => number;
}

export function startServiceWorker({
  navigator,
  document,
  window,
  now = Date.now,
}: RegistrationEnv): () => void {
  const container = navigator.serviceWorker;
  if (!container) return () => undefined;
  let stopped = false;
  let registration: Pick<ServiceWorkerRegistration, 'update'> | undefined;
  let lastCheck = now();
  const register = () => {
    container.register(SW_SCRIPT_URL, { scope: SW_SCOPE, updateViaCache: 'none' }).then(
      (result) => {
        if (!stopped) registration = result;
      },
      () => undefined, // Offline support is optional; registration failure leaves the online app usable.
    );
  };
  const onVisibilityChange = () => {
    if (stopped || !registration || document.visibilityState !== 'visible') return;
    if (now() - lastCheck < UPDATE_CHECK_INTERVAL_MS) return;
    lastCheck = now();
    registration.update().catch(() => undefined);
  };
  if (document.readyState === 'complete') register();
  else window.addEventListener('load', register, { once: true });
  document.addEventListener('visibilitychange', onVisibilityChange);
  return () => {
    stopped = true;
    window.removeEventListener('load', register);
    document.removeEventListener('visibilitychange', onVisibilityChange);
  };
}

export function PwaRegistration() {
  useEffect(() => startServiceWorker({ navigator, document, window }), []);
  return null;
}
