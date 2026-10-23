// Development-only push check service (S0-11; CLAUDE.md invariants 2, 7, 10): a bounded, expiring,
// process-local map of browser subscriptions under opaque random handles (lost on API restart: the
// page registers again; deliberately no table), and one fixed synthetic notification to the one
// registration a handle selects: no recipient, content or broadcast input. Production push (S3)
// needs authenticated tenant_id + user_id ownership under withTenant/RLS, permission checks at send
// time and tenant privacy settings, and must not reuse these handles. Refuses to exist outside
// development. Logs nothing; errors are fixed-code AppExceptions (5xx quiet), never an endpoint,
// key, payload or provider response. Lifetimes and cooldowns use a monotonic clock.
import { randomBytes } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import webpush from 'web-push';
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

export interface PushSendOptions {
  readonly TTL: number;
  readonly timeout: number;
  readonly vapidDetails: { subject: string; publicKey: string; privateKey: string };
}
/** Delivers one payload; rejects with an error whose numeric `statusCode` is the service's answer. */
export type PushTransport = (
  subscription: DevPushSubscription,
  payload: string,
  options: PushSendOptions,
) => Promise<unknown>;

/** web-push, to allowlisted endpoints only (checked again where the request leaves). Tests
 * replace it or mock the module: they never reach a service. */
export const webPushTransport: PushTransport = (subscription, payload, options) => {
  if (!isPushServiceEndpoint(subscription.endpoint)) {
    return Promise.reject(new TypeError('endpoint refused'));
  }
  return webpush.sendNotification(subscription, payload, options);
};

export interface DevPushServiceOptions {
  readonly nodeEnv: NodeEnv;
  readonly push: ApiPushConfig | undefined;
  readonly transport?: PushTransport;
  /** Monotonic milliseconds (default performance.now). */
  readonly now?: () => number;
  readonly maxRegistrations?: number;
}

interface Registration {
  readonly subscription: DevPushSubscription;
  readonly expiresAt: number;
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

  constructor(options: DevPushServiceOptions) {
    // Defence in depth: the module registers this service only in development as well.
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
   * the oldest when full. Re-checks the contract: callers that skipped parsing cannot bypass it. */
  subscribe(subscription: DevPushSubscription): DevPushSubscribeResponse {
    const push = this.requireConfig();
    const parsed = devPushSubscriptionSchema.safeParse(subscription);
    if (!parsed.success) throw new AppException(400, CODES.INVALID_SUBSCRIPTION);
    const valid = parsed.data;
    this.purgeExpired();
    this.removeEndpoint(valid.endpoint);
    while (this.registrations.size >= this.max) {
      const oldest = this.registrations.keys().next().value;
      if (oldest === undefined) break;
      this.remove(oldest);
    }
    const handle = randomBytes(32).toString('base64url');
    this.registrations.set(handle, {
      subscription: valid,
      expiresAt: this.now() + DEV_PUSH_REGISTRATION_TTL_MS,
    });
    this.handleByEndpoint.set(valid.endpoint, handle);
    const expiresAt = new Date(Date.now() + DEV_PUSH_REGISTRATION_TTL_MS).toISOString();
    return { handle, expiresAt, vapidPublicKey: push.publicKey };
  }

  /** Sends the diagnostic notification to the registration `handle` selects. 404/410 (gone) and
   * 401/403 (VAPID mismatch) remove that endpoint's registration; anything else keeps it. No retry. */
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
      let status: unknown; // web-push's WebPushError.statusCode: the service's HTTP answer
      try {
        status = (error as { statusCode?: unknown } | null)?.statusCode;
      } catch {
        // a hostile getter: treated as a transient failure
      }
      if (status === 404 || status === 410) {
        this.removeEndpoint(endpoint); // the endpoint itself is gone, whichever handle holds it
        throw new AppException(410, CODES.SUBSCRIPTION_EXPIRED);
      }
      if (status === 401 || status === 403) {
        this.removeEndpoint(endpoint);
        throw new AppException(409, CODES.VAPID_MISMATCH);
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

  private removeEndpoint(endpoint: string): void {
    const handle = this.handleByEndpoint.get(endpoint);
    if (handle !== undefined) this.remove(handle);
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
