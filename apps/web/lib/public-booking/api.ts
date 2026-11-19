import {
  publicBookingRequestResponseSchema,
  publicBookingViewSchema,
  publicHoldResponseSchema,
  publicSlotsResponseSchema,
} from '@spamkt/shared';
import { z } from 'zod';
import { ApiError, createApiClient, unwrap } from '@/lib/api/client';
import type { operations } from '@/lib/api/schema';
import { serverSkewMs } from './model';

type HoldBody = operations['publicBookingHold']['requestBody']['content']['application/json'];
type RequestBody = operations['publicBookingRequest']['requestBody']['content']['application/json'];
const privacy = { referrerPolicy: 'no-referrer' } as const;

async function publicCall<T>(call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (error) {
    throw error instanceof ApiError ? error : new ApiError(0, null, '', 'NETWORK_ERROR');
  }
}

export function fetchView(token: string) {
  return publicCall(async () =>
    publicBookingViewSchema.parse(
      await unwrap(
        createApiClient().GET('/public/booking/{token}', {
          ...privacy,
          params: { path: { token } },
        }),
      ),
    ),
  );
}

export function fetchSlots(
  token: string,
  query: { service: string; date: string; performer?: string },
  signal?: AbortSignal,
) {
  return publicCall(async () =>
    publicSlotsResponseSchema.parse(
      await unwrap(
        createApiClient().GET('/public/booking/{token}/slots', {
          ...privacy,
          params: { path: { token }, query },
          signal,
        }),
      ),
    ),
  );
}

export function holdSlot(token: string, body: HoldBody) {
  return publicCall(async () => {
    const result = await createApiClient().POST('/public/booking/{token}/hold', {
      ...privacy,
      params: { path: { token } },
      body,
    });
    const skewMs = serverSkewMs(result.response.headers.get('date'), Date.now());
    return { ...publicHoldResponseSchema.parse(await unwrap(Promise.resolve(result))), skewMs };
  });
}

export function submitRequest(token: string, body: RequestBody, idempotencyKey: string) {
  return publicCall(async () =>
    publicBookingRequestResponseSchema.parse(
      await unwrap(
        createApiClient().POST('/public/booking/{token}/requests', {
          ...privacy,
          params: { path: { token }, header: { 'Idempotency-Key': idempotencyKey } },
          body,
        }),
      ),
    ),
  );
}

const proposalConfirmationSchema = z.strictObject({
  status: z.literal('confirmed'),
  startsAt: z.iso.datetime(),
});

export function confirmProposal(token: string) {
  return publicCall(async () =>
    proposalConfirmationSchema.parse(
      await unwrap(
        createApiClient().POST('/public/booking/{token}/proposal/confirm', {
          ...privacy,
          params: { path: { token } },
        }),
      ),
    ),
  );
}

export type BookingView = Extract<Awaited<ReturnType<typeof fetchView>>, { kind: 'booking' }>;
export type BookingProposalView = Extract<
  Awaited<ReturnType<typeof fetchView>>,
  { kind: 'proposal' }
>;
export type BookingHold = Awaited<ReturnType<typeof holdSlot>>;
export type BookingReceipt = Awaited<ReturnType<typeof submitRequest>>;
