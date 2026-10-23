// Development-only push check (S0-11; invariants 2, 7, 10): a bounded, expiring, process-local map
// of subscriptions under opaque handles (lost on restart; no table), one fixed synthetic notification
// to the registration a handle selects, no recipient/content/broadcast input. S3 push needs tenant +
// user ownership under withTenant/RLS and send-time permission checks; never reuse these handles.
// Development only. Logs nothing; errors are fixed codes (5xx quiet), never endpoint/key/payload.
import { ECDH, randomBytes } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import webpush, { type RequestOptions } from 'web-push';
import {
  DEV_PUSH_ERROR_CODES as CODES,
  type DevPushSubscribeResponse,
  type DevPushSubscription,
  devPushSubscriptionSchema,
  isPushServiceEndpoint,
} from '@spamkt/shared';
import type { ApiPushConfig, NodeEnv } from '../../platform/config/config.module.js';
import { AppException } from '../../platform/errors/problem.filter.js';
import { diagnosticPayload } from './push-payload.js';

/** Seconds a push service keeps an undelivered notification (WSM REPORT §2 lesson 2). */
export const PUSH_TTL_S = 300;
export const DEV_PUSH_MAX_REGISTRATIONS = 20;
export const DEV_PUSH_REGISTRATION_TTL_MS = 60 * 60_000;
/** Gap between two tests of one endpoint, whatever the handle (spam flags: WSM REPORT §2.4). */
export const DEV_PUSH_TEST_COOLDOWN_MS = 5_000;
const SEND_TIMEOUT_MS = 10_000;

/** Delivers one payload; rejects with an error whose numeric `statusCode` is the service's answer. */
export type PushTransport = (
  subscription: DevPushSubscription,
  payload: string,
  options: RequestOptions,
) => Promise<unknown>;

/** web-push, to allowlisted endpoints only (checked again where the request leaves). Tests
 * replace it or mock the module: they never reach a service. */
export const webPushTransport: PushTransport = (subscription, payload, options) =>
  isPushServiceEndpoint(subscription.endpoint)
    ? webpush.sendNotification(subscription, payload, options)
    : Promise.reject(new TypeError('endpoint refused'));

export interface DevPushServiceOptions {
  readonly nodeEnv: NodeEnv;
  readonly push: ApiPushConfig | undefined;
  readonly transport?: PushTransport;
  /** Monotonic milliseconds (default performance.now). */
  readonly now?: () => number;
  readonly maxRegistrations?: number;
}

interface Registration {
  readonly subscription: Pick<DevPushSubscription, 'endpoint' | 'keys'>;
  readonly expiresAt: number;
  readonly seq: number; // creation order, against sends in flight
}

/** p256dh is on P-256 (the browser-safe shared contract checks only its shape). */
function onCurve(p256dh: string): boolean {
  try {
    return ECDH.convertKey(Buffer.from(p256dh, 'base64url'), 'prime256v1').length > 0;
  } catch {
    return false;
  }
}

const QUIET = { quiet: true } as const;

export class DevPushService {
  private readonly registrations = new Map<string, Registration>(); // insertion order = age
  private readonly handleByEndpoint = new Map<string, string>();
  private readonly lastTestByEndpoint = new Map<string, number>();
  private readonly push: ApiPushConfig | undefined;
  private readonly transport: PushTransport;
  private readonly now: () => number;
  private readonly max: number;
  private seq = 0;

  constructor(options: DevPushServiceOptions) {
    if (options.nodeEnv !== 'development') throw new Error('DevPushService is development-only');
    this.push = options.push;
    this.transport = options.transport ?? webPushTransport;
    this.now = options.now ?? (() => performance.now());
    this.max = options.maxRegistrations ?? DEV_PUSH_MAX_REGISTRATIONS;
  }

  /** Number of live registrations (expired ones are purged first). */
  get size(): number {
    this.purgeExpired();
    return this.registrations.size;
  }

  /** Registers under a new handle; the endpoint's previous registration (and handle) goes, and
   * the oldest when full. Re-checks the contract: callers that skipped parsing cannot bypass it.
   * The browser's expirationTime is ignored: the registration lives DEV_PUSH_REGISTRATION_TTL_MS. */
  subscribe(subscription: DevPushSubscription): DevPushSubscribeResponse {
    const push = this.requireConfig();
    const parsed = devPushSubscriptionSchema.safeParse(subscription);
    if (!parsed.success || !onCurve(parsed.data.keys.p256dh)) {
      throw new AppException(400, CODES.INVALID_SUBSCRIPTION);
    }
    const { endpoint, keys } = parsed.data;
    this.purgeExpired();
    this.removeEndpoint(endpoint);
    while (this.registrations.size >= this.max) {
      const oldest = this.registrations.keys().next().value;
      if (oldest === undefined) break;
      this.remove(oldest);
    }
    const handle = randomBytes(32).toString('base64url');
    const [now, wall] = [this.now(), Date.now()]; // one instant: both expiries agree
    const expiresAt = now + DEV_PUSH_REGISTRATION_TTL_MS;
    const seq = ++this.seq;
    this.registrations.set(handle, { subscription: { endpoint, keys }, expiresAt, seq });
    this.handleByEndpoint.set(endpoint, handle);
    const iso = new Date(wall + DEV_PUSH_REGISTRATION_TTL_MS).toISOString();
    return { handle, expiresAt: iso, vapidPublicKey: push.publicKey };
  }

  /** Sends the diagnostic notification to the registration `handle` selects. 404/410 (gone) remove
   * the endpoint's registrations made before the send (never a newer one) and its cooldown;
   * anything else keeps them. No retry. */
  async test(handle: string): Promise<{ status: 'accepted' }> {
    const push = this.requireConfig();
    this.purgeExpired();
    const registration = this.registrations.get(handle);
    if (registration === undefined) throw new AppException(404, CODES.REGISTRATION_NOT_FOUND);
    const { endpoint } = registration.subscription;
    const now = this.now();
    const last = this.lastTestByEndpoint.get(endpoint);
    if (last !== undefined) {
      const retryAfter = Math.max(1, Math.ceil((last + DEV_PUSH_TEST_COOLDOWN_MS - now) / 1000));
      throw new AppException(429, CODES.TEST_COOLDOWN, undefined, { retryAfter });
    }
    this.lastTestByEndpoint.set(endpoint, now); // also blocks a concurrent second send
    const started = ++this.seq;
    try {
      await this.transport(registration.subscription, diagnosticPayload(false), {
        TTL: PUSH_TTL_S,
        timeout: SEND_TIMEOUT_MS,
        vapidDetails: {
          subject: push.subject,
          publicKey: push.publicKey,
          privateKey: push.privateKey(),
        },
      });
    } catch (error) {
      const status = (error as { statusCode?: unknown } | null)?.statusCode; // WebPushError
      if (status === 404 || status === 410) {
        this.removeEndpoint(endpoint, started);
        this.lastTestByEndpoint.delete(endpoint); // re-subscribe and test again at once
        throw new AppException(410, CODES.SUBSCRIPTION_EXPIRED);
      }
      if (status === 401 || status === 403) {
        throw new AppException(502, CODES.AUTH_REJECTED, undefined, QUIET);
      }
      throw new AppException(502, CODES.DELIVERY_FAILED, undefined, QUIET);
    }
    return { status: 'accepted' };
  }

  private requireConfig(): ApiPushConfig {
    if (this.push === undefined)
      throw new AppException(503, CODES.NOT_CONFIGURED, undefined, QUIET);
    return this.push;
  }

  /** Removes the endpoint's registration, only if created before `before` when given. */
  private removeEndpoint(endpoint: string, before = Infinity): void {
    const handle = this.handleByEndpoint.get(endpoint) ?? '';
    if ((this.registrations.get(handle)?.seq ?? Infinity) < before) this.remove(handle);
  }

  private remove(handle: string): void {
    const registration = this.registrations.get(handle);
    if (registration === undefined) return;
    this.registrations.delete(handle);
    const endpoint = registration.subscription.endpoint;
    if (this.handleByEndpoint.get(endpoint) === handle) this.handleByEndpoint.delete(endpoint);
  }

  private purgeExpired(): void {
    const now = this.now();
    for (const [handle, registration] of this.registrations) {
      if (registration.expiresAt <= now) this.remove(handle);
    }
    for (const [endpoint, last] of this.lastTestByEndpoint) {
      if (now - last >= DEV_PUSH_TEST_COOLDOWN_MS) this.lastTestByEndpoint.delete(endpoint);
    }
  }
}
