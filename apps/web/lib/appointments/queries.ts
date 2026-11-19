'use client';

import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { unwrap } from '@/lib/api/client';
import type { components, operations } from '@/lib/api/schema';
import { useAuthSession } from '@/lib/auth/auth-provider';
import type { Me } from '@/lib/auth/use-me';
import { branchServicesKey } from '@/lib/booking/branch-services';
import { customerListQuery } from '@/lib/customers/queries';
import { useRealtimeSync } from '@/lib/realtime/realtime-provider';
import { APPOINTMENT_KEY, type AppointmentDetail } from './detail';
import type { CreateBody, UpdateBody } from './form';

export type AppointmentList = components['schemas']['AppointmentListDto'];
export type AppointmentRange = { from: string; to: string };
export const APPOINTMENTS_KEY = ['appointments'] as const;
export const appointmentsKey = (range: AppointmentRange) => [...APPOINTMENTS_KEY, range] as const;
export const pendingAppointmentsKey = [...APPOINTMENTS_KEY, 'pending'] as const;
export const pendingCountKey = [...APPOINTMENTS_KEY, 'pending-count'] as const;

export function useAppointments(range: AppointmentRange, enabled = true) {
  const session = useAuthSession();
  return useQuery({
    queryKey: appointmentsKey(range),
    enabled,
    queryFn: () => unwrap(session.api().GET('/appointments', { params: { query: range } })),
  });
}

export function usePendingAppointments(enabled = true) {
  const session = useAuthSession();
  return useQuery({
    queryKey: pendingAppointmentsKey,
    enabled,
    queryFn: () =>
      unwrap(session.api().GET('/appointments', { params: { query: { tab: 'pending' } } })),
  });
}

export function usePendingAppointmentCount(enabled: boolean) {
  const session = useAuthSession();
  return useQuery({
    queryKey: pendingCountKey,
    enabled,
    queryFn: () => unwrap(session.api().GET('/appointments/pending-count')),
  });
}

export function useAppointmentsRealtime() {
  const client = useQueryClient();
  useRealtimeSync(['appointment.changed', 'appointments.pending_changed'], () => {
    void client.invalidateQueries({ queryKey: APPOINTMENTS_KEY });
    void client.invalidateQueries({ queryKey: pendingCountKey });
  });
}

type AvailabilityParams = {
  branchId: string;
  serviceId: string;
  date: string;
  performerUserId?: string;
  excludeAppointmentId?: string;
};

export function useAppointmentAvailability(query: AvailabilityParams, enabled: boolean) {
  const session = useAuthSession();
  return useQuery({
    queryKey: [...APPOINTMENTS_KEY, 'availability', query],
    enabled: enabled && Boolean(query.branchId && query.serviceId && query.date),
    retry: false,
    queryFn: ({ signal }) =>
      unwrap(session.api().GET('/appointments/availability', { params: { query }, signal })),
  });
}

export function useAppointmentServices(branchId: string) {
  const session = useAuthSession();
  return useQuery({
    queryKey: branchServicesKey(branchId),
    enabled: Boolean(branchId),
    retry: false,
    queryFn: async ({ signal }) =>
      (
        await unwrap(
          session.api().GET('/branches/{branchId}/services', {
            params: { path: { branchId } },
            signal,
          }),
        )
      ).items,
  });
}

export function useAppointmentResources(branchId: string, enabled: boolean) {
  const session = useAuthSession();
  return useQuery({
    queryKey: ['branches', branchId, 'resources'],
    enabled: enabled && Boolean(branchId),
    retry: false,
    queryFn: ({ signal }) =>
      unwrap(
        session.api().GET('/branches/{branchId}/resources', {
          params: { path: { branchId } },
          signal,
        }),
      ),
  });
}

export type PickerCustomer = components['schemas']['CustomerListItemDto'];
type CustomerQuery = NonNullable<operations['listCustomers']['parameters']['query']>;

export function useAppointmentCustomers(me: Me, q: string, enabled: boolean) {
  const session = useAuthSession();
  const scope = me.permissions['appointment.create'];
  const assigned = scope?.assigned ? me.user.id : undefined;
  const branches = scope?.branchIds ?? [];
  const query: CustomerQuery = customerListQuery({ q });
  // CRM checks customer.view. Use its filters when one filter can express the create scope.
  if (!scope?.all) {
    if (assigned && !branches.length) query.assigneeUserId = assigned;
    if (!assigned && branches.length) query.branchIds = branches.join(',');
  }
  return useInfiniteQuery({
    queryKey: ['customers', 'appointment-picker', query, scope, assigned],
    enabled: enabled && Boolean(query.q && (scope?.all || assigned || branches.length)),
    initialPageParam: null as string | null,
    retry: false,
    queryFn: async ({ pageParam, signal }) => {
      const page = await unwrap(
        session.api().GET('/customers', {
          params: { query: { ...query, ...(pageParam ? { cursor: pageParam } : {}) } },
          signal,
        }),
      );
      if (scope?.all) return page;
      return {
        ...page,
        items: page.items.filter(
          (customer) =>
            branches.includes(customer.primaryBranch.id) ||
            (assigned && customer.saleAssignees.some(({ userId }) => userId === assigned)),
        ),
      };
    },
    getNextPageParam: (page) => page.nextCursor,
  });
}

export function useSaveAppointment() {
  const session = useAuthSession();
  const client = useQueryClient();
  return useMutation({
    mutationFn: (input: { key: string; body: CreateBody } | { id: string; body: UpdateBody }) =>
      'id' in input
        ? unwrap(
            session.api().PATCH('/appointments/{id}', {
              params: { path: { id: input.id } },
              body: input.body,
            }),
          )
        : unwrap(
            session.api().POST('/appointments', {
              params: { header: { 'Idempotency-Key': input.key } },
              body: input.body,
            }),
          ),
    onSuccess: () => {
      void client.invalidateQueries({ queryKey: APPOINTMENTS_KEY });
    },
  });
}

export function useReloadAppointment() {
  const session = useAuthSession();
  const client = useQueryClient();
  return (id: string) =>
    client.fetchQuery({
      queryKey: APPOINTMENT_KEY(id),
      staleTime: 0,
      retry: false,
      queryFn: ({ signal }) =>
        unwrap(
          session.api().GET('/appointments/{id}', {
            params: { path: { id } },
            signal,
          }),
        ) as Promise<AppointmentDetail>,
    });
}
