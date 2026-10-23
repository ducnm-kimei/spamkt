// Development-only push check (S0-11; invariants 2, 7, 10): a bounded, expiring, process-local map
// of subscriptions under opaque handles (lost on restart; no table), one fixed synthetic notification
// to the registration a handle selects, no recipient/content/broadcast input. Each registration is
// bound to the tenant its request resolved (TenantMiddleware): another tenant's handle is unknown. S3 push needs tenant +
// user ownership under withTenant/RLS and send-time permission checks; never reuse these handles.
// Logs nothing: fixed-code errors, 5xx quiet (a transport refusal is a bug: a logged 500). Monotonic
// cooldowns; lifetimes on the wall clock, as the browser reads expiresAt.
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
/** Registrations per tenant: a full tenant drops its own oldest, never another tenant's. */
export const DEV_PUSH_MAX_REGISTRATIONS = 20;
/** Registrations in the whole process, the global upper bound (oldest overall dropped first). */
export const DEV_PUSH_MAX_TOTAL_REGISTRATIONS = 200;
export const DEV_PUSH_REGISTRATION_TTL_MS = 60 * 60_000;
/** Gap between two tests of one endpoint in one tenant, whatever the handle (spam flags: WSM
 * REPORT §2.4). */
export const DEV_PUSH_TEST_COOLDOWN_MS = 5_000;
const SEND_TIMEOUT_MS = 10_000;

/** Delivers one payload; rejects with an error whose numeric `statusCode` is the service's answer. */
export type PushTransport = (
  subscription: DevPushSubscription,
  payload: string,
  options: RequestOptions,
) => Promise<unknown>;

export class PushEndpointRefusedError extends Error {
  override readonly name = 'PushEndpointRefusedError'; // the contract let it through: a bug
}

/** web-push, to allowlisted endpoints only (checked again where the request leaves). Tests
 * replace it or mock the module: they never reach a service. */
export const webPushTransport: PushTransport = (subscription, payload, options) =>
  isPushServiceEndpoint(subscription.endpoint)
    ? webpush.sendNotification(subscription, payload, options)
    : Promise.reject(new PushEndpointRefusedError('push endpoint refused'));

export interface DevPushServiceOptions {
  readonly nodeEnv: NodeEnv;
  readonly push: ApiPushConfig | undefined;
  readonly transport?: PushTransport;
  readonly now?: () => number; // monotonic ms: cooldowns (default performance.now)
  readonly wall?: () => number; // wall-clock ms: lifetimes (default Date.now)
  readonly maxRegistrations?: number; // per tenant
  readonly maxTotalRegistrations?: number;
}

interface Registration {
  readonly tenantId: string;
  readonly subscription: Pick<DevPushSubscription, 'endpoint' | 'keys'>;
  readonly expiresAt: number;
}

/** p256dh is on P-256 (the browser-safe shared contract checks only its shape). */
function onCurve(p256dh: string): boolean {
  try {
    return ECDH.convertKey(Buffer.from(p256dh, 'base64url'), 'prime256v1').length > 0;
  } catch {
    return false;
  }
}

/** Per-endpoint state is per tenant too: one tenant never replaces, cools down or evicts another's. */
const slotOf = (tenantId: string, endpoint: string) => `${tenantId}\n${endpoint}`;
const slotOfRegistration = (r: Registration) => slotOf(r.tenantId, r.subscription.endpoint);

export class DevPushService {
  private readonly registrations = new Map<string, Registration>(); // insertion order = age
  // Keyed by slotOf(tenant, endpoint).
  private readonly handleBySlot = new Map<string, string>();
  private readonly lastTestBySlot = new Map<string, number>();
  private readonly sending = new Set<string>(); // slots with a send in flight
  private readonly push: ApiPushConfig | undefined;
  private readonly transport: PushTransport;
  private readonly now: () => number;
  private readonly wall: () => number;
  private readonly max: number;
  private readonly maxTotal: number;

  constructor(options: DevPushServiceOptions) {
    if (options.nodeEnv !== 'development') throw new Error('DevPushService is development-only');
    this.push = options.push;
    this.transport = options.transport ?? webPushTransport;
    this.now = options.now ?? (() => performance.now());
    this.wall = options.wall ?? (() => Date.now());
    this.max = options.maxRegistrations ?? DEV_PUSH_MAX_REGISTRATIONS;
    this.maxTotal = options.maxTotalRegistrations ?? DEV_PUSH_MAX_TOTAL_REGISTRATIONS;
  }

  /** Number of live registrations (expired ones are purged first). */
  get size(): number {
    this.purgeExpired();
    return this.registrations.size;
  }

  /** Registers under a new handle; the endpoint's previous registration (and handle) in this
   * tenant goes, then this tenant's oldest when it is full, and the oldest overall when the
   * process is. Re-checks the contract: callers that skipped parsing cannot bypass it.
   * The browser's expirationTime is ignored: the registration lives DEV_PUSH_REGISTRATION_TTL_MS. */
  subscribe(tenantId: string, subscription: DevPushSubscription): DevPushSubscribeResponse {
    const push = this.requireConfig();
    const parsed = devPushSubscriptionSchema.safeParse(subscription);
    if (!parsed.success || !onCurve(parsed.data.keys.p256dh)) {
      throw new AppException(400, CODES.INVALID_SUBSCRIPTION);
    }
    const { endpoint, keys } = parsed.data;
    this.purgeExpired();
    const slot = slotOf(tenantId, endpoint);
    const previous = this.handleBySlot.get(slot);
    if (previous !== undefined) this.remove(previous);
    const own = [...this.registrations].filter(([, r]) => r.tenantId === tenantId);
    for (const [handle] of own.slice(0, Math.max(0, own.length - this.max + 1)))
      this.remove(handle);
    while (this.registrations.size >= this.maxTotal) {
      const oldest = this.registrations.keys().next().value;
      if (oldest === undefined) break;
      this.remove(oldest);
    }
    const handle = randomBytes(32).toString('base64url');
    const expiresAt = this.wall() + DEV_PUSH_REGISTRATION_TTL_MS; // exactly what the browser gets
    this.registrations.set(handle, { tenantId, subscription: { endpoint, keys }, expiresAt });
    this.handleBySlot.set(slot, handle);
    return { handle, expiresAt: new Date(expiresAt).toISOString(), vapidPublicKey: push.publicKey };
  }

  /** Sends the diagnostic notification to the registration `handle` selects in `tenantId` (one of
   * another tenant is the same 404 as an unknown handle). 404/410 (gone) remove
   * that registration (not one re-subscribed during the send) and the endpoint's cooldown; else
   * kept, 401/403 (VAPID JWT refused: key, clock skew, subject) with their own code. No retry. One
   * send per endpoint at a time: web-push's timeout is per socket idle, not a whole-send deadline. */
  async test(tenantId: string, handle: string): Promise<{ status: 'accepted' }> {
    const push = this.requireConfig();
    this.purgeExpired();
    const registration = this.registrations.get(handle);
    if (registration === undefined || registration.tenantId !== tenantId) {
      throw new AppException(404, CODES.REGISTRATION_NOT_FOUND);
    }
    const slot = slotOfRegistration(registration);
    const now = this.now();
    const last = this.lastTestBySlot.get(slot);
    if (last !== undefined || this.sending.has(slot)) {
      const wait = (last ?? now) + DEV_PUSH_TEST_COOLDOWN_MS - now;
      const retryAfter = Math.max(1, Math.ceil(wait / 1000));
      throw new AppException(429, CODES.TEST_COOLDOWN, undefined, { retryAfter });
    }
    this.lastTestBySlot.set(slot, now);
    this.sending.add(slot); // purgeExpired never clears it: only the settled send does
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
      if (error instanceof PushEndpointRefusedError) throw error; // fixed text, no endpoint
      const status = (error as { statusCode?: unknown } | null)?.statusCode; // WebPushError
      if (status === 404 || status === 410) {
        this.remove(handle); // a no-op if re-subscribed meanwhile: that handle is newer
        this.lastTestBySlot.delete(slot); // re-subscribe and test again at once
        throw new AppException(410, CODES.SUBSCRIPTION_EXPIRED);
      }
      const code = status === 401 || status === 403 ? CODES.AUTH_REJECTED : CODES.DELIVERY_FAILED;
      throw new AppException(502, code, undefined, { quiet: true });
    } finally {
      this.sending.delete(slot);
    }
    return { status: 'accepted' };
  }

  private requireConfig(): ApiPushConfig {
    if (this.push === undefined)
      throw new AppException(503, CODES.NOT_CONFIGURED, undefined, { quiet: true });
    return this.push;
  }

  private remove(handle: string): void {
    const registration = this.registrations.get(handle);
    if (registration === undefined) return;
    this.registrations.delete(handle);
    this.handleBySlot.delete(slotOfRegistration(registration)); // one handle per tenant endpoint
  }

  private purgeExpired(): void {
    const [now, wall] = [this.now(), this.wall()];
    for (const [handle, registration] of this.registrations) {
      if (registration.expiresAt <= wall) this.remove(handle);
    }
    for (const [slot, last] of this.lastTestBySlot) {
      if (now - last >= DEV_PUSH_TEST_COOLDOWN_MS) this.lastTestBySlot.delete(slot);
    }
  }
}
