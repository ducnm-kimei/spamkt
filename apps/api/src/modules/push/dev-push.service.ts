// Development-only push check service (S0-11; CLAUDE.md invariants 2, 7, 10). It keeps a bounded,
// expiring, process-local map of browser subscriptions, each addressed by an opaque random handle,
// and sends one fixed synthetic notification to the one registration a handle selects: there is no
// recipient, content or broadcast input. Registrations are lost on API restart (the page registers
// again); there is deliberately no table. Production push (S3) needs authenticated ownership
// (tenant_id + user_id under withTenant and RLS), permission checks at send time, cooldowns and
// tenant privacy settings, and must not reuse this handle mechanism.
// Refuses to exist outside NODE_ENV=development. Nothing is logged here; errors are AppExceptions
// with fixed codes, never an endpoint, key, payload or the push service's response.
import { randomBytes } from 'node:crypto';
import webpush from 'web-push';
import { DEV_PUSH_ERROR_CODES as CODES, type DevPushSubscription } from '@spamkt/shared';
import type { ApiPushConfig, NodeEnv } from '../../platform/config/config.module.js';
import { AppException } from '../../platform/errors/problem.filter.js';
import { diagnosticPayload } from './push-payload.js';

/** Seconds a push service keeps an undelivered notification (WSM REPORT §2 lesson 2). */
export const PUSH_TTL_S = 300;
export const DEV_PUSH_MAX_REGISTRATIONS = 20;
export const DEV_PUSH_REGISTRATION_TTL_MS = 60 * 60_000;
/** Minimum gap between two tests of one handle: rapid sends get notifications flagged as spam. */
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

/** The real transport: web-push. Tests replace it (or mock the module); they never reach a service. */
export const webPushTransport: PushTransport = (subscription, payload, options) =>
  webpush.sendNotification(subscription, payload, options);

export interface DevPushServiceOptions {
  readonly nodeEnv: NodeEnv;
  readonly push: ApiPushConfig | undefined;
  readonly transport?: PushTransport;
  readonly now?: () => number;
  readonly maxRegistrations?: number;
}

interface Registration {
  readonly subscription: DevPushSubscription;
  readonly expiresAt: number;
  lastTestAt?: number;
}

export interface DevPushRegistration {
  readonly handle: string;
  readonly expiresAt: string;
  readonly vapidPublicKey: string;
}

/** The numeric HTTP status a transport error carries (web-push's WebPushError), else undefined. */
function statusOf(error: unknown): number | undefined {
  try {
    const status = (error as { statusCode?: unknown } | null)?.statusCode;
    return typeof status === 'number' && Number.isInteger(status) ? status : undefined;
  } catch {
    return undefined;
  }
}

export class DevPushService {
  private readonly registrations = new Map<string, Registration>(); // insertion order = age
  private readonly handleByEndpoint = new Map<string, string>();
  private readonly push: ApiPushConfig | undefined;
  private readonly transport: PushTransport;
  private readonly now: () => number;
  private readonly max: number;

  constructor(options: DevPushServiceOptions) {
    // Defence in depth: the module registers this service only in development as well.
    if (options.nodeEnv !== 'development') throw new Error('DevPushService is development-only');
    this.push = options.push;
    this.transport = options.transport ?? webPushTransport;
    this.now = options.now ?? Date.now;
    this.max = options.maxRegistrations ?? DEV_PUSH_MAX_REGISTRATIONS;
  }

  /** Number of live registrations (expired ones are purged first). */
  get size(): number {
    this.purgeExpired();
    return this.registrations.size;
  }

  /**
   * Registers `subscription` under a new handle. The same endpoint registered again replaces its
   * previous registration, whose handle stops working. When full, the oldest registration goes.
   */
  subscribe(subscription: DevPushSubscription): DevPushRegistration {
    const push = this.requireConfig();
    this.purgeExpired();
    const previous = this.handleByEndpoint.get(subscription.endpoint);
    if (previous !== undefined) this.remove(previous);
    while (this.registrations.size >= this.max) {
      const oldest = this.registrations.keys().next().value;
      if (oldest === undefined) break;
      this.remove(oldest);
    }
    const handle = randomBytes(32).toString('base64url');
    const expiresAt = this.now() + DEV_PUSH_REGISTRATION_TTL_MS;
    this.registrations.set(handle, { subscription: structuredClone(subscription), expiresAt });
    this.handleByEndpoint.set(subscription.endpoint, handle);
    return { handle, expiresAt: new Date(expiresAt).toISOString(), vapidPublicKey: push.publicKey };
  }

  /**
   * Sends the diagnostic notification to the one registration `handle` selects. A 404/410 from the
   * push service removes that registration only; anything else (429, 5xx, network, timeout, other
   * refusals) keeps it. No retry: the person presses the button again.
   */
  async test(handle: string): Promise<{ status: 'accepted' }> {
    const push = this.requireConfig();
    this.purgeExpired();
    const registration = this.registrations.get(handle);
    if (registration === undefined) throw new AppException(404, CODES.REGISTRATION_NOT_FOUND);
    const now = this.now();
    const wait =
      registration.lastTestAt === undefined
        ? 0
        : registration.lastTestAt + DEV_PUSH_TEST_COOLDOWN_MS - now;
    if (wait > 0) {
      throw new AppException(429, CODES.TEST_COOLDOWN, undefined, {
        retryAfter: Math.ceil(wait / 1000),
      });
    }
    registration.lastTestAt = now; // also blocks a concurrent second send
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
      const status = statusOf(error);
      if (status === 404 || status === 410) {
        // Only if the handle still selects this registration (not a newer one for the endpoint).
        if (this.registrations.get(handle) === registration) this.remove(handle);
        throw new AppException(410, CODES.SUBSCRIPTION_EXPIRED);
      }
      throw new AppException(502, CODES.DELIVERY_FAILED);
    }
    return { status: 'accepted' };
  }

  private requireConfig(): ApiPushConfig {
    if (this.push === undefined) throw new AppException(503, CODES.NOT_CONFIGURED);
    return this.push;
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
  }
}
