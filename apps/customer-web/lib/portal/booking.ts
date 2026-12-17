'use client';
// The signed-in side of booking: who I am, the server hold and the appointment request. The only
// place that maps the generated request and response shapes of /portal/me/holds and appointments.
import { useQuery } from '@tanstack/react-query';
import { portalAuth } from './auth';
import { ApiError, call, portalClient, shouldRetryQuery } from './public';

export const ME_KEY = ['portal', 'me'] as const;

/** A 401 is the answer "not signed in", never retried; other failures follow the shared policy. */
export function isUnauthenticated(error: unknown): boolean {
  return error instanceof ApiError && error.status === 401;
}

export function useMe() {
  return useQuery({
    queryKey: ME_KEY,
    queryFn: () => portalAuth().me(),
    retry: (count, error) => !isUnauthenticated(error) && shouldRetryQuery(count, error),
  });
}

export interface HoldInput {
  branchId: string;
  serviceId: string;
  startsAt: string;
}

export function createHold(input: HoldInput) {
  return call(() => portalClient().POST('/portal/me/holds', { body: input }));
}

export interface RequestInput {
  holdId: string;
  serviceId: string;
  note: string;
  key: string;
}

export function submitRequest({ holdId, serviceId, note, key }: RequestInput) {
  return call(() =>
    portalClient().POST('/portal/me/appointments', {
      params: { header: { 'Idempotency-Key': key } },
      body: note === '' ? { holdId, serviceId } : { holdId, serviceId, note },
    }),
  );
}
