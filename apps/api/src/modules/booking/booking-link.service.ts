import { Inject, Injectable } from '@nestjs/common';
import {
  BOOKING_LINK_ERROR_CODES,
  bookingLinkMessageText,
  bookingLinkResponseSchema,
  createBookingLinkBodySchema,
  effectiveBookingSettings,
  publicBookingUrl,
  scopeOf,
} from '@spamkt/shared';
import { and, eq, sql } from 'drizzle-orm';
import { conversations, customers } from '../../db/schema/index.js';
import { sqlStateOf, withTenant } from '../../platform/db/index.js';
import { AppException } from '../../platform/errors/problem.filter.js';
import type { AuditContext } from '../audit/audit-entry.js';
import { AuditWriter } from '../audit/audit-writer.js';
import {
  conversationAccessOf,
  conversationScopeWhere,
  queueReachOf,
  sendScopeWhere,
} from '../chat/conversation-scope.js';
import { queueOutboundMessage } from '../chat/send/outbound.repository.js';
import { customerAccessOf, customerScopeWhere, notMerged } from '../customer/customer-scope.js';
import { scopedNotFound, verifiedScope } from '../rbac/scope-sql.js';
import { branchCovered, effectiveOf, isUuid, requireAny } from './booking-access.js';
import * as repo from './booking-link.repository.js';

@Injectable()
export class BookingLinkService {
  constructor(@Inject(AuditWriter) private readonly audit: AuditWriter) {}
  async create(
    actor: { tenantId: string; userId: string },
    id: string,
    raw: unknown,
    origin: string,
    context?: AuditContext,
  ) {
    if (!isUuid(id)) throw scopedNotFound();
    const conversationId = id.toLowerCase();
    const attempt = () =>
      withTenant(actor.tenantId, async (tx) => {
        const { tenantId, userId } = actor;
        const p = await effectiveOf(tx, userId);
        requireAny(p, ['appointment.create']);
        requireAny(p, ['chat.send']);
        requireAny(p, ['customer.view']);
        const body = createBookingLinkBodySchema.safeParse(raw);
        if (!body.success) throw new AppException(400, 'BAD_REQUEST');
        const externalMessageId = body.data.externalMessageId.toLowerCase();
        const access = {
          userId,
          send: verifiedScope(scopeOf(p, 'chat.send')!),
          queueReach: queueReachOf(p),
        };
        const [target] = await tx
          .select({
            id: conversations.id,
            customerId: conversations.customerId,
            branchId: conversations.branchId,
            threadType: conversations.threadType,
            accountId: conversations.channelAccountId,
          })
          .from(conversations)
          .where(
            and(
              eq(conversations.id, conversationId),
              conversationScopeWhere(conversationAccessOf(p, userId)),
              sendScopeWhere(access),
            ),
          )
          .limit(1);
        if (!target) throw scopedNotFound();
        if (target.threadType !== 'user' || target.customerId === null)
          throw new AppException(422, BOOKING_LINK_ERROR_CODES.BOOKING_LINK_NOT_ALLOWED);
        const createScope = scopeOf(p, 'appointment.create')!;
        const covered = await branchCovered(
          tx,
          userId,
          { isOwner: false, permissions: { 'appointment.create': createScope } },
          target.branchId,
          true,
        );
        if (!covered) throw scopedNotFound();
        const customerAccess = customerAccessOf(p, userId);
        const customer = await tx
          .select({ id: customers.id })
          .from(customers)
          .where(
            and(
              eq(customers.id, target.customerId),
              notMerged,
              customerScopeWhere(customerAccess),
              customerScopeWhere({ ...customerAccess, view: createScope }),
            ),
          )
          .limit(1);
        if (!customer.length) throw scopedNotFound();
        const prior = await repo.replay(
          tx,
          tenantId,
          userId,
          conversationId,
          externalMessageId,
          target.accountId,
        );
        if (prior) return bookingLinkResponseSchema.parse(prior);
        const settings = (
          await tx.execute<{ settings: unknown }>(
            sql`SELECT settings FROM tenants WHERE id=${tenantId}`,
          )
        ).rows[0]?.settings;
        if (!effectiveBookingSettings(settings).publicEnabled)
          throw new AppException(409, 'BOOKING_DISABLED');
        const made = await repo.createLink(tx, tenantId, userId, {
          ...target,
          customerId: target.customerId,
        });
        const branch = (
          await tx.execute<{ name: string }>(
            sql`SELECT name FROM branches WHERE id=${target.branchId}`,
          )
        ).rows[0]!;
        const text = bookingLinkMessageText(branch.name, publicBookingUrl(origin, made.token));
        const sent = await queueOutboundMessage(
          tx,
          access,
          { tenantId, userId, conversationId, externalMessageId, text },
          this.audit,
        );
        await this.audit.record(tx, {
          action: 'booking_link.created',
          actor: { kind: 'user', id: userId },
          objectId: made.link.id,
          after: { conversationId, branchId: target.branchId, revokedLinkIds: made.revokedLinkIds },
          ...(context ? { context } : {}),
        });
        return bookingLinkResponseSchema.parse({
          link: made.link,
          message: sent.row.message,
          replayed: false,
        });
      });
    // A manual send can race the account's external-message key; retry once after rollback.
    const mapConflict = (error: unknown): never => {
      if (error instanceof AppException && error.code === 'IDEMPOTENCY_KEY_REUSED')
        throw scopedNotFound();
      throw error;
    };
    return attempt().catch((error: unknown) => {
      if (error instanceof AppException && error.code === 'IDEMPOTENCY_KEY_REUSED')
        return mapConflict(error);
      if (sqlStateOf(error) !== '23505') throw error;
      return attempt().catch(mapConflict);
    });
  }
}
