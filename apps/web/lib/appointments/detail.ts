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
  'delete',
  'edit',
];
export const appointmentActions = (actions: readonly AppointmentAction[], onEdit = false) =>
  ORDER.filter((action) => actions.includes(action) && (action !== 'edit' || onEdit));
export const appointmentActionLabel = (action: AppointmentAction) => action;
export function appointmentReasonKey(code: string) {
  switch (code) {
    case 'customer_request':
    case 'unavailable':
    case 'proposal_expired':
      return code;
    case 'appointment_expired':
    case 'appointment_auto_no_show':
      return 'past_due';
    default:
      return 'other';
  }
}

export type AppointmentErrorKey =
  | 'slotTaken'
  | 'startNotOnStep'
  | 'versionConflict'
  | 'invalidTransition'
  | 'performerNotQualified'
  | 'offShift'
  | 'resourceInUse'
  | 'forbidden'
  | 'notFound'
  | 'generic';
export function appointmentErrorKey(error: unknown): AppointmentErrorKey {
  if (!(error instanceof ApiError)) return 'generic';
  if (error.status === 403) return 'forbidden';
  if (error.status === 404) return 'notFound';
  if (error.code === 'SLOT_TAKEN') return 'slotTaken';
  if (error.code === 'START_NOT_ON_STEP') return 'startNotOnStep';
  if (error.code === 'VERSION_CONFLICT') return 'versionConflict';
  if (error.code === 'INVALID_TRANSITION') return 'invalidTransition';
  if (error.code === 'PERFORMER_NOT_QUALIFIED') return 'performerNotQualified';
  if (error.code === 'PERFORMER_OFF_SHIFT') return 'offShift';
  if (error.code === 'RESOURCE_IN_USE') return 'resourceInUse';
  return 'generic';
}

export function useAppointment(id: string | null) {
  const session = useAuthSession();
  return useQuery({
    queryKey: id ? APPOINTMENT_KEY(id) : ['appointments', 'detail', 'closed'],
    enabled: Boolean(id),
    retry: false,
    queryFn: ({ signal }) =>
      unwrap(
        session.api().GET('/appointments/{id}', { params: { path: { id: id! } }, signal }),
      ) as Promise<AppointmentDetail>,
  });
}

type Schemas = components['schemas'];
export type AppointmentMutationInput =
  | ({ action: 'confirm' } & Schemas['ConfirmAppointmentDto'])
  | ({ action: 'propose' } & Schemas['ProposeAppointmentDto'])
  | ({ action: 'reject' } & Schemas['RejectAppointmentDto'])
  | ({ action: 'cancel' } & Schemas['CancelAppointmentDto'])
  | ({ action: 'complete' } & Schemas['CompleteAppointmentDto'])
  | ({ action: 'check-in' | 'start' | 'no-show' } & Schemas['SpaVersionDto']);
export function useAppointmentMutation(id: string) {
  const session = useAuthSession();
  const client = useQueryClient();
  return useMutation({
    mutationFn: async (input: AppointmentMutationInput) => {
      const params = { path: { id } };
      const { version } = input;
      switch (input.action) {
        case 'confirm':
          return unwrap(
            session.api().POST('/appointments/{id}/confirm', {
              params,
              body: {
                version,
                performerUserId: input.performerUserId,
                resourceId: input.resourceId,
                ...(input.overrideReasonCode
                  ? { overrideOverlap: true as const, overrideReasonCode: input.overrideReasonCode }
                  : {}),
              },
            }),
          );
        case 'propose':
          return unwrap(
            session.api().POST('/appointments/{id}/propose', {
              params,
              body: { version, startsAt: input.startsAt },
            }),
          );
        case 'reject':
          return unwrap(
            session.api().POST('/appointments/{id}/reject', {
              params,
              body: { version, reasonCode: input.reasonCode, note: input.note },
            }),
          );
        case 'cancel':
          return unwrap(
            session.api().POST('/appointments/{id}/cancel', {
              params,
              body: {
                version,
                reasonCode: input.reasonCode,
                note: input.note,
                ...(input.notifyCustomer === undefined
                  ? {}
                  : { notifyCustomer: input.notifyCustomer }),
              },
            }),
          );
        case 'check-in':
          return unwrap(
            session.api().POST('/appointments/{id}/check-in', { params, body: { version } }),
          );
        case 'start':
          return unwrap(
            session.api().POST('/appointments/{id}/start', { params, body: { version } }),
          );
        case 'complete':
          return unwrap(
            session.api().POST('/appointments/{id}/complete', {
              params,
              body: { version, clinicalNote: input.clinicalNote },
            }),
          );
        case 'no-show':
          return unwrap(
            session.api().POST('/appointments/{id}/no-show', { params, body: { version } }),
          );
      }
    },
    onSuccess: () => client.invalidateQueries({ queryKey: ['appointments'] }),
    onError: async (error) => {
      const key = appointmentErrorKey(error);
      if (key === 'versionConflict' || key === 'invalidTransition')
        await client.refetchQueries({ queryKey: APPOINTMENT_KEY(id) });
    },
  });
}
