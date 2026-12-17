'use client';
// The signed-in side of booking: who I am, the server hold and the appointment request. The only
// place that maps the generated request and response shapes of /portal/me/holds and appointments.
import { useQuery } from '@tanstack/react-query';
import { portalAuth } from './auth';
import { call, portalClient } from './public';

export const ME_KEY = ['portal', 'me'] as const;

export function useMe() {
  return useQuery({ queryKey: ME_KEY, queryFn: () => portalAuth().me() });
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
