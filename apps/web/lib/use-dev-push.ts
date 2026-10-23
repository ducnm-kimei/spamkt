'use client';
// Actions of the development push check (/push-check, S0-11f), through the generated API client.
// register() and sendTest() take every browser object as input, so tests drive them with fakes
// and never reach a push service; useDevPush() binds them to the real browser. The handle lives in
// React state only (never storage): it dies with the page, as the API forgets it on restart.
import { DEV_PUSH_ERROR_CODES as CODES, devPushSubscriptionSchema } from '@spamkt/shared';
import { useEffect, useRef, useState } from 'react';
import { ApiError, createApiClient, unwrap, type ApiClient } from './api/client';
import { applicationServerKey, detectPushSupport, sameKey, type PushSupport } from './push-support';

export type Outcome =
  | 'registered'
  | 'reused'
  | 'sent'
  | 'permission_denied'
  | 'permission_dismissed'
  | 'not_configured'
  | 'registration_lost'
  | 'expired'
  | 'cooldown'
  | 'auth_rejected'
  | 'key_mismatch'
  | 'no_worker'
  | 'failed';

export interface Registration {
  readonly handle: string;
  readonly expiresAt: string;
}

export interface Result {
  readonly outcome: Outcome;
  /** The registration to keep afterwards (undefined: none, register again). */
  readonly registration?: Registration;
}

type Worker = { readonly pushManager: Pick<PushManager, 'getSubscription' | 'subscribe'> };

export interface DevPushEnv {
  readonly Notification: Pick<typeof Notification, 'permission' | 'requestPermission'>;
  /** navigator.serviceWorker.ready, taken on mount so a tap does not wait for it first. */
  readonly ready: Promise<Worker>;
  readonly api: ApiClient;
  readonly now?: () => number;
}

/** How long a tap waits for the service worker (lib/pwa-registration.tsx) to become active. */
export const WORKER_TIMEOUT_MS = 10_000;

const OUTCOME_BY_CODE: Readonly<Record<string, Outcome>> = {
  [CODES.NOT_CONFIGURED]: 'not_configured',
  [CODES.REGISTRATION_NOT_FOUND]: 'registration_lost',
  [CODES.SUBSCRIPTION_EXPIRED]: 'expired',
  [CODES.TEST_COOLDOWN]: 'cooldown',
  [CODES.AUTH_REJECTED]: 'auth_rejected',
};

const outcomeOf = (error: unknown): Outcome =>
  (error instanceof ApiError && OUTCOME_BY_CODE[error.code]) || 'failed';

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T | undefined> {
  let timer: Parameters<typeof clearTimeout>[0];
  const timeout = new Promise<undefined>((resolve) => (timer = setTimeout(resolve, ms)));
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/**
 * Must be called straight from the tap: the permission prompt is requested before anything is
 * awaited (iOS silently answers 'default' to a prompt that is not part of a user gesture). Reuses
 * the browser's subscription when it was made with this key, so a re-registration (after an API
 * restart) never creates a second one; a subscription under another key is replaced.
 */
export async function register(env: DevPushEnv, publicKey: string): Promise<Result> {
  try {
    const permission =
      env.Notification.permission === 'granted'
        ? 'granted'
        : await env.Notification.requestPermission();
    if (permission === 'denied') return { outcome: 'permission_denied' };
    if (permission !== 'granted') return { outcome: 'permission_dismissed' };
    const key = applicationServerKey(publicKey);
    if (!key) return { outcome: 'not_configured' };
    const worker = await withTimeout(env.ready, WORKER_TIMEOUT_MS);
    if (!worker) return { outcome: 'no_worker' };
    const existing = await worker.pushManager.getSubscription();
    const reused = existing !== null && sameKey(existing.options.applicationServerKey, key);
    if (existing && !reused) await existing.unsubscribe();
    const subscription = reused
      ? existing
      : await worker.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
    const parsed = devPushSubscriptionSchema.safeParse(subscription.toJSON());
    if (!parsed.success) return { outcome: 'failed' };
    const data = await unwrap(
      env.api.POST('/dev/push/subscribe', { body: { subscription: parsed.data } }),
    );
    if (data.vapidPublicKey !== publicKey) return { outcome: 'key_mismatch' };
    const registration = { handle: data.handle, expiresAt: data.expiresAt };
    return { outcome: reused ? 'reused' : 'registered', registration };
  } catch (error) {
    return { outcome: outcomeOf(error) };
  }
}

/** Asks the API to send the fixed test notification to this registration only. */
export async function sendTest(env: DevPushEnv, registration: Registration): Promise<Result> {
  if (Date.parse(registration.expiresAt) <= (env.now ?? Date.now)()) {
    return { outcome: 'registration_lost' };
  }
  try {
    await unwrap(env.api.POST('/dev/push/test', { body: { handle: registration.handle } }));
    return { outcome: 'sent', registration };
  } catch (error) {
    const outcome = outcomeOf(error);
    if (outcome === 'registration_lost') return { outcome };
    if (outcome === 'expired') {
      // The push service dropped it: drop the browser's copy too, so registering makes a new one.
      const worker = await withTimeout(env.ready, WORKER_TIMEOUT_MS).catch(() => undefined);
      await worker?.pushManager
        .getSubscription()
        .then((subscription) => subscription?.unsubscribe())
        .catch(() => undefined);
      return { outcome };
    }
    return { outcome, registration };
  }
}

export type Pending = 'register' | 'test';

export interface DevPushState {
  /** null until mounted: the server renders without browser objects. */
  readonly support: PushSupport | null;
  /** The browser already holds a push subscription (from an earlier visit). */
  readonly existing: boolean;
  readonly registration?: Registration;
  readonly pending?: Pending;
  readonly outcome?: Outcome;
}

export function useDevPush(publicKey: string | undefined) {
  const [state, setState] = useState<DevPushState>({ support: null, existing: false });
  const ready = useRef<Promise<Worker> | undefined>(undefined);
  const busy = useRef(false);

  useEffect(() => {
    const support = detectPushSupport(window);
    setState((s) => ({ ...s, support }));
    if (!support.ok) return;
    let live = true;
    ready.current = navigator.serviceWorker.ready;
    ready.current
      .then((worker) => worker.pushManager.getSubscription())
      .then(
        (subscription) => live && setState((s) => ({ ...s, existing: subscription !== null })),
        () => undefined,
      );
    return () => {
      live = false;
    };
  }, []);

  /** One action at a time (a ref: a second tap can arrive before React re-renders). */
  const run = (pending: Pending, action: (env: DevPushEnv) => Promise<Result>) => {
    if (busy.current || !publicKey) return;
    busy.current = true;
    setState((s) => ({ ...s, pending, outcome: undefined }));
    const env: DevPushEnv = {
      Notification: window.Notification,
      ready: ready.current ?? navigator.serviceWorker.ready,
      api: createApiClient(),
    };
    void action(env)
      .catch((): Result => ({ outcome: 'failed' }))
      .then(({ outcome, registration }) => {
        busy.current = false;
        setState((s) => ({
          support: detectPushSupport(window), // a refused prompt turns into 'denied'
          existing: registration !== undefined || (s.existing && outcome !== 'expired'),
          registration,
          outcome,
        }));
      });
  };

  return {
    state,
    register: () => run('register', (env) => register(env, publicKey ?? '')),
    sendTest: () => {
      const { registration } = state;
      if (registration) run('test', (env) => sendTest(env, registration));
    },
  };
}
