'use client';

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { unwrap, ApiError } from '@/lib/api/client';
import type { components } from '@/lib/api/schema';
import { useAuthSession } from '@/lib/auth/auth-provider';

export type AppointmentDetail = Omit<
  components['schemas']['AppointmentDetailDto'],
  | 'customer'
  | 'contactPhoneE164'
  | 'customerNote'
  | 'internalNote'
  | 'performerName'
  | 'performerUserId'
  | 'resourceId'
  | 'history'
> & {
  customer: { id: string | null; name: string | null };
  contactPhoneE164: string | null;
  customerNote: string | null;
  internalNote: string | null;
  performerName: string | null;
  performerUserId: string | null;
  resourceId: string | null;
  history: Array<{
    actorKind: string;
    actorUserId: string | null;
    createdAt: string;
    fromStatus: string | null;
    toStatus: string;
    reasonCode: string | null;
  }>;
};
export type AppointmentAction = AppointmentDetail['allowedActions'][number];
export const APPOINTMENT_KEY = (id: string) => ['appointments', 'detail', id] as const;

const ORDER: AppointmentAction[] = [
  'reject',
  'propose',
  'confirm',
  'check-in',
  'start',
  'complete',
  'no-show',
  'cancel',
  'edit',
];
export const appointmentActions = (actions: readonly AppointmentAction[], onEdit = false) =>
  ORDER.filter((action) => actions.includes(action) && (action !== 'edit' || onEdit));
export const appointmentActionLabel = (action: AppointmentAction) => action;

export type AppointmentErrorKey =
  | 'slotTaken'
  | 'versionConflict'
  | 'invalidTransition'
  | 'performerNotQualified'
  | 'resourceInUse'
  | 'forbidden'
  | 'notFound'
  | 'generic';
export function appointmentErrorKey(error: unknown): AppointmentErrorKey {
  if (!(error instanceof ApiError)) return 'generic';
  if (error.status === 403) return 'forbidden';
  if (error.status === 404) return 'notFound';
  if (error.code === 'SLOT_TAKEN') return 'slotTaken';
  if (error.code === 'VERSION_CONFLICT') return 'versionConflict';
  if (error.code === 'INVALID_TRANSITION') return 'invalidTransition';
  if (error.code === 'PERFORMER_NOT_QUALIFIED') return 'performerNotQualified';
  if (error.code === 'RESOURCE_IN_USE') return 'resourceInUse';
  return 'generic';
}

export const statusLabel: Record<string, string> = {
  pending: 'Chờ duyệt',
  proposed: 'Đề xuất giờ khác',
  confirmed: 'Đã xác nhận',
  rejected: 'Từ chối',
  checked_in: 'Đã check-in',
  in_progress: 'Đang làm',
  completed: 'Hoàn thành',
  cancelled: 'Đã hủy',
  no_show: 'Vắng mặt',
};
export const reasonLabel: Record<string, string> = {
  customer_request: 'Theo yêu cầu khách',
  unavailable: 'Hết chỗ / không khả dụng',
  other: 'Khác',
};

export function useAppointment(id: string | null) {
  const session = useAuthSession();
  return useQuery({
    queryKey: id ? APPOINTMENT_KEY(id) : ['appointments', 'detail', 'closed'],
    enabled: Boolean(id),
    queryFn: () =>
      unwrap(
        session.api().GET('/appointments/{id}', { params: { path: { id: id! } } }),
      ) as Promise<AppointmentDetail>,
  });
}

type MutationInput = {
  action: Exclude<AppointmentAction, 'edit'>;
  version: number;
  performerUserId?: string;
  resourceId?: string;
  startsAt?: string;
  reasonCode?: 'customer_request' | 'unavailable' | 'other';
  note?: string;
};
export function useAppointmentMutation(id: string) {
  const session = useAuthSession();
  const client = useQueryClient();
  return useMutation({
    mutationFn: async ({ action, version, ...rest }: MutationInput) => {
      const params = { path: { id } };
      const body = { version, ...rest } as never;
      switch (action) {
        case 'confirm':
          return unwrap(session.api().POST('/appointments/{id}/confirm', { params, body }));
        case 'propose':
          return unwrap(session.api().POST('/appointments/{id}/propose', { params, body }));
        case 'reject':
          return unwrap(session.api().POST('/appointments/{id}/reject', { params, body }));
        case 'cancel':
          return unwrap(session.api().POST('/appointments/{id}/cancel', { params, body }));
        case 'check-in':
          return unwrap(
            session.api().POST('/appointments/{id}/check-in', { params, body: { version } }),
          );
        case 'start':
          return unwrap(
            session.api().POST('/appointments/{id}/start', { params, body: { version } }),
          );
        case 'complete':
          return unwrap(session.api().POST('/appointments/{id}/complete', { params, body }));
        case 'no-show':
          return unwrap(
            session.api().POST('/appointments/{id}/no-show', { params, body: { version } }),
          );
      }
    },
    onSuccess: () => client.invalidateQueries({ queryKey: ['appointments'] }),
  });
}
