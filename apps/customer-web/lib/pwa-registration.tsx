'use client';
import { useEffect, useSyncExternalStore } from 'react';

export const SW_SCRIPT_URL = '/khach/sw.js';
export const SW_SCOPE = '/khach/';
export const STORAGE_PREFIX = 'khach:';
export const UPDATE_CHECK_INTERVAL_MS = 60 * 60 * 1000;
// Same literal as sw/worker.ts SKIP_WAITING; the page bundle must not import the worker (it installs itself on load).
const SKIP_WAITING_MESSAGE = { type: 'SKIP_WAITING' } as const;

export function storageKey(name: string): string {
  if (!/^[a-z0-9-]+$/.test(name)) throw new Error('Invalid customer storage key');
  return STORAGE_PREFIX + name;
}

export interface RegistrationEnv {
  readonly navigator: {
    readonly serviceWorker?: Pick<ServiceWorkerContainer, 'register'> &
      Partial<
        Pick<ServiceWorkerContainer, 'controller' | 'addEventListener' | 'removeEventListener'>
      >;
  };
  readonly document: Pick<Document, 'readyState' | 'visibilityState'> &
    Pick<EventTarget, 'addEventListener' | 'removeEventListener'>;
  readonly window: Pick<EventTarget, 'addEventListener' | 'removeEventListener'>;
  readonly now?: () => number;
}

export interface UpdateHooks {
  /**
   * A new worker is installed and waiting while an older one controls the page (never on first
   * install), or null once it no longer waits: it activated (from any tab), turned redundant, or a
   * new controller took over this page.
   */
  readonly onUpdate?: (worker: ServiceWorker | null) => void;
}

type WatchedRegistration = Pick<ServiceWorkerRegistration, 'update'> &
  Partial<
    Pick<
      ServiceWorkerRegistration,
      'waiting' | 'installing' | 'addEventListener' | 'removeEventListener'
    >
  >;

export function startServiceWorker(
  { navigator, document, window, now = Date.now }: RegistrationEnv,
  hooks: UpdateHooks = {},
): () => void {
  const container = navigator.serviceWorker;
  if (!container) return () => undefined;
  let stopped = false;
  let registration: WatchedRegistration | undefined;
  let lastCheck = now();
  let reported: ServiceWorker | undefined;
  const controlledAtStart = Boolean(container.controller);
  const onWaitingStateChange = () => {
    if (!reported || (reported.state !== 'activated' && reported.state !== 'redundant')) return;
    clear();
  };
  const clear = () => {
    if (!reported) return;
    reported.removeEventListener('statechange', onWaitingStateChange);
    reported = undefined;
    if (!stopped) hooks.onUpdate?.(null);
  };
  const report = (worker: ServiceWorker) => {
    if (stopped || !container.controller || worker === reported) return;
    reported?.removeEventListener('statechange', onWaitingStateChange);
    reported = worker;
    worker.addEventListener('statechange', onWaitingStateChange);
    hooks.onUpdate?.(worker);
  };
  // Another tab (or this one) activated the waiting worker: the banner must go. Only applyUpdate reloads.
  const onControllerChange = () => clear();
  if (controlledAtStart) container.addEventListener?.('controllerchange', onControllerChange);
  const onUpdateFound = () => {
    const worker = registration?.installing;
    if (!worker) return;
    const onStateChange = () => {
      if (worker.state !== 'installed') return;
      worker.removeEventListener('statechange', onStateChange);
      report(worker);
    };
    worker.addEventListener('statechange', onStateChange);
  };
  const register = () => {
    container.register(SW_SCRIPT_URL, { scope: SW_SCOPE, updateViaCache: 'none' }).then(
      (result: WatchedRegistration) => {
        if (stopped) return;
        registration = result;
        if (result.waiting) report(result.waiting);
        result.addEventListener?.('updatefound', onUpdateFound);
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
    reported?.removeEventListener('statechange', onWaitingStateChange);
    reported = undefined;
    container.removeEventListener?.('controllerchange', onControllerChange);
    registration?.removeEventListener?.('updatefound', onUpdateFound);
    window.removeEventListener('load', register);
    document.removeEventListener('visibilitychange', onVisibilityChange);
  };
}

export interface UpdateEnv {
  readonly window: {
    readonly location: Pick<Location, 'reload'>;
    readonly navigator: {
      readonly serviceWorker?: Pick<EventTarget, 'addEventListener'>;
    };
  };
}

/** Customer pressed "Cập nhật": activate the waiting worker, then reload once when it takes control. */
export function applyUpdate(
  worker: Pick<ServiceWorker, 'postMessage'>,
  { window }: UpdateEnv,
): void {
  let reloaded = false;
  window.navigator.serviceWorker?.addEventListener('controllerchange', () => {
    if (reloaded) return;
    reloaded = true;
    window.location.reload();
  });
  worker.postMessage(SKIP_WAITING_MESSAGE);
}

let waitingWorker: ServiceWorker | null = null;
const waitingListeners = new Set<() => void>();
/** The installed worker waiting to replace the running version, or null; in memory only, never in storage. */
export const waitingStore = {
  get: (): ServiceWorker | null => waitingWorker,
  set(worker: ServiceWorker | null): void {
    if (worker === waitingWorker) return;
    waitingWorker = worker;
    for (const listener of waitingListeners) listener();
  },
  subscribe(listener: () => void): () => void {
    waitingListeners.add(listener);
    return () => {
      waitingListeners.delete(listener);
    };
  },
};

export function useWaitingWorker(): ServiceWorker | null {
  return useSyncExternalStore(waitingStore.subscribe, waitingStore.get, () => null);
}

export function PwaRegistration() {
  useEffect(
    () => startServiceWorker({ navigator, document, window }, { onUpdate: waitingStore.set }),
    [],
  );
  return null;
}
