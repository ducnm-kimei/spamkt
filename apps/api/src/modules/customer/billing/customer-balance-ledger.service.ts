// S32-02d: the one scoped, audited entry point to create and close balance grants (S32-04/05/07,
// S33 call it). It never writes ledger rows itself: every row goes through the single writer,
// customer-balance-ledger.repository (guarded by customer-balance-single-writer.test.ts).
// All methods run in the caller's transaction (no withTenant here) and never swallow an error, so a
// failed audit rolls the ledger row back. Scope: 404 outside customer.view, other tenant or other
// customer's grant; the permission (customer.payment, ...) is the caller's, built with
// billingWriteAccessOf. Audit carries ids, VND, enums and one date only, never the free-text
// reason/note, a name or a phone.
import { Inject, Injectable } from '@nestjs/common';
import type * as shared from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import type { Tx } from '../../../platform/db/index.js';
import { type AuditContext } from '../../audit/audit-entry.js';
import { AuditWriter } from '../../audit/audit-writer.js';
import { scopedNotFound } from '../../rbac/scope-sql.js';
import {
  type CloseGrantResult,
  closeGrant as closeGrantRow,
  findGrant,
  type GrantSource,
  postGrant as postGrantRow,
  type PostGrantResult,
} from './customer-balance-ledger.repository.js';
import {
  type BillingWriteAccess,
  branchAvailable,
  requireWritable,
  resolveBillingCustomer,
} from './customer-billing.repository.js';

const uuid = z.uuid();
const withContext = (context?: AuditContext) => (context === undefined ? {} : { context });

export interface PostGrantInput {
  customerId: string;
  branchId: string;
  amountVnd: number;
  source: GrantSource;
  reason: string;
  expiresOn: string | null;
  orderItemId: string | null;
}

export type ServicePostGrantResult = PostGrantResult | { ok: false; code: 'BRANCH_UNAVAILABLE' };

export type GrantCloser = { kind: 'user'; access: BillingWriteAccess } | { kind: 'system' };

export interface UserCloseGrantInput {
  customerId: string;
  grantId: string;
  reason: shared.GrantCloseReason;
  note?: string;
}

/** The system (an expiry job) may only close by expiry. */
export interface SystemCloseGrantInput {
  grantId: string;
  reason: 'expired';
}

@Injectable()
export class CustomerBalanceLedgerService {
  constructor(@Inject(AuditWriter) private readonly audit: AuditWriter) {}

  /**
   * Posts a grant to the kept customer and audits it. 404 outside scope, `BRANCH_UNAVAILABLE` for
   * an archived/unknown branch, the repository's refusals unchanged. A repeat of the same
   * `orderItemId` returns the first grant with `created: false` and writes no second audit.
   */
  async postGrant(
    tx: Tx,
    access: BillingWriteAccess,
    input: PostGrantInput,
    context?: AuditContext,
  ): Promise<ServicePostGrantResult> {
    const kept = await resolveBillingCustomer(tx, access.customer, input.customerId);
    await requireWritable(tx, access, kept, input.branchId);
    if (!(await branchAvailable(tx, input.branchId))) {
      return { ok: false, code: 'BRANCH_UNAVAILABLE' };
    }
    const result = await postGrantRow(tx, {
      kept,
      branchId: input.branchId,
      amountVnd: input.amountVnd,
      source: input.source,
      reason: input.reason,
      expiresOn: input.expiresOn,
      orderItemId: input.orderItemId,
      actorUserId: access.customer.userId,
    });
    if (!result.ok || !result.created) return result;
    await this.audit.record(tx, {
      action: 'customer.balance_granted',
      actor: { kind: 'user', id: access.customer.userId },
      objectId: result.grantId,
      after: {
        customerId: kept,
        branchId: input.branchId,
        amountVnd: input.amountVnd,
        source: input.source,
        expiresOn: input.expiresOn,
        ...(input.orderItemId === null ? {} : { orderItemId: input.orderItemId }),
      },
      ...withContext(context),
    });
    return result;
  }

  /**
   * Closes a grant for what is left and audits it when a `grant_close` row was written. A person
   * (`voided` or `expired`) needs scope over the customer and the grant's branch (404 otherwise,
   * also for another customer's or tenant's grant); the system only expires, inside the caller's
   * withTenant. `already`, `nothing_left` and refusals write no audit; the repository result is
   * returned unchanged.
   */
  closeGrant(
    tx: Tx,
    closer: { kind: 'user'; access: BillingWriteAccess },
    input: UserCloseGrantInput,
    context?: AuditContext,
  ): Promise<CloseGrantResult>;
  closeGrant(
    tx: Tx,
    closer: { kind: 'system' },
    input: SystemCloseGrantInput,
    context?: AuditContext,
  ): Promise<CloseGrantResult>;
  async closeGrant(
    tx: Tx,
    closer: GrantCloser,
    input: UserCloseGrantInput | SystemCloseGrantInput,
    context?: AuditContext,
  ): Promise<CloseGrantResult> {
    let kept: string;
    let result: CloseGrantResult;
    if (closer.kind === 'user') {
      const userInput = input as UserCloseGrantInput;
      kept = await resolveBillingCustomer(tx, closer.access.customer, userInput.customerId);
      const grant = await findGrant(tx, kept, userInput.grantId);
      if (grant === undefined) throw scopedNotFound();
      await requireWritable(tx, closer.access, kept, grant.branchId);
      result = await closeGrantRow(tx, {
        grantId: grant.id,
        reason: userInput.reason,
        kept,
        actorUserId: closer.access.customer.userId,
        ...(userInput.note === undefined ? {} : { note: userInput.note }),
      });
    } else {
      if (input.reason !== 'expired') {
        throw new RangeError('the system may only close a grant by expiry');
      }
      const owner = await this.keptOfGrant(tx, input.grantId);
      if (owner === undefined) return { ok: false, code: 'GRANT_NOT_FOUND' };
      kept = owner;
      result = await closeGrantRow(tx, {
        grantId: input.grantId,
        reason: 'expired',
        kept,
        actorUserId: null,
      });
    }
    if (!result.ok || result.status !== 'closed') return result;
    await this.audit.record(tx, {
      action: 'customer.balance_grant_closed',
      actor:
        closer.kind === 'user'
          ? { kind: 'user', id: closer.access.customer.userId }
          : { kind: 'system' },
      objectId: input.grantId.toLowerCase(),
      after: {
        customerId: kept,
        grantId: input.grantId.toLowerCase(),
        amountVnd: result.amountVnd,
        closeReason: input.reason,
      },
      ...withContext(context),
    });
    return result;
  }

  /** The kept customer of a grant (RLS limits it to the tenant); undefined when there is none. */
  private async keptOfGrant(tx: Tx, grantId: string): Promise<string | undefined> {
    if (!uuid.safeParse(grantId).success) return undefined;
    const { rows } = await tx.execute<{ kept: string }>(
      sql`SELECT coalesce(c.merged_into_id, c.id)::text AS "kept"
        FROM customer_payments g
        JOIN customers c ON c.tenant_id = g.tenant_id AND c.id = g.customer_id
        WHERE g.tenant_id = current_setting('app.tenant_id')::uuid
          AND g.id = ${grantId}::uuid AND g.kind = 'grant'`,
    );
    return rows[0]?.kept;
  }
}
