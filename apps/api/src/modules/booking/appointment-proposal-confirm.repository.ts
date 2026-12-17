import { evaluateSlot, utcMsToLocal } from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import type { Tx } from '../../platform/db/index.js';
import type { AuditWriter } from '../audit/audit-writer.js';
import { loadAvailabilityInput } from './availability.repository.js';
import { customerLineage } from '../customer/customer-merge.repository.js';
import { applyTransition, loadForTransition } from './appointment-transition.repository.js';
import { fail, type Row } from './appointment-write.repository.js';
import { lockFrame, releaseBookingHold } from './hold.repository.js';
import { assertStartAllowed } from './start-mode.js';

/** Caller resolves a proposal capability in the same withTenant transaction. */
export async function confirmProposal(tx: Tx, audit: AuditWriter, linkId: string) {
  const target = (
    await tx.execute<{ id: string }>(sql`
    SELECT appointment_id::text AS id FROM booking_links WHERE id=${linkId} AND purpose='proposal'`)
  ).rows[0];
  const row = target && (await loadForTransition(tx, target.id, sql`true`));
  if (!row || row.status !== 'proposed') throw fail(404, 'BOOKING_LINK_INVALID');
  // Recheck expiry/revocation after waiting for the appointment lock, including concurrent confirms.
  const proposal = (
    await tx.execute<{ startsAt: string; endsAt: string }>(sql`
    SELECT a.proposed_starts_at AS "startsAt",a.proposed_ends_at AS "endsAt"
    FROM appointments a JOIN booking_links l ON l.appointment_id=a.id
    WHERE a.id=${row.id} AND l.id=${linkId} AND l.revoked_at IS NULL
      AND l.expires_at>clock_timestamp() AND a.proposed_starts_at IS NOT NULL
      AND a.proposed_ends_at IS NOT NULL`)
  ).rows[0];
  if (!proposal) throw fail(404, 'BOOKING_LINK_INVALID');
  const confirmed = await confirmProposalOf(tx, audit, row, proposal, { kind: 'anonymous' });
  return { status: confirmed.status, startsAt: confirmed.startsAt };
}

type ProposalActor = { kind: 'anonymous' } | { kind: 'customer'; id: string };

/** Confirms the proposed frame of a locked `proposed` appointment. The caller has checked who may
 * confirm (a live proposal link, or the owning portal customer) and passes the proposal frame. */
async function confirmProposalOf(
  tx: Tx,
  audit: AuditWriter,
  row: Row,
  proposal: { startsAt: string; endsAt: string },
  actor: ProposalActor,
) {
  const held = (
    await tx.execute<{
      performerUserId: string | null;
      resourceId: string | null;
      blockedUntil: string;
    }>(sql`
    SELECT performer_user_id::text AS "performerUserId",resource_id::text AS "resourceId",blocked_until AS "blockedUntil"
    FROM appointment_holds WHERE appointment_id=${row.id} AND kind='proposal'
      AND released_at IS NULL AND expires_at>clock_timestamp() ORDER BY created_at DESC,id DESC LIMIT 1`)
  ).rows[0];
  const performer = held ? held.performerUserId : row.performerUserId;
  const resource = held ? held.resourceId : row.resourceId;
  const startsAt = new Date(proposal.startsAt).getTime();
  const endsAt = new Date(proposal.endsAt).getTime();
  const params = {
    branchId: row.branchId,
    serviceId: row.serviceId,
    date: utcMsToLocal(startsAt).date,
    excludeAppointmentId: row.id,
  };
  const candidates = await loadAvailabilityInput(tx, params);
  await assertStartAllowed(tx, candidates, startsAt);
  await lockFrame(tx, {
    ...params,
    resourceCandidateIds: candidates.resources.map((r) => r.id),
    performerUserIds: candidates.performers.map((p) => p.userId),
  });
  const input = await loadAvailabilityInput(tx, {
    ...params,
    ...(performer ? { preferredPerformerId: performer } : {}),
  });
  // Keep the proposed duration and any longer reserved cleanup when configuration has changed.
  const blockedUntil = Math.max(
    endsAt + input.service.cleanupMinutes * 60000,
    held ? new Date(held.blockedUntil).getTime() : endsAt,
  );
  const frame = evaluateSlot(
    {
      ...input,
      minLeadMinutes: 0,
      service: {
        ...input.service,
        durationMinutes: (endsAt - startsAt) / 60000,
        cleanupMinutes: (blockedUntil - endsAt) / 60000,
      },
    },
    startsAt,
  );
  if (
    !frame ||
    (performer && !frame.freePerformerIds.includes(performer)) ||
    (resource && !frame.freeResourceIds.includes(resource))
  )
    throw fail(409, 'SLOT_TAKEN');
  await tx.execute(sql`UPDATE appointments SET starts_at=proposed_starts_at,ends_at=proposed_ends_at,
    blocked_until=${new Date(blockedUntil)} WHERE id=${row.id}`);
  const updated = (await loadForTransition(tx, row.id, sql`true`))!;
  const saved = await applyTransition(tx, audit, {
    row: updated,
    to: 'confirmed',
    version: row.version,
    actor,
    allocation: {
      performerUserId: performer ?? frame.suggestedPerformerId,
      resourceId: resource ?? frame.suggestedResourceId,
      blockedUntil,
    },
  });
  // The proposed-state CHECK requires proposed_starts_at until the transition changes status.
  await tx.execute(
    sql`UPDATE appointments SET proposed_starts_at=NULL,proposed_ends_at=NULL,proposed_expires_at=NULL WHERE id=${row.id}`,
  );
  await releaseBookingHold(tx, row.id, 'proposal');
  // Every live proposal link of the appointment dies with the confirmation.
  await tx.execute(
    sql`UPDATE booking_links SET revoked_at=clock_timestamp()
      WHERE appointment_id=${row.id} AND purpose='proposal' AND revoked_at IS NULL`,
  );
  return {
    status: 'confirmed' as const,
    startsAt: new Date(saved.startsAt).toISOString(),
    version: saved.version,
  };
}

/** S12-01b: the owning portal customer (or a customer merged into them) accepts a proposal. */
export async function confirmProposalForCustomer(
  tx: Tx,
  audit: AuditWriter,
  input: { appointmentId: string; customerId: string; version: number },
) {
  if (!z.uuid().safeParse(input.appointmentId).success) throw fail(404, 'NOT_FOUND');
  const row = await loadForTransition(
    tx,
    input.appointmentId,
    sql`a.customer_id = ANY(${customerLineage(sql`${input.customerId}::uuid`)})`,
  );
  if (!row) throw fail(404, 'NOT_FOUND');
  if (row.status !== 'proposed' || row.version !== input.version)
    throw fail(409, 'VERSION_CONFLICT');
  const proposal = (
    await tx.execute<{ startsAt: string | null; endsAt: string | null; expired: boolean }>(sql`
    SELECT proposed_starts_at AS "startsAt",proposed_ends_at AS "endsAt",
      coalesce(proposed_expires_at<=clock_timestamp(),false) AS expired
    FROM appointments WHERE id=${row.id}`)
  ).rows[0];
  if (!proposal?.startsAt || !proposal.endsAt) throw fail(409, 'VERSION_CONFLICT');
  if (proposal.expired) throw fail(409, 'PROPOSAL_EXPIRED');
  return confirmProposalOf(
    tx,
    audit,
    row,
    { startsAt: proposal.startsAt, endsAt: proposal.endsAt },
    { kind: 'customer', id: input.customerId },
  );
}
