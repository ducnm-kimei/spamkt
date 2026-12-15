import type { components } from '@/lib/api/schema';
import { appointmentErrorKey } from './detail';

export type CreateBody = components['schemas']['CreateAppointmentDto'];
export type UpdateBody = components['schemas']['UpdateAppointmentDto'];
type Allocation = { performerUserId: string; resourceId: string };
type EditFields = Allocation & { startsAt: string; internalNote: string };
type CreateFields = EditFields & Pick<CreateBody, 'branchId' | 'customerId' | 'serviceId'>;
type EditBaseline = Pick<UpdateBody, 'version'> & {
  startsAt: string;
  performerUserId: string | null;
  resourceId: string | null;
  internalNote: string | null;
};

export function canConfirmNow(draft: Allocation, needsResource: boolean) {
  return Boolean(draft.performerUserId && (!needsResource || draft.resourceId));
}

export function buildCreateBody(
  draft: CreateFields,
  showConfirm: boolean,
  checked: boolean,
): CreateBody {
  const { branchId, customerId, serviceId, startsAt, performerUserId, resourceId } = draft;
  const note = draft.internalNote.trim();
  return {
    branchId,
    customerId,
    serviceId,
    startsAt,
    status: showConfirm && checked ? 'confirmed' : 'pending',
    ...(performerUserId ? { performerUserId } : {}),
    ...(resourceId ? { resourceId } : {}),
    ...(note ? { internalNote: note } : {}),
  };
}

export function buildUpdateBody(draft: EditFields, original: EditBaseline): UpdateBody {
  const { startsAt, performerUserId, resourceId } = draft;
  const note = draft.internalNote.trim() || null;
  return {
    version: original.version,
    ...(startsAt && Date.parse(startsAt) !== Date.parse(original.startsAt) ? { startsAt } : {}),
    ...(performerUserId && performerUserId !== original.performerUserId ? { performerUserId } : {}),
    ...(resourceId && resourceId !== original.resourceId ? { resourceId } : {}),
    ...(note !== (original.internalNote?.trim() || null) ? { internalNote: note } : {}),
  };
}

export const withOverride = <T extends object>(
  body: T,
  code?: NonNullable<CreateBody['overrideReasonCode']>,
) => (code ? { ...body, overrideOverlap: true as const, overrideReasonCode: code } : body);

export const formErrorKey = appointmentErrorKey;
