import { AuditWriter } from '../../audit/audit-writer.js';
import { confirmProposal } from '../appointment-proposal-confirm.repository.js';
import { enqueueAppointmentNotify } from '../appointment-notify.js';
import { Inject, Injectable } from '@nestjs/common';
import {
  maskPhonesInText,
  normalizePhone,
  publicHoldBodySchema,
  publicHoldResponseSchema,
  publicBookingRequestBodySchema,
  publicBookingRequestResponseSchema,
} from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import { withTenant } from '../../../platform/db/index.js';
import { AppException } from '../../../platform/errors/problem.filter.js';
import { HoldService } from '../hold.service.js';
import { listBookableBranchServices } from '../services.repository.js';
import { PublicBookingService } from './public-booking.service.js';

const fail = (status: number, code: string): never => {
  throw new AppException(status, code);
};
const iso = (v: unknown) => new Date(v as string).toISOString();
const parse = <T>(schema: z.ZodType<T>, value: unknown): T => {
  const result = schema.safeParse(value);
  return result.success ? result.data : fail(400, 'BAD_REQUEST');
};
@Injectable()
export class PublicBookingWriteService {
  constructor(
    @Inject(PublicBookingService) private readonly reader: PublicBookingService,
    @Inject(HoldService) private readonly holds: HoldService,
    @Inject(AuditWriter) private readonly audit: AuditWriter,
  ) {}

  async confirmProposal(tenantId: string, token: string) {
    let target: { appointmentId: string; proposedStartsAt: string } | undefined;
    try {
      return await this.reader.resolve(tenantId, token, async (tx, { link }) => {
        if (link.kind !== 'proposal') fail(404, 'BOOKING_LINK_INVALID');
        target = (
          await tx.execute<{ appointmentId: string; proposedStartsAt: string }>(sql`
          SELECT l.appointment_id::text AS "appointmentId", a.proposed_starts_at AS "proposedStartsAt"
          FROM booking_links l JOIN appointments a ON a.id=l.appointment_id
          WHERE l.id=${link.id} AND a.proposed_starts_at IS NOT NULL`)
        ).rows[0];
        return confirmProposal(tx, this.audit, link.id);
      });
    } catch (error) {
      if (
        error instanceof AppException &&
        error.getStatus() === 409 &&
        error.code === 'SLOT_TAKEN' &&
        target
      ) {
        // resolve has rolled back. Best effort in a fresh transaction; preserve the original 409.
        try {
          const { appointmentId, proposedStartsAt } = target;
          await withTenant(tenantId, (tx) =>
            enqueueAppointmentNotify(
              tx,
              appointmentId,
              'appointment_proposal_failed',
              iso(proposedStartsAt),
            ),
          );
        } catch {
          // Notification failure must not replace the customer's slot conflict or log private data.
        }
      }
      throw error;
    }
  }

  async hold(tenantId: string, token: string, body: unknown) {
    const { link, data, duration } = await this.reader.resolve(
      tenantId,
      token,
      async (tx, resolved) => {
        if (resolved.link.kind !== 'booking') fail(404, 'BOOKING_LINK_INVALID');
        const data = parse(publicHoldBodySchema, body);
        const services = await listBookableBranchServices(tx, resolved.link.branchId);
        const service = services.find((s) => s.enabled && s.id === data.serviceId.toLowerCase());
        if (!service) return fail(400, 'BAD_REQUEST');
        const open =
          await tx.execute(sql`SELECT id FROM appointments WHERE booking_link_id=${resolved.link.id}
        AND status IN ('pending','proposed','confirmed','checked_in','in_progress') LIMIT 1`);
        if (open.rows.length) fail(409, 'BOOKING_ALREADY_OPEN');
        return {
          link: resolved.link,
          data,
          duration: service.overrideDuration ?? service.durationMinutes,
        };
      },
    );
    const held = await this.mapErrors(() =>
      this.holds.createHold(tenantId, {
        ownerId: link.id,
        branchId: link.branchId,
        serviceId: data.serviceId,
        startsAt: Date.parse(data.startsAt),
        ...(data.performerUserId ? { performerUserId: data.performerUserId } : {}),
      }),
    );
    return publicHoldResponseSchema.parse({
      startsAt: iso(held.startsAt),
      endsAt: iso(held.startsAt + duration * 60000),
      expiresAt: iso(held.expiresAt),
    });
  }

  async request(tenantId: string, token: string, body: unknown, key: unknown) {
    const resolved = await this.reader.resolve(tenantId, token);
    const { link, settings } = resolved;
    if (link.kind !== 'booking') fail(404, 'BOOKING_LINK_INVALID');
    if (typeof key !== 'string' || key.length < 8 || key.length > 64)
      return fail(400, 'BAD_REQUEST');
    const data = parse(publicBookingRequestBodySchema, body);
    const prior = await this.result(tenantId, link.id, key);
    if (prior) return prior;
    const offered = await withTenant(tenantId, async (tx) =>
      (await listBookableBranchServices(tx, link.branchId)).some(
        (s) => s.id === data.serviceId.toLowerCase(),
      ),
    );
    if (!offered) fail(400, 'BAD_REQUEST');
    await this.checkOpen(tenantId, link.id);
    if (data.consentTextVersion !== settings.consentTextVersion) fail(409, 'CONSENT_TEXT_CHANGED');
    const phone = data.contactPhone === undefined ? undefined : normalizePhone(data.contactPhone);
    if (data.contactPhone !== undefined && !phone) fail(422, 'INVALID_PHONE');
    await this.mapErrors(() =>
      this.holds.convertHoldToAppointment(tenantId, {
        ownerId: link.id,
        bookingLinkId: link.id,
        customerId: link.customerId,
        serviceId: data.serviceId,
        source: 'booking_link',
        consentTextVersion: data.consentTextVersion,
        idempotencyKey: key,
        ...(data.contactName === undefined ? {} : { contactName: data.contactName }),
        ...(phone === undefined ? {} : { contactPhoneE164: phone }),
        ...(data.note === undefined ? {} : { customerNote: data.note }),
      }),
    );
    return this.result(tenantId, link.id, key);
  }

  private result(tenantId: string, linkId: string, key: string) {
    return withTenant(tenantId, async (tx) => {
      const row = (
        await tx.execute<{ startsAt: string; serviceName: string }>(sql`
        SELECT a.starts_at AS "startsAt",s.name AS "serviceName" FROM appointments a
        JOIN services s ON s.id=a.service_id WHERE a.booking_link_id=${linkId} AND a.idempotency_key=${key}`)
      ).rows[0];
      return row
        ? publicBookingRequestResponseSchema.parse({
            status: 'pending',
            startsAt: iso(row.startsAt),
            serviceName: maskPhonesInText(row.serviceName),
          })
        : undefined;
    });
  }
  private checkOpen(tenantId: string, linkId: string) {
    return withTenant(tenantId, async (tx) => {
      const rows = (
        await tx.execute(sql`SELECT id FROM appointments WHERE booking_link_id=${linkId}
        AND status IN ('pending','proposed','confirmed','checked_in','in_progress') LIMIT 1`)
      ).rows;
      if (rows.length) fail(409, 'BOOKING_ALREADY_OPEN');
    });
  }
  private async mapErrors<T>(work: () => Promise<T>) {
    try {
      return await work();
    } catch (error) {
      if (error instanceof AppException) {
        if (['SLOT_UNAVAILABLE', 'RESOURCE_UNAVAILABLE'].includes(error.code))
          fail(409, 'SLOT_TAKEN');
        if (error.code === 'HOLD_EXPIRED') fail(409, 'HOLD_EXPIRED');
      }
      throw error;
    }
  }
}
