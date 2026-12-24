// Enable/disable Web Push on this device (S12-05a). Pure over injected browser objects and an
// injected PushApi. The endpoint and keys go only to api.subscribe: never into an outcome or log.
import { applicationServerKey, sameKey } from './support';

export type PushApiResult = 'ok' | 'signed_out' | 'failed';
export interface PushSubscriptionBody {
  endpoint: string;
  expirationTime: number | null;
  keys: { p256dh: string; auth: string };
}
export interface PushApi {
  subscribe(body: PushSubscriptionBody): Promise<PushApiResult>;
  remove(): Promise<PushApiResult>;
}
export type PushWorker = { pushManager: Pick<PushManager, 'getSubscription' | 'subscribe'> };
export interface PushEnv {
  Notification: Pick<typeof Notification, 'permission' | 'requestPermission'>;
  ready: Promise<PushWorker>;
  api: PushApi;
}

/** How long a tap waits for the service worker to become active. */
export const WORKER_TIMEOUT_MS = 10_000;

export type EnableOutcome =
  | 'enabled'
  | 'permission_denied'
  | 'permission_dismissed'
  | 'not_configured'
  | 'no_worker'
  | 'unsubscribe_failed'
  | 'invalid'
  | 'signed_out'
  | 'failed';
export type DisableOutcome = 'disabled' | 'signed_out' | 'failed';

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T | undefined> {
  let timer: Parameters<typeof clearTimeout>[0];
  const timeout = new Promise<undefined>((resolve) => (timer = setTimeout(resolve, ms)));
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

export function parseSubscription(json: unknown): PushSubscriptionBody | undefined {
  if (!isRecord(json) || !isRecord(json.keys)) return undefined;
  const { endpoint, expirationTime } = json;
  const { p256dh, auth } = json.keys;
  if (typeof endpoint !== 'string' || !endpoint.startsWith('https://')) return undefined;
  if (typeof p256dh !== 'string' || p256dh === '') return undefined;
  if (typeof auth !== 'string' || auth === '') return undefined;
  return {
    endpoint,
    expirationTime: typeof expirationTime === 'number' ? expirationTime : null,
    keys: { p256dh, auth },
  };
}

/** Drops this browser's push subscription, best effort: never throws, never waits past timeoutMs. */
export async function unsubscribeBrowser(
  ready: Promise<PushWorker> | undefined,
  timeoutMs = 2_000,
): Promise<void> {
  if (!ready) return;
  const work = ready
    .then((worker) => worker.pushManager.getSubscription())
    .then((subscription) => subscription?.unsubscribe())
    .catch(() => undefined);
  await withTimeout(work, timeoutMs);
}

/** Permission granted and this browser holds a subscription; any timeout or error is false. */
export async function readBrowserSubscribed(
  env: Pick<PushEnv, 'Notification' | 'ready'>,
  timeoutMs = 2_000,
): Promise<boolean> {
  if (env.Notification.permission !== 'granted') return false;
  const work = env.ready
    .then((worker) => worker.pushManager.getSubscription())
    .then((subscription) => subscription !== null)
    .catch(() => false);
  return (await withTimeout(work, timeoutMs)) ?? false;
}

export function createPushActions(env: PushEnv): {
  enable(publicKey: string): Promise<EnableOutcome>;
  disable(): Promise<DisableOutcome>;
} {
  let inFlight:
    | { kind: 'enable'; promise: Promise<EnableOutcome> }
    | { kind: 'disable'; promise: Promise<DisableOutcome> }
    | undefined;

  async function runEnable(publicKey: string): Promise<EnableOutcome> {
    try {
      // Called straight from a tap: the permission prompt is the first await (iOS needs the gesture).
      const permission =
        env.Notification.permission === 'granted'
          ? 'granted'
          : await env.Notification.requestPermission();
      if (permission === 'denied') return 'permission_denied';
      if (permission !== 'granted') return 'permission_dismissed';
      const key = applicationServerKey(publicKey);
      if (!key) return 'not_configured';
      const worker = await withTimeout(env.ready, WORKER_TIMEOUT_MS);
      if (!worker) return 'no_worker';
      const existing = await worker.pushManager.getSubscription();
      const reused = existing !== null && sameKey(existing.options.applicationServerKey, key);
      if (existing && !reused && !(await existing.unsubscribe())) return 'unsubscribe_failed';
      const subscription =
        reused && existing
          ? existing
          : await worker.pushManager.subscribe({
              userVisibleOnly: true,
              applicationServerKey: key,
            });
      const created = !reused;
      const compensate = async (): Promise<void> => {
        if (!created) return;
        try {
          await subscription.unsubscribe();
        } catch {
          // Best effort: the next enable reuses or replaces it.
        }
      };
      const body = parseSubscription(subscription.toJSON());
      if (!body) {
        await compensate();
        return 'invalid';
      }
      let result: PushApiResult;
      try {
        result = await env.api.subscribe(body);
      } catch {
        result = 'failed';
      }
      if (result === 'ok') return 'enabled';
      await compensate();
      return result === 'signed_out' ? 'signed_out' : 'failed';
    } catch {
      return 'failed';
    }
  }

  async function runDisable(): Promise<DisableOutcome> {
    let result: PushApiResult;
    try {
      result = await env.api.remove();
    } catch {
      return 'failed';
    }
    if (result === 'failed') return 'failed';
    await unsubscribeBrowser(env.ready);
    return result === 'ok' ? 'disabled' : 'signed_out';
  }

  return {
    enable(publicKey) {
      if (inFlight?.kind === 'enable') return inFlight.promise;
      if (inFlight) return Promise.resolve('failed');
      const promise = runEnable(publicKey).finally(() => (inFlight = undefined));
      inFlight = { kind: 'enable', promise };
      return promise;
    },
    disable() {
      if (inFlight?.kind === 'disable') return inFlight.promise;
      if (inFlight) return Promise.resolve('failed');
      const promise = runDisable().finally(() => (inFlight = undefined));
      inFlight = { kind: 'disable', promise };
      return promise;
    },
  };
}
