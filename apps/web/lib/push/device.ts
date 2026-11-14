// S3-19c (US-PUSH-02, -08, -09; brainstorm §3.4; invariants 7, 10): this device's Web Push, as
// pure functions over injected browser objects and the generated API client (the pattern of
// lib/use-dev-push.ts, copied, not imported). The push endpoint and keys go only to
// POST /push/subscriptions: never into a result, an error, a log or storage.
import {
  PUSH_ERROR_CODES,
  PUSH_TEST_COOLDOWN_S,
  pushDeviceSchema,
  pushSubscribeRequestSchema,
  pushTestResponseSchema,
  type PushDevice,
} from '@spamkt/shared';
import { ApiError, unwrap, type ApiClient } from '../api/client';
import { applicationServerKey, sameKey } from '../push-support';

export type PushWorker = { pushManager: Pick<PushManager, 'getSubscription' | 'subscribe'> };

export interface PushEnv {
  Notification: Pick<typeof Notification, 'permission' | 'requestPermission'>;
  /** navigator.serviceWorker.ready, taken before the tap so the tap does not wait for it first. */
  ready: Promise<PushWorker>;
  api: ApiClient;
}

/** What removing a device or sending a test needs: no permission, maybe no service worker. */
export type DeviceEnv = Pick<PushEnv, 'api'> & { ready?: Promise<PushWorker> };
type DeviceRef = Pick<PushDevice, 'id' | 'current'>;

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
  | 'failed';

export type TestOutcome =
  | 'sent'
  | 'cooldown'
  | 'expired'
  | 'gone'
  | 'not_configured'
  | 'unavailable'
  | 'delivery_failed'
  | 'failed';

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T | undefined> {
  let timer: Parameters<typeof clearTimeout>[0];
  const timeout = new Promise<undefined>((resolve) => (timer = setTimeout(resolve, ms)));
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/**
 * Must be called straight from the tap: the permission prompt is requested before anything is
 * awaited (iOS answers 'default' to a prompt outside a user gesture). A subscription made with this
 * key is reused; one under another key is removed first (subscribing over it fails).
 */
export async function enablePush(
  env: PushEnv,
  publicKey: string,
): Promise<{ outcome: EnableOutcome; device?: PushDevice }> {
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
    if (existing && !reused && !(await existing.unsubscribe())) {
      return { outcome: 'unsubscribe_failed' };
    }
    const subscription = reused
      ? existing
      : await worker.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
    const parsed = pushSubscribeRequestSchema.shape.subscription.safeParse(subscription.toJSON());
    if (!parsed.success) return { outcome: 'invalid' };
    const body = await unwrap(
      env.api.POST('/push/subscriptions', { body: { subscription: parsed.data } }),
    );
    const device = pushDeviceSchema.safeParse(body);
    return device.success ? { outcome: 'enabled', device: device.data } : { outcome: 'failed' };
  } catch (error) {
    const invalid =
      error instanceof ApiError &&
      error.status === 400 &&
      error.code === PUSH_ERROR_CODES.INVALID_SUBSCRIPTION;
    return { outcome: invalid ? 'invalid' : 'failed' };
  }
}

/** Removes a device (404: already gone). This device's browser subscription goes after it. */
export async function removeDevice(
  env: DeviceEnv,
  device: DeviceRef,
): Promise<'removed' | 'failed'> {
  try {
    const { response } = await env.api.DELETE('/push/subscriptions/{id}', {
      params: { path: { id: device.id } },
    });
    if (response.status !== 204 && response.status !== 404) return 'failed';
  } catch {
    return 'failed';
  }
  if (device.current) await unsubscribeBrowser(env.ready);
  return 'removed';
}

/** Asks the API for the fixed test notification to one device of the calling user. */
export async function sendTestPush(
  env: DeviceEnv,
  device: DeviceRef,
): Promise<{ outcome: TestOutcome; retryAfterS?: number }> {
  try {
    const body = await unwrap(env.api.POST('/push/test', { body: { subscriptionId: device.id } }));
    if (!pushTestResponseSchema.safeParse(body).success) return { outcome: 'failed' };
    return { outcome: 'sent', retryAfterS: PUSH_TEST_COOLDOWN_S };
  } catch (error) {
    if (!(error instanceof ApiError)) return { outcome: 'failed' };
    switch (error.status) {
      case 429:
        return {
          outcome: 'cooldown',
          retryAfterS: error.retryAfterSeconds ?? PUSH_TEST_COOLDOWN_S,
        };
      case 410:
        // The push service dropped it (the API removed the row): drop this browser's copy too.
        if (device.current) await unsubscribeBrowser(env.ready);
        return { outcome: 'expired' };
      case 404:
        return { outcome: 'gone' };
      case 503:
        if (error.code === PUSH_ERROR_CODES.NOT_CONFIGURED) return { outcome: 'not_configured' };
        return { outcome: 'unavailable' };
      case 502:
        return { outcome: 'delivery_failed' };
      default:
        return { outcome: 'failed' };
    }
  }
}

/** Drops this browser's push subscription, best effort: never throws, never waits past timeoutMs
 * in total (logout and removal must not hang on the service worker). */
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
