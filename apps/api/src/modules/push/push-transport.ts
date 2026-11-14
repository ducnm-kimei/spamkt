// S3-15c (US-PUSH-03; brainstorm §3.3; invariants 7, 10): the one place web-push is imported, shared
// by the dev check, the S3-14 test push and the business sender. The endpoint allowlist is checked
// again where the request leaves; TTL from WSM REPORT §2 lesson 2. Tests replace the transport or
// mock the module: they never reach a push service.
import webpush, { type RequestOptions } from 'web-push';
import { type DevPushSubscription, isPushServiceEndpoint } from '@spamkt/shared';

/** Seconds a push service keeps an undelivered notification (WSM REPORT §2 lesson 2). */
export const PUSH_TTL_S = 300;
/** Upper bound of one send (web-push's timeout is per socket idle). */
export const PUSH_SEND_TIMEOUT_MS = 10_000;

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
