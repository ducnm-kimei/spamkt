// S18-02b: staff overlap override. Only staff create / update / confirm may ask for it; public
// holds, booking, portal and customer proposal-confirm never call this module.
import { OVERLAP_OVERRIDE_REASON_CODES, type OverlapPolicy } from '@spamkt/shared';
import { z } from 'zod';
import type { Tx } from '../../platform/db/index.js';
import { AppException } from '../../platform/errors/problem.filter.js';
import type { AuditWriter } from '../audit/audit-writer.js';
import type { AuditContext } from '../audit/audit-entry.js';
import { loadOverlapPolicy } from './tenant-booking.repository.js';

export const overlapOverrideFields = {
  overrideOverlap: z.literal(true).optional(),
  overrideReasonCode: z.enum(OVERLAP_OVERRIDE_REASON_CODES).optional(),
};
/** The flag and its reason code travel together or not at all. */
export const overridePaired = (b: {
  overrideOverlap?: true | undefined;
  overrideReasonCode?: string | undefined;
}) => (b.overrideOverlap === true) === (b.overrideReasonCode !== undefined);

export type OverlapRequest = { policy: OverlapPolicy; requested: boolean };

/** No read unless the request asks for an override; a request under policy `block` is a 422. */
export async function resolveOverlap(
  tx: Tx,
  b: { overrideOverlap?: true | undefined },
): Promise<OverlapRequest> {
  if (b.overrideOverlap !== true) return { policy: 'block', requested: false };
  const policy = await loadOverlapPolicy(tx);
  if (policy === 'block') throw new AppException(422, 'OVERLAP_OVERRIDE_DISABLED');
  return { policy, requested: true };
}

/** Audit only when an overlap was really used (reason given and at least one conflict). */
export async function recordOverlapOverride(
  audit: AuditWriter,
  tx: Tx,
  input: {
    route: 'create' | 'update' | 'confirm';
    userId: string;
    appointmentId: string;
    reasonCode?: (typeof OVERLAP_OVERRIDE_REASON_CODES)[number] | undefined;
    conflictIds: string[];
    context?: AuditContext | undefined;
  },
): Promise<void> {
  const { route, userId, appointmentId, reasonCode, conflictIds, context } = input;
  if (!reasonCode || !conflictIds.length) return;
  await audit.record(tx, {
    action: 'appointment.overlap_override',
    actor: { kind: 'user', id: userId },
    objectId: appointmentId,
    after: { route, reasonCode, conflictAppointmentIds: conflictIds },
    ...(context ? { context } : {}),
  });
}
