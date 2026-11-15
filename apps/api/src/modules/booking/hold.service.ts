import { Injectable } from '@nestjs/common';
import { evaluateSlot } from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { withTenant } from '../../platform/db/index.js';
import { AppException } from '../../platform/errors/problem.filter.js';
import { loadAvailabilityInput } from './availability.repository.js';
import { lockFrame, releaseBookingHold } from './hold.repository.js';
import { enqueueHoldCleanup } from './hold-cleanup.job.js';

const dateFor = (ms: number) =>
  new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Ho_Chi_Minh',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date(ms));
const fail = (status: number, code: string) => new AppException(status, code);

export interface CreateHoldParams {
  ownerId: string;
  branchId: string;
  serviceId: string;
  startsAt: number;
  performerUserId?: string;
  resourceCandidateIds?: string[];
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
  async createHold(tenantId: string, params: CreateHoldParams) {
    const result = await withTenant(tenantId, async (tx) => {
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
      const lockPerformer =
        params.performerUserId ??
        (
          await tx.execute<{ id: string }>(sql`
          SELECT user_id::text AS id FROM branch_performers WHERE branch_id=${params.branchId} AND status='active'
          ORDER BY user_id LIMIT 1`)
        ).rows[0]?.id ??
        '';
      await lockFrame(tx, {
        ...params,
        date: dateFor(params.startsAt),
        resourceCandidateIds: candidates,
        performerUserId: lockPerformer,
      });
      // Replacing a hold is atomic: release the owner's previous row before evaluating the new frame.
      // If evaluation or insertion fails, withTenant rolls the release back with the transaction.
      await releaseBookingHold(tx, params.ownerId);
      const input = await loadAvailabilityInput(tx, {
        branchId: params.branchId,
        serviceId: params.serviceId,
        date: dateFor(params.startsAt),
        preferredPerformerId: lockPerformer,
      });
      const frame = evaluateSlot({ ...input, now: dbNow }, params.startsAt);
      if (!frame) throw fail(409, 'SLOT_UNAVAILABLE');
      const performer = params.performerUserId ?? frame.suggestedPerformerId;
      const resource = frame.suggestedResourceId;
      if (!frame.freePerformerIds.includes(performer)) throw fail(409, 'SLOT_UNAVAILABLE');
      const inserted = await tx.execute<{
        id: string;
        expiresAt: Date;
      }>(sql`INSERT INTO appointment_holds
        (id, tenant_id, kind, booking_link_id, branch_id, performer_user_id, resource_id,
         starts_at, ends_at, blocked_until, expires_at)
        SELECT ${uuidv7()}, current_setting('app.tenant_id')::uuid, 'booking', ${params.ownerId},
          ${params.branchId}, ${performer}, ${resource}, to_timestamp(${frame.startsAt}/1000.0),
          to_timestamp(${frame.endsAt}/1000.0), to_timestamp(${frame.blockedUntil}/1000.0),
          now()+interval '15 minutes' RETURNING id::text, expires_at AS "expiresAt"`);
      return {
        ...inserted.rows[0]!,
        branchId: params.branchId,
        serviceId: params.serviceId,
        startsAt: frame.startsAt,
        performerUserId: performer,
        resourceId: resource,
      };
    });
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

  async convertHoldToAppointment(tenantId: string, params: ConvertHoldParams) {
    return withTenant(tenantId, async (tx) => {
      const prior = params.idempotencyKey
        ? (
            await tx.execute<{ id: string; status: string }>(sql`
        SELECT id::text, status FROM appointments WHERE booking_link_id=${params.bookingLinkId}
          AND idempotency_key=${params.idempotencyKey}`)
          ).rows[0]
        : undefined;
      if (prior) return prior;
      const hold = (
        await tx.execute<
          Record<string, unknown>
        >(sql`SELECT id::text, branch_id::text AS "branchId",
        performer_user_id::text AS "performerUserId", resource_id::text AS "resourceId",
        starts_at AS "startsAt", ends_at AS "endsAt", blocked_until AS "blockedUntil", expires_at AS "expiresAt"
        FROM appointment_holds WHERE kind='booking' AND booking_link_id=${params.ownerId} AND released_at IS NULL
        FOR UPDATE`)
      ).rows[0];
      const now = (
        await tx.execute<{ now: number }>(
          sql`SELECT (extract(epoch FROM clock_timestamp())*1000)::float8 AS now`,
        )
      ).rows[0]!.now;
      if (!hold || new Date(hold.expiresAt as string).getTime() <= now)
        throw fail(410, 'HOLD_EXPIRED');
      const startsAt = new Date(hold.startsAt as string).getTime();
      await lockFrame(tx, {
        branchId: hold.branchId as string,
        serviceId: params.serviceId,
        date: dateFor(startsAt),
        resourceCandidateIds: hold.resourceId ? [hold.resourceId as string] : [],
        performerUserId: hold.performerUserId as string,
      });
      await releaseBookingHold(tx, params.ownerId);
      const available = await loadAvailabilityInput(tx, {
        branchId: hold.branchId as string,
        serviceId: params.serviceId,
        date: dateFor(startsAt),
        preferredPerformerId: hold.performerUserId as string,
      });
      const frame = evaluateSlot({ ...available, now }, startsAt);
      if (!frame) throw fail(409, 'SLOT_UNAVAILABLE');
      const id = uuidv7();
      const dbNow = new Date(now);
      const row = await tx.execute<{ id: string; status: string }>(sql`INSERT INTO appointments
        (id,tenant_id,customer_id,branch_id,service_id,performer_user_id,resource_id,starts_at,ends_at,
         blocked_until,status,source,booking_link_id,consent_text_version,consented_at,customer_note,
         contact_name,contact_phone_e164,idempotency_key)
        VALUES (${id},current_setting('app.tenant_id')::uuid,${params.customerId},${hold.branchId},${params.serviceId},
          ${hold.performerUserId},${hold.resourceId},${hold.startsAt},${hold.endsAt},${hold.blockedUntil},'pending',
          'booking_link',${params.bookingLinkId},${params.consentTextVersion},${params.consentedAt ?? dbNow},
          ${params.customerNote ?? null},${params.contactName ?? null},${params.contactPhoneE164 ?? null},${params.idempotencyKey})
        RETURNING id::text,status`);
      await tx.execute(sql`INSERT INTO appointment_status_history
        (id,tenant_id,appointment_id,from_status,to_status,actor_kind)
        VALUES (${uuidv7()},current_setting('app.tenant_id')::uuid,${id},NULL,'pending','customer')`);
      await tx.execute(sql`DELETE FROM appointment_holds WHERE id=${hold.id}`);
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
      const performerUserId =
        params.performerUserId ??
        (
          await tx.execute<{ id: string }>(sql`
        SELECT user_id::text AS id FROM branch_performers WHERE branch_id=${params.branchId} AND status='active'
        ORDER BY user_id LIMIT 1`)
        ).rows[0]?.id ??
        '';
      const input = await lockFrame(tx, {
        ...params,
        date: dateFor(params.startsAt),
        resourceCandidateIds: candidates,
        performerUserId,
      });
      const frame = evaluateSlot({ ...input, now: dbNow }, params.startsAt);
      if (!frame) throw fail(409, 'SLOT_UNAVAILABLE');
      const expiry = Math.min(dbNow + 24 * 60 * 60_000, params.startsAt);
      if (expiry <= dbNow) throw fail(409, 'SLOT_UNAVAILABLE');
      await releaseBookingHold(tx, params.appointmentId, 'proposal');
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
