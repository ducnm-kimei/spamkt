'use client';
// Registers the one service worker (S0-11e, sw/worker.ts) for the whole origin once the page has
// loaded. An installed PWA can stay open for days, so returning to the foreground also checks for
// an update (at most once per UPDATE_CHECK_INTERVAL_MS); the new worker then waits (no skipWaiting).
import { useEffect } from 'react';

export const UPDATE_CHECK_INTERVAL_MS = 60 * 60 * 1000;

/** The browser objects used here, injected so tests can drive them. */
export interface RegistrationEnv {
  readonly navigator: { readonly serviceWorker?: Pick<ServiceWorkerContainer, 'register'> };
  readonly document: Pick<Document, 'readyState' | 'visibilityState'> &
    Pick<EventTarget, 'addEventListener' | 'removeEventListener'>;
  readonly window: Pick<EventTarget, 'addEventListener' | 'removeEventListener'>;
  readonly now?: () => number;
}

/** Starts registration; returns the cleanup that removes every listener it added. */
export function startServiceWorker({
  navigator,
  document,
  window,
  now = Date.now,
}: RegistrationEnv): () => void {
  const container = navigator.serviceWorker;
  // Inlined by next.config.mjs `env` from tooling/build-sw.mjs (the one definition).
  const url = process.env.SW_URL;
  if (!container || !url) return () => undefined; // insecure context or unsupported browser

  let stopped = false;
  let registration: Pick<ServiceWorkerRegistration, 'update'> | undefined;
  let lastCheck = now();

  const register = () => {
    // updateViaCache 'none': the browser never answers an update check from its HTTP cache.
    container.register(url, { scope: '/', updateViaCache: 'none' }).then(
      (result) => {
        if (!stopped) registration = result;
      },
      () => undefined, // no worker: the app still works online, only offline and push are missing
    );
  };
  const onVisibilityChange = () => {
    if (stopped || !registration || document.visibilityState !== 'visible') return;
    if (now() - lastCheck < UPDATE_CHECK_INTERVAL_MS) return;
    lastCheck = now();
    registration.update().catch(() => undefined); // offline: try again on a later resume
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

/** Mounted once in the root layout; renders nothing. */
export function PwaRegistration() {
  useEffect(() => startServiceWorker({ navigator, document, window }), []);
  return null;
}
