'use client';
// Actions of the development push check (/push-check, S0-11f), through the generated API client.
// register(), sendTest() and perform() take every browser object as input, so tests drive them
// with fakes and never reach a push service; useDevPush() binds them to the real browser. The
// handle lives in React state only (never storage): it dies with the page, as the API forgets it
// on restart. Expiry is the server's call (404/410), never the device clock's.
import {
  DEV_PUSH_ERROR_CODES as CODES,
  devPushSubscribeResponseSchema,
  devPushSubscriptionSchema,
  devPushTestResponseSchema,
} from '@spamkt/shared';
import { useEffect, useRef, useState } from 'react';
import { ApiError, createApiClient, unwrap, type ApiClient } from './api/client';
import {
  applicationServerKey,
  detectPushSupport,
  sameKey,
  type PushSupport,
  type PushSupportEnv,
} from './push-support';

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
  | 'unsubscribe_failed'
  | 'failed';

export interface Registration {
  readonly handle: string;
  readonly expiresAt: string;
  /** The browser subscription it was made from (the 410 cleanup removes only that one). */
  readonly endpoint: string;
}

export interface Result {
  readonly outcome: Outcome;
  /** The registration afterwards: a new one, null (gone: register again) or, when the server
   * never answered, undefined (the previous one is kept). */
  readonly registration?: Registration | null;
}

type Worker = { readonly pushManager: Pick<PushManager, 'getSubscription' | 'subscribe'> };

export interface DevPushEnv {
  readonly Notification: Pick<typeof Notification, 'permission' | 'requestPermission'>;
  /** navigator.serviceWorker.ready, taken on mount so a tap does not wait for it first. */
  readonly ready: Promise<Worker>;
  readonly api: ApiClient;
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

/** The browser's subscription now; undefined when the worker is not ready yet (unknown). */
const currentSubscription = (env: DevPushEnv, waitMs = 0) =>
  withTimeout(env.ready, waitMs).then((worker) => worker?.pushManager.getSubscription());

/**
 * Must be called straight from the tap: the permission prompt is requested before anything is
 * awaited (iOS silently answers 'default' to a prompt that is not part of a user gesture). Reuses
 * the browser's subscription when it was made with this key, so a re-registration (after an API
 * restart) never creates a second one; a subscription under another key is replaced.
 */
export async function register(env: DevPushEnv, publicKey: string): Promise<Result> {
  let replaced = false; // the previous registration's browser subscription is gone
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
    if (existing && !reused) {
      // Subscribing under a new key while the old subscription remains fails (InvalidStateError).
      if (!(await existing.unsubscribe())) return { outcome: 'unsubscribe_failed' };
      replaced = true;
    }
    const subscription = reused
      ? existing
      : await worker.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
    const parsed = devPushSubscriptionSchema.safeParse(subscription.toJSON());
    if (!parsed.success) {
      return replaced ? { outcome: 'failed', registration: null } : { outcome: 'failed' };
    }
    const body = await unwrap(
      env.api.POST('/dev/push/subscribe', { body: { subscription: parsed.data } }),
    ).catch((error: unknown) => {
      throw error instanceof ApiError ? { answered: outcomeOf(error) } : error;
    });
    const data = devPushSubscribeResponseSchema.safeParse(body);
    if (!data.success) return { outcome: 'failed', registration: null };
    if (!sameKey(applicationServerKey(data.data.vapidPublicKey)?.buffer, key)) {
      return { outcome: 'key_mismatch', registration: null };
    }
    const { handle, expiresAt } = data.data;
    const registration = { handle, expiresAt, endpoint: parsed.data.endpoint };
    return { outcome: reused ? 'reused' : 'registered', registration };
  } catch (error) {
    // The API answered with a problem: the previous handle no longer stands. Anything else
    // (network, browser) never reached it: keep the previous one, unless its browser
    // subscription was just replaced (its endpoint is gone).
    const answered = (error as { answered?: Outcome } | null)?.answered;
    if (answered) return { outcome: answered, registration: null };
    return replaced ? { outcome: 'failed', registration: null } : { outcome: 'failed' };
  }
}

/** Asks the API to send the fixed test notification to this registration only. */
export async function sendTest(env: DevPushEnv, registration: Registration): Promise<Result> {
  try {
    const body = await unwrap(
      env.api.POST('/dev/push/test', { body: { handle: registration.handle } }),
    );
    if (!devPushTestResponseSchema.safeParse(body).success) return { outcome: 'failed' };
    return { outcome: 'sent' };
  } catch (error) {
    const outcome = outcomeOf(error);
    if (outcome === 'registration_lost') return { outcome, registration: null };
    if (outcome === 'expired') {
      // The push service dropped it: drop the browser's copy too (only that one, never a newer
      // subscription), so registering makes a new one.
      await currentSubscription(env, WORKER_TIMEOUT_MS)
        .then((s) => (s?.endpoint === registration.endpoint ? s.unsubscribe() : undefined))
        .catch(() => undefined);
      return { outcome, registration: null };
    }
    return { outcome };
  }
}

export type Pending = 'register' | 'test';

export interface DevPushState {
  /** null until mounted: the server renders without browser objects. */
  readonly support: PushSupport | null;
  /** The browser holds a push subscription (from an earlier visit or this one). */
  readonly existing: boolean;
  readonly registration?: Registration;
  readonly pending?: Pending;
  readonly outcome?: Outcome;
}

/** The browser objects perform() reads (`window` in the app, a fake in tests). */
export type BrowserWindow = PushSupportEnv & {
  readonly navigator: { readonly serviceWorker?: { readonly ready: Promise<Worker> } };
  readonly Notification?: DevPushEnv['Notification'];
};

export interface PerformOptions {
  readonly ready?: Promise<Worker>;
  readonly api?: () => ApiClient;
}

export type StateUpdate = (latest: DevPushState) => DevPushState;

/**
 * Runs one action and resolves to the update that follows, applied to the LATEST state (an
 * `existing` that arrived meanwhile is kept); never rejects, so the caller always releases its
 * lock. The action starts synchronously (the permission prompt stays in the tap). Every path
 * settles `pending` and replaces `outcome`, so no earlier outcome is left standing.
 */
export async function perform(
  win: BrowserWindow,
  action: (env: DevPushEnv) => Promise<Result>,
  options: PerformOptions = {},
): Promise<StateUpdate> {
  const support = () => detectPushSupport(win); // a refused prompt turns into 'denied'
  let env: DevPushEnv;
  let running: Promise<Result>;
  try {
    const container = win.navigator.serviceWorker;
    if (!container || !win.Notification) {
      // Same detection order as on mount: iOS Safari stays 'ios_needs_install'.
      const now = support();
      return (s) => ({ ...s, pending: undefined, outcome: undefined, support: now });
    }
    const ready = options.ready ?? container.ready;
    env = { Notification: win.Notification, ready, api: (options.api ?? createApiClient)() };
    running = action(env);
  } catch {
    return (s) => ({ ...s, pending: undefined, outcome: 'failed' });
  }
  const result = await running.catch((): Result => ({ outcome: 'failed' }));
  const subscription = await currentSubscription(env).catch(() => undefined);
  const now = support();
  return (s) => ({
    support: now,
    existing: subscription === undefined ? s.existing : subscription !== null,
    registration:
      result.registration === undefined ? s.registration : (result.registration ?? undefined),
    outcome: result.outcome,
  });
}

export function useDevPush(publicKey: string | undefined) {
  const [state, setState] = useState<DevPushState>({ support: null, existing: false });
  const ready = useRef<Promise<Worker> | undefined>(undefined);
  const busy = useRef(false);

  useEffect(() => {
    const support = detectPushSupport(window);
    setState((s) => ({ ...s, support }));
    if (!support.ok || !navigator.serviceWorker) return;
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
    void perform(window, action, { ready: ready.current })
      .then((update) => setState(update))
      .finally(() => {
        busy.current = false;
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
