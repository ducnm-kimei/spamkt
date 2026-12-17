import { Inject, Injectable } from '@nestjs/common';
import { evaluateSlot } from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { v5 as uuidv5, v7 as uuidv7 } from 'uuid';
import { withTenant, type Tx } from '../../platform/db/index.js';
import { AppException } from '../../platform/errors/problem.filter.js';
import { loadAvailabilityInput } from './availability.repository.js';
import { lockFrame, releaseBookingHold } from './hold.repository.js';
import { enqueueHoldCleanup } from './hold-cleanup.job.js';
import { assertStartAllowed } from './start-mode.js';

import { AuditWriter } from '../audit/audit-writer.js';
import { promoteZaloSyncSource } from '../customer/customer-source.js';
import { enqueuePendingOverdue } from './appointment-jobs.repository.js';
import { enqueueAppointmentNotify } from './appointment-notify.js';
import { queueAppointmentNotice } from './appointment-notice.js';

const dateFor = (ms: number) =>
  new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Ho_Chi_Minh',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date(ms));
const fail = (status: number, code: string) => new AppException(status, code);
const sqlState = (error: unknown): string | undefined => {
  if (!error || typeof error !== 'object') return undefined;
  const value = error as { code?: unknown; cause?: { code?: unknown } };
  return typeof value.code === 'string'
    ? value.code
    : typeof value.cause?.code === 'string'
      ? value.cause.code
      : undefined;
};

/** S12-01b: portal customer hooks, run inside the same withTenant transaction as the hold.
 * `before` runs first (convert: returns the earlier appointment of a replayed idempotency key);
 * `afterLock` runs right after lockFrame (customer lock and pending cap). */
export interface PortalHoldHooks {
  before(tx: Tx): Promise<{ id: string; status: string } | undefined>;
  afterLock(tx: Tx): Promise<void>;
}

export interface CreateHoldParams {
  ownerId: string;
  branchId: string;
  serviceId: string;
  startsAt: number;
  performerUserId?: string;
  resourceCandidateIds?: string[];
  /** Portal hold: `ownerId` is then the customer id. */
  portal?: PortalHoldHooks;
}
export interface ConvertPortalParams {
  source: 'customer_app';
  ownerId: string;
  customerId: string;
  holdId: string;
  serviceId: string;
  customerNote?: string;
  idempotencyKey: string;
  portal: PortalHoldHooks;
}
export interface ConvertHoldParams {
  ownerId: string;
  customerId: string;
  serviceId: string;
  source: 'booking_link';
  bookingLinkId: string;
  consentTextVersion: string;
  consentedAt?: Date;
  customerNote?: string;
  contactName?: string;
  contactPhoneE164?: string;
  idempotencyKey?: string;
}

@Injectable()
export class HoldService {
  constructor(@Inject(AuditWriter) private readonly audit: AuditWriter = new AuditWriter()) {}
  async createHold(tenantId: string, params: CreateHoldParams) {
    const portal = params.portal;
    let result: {
      id: string;
      expiresAt: Date;
      branchId: string;
      serviceId: string;
      startsAt: number;
      endsAt: number;
      performerUserId: string;
      resourceId: string | null;
    };
    try {
      result = await withTenant(tenantId, async (tx) => {
        if (portal) await portal.before(tx);
        const dbNow = (
          await tx.execute<{ now: number }>(
            sql`SELECT (extract(epoch FROM clock_timestamp())*1000)::float8 AS now`,
          )
        ).rows[0]!.now;
        const candidates =
          params.resourceCandidateIds ??
          (
            await tx.execute<{ id: string }>(sql`
        SELECT id::text AS id FROM resources WHERE branch_id=${params.branchId} AND status='active' ORDER BY id`)
          ).rows.map((r) => r.id);
        const candidatesInput = await loadAvailabilityInput(tx, {
          branchId: params.branchId,
          serviceId: params.serviceId,
          date: dateFor(params.startsAt),
        });
        await assertStartAllowed(tx, candidatesInput, params.startsAt);
        const eligiblePerformers = candidatesInput.performers.map((performer) => performer.userId);
        const eligiblePerformer = params.performerUserId;
        if (
          eligiblePerformers.length === 0 ||
          (eligiblePerformer && !eligiblePerformers.includes(eligiblePerformer.toLowerCase()))
        )
          throw fail(409, 'SLOT_UNAVAILABLE');
        await lockFrame(tx, {
          ...params,
          date: dateFor(params.startsAt),
          resourceCandidateIds: candidates,
          ...(eligiblePerformer
            ? { performerUserId: eligiblePerformer }
            : { performerUserIds: eligiblePerformers }),
        });
        if (portal) await portal.afterLock(tx);
        else {
          const open =
            await tx.execute(sql`SELECT id FROM appointments WHERE booking_link_id=${params.ownerId}
          AND status IN ('pending','proposed','confirmed','checked_in','in_progress') LIMIT 1`);
          if (open.rows.length) throw fail(409, 'BOOKING_ALREADY_OPEN');
        }
        // Replacing a hold is atomic: release the owner's previous row before evaluating the new frame.
        // If evaluation or insertion fails, withTenant rolls the release back with the transaction.
        await releaseBookingHold(tx, params.ownerId, portal ? 'portal' : 'booking');
        const input = await loadAvailabilityInput(tx, {
          branchId: params.branchId,
          serviceId: params.serviceId,
          date: dateFor(params.startsAt),
          ...(eligiblePerformer ? { preferredPerformerId: eligiblePerformer } : {}),
        });
        const frame = evaluateSlot({ ...input, now: dbNow }, params.startsAt);
        if (!frame) throw fail(409, 'SLOT_UNAVAILABLE');
        const performer = params.performerUserId ?? frame.suggestedPerformerId;
        const resource = frame.suggestedResourceId;
        if (
          performer &&
          !eligiblePerformers.some((id) => id.toLowerCase() === performer.toLowerCase())
        )
          throw fail(409, 'SLOT_UNAVAILABLE');
        if (
          params.resourceCandidateIds &&
          resource &&
          !params.resourceCandidateIds
            .map((id) => id.toLowerCase())
            .includes(resource.toLowerCase())
        )
          throw fail(409, 'RESOURCE_UNAVAILABLE');
        const normalizedPerformer = performer.toLowerCase();
        if (!frame.freePerformerIds.map((id) => id.toLowerCase()).includes(normalizedPerformer))
          throw fail(409, 'SLOT_UNAVAILABLE');
        const inserted = portal
          ? await tx.execute<{
              id: string;
              expiresAt: Date;
            }>(sql`INSERT INTO appointment_holds
        (id, tenant_id, kind, customer_id, branch_id, performer_user_id, resource_id,
         starts_at, ends_at, blocked_until, expires_at)
        SELECT ${uuidv7()}, current_setting('app.tenant_id')::uuid, 'portal', ${params.ownerId},
          ${params.branchId}, ${normalizedPerformer}, ${resource}, to_timestamp(${frame.startsAt}/1000.0),
          to_timestamp(${frame.endsAt}/1000.0), to_timestamp(${frame.blockedUntil}/1000.0),
          now()+interval '15 minutes' RETURNING id::text, expires_at AS "expiresAt"`)
          : await tx.execute<{
              id: string;
              expiresAt: Date;
            }>(sql`INSERT INTO appointment_holds
        (id, tenant_id, kind, booking_link_id, branch_id, performer_user_id, resource_id,
         starts_at, ends_at, blocked_until, expires_at)
        SELECT ${uuidv7()}, current_setting('app.tenant_id')::uuid, 'booking', ${params.ownerId},
          ${params.branchId}, ${normalizedPerformer}, ${resource}, to_timestamp(${frame.startsAt}/1000.0),
          to_timestamp(${frame.endsAt}/1000.0), to_timestamp(${frame.blockedUntil}/1000.0),
          now()+interval '15 minutes' RETURNING id::text, expires_at AS "expiresAt"`);
        return {
          ...inserted.rows[0]!,
          branchId: params.branchId,
          serviceId: params.serviceId,
          startsAt: frame.startsAt,
          endsAt: frame.endsAt,
          performerUserId: normalizedPerformer,
          resourceId: resource,
        };
      });
    } catch (error) {
      if (sqlState(error) === '23505')
        throw fail(409, portal ? 'SLOT_TAKEN' : 'BOOKING_ALREADY_OPEN');
      if (sqlState(error) === '22P02') throw fail(422, 'BAD_REQUEST');
      throw error;
    }
    try {
      await enqueueHoldCleanup(tenantId);
    } catch {
      /* cleanup is best-effort after commit */
    }
    return result;
  }

  releaseHold(tenantId: string, ownerId: string) {
    return withTenant(tenantId, (tx) => releaseBookingHold(tx, ownerId));
  }

  async convertHoldToAppointment(
    tenantId: string,
    params: ConvertHoldParams | ConvertPortalParams,
  ) {
    const portal = params.source === 'customer_app' ? params : undefined;
    const booking = params.source === 'booking_link' ? params : undefined;
    return withTenant(tenantId, async (tx) => {
      if (portal) {
        const replay = await portal.portal.before(tx);
        if (replay) return replay;
      }
      // The earlier appointment of a replayed idempotency key. A portal replay re-runs its hook:
      // a concurrent twin may have committed while this one waited for the frame locks.
      const priorOf = async (): Promise<{ id: string; status: string } | undefined> => {
        if (portal) return portal.portal.before(tx);
        if (!booking?.idempotencyKey) return undefined;
        return (
          await tx.execute<{ id: string; status: string }>(sql`
            SELECT id::text, status FROM appointments WHERE booking_link_id=${booking.bookingLinkId}
              AND idempotency_key=${booking.idempotencyKey}`)
        ).rows[0];
      };
      const hold = (
        await tx.execute<
          Record<string, unknown>
        >(sql`SELECT id::text, branch_id::text AS "branchId",
        performer_user_id::text AS "performerUserId", resource_id::text AS "resourceId",
        starts_at AS "startsAt", ends_at AS "endsAt",
        blocked_until AS "blockedUntil", expires_at AS "expiresAt"
        FROM appointment_holds WHERE ${
          portal
            ? sql`kind='portal' AND id=${portal.holdId}::uuid AND customer_id=${portal.customerId}::uuid`
            : sql`kind='booking' AND booking_link_id=${params.ownerId}`
        } AND released_at IS NULL
        LIMIT 1`)
      ).rows[0];
      if (!hold) {
        const prior = await priorOf();
        if (prior) return prior;
        throw fail(410, 'HOLD_EXPIRED');
      }
      const startsAt = new Date(hold.startsAt as string).getTime();
      const resources = hold.resourceId ? [hold.resourceId as string] : [];
      await lockFrame(tx, {
        branchId: hold.branchId as string,
        serviceId: params.serviceId,
        date: dateFor(startsAt),
        resourceCandidateIds: resources,
        performerUserId: hold.performerUserId as string,
      });
      // Lock order matches createHold: frame locks, then the customer lock, then the hold row.
      if (portal) await portal.portal.afterLock(tx);
      const lockedHold = (
        await tx.execute<
          Record<string, unknown>
        >(sql`SELECT id::text, branch_id::text AS "branchId",
          performer_user_id::text AS "performerUserId", resource_id::text AS "resourceId",
          starts_at AS "startsAt", ends_at AS "endsAt",
          blocked_until AS "blockedUntil", expires_at AS "expiresAt"
          FROM appointment_holds WHERE id=${hold.id} AND ${
            portal
              ? sql`kind='portal' AND customer_id=${portal.customerId}::uuid`
              : sql`kind='booking'`
          } AND released_at IS NULL FOR UPDATE`)
      ).rows[0];
      if (!lockedHold) {
        const prior = await priorOf();
        if (prior) return prior;
        throw fail(410, 'HOLD_EXPIRED');
      }
      if (booking?.idempotencyKey) {
        const prior = await priorOf();
        if (prior) return prior;
      }
      if (booking) {
        const open =
          await tx.execute(sql`SELECT id FROM appointments WHERE booking_link_id=${booking.bookingLinkId}
        AND status IN ('pending','proposed','confirmed','checked_in','in_progress') LIMIT 1`);
        if (open.rows.length) throw fail(409, 'BOOKING_ALREADY_OPEN');
      }
      const holdData = lockedHold;
      const now = (
        await tx.execute<{ now: number }>(
          sql`SELECT (extract(epoch FROM clock_timestamp())*1000)::float8 AS now`,
        )
      ).rows[0]!.now;
      if (new Date(holdData.expiresAt as string).getTime() <= now) throw fail(410, 'HOLD_EXPIRED');
      const frameStart = new Date(holdData.startsAt as string).getTime();
      await releaseBookingHold(tx, params.ownerId, portal ? 'portal' : 'booking');
      const available = await loadAvailabilityInput(tx, {
        branchId: holdData.branchId as string,
        serviceId: params.serviceId,
        date: dateFor(frameStart),
        preferredPerformerId: holdData.performerUserId as string,
      });
      await assertStartAllowed(tx, available, frameStart);
      const frame = evaluateSlot({ ...available, now, minLeadMinutes: 0 }, frameStart);
      if (!frame) throw fail(409, 'SLOT_UNAVAILABLE');
      const heldDuration = new Date(holdData.endsAt as string).getTime() - frameStart;
      if (frame.endsAt - frame.startsAt !== heldDuration) throw fail(409, 'HOLD_SERVICE_MISMATCH');
      const heldBlockedDuration = new Date(holdData.blockedUntil as string).getTime() - frameStart;
      if (frame.blockedUntil - frame.startsAt !== heldBlockedDuration)
        throw fail(409, 'HOLD_SERVICE_MISMATCH');
      if (
        (available.service.resourceKind === null && holdData.resourceId !== null) ||
        (available.service.resourceKind !== null &&
          (!holdData.resourceId ||
            !frame.freeResourceIds.some(
              (resourceId) =>
                resourceId.toLowerCase() === (holdData.resourceId as string).toLowerCase(),
            )))
      )
        throw fail(409, 'HOLD_SERVICE_MISMATCH');
      const id = uuidv7();
      const dbNow = new Date(now);
      const row = portal
        ? await tx.execute<{ id: string; status: string }>(sql`INSERT INTO appointments
        (id,tenant_id,customer_id,branch_id,service_id,performer_user_id,resource_id,starts_at,ends_at,
         blocked_until,status,source,customer_note,idempotency_key)
        VALUES (${id},current_setting('app.tenant_id')::uuid,${portal.customerId},${holdData.branchId},${portal.serviceId},
          ${holdData.performerUserId},${holdData.resourceId},${holdData.startsAt},${holdData.endsAt},${holdData.blockedUntil},'pending',
          'customer_app',${portal.customerNote ?? null},${portal.idempotencyKey})
        RETURNING id::text,status`)
        : await tx.execute<{ id: string; status: string }>(sql`INSERT INTO appointments
        (id,tenant_id,customer_id,branch_id,service_id,performer_user_id,resource_id,starts_at,ends_at,
         blocked_until,status,source,booking_link_id,consent_text_version,consented_at,customer_note,
         contact_name,contact_phone_e164,idempotency_key)
        VALUES (${id},current_setting('app.tenant_id')::uuid,${booking!.customerId},${holdData.branchId},${booking!.serviceId},
          ${holdData.performerUserId},${holdData.resourceId},${holdData.startsAt},${holdData.endsAt},${holdData.blockedUntil},'pending',
          'booking_link',${booking!.bookingLinkId},${booking!.consentTextVersion},${booking!.consentedAt ?? dbNow},
          ${booking!.customerNote ?? null},${booking!.contactName ?? null},${booking!.contactPhoneE164 ?? null},${booking!.idempotencyKey})
        RETURNING id::text,status`);
      await tx.execute(sql`INSERT INTO appointment_status_history
        (id,tenant_id,appointment_id,from_status,to_status,actor_kind)
        VALUES (${uuidv7()},current_setting('app.tenant_id')::uuid,${id},NULL,'pending','customer')`);
      await tx.execute(sql`UPDATE appointment_holds SET released_at=clock_timestamp(),updated_at=clock_timestamp()
        WHERE id=${holdData.id} AND released_at IS NULL`);
      await tx.execute(sql`DELETE FROM appointment_holds WHERE id=${holdData.id}`);
      await tx.execute(sql`INSERT INTO outbox_events(id,tenant_id,event_type,payload_version,payload)
        VALUES (${uuidv5(`${id.toLowerCase()}/pending`, uuidv5.URL)},current_setting('app.tenant_id')::uuid,
          'appointment.pending',1,${JSON.stringify({ appointmentId: id })}::jsonb) ON CONFLICT DO NOTHING`);
      // S12-02 owns the portal customer's notices.
      if (!portal) await queueAppointmentNotice(tx, { appointmentId: id, kind: 'received' });
      await enqueuePendingOverdue(tx, id);
      await enqueueAppointmentNotify(tx, id, 'appointment_pending');
      await this.audit.record(
        tx,
        portal
          ? {
              action: 'appointment.requested',
              actor: { kind: 'customer', id: portal.customerId },
              objectId: id,
              after: { source: 'customer_app' },
            }
          : {
              action: 'appointment.created',
              actor: { kind: 'anonymous' },
              objectId: id,
              after: { source: 'booking_link' },
            },
      );
      // S15-22b: a friend-list customer with an appointment becomes a 'booking' customer.
      await promoteZaloSyncSource(tx, params.customerId, 'booking');
      return row.rows[0]!;
    });
  }

  async holdProposal(tenantId: string, params: CreateHoldParams & { appointmentId: string }) {
    const result = await withTenant(tenantId, async (tx) => {
      const candidates =
        params.resourceCandidateIds ??
        (
          await tx.execute<{ id: string }>(sql`
        SELECT id::text AS id FROM resources WHERE branch_id=${params.branchId} AND status='active' ORDER BY id`)
        ).rows.map((r) => r.id);
      const dbNow = (
        await tx.execute<{ now: number }>(
          sql`SELECT (extract(epoch FROM clock_timestamp())*1000)::float8 AS now`,
        )
      ).rows[0]!.now;
      const eligible = await loadAvailabilityInput(tx, {
        branchId: params.branchId,
        serviceId: params.serviceId,
        date: dateFor(params.startsAt),
        ...(params.performerUserId ? { preferredPerformerId: params.performerUserId } : {}),
      });
      await assertStartAllowed(tx, eligible, params.startsAt);
      const performerUserId = params.performerUserId;
      const eligiblePerformers = eligible.performers.map((performer) => performer.userId);
      if (
        eligiblePerformers.length === 0 ||
        (performerUserId && !eligiblePerformers.includes(performerUserId.toLowerCase()))
      )
        throw fail(409, 'SLOT_UNAVAILABLE');
      await lockFrame(tx, {
        ...params,
        date: dateFor(params.startsAt),
        resourceCandidateIds: candidates,
        ...(performerUserId ? { performerUserId } : { performerUserIds: eligiblePerformers }),
        excludeAppointmentId: params.appointmentId,
      });
      await releaseBookingHold(tx, params.appointmentId, 'proposal');
      const available = await loadAvailabilityInput(tx, {
        branchId: params.branchId,
        serviceId: params.serviceId,
        date: dateFor(params.startsAt),
        ...(performerUserId ? { preferredPerformerId: performerUserId } : {}),
        excludeAppointmentId: params.appointmentId,
      });
      const frame = evaluateSlot({ ...available, now: dbNow }, params.startsAt);
      if (!frame) throw fail(409, 'SLOT_UNAVAILABLE');
      if (
        params.resourceCandidateIds &&
        frame.suggestedResourceId &&
        !params.resourceCandidateIds
          .map((id) => id.toLowerCase())
          .includes(frame.suggestedResourceId.toLowerCase())
      )
        throw fail(409, 'RESOURCE_UNAVAILABLE');
      const expiry = Math.min(dbNow + 24 * 60 * 60_000, params.startsAt);
      if (expiry <= dbNow) throw fail(409, 'SLOT_UNAVAILABLE');
      const row = await tx.execute<{
        id: string;
        expiresAt: Date;
      }>(sql`INSERT INTO appointment_holds
        (id,tenant_id,kind,appointment_id,branch_id,performer_user_id,resource_id,starts_at,ends_at,blocked_until,expires_at)
        VALUES (${uuidv7()},current_setting('app.tenant_id')::uuid,'proposal',${params.appointmentId},${params.branchId},
          ${frame.suggestedPerformerId},${frame.suggestedResourceId},to_timestamp(${frame.startsAt}/1000.0),
          to_timestamp(${frame.endsAt}/1000.0),to_timestamp(${frame.blockedUntil}/1000.0),
          least(now()+interval '24 hours',to_timestamp(${params.startsAt}/1000.0)))
        RETURNING id::text,expires_at AS "expiresAt"`);
      return { ...row.rows[0]!, ...frame };
    }).catch((error: unknown) => {
      if (sqlState(error) === '23505') throw fail(409, 'BOOKING_ALREADY_OPEN');
      if (sqlState(error) === '22P02') throw fail(422, 'BAD_REQUEST');
      throw error;
    });
    try {
      await enqueueHoldCleanup(tenantId);
    } catch {
      /* best-effort post-commit */
    }
    return result;
  }

  releaseProposal(tenantId: string, appointmentId: string) {
    return withTenant(tenantId, (tx) =>
      tx.execute(sql`UPDATE appointment_holds
      SET released_at=clock_timestamp(),updated_at=clock_timestamp()
      WHERE kind='proposal' AND appointment_id=${appointmentId} AND released_at IS NULL`),
    );
  }
}
