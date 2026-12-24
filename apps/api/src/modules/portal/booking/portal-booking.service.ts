// S12-01c: customer portal booking API (CLAUDE.md invariants 1, 2, 7, 8). The owner is always the
// customer re-read from the session inside the write transaction (gate), never a body or id from
// the request. Holds, requests and acceptance reuse the S12-01b cores (HoldService hooks,
// confirmProposalForCustomer); this service only gates, maps errors and shapes customer DTOs.
import { Inject, Injectable } from '@nestjs/common';
import {
  PORTAL_AUTH_ERROR_CODES,
  portalAcceptProposalBodySchema,
  portalAcceptProposalResponseSchema,
  portalAppointmentListQuerySchema,
  portalBookingRequestBodySchema,
  portalHoldBodySchema,
  portalHoldResponseSchema,
} from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import type { z } from 'zod';
import { type Tx, withTenant } from '../../../platform/db/index.js';
import { AppException } from '../../../platform/errors/problem.filter.js';
import { AuditWriter } from '../../audit/audit-writer.js';
import { enqueueAppointmentNotify } from '../../booking/appointment-notify.js';
import { confirmProposalForCustomer } from '../../booking/appointment-proposal-confirm.repository.js';
import { HoldService, type PortalHoldHooks } from '../../booking/hold.service.js';
import { lockPortalCustomerAndCheckCap } from '../../booking/portal-booking-cap.js';
import { resolveSessionById } from '../auth/customer-session.repository.js';
import type { CustomerPrincipal } from '../auth/customer-session.guard.js';
import { requirePortalAvailable } from '../portal-gate.js';
import {
  findByKey,
  getAppointment,
  listAppointments,
  liveHold,
  proposedStartsAt,
  requirePublished,
} from './portal-booking.repository.js';

const iso = (value: number | string | Date) => new Date(value).toISOString();
const parse = <T>(schema: z.ZodType<T>, value: unknown, status: 400 | 422): T => {
  const result = schema.safeParse(value);
  if (!result.success) throw new AppException(status, 'BAD_REQUEST');
  return result.data;
};

@Injectable()
export class PortalBookingService {
  constructor(
    @Inject(HoldService) private readonly holds: HoldService,
    @Inject(AuditWriter) private readonly audit: AuditWriter,
  ) {}

  /** Portal available and the guard's session still live for the same customer, in this tx. */
  private async gate(tx: Tx, p: CustomerPrincipal): Promise<void> {
    await requirePortalAvailable(tx);
    const session = await resolveSessionById(tx, p.sessionId);
    if (!session || session.customerId !== p.customerId)
      throw new AppException(401, PORTAL_AUTH_ERROR_CODES.PORTAL_SESSION_INVALID);
  }

  private async mapErrors<T>(work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (error) {
      if (error instanceof AppException) {
        if (
          ['SLOT_UNAVAILABLE', 'RESOURCE_UNAVAILABLE', 'HOLD_SERVICE_MISMATCH'].includes(error.code)
        )
          throw new AppException(409, 'SLOT_TAKEN');
        if (error.code === 'HOLD_EXPIRED') throw new AppException(409, 'HOLD_EXPIRED');
      }
      throw error;
    }
  }

  async hold(p: CustomerPrincipal, raw: unknown) {
    const body = parse(portalHoldBodySchema, raw, 400);
    const branchId = body.branchId.toLowerCase();
    const serviceId = body.serviceId.toLowerCase();
    const held = await this.mapErrors(() =>
      this.holds.createHold(p.tenantId, {
        ownerId: p.customerId,
        branchId,
        serviceId,
        startsAt: Date.parse(body.startsAt),
        portal: {
          before: async (tx) => {
            await this.gate(tx, p);
            await requirePublished(tx, branchId, serviceId);
            return undefined;
          },
          afterLock: (tx) => lockPortalCustomerAndCheckCap(tx, p.tenantId, p.customerId),
        },
      }),
    );
    return portalHoldResponseSchema.parse({
      holdId: held.id,
      startsAt: iso(held.startsAt),
      endsAt: iso(held.endsAt),
      expiresAt: iso(held.expiresAt),
    });
  }

  async request(p: CustomerPrincipal, raw: unknown, key: unknown) {
    if (typeof key !== 'string' || key.length < 8 || key.length > 64)
      throw new AppException(400, 'BAD_REQUEST');
    const body = parse(portalBookingRequestBodySchema, raw, 400);
    const holdId = body.holdId.toLowerCase();
    const serviceId = body.serviceId.toLowerCase();
    const portal: PortalHoldHooks = {
      before: async (tx) => {
        await this.gate(tx, p);
        // Twins of one key queue here, so the later one finds the earlier appointment.
        await tx.execute(
          sql`SELECT pg_advisory_xact_lock(hashtextextended(${`portal_booking_req:${p.tenantId}:${p.customerId}:${key}`},0))`,
        );
        const prior = await findByKey(tx, p.customerId, key);
        if (prior) return prior;
        const hold = await liveHold(tx, p.customerId, holdId);
        if (hold) await requirePublished(tx, hold.branchId, serviceId);
        return undefined;
      },
      afterLock: (tx) => lockPortalCustomerAndCheckCap(tx, p.tenantId, p.customerId),
    };
    const done = await this.mapErrors(() =>
      this.holds.convertHoldToAppointment(p.tenantId, {
        source: 'customer_app',
        ownerId: p.customerId,
        customerId: p.customerId,
        holdId,
        serviceId,
        idempotencyKey: key,
        ...(body.note === undefined ? {} : { customerNote: body.note }),
        portal,
      }),
    );
    return this.get(p, done.id);
  }

  list(p: CustomerPrincipal, rawQuery: unknown) {
    const query = parse(portalAppointmentListQuerySchema, rawQuery, 422);
    return withTenant(p.tenantId, async (tx) => {
      await this.gate(tx, p);
      return listAppointments(tx, p.customerId, query);
    });
  }

  get(p: CustomerPrincipal, id: string) {
    return withTenant(p.tenantId, async (tx) => {
      await this.gate(tx, p);
      const appointment = await getAppointment(tx, p.customerId, id);
      if (!appointment) throw new AppException(404, 'NOT_FOUND');
      return appointment;
    });
  }

  async accept(p: CustomerPrincipal, id: string, raw: unknown) {
    const body = parse(portalAcceptProposalBodySchema, raw, 400);
    try {
      const confirmed = await withTenant(p.tenantId, async (tx) => {
        await this.gate(tx, p);
        return confirmProposalForCustomer(tx, this.audit, {
          appointmentId: id,
          customerId: p.customerId,
          version: body.version,
        });
      });
      return portalAcceptProposalResponseSchema.parse({
        status: confirmed.status,
        startsAt: confirmed.startsAt,
        version: confirmed.version,
      });
    } catch (error) {
      if (error instanceof AppException && error.getStatus() === 409 && error.code === 'SLOT_TAKEN')
        await this.notifyProposalFailed(p, id);
      throw error;
    }
  }

  /** The accept rolled back: tell staff in a fresh transaction, best effort; the 409 stays. */
  private async notifyProposalFailed(p: CustomerPrincipal, id: string): Promise<void> {
    try {
      await withTenant(p.tenantId, async (tx) => {
        const at = await proposedStartsAt(tx, p.customerId, id);
        if (at)
          await enqueueAppointmentNotify(tx, id.toLowerCase(), 'appointment_proposal_failed', at);
      });
    } catch {
      // A notice failure must not replace the customer's slot conflict.
    }
  }
}
