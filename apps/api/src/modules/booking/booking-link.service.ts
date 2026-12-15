import { Inject, Injectable } from '@nestjs/common';
import {
  BOOKING_LINK_ERROR_CODES,
  bookingLinkBranchesResponseSchema,
  bookingLinkMessageText,
  bookingLinkResponseSchema,
  createBookingLinkBodySchema,
  effectiveBookingSettings,
  publicBookingUrl,
  scopeOf,
  type Scope,
} from '@spamkt/shared';
import { and, eq, sql } from 'drizzle-orm';
import { conversations, customers } from '../../db/schema/index.js';
import { sqlStateOf, type Tx, withTenant } from '../../platform/db/index.js';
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
import {
  appointmentCreateCustomerScope,
  customerAccessOf,
  customerScopeWhere,
  notMerged,
} from '../customer/customer-scope.js';
import { scopedNotFound, verifiedScope } from '../rbac/scope-sql.js';
import { effectiveOf, isUuid, requireAny } from './booking-access.js';
import * as repo from './booking-link.repository.js';

type Actor = { tenantId: string; userId: string };
const ASSIGNED_ONLY = verifiedScope({ all: false, branchIds: [], assigned: true, own: false });

/** ADR 0003 M7: the choosable branches at which `appointment.create` reaches the customer: `all`
 * or `branch` covering the link's branch reaches every customer of customer.view (checked by
 * target), `assigned` only a customer assigned to the caller. */
async function bookableBranches(
  tx: Tx,
  userId: string,
  createScope: Scope,
  target: { accountId: string; customerAssigned: boolean },
) {
  const choices = await repo.choosableBranches(tx, userId, createScope, target.accountId);
  return choices.filter((choice) => {
    const reach = appointmentCreateCustomerScope(createScope, choice.id);
    return reach !== undefined && (reach.all || (reach.assigned && target.customerAssigned));
  });
}

@Injectable()
export class BookingLinkService {
  constructor(@Inject(AuditWriter) private readonly audit: AuditWriter) {}
  /** ADR 0003 M10: the branches the caller may put on a booking link from this conversation. */
  async branches(actor: Actor, id: string) {
    if (!isUuid(id)) throw scopedNotFound();
    const conversationId = id.toLowerCase();
    return withTenant(actor.tenantId, async (tx) => {
      const { target, createScope } = await this.target(tx, actor.userId, conversationId);
      const branches = await bookableBranches(tx, actor.userId, createScope, target);
      if (!branches.length) throw scopedNotFound();
      return bookingLinkBranchesResponseSchema.parse({ branches });
    });
  }
  async create(actor: Actor, id: string, raw: unknown, origin: string, context?: AuditContext) {
    if (!isUuid(id)) throw scopedNotFound();
    const conversationId = id.toLowerCase();
    const attempt = () =>
      withTenant(actor.tenantId, async (tx) => {
        const { tenantId, userId } = actor;
        const { target, access, createScope } = await this.target(
          tx,
          userId,
          conversationId,
          () => {
            const body = createBookingLinkBodySchema.safeParse(raw);
            if (!body.success) throw new AppException(400, 'BAD_REQUEST');
            return body.data;
          },
        );
        const externalMessageId = target.body.externalMessageId.toLowerCase();
        const choices = await bookableBranches(tx, userId, createScope, target);
        if (!choices.length) throw scopedNotFound();
        // A retry returns its first link whichever branch it names now (or none).
        const prior = await repo.replay(
          tx,
          tenantId,
          userId,
          conversationId,
          externalMessageId,
          target.accountId,
        );
        if (prior) return bookingLinkResponseSchema.parse(prior);
        const wanted = target.body.branchId?.toLowerCase();
        if (wanted === undefined && choices.length > 1)
          throw new AppException(422, BOOKING_LINK_ERROR_CODES.BOOKING_LINK_BRANCH_REQUIRED);
        const branch = wanted === undefined ? choices[0] : choices.find((c) => c.id === wanted);
        if (!branch) throw scopedNotFound();
        const settings = (
          await tx.execute<{ settings: unknown }>(
            sql`SELECT settings FROM tenants WHERE id=${tenantId}`,
          )
        ).rows[0]?.settings;
        if (!effectiveBookingSettings(settings).publicEnabled)
          throw new AppException(409, 'BOOKING_DISABLED');
        const made = await repo.createLink(tx, tenantId, userId, {
          id: conversationId,
          customerId: target.customerId,
          branchId: branch.id,
        });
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
          after: { conversationId, branchId: branch.id, revokedLinkIds: made.revokedLinkIds },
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
  /** Permission gates, then the one-to-one conversation and its customer within scope. `parse`
   * runs between the gates and the lookup (400 only after 403, before any 404). */
  private async target<B = undefined>(
    tx: Tx,
    userId: string,
    conversationId: string,
    parse?: () => B,
  ) {
    const p = await effectiveOf(tx, userId);
    requireAny(p, ['appointment.create']);
    requireAny(p, ['chat.send']);
    requireAny(p, ['customer.view']);
    const body = parse?.() as B;
    const access = {
      userId,
      send: verifiedScope(scopeOf(p, 'chat.send')!),
      queueReach: queueReachOf(p),
    };
    const [row] = await tx
      .select({
        customerId: conversations.customerId,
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
    if (!row) throw scopedNotFound();
    if (row.threadType !== 'user' || row.customerId === null)
      throw new AppException(422, BOOKING_LINK_ERROR_CODES.BOOKING_LINK_NOT_ALLOWED);
    const createScope = scopeOf(p, 'appointment.create')!;
    const customerAccess = customerAccessOf(p, userId);
    // The appointment.create reach depends on the link's branch (M7): bookableBranches.
    const [customer] = await tx
      .select({
        id: customers.id,
        assigned: sql<boolean>`${customerScopeWhere({ ...customerAccess, view: ASSIGNED_ONLY })}`,
      })
      .from(customers)
      .where(and(eq(customers.id, row.customerId), notMerged, customerScopeWhere(customerAccess)))
      .limit(1);
    if (!customer) throw scopedNotFound();
    return {
      target: {
        customerId: row.customerId,
        accountId: row.accountId,
        customerAssigned: customer.assigned === true,
        body,
      },
      p,
      access,
      createScope,
    };
  }
}
