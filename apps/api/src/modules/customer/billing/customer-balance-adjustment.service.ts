// S33-04a: staff add balance to a customer with a reason, and void an adjustment nobody has spent
// (V1, V12). One withTenant per call; permissions (403) before the body (400), then the scoped 404,
// 422 and 409. The ledger service checks the scope, writes the row and audits it (ids, VND, enums)
// in the same transaction; the reason stays in the ledger and is never returned or logged here.
import { Inject, Injectable } from '@nestjs/common';
import * as shared from '@spamkt/shared';
import { type Tx, withTenant } from '../../../platform/db/index.js';
import { AppException } from '../../../platform/errors/problem.filter.js';
import { type AuditContext } from '../../audit/audit-entry.js';
import { scopedNotFound } from '../../rbac/scope-sql.js';
import { permissionsOf } from '../customer.service.js';
import { findGrant } from './customer-balance-ledger.repository.js';
import { CustomerBalanceLedgerService } from './customer-balance-ledger.service.js';
import {
  type BillingWriteAccess,
  billingWriteAccessOf,
  requireWritable,
  resolveBillingCustomer,
} from './customer-billing.repository.js';

type Actor = { tenantId: string; userId: string };
const CODES = shared.CUSTOMER_BALANCE_ERROR_CODES;
const badRequest = () => new AppException(400, shared.API_ERROR_CODES.BAD_REQUEST);

async function refundAccessOf(tx: Tx, actor: Actor): Promise<BillingWriteAccess> {
  const effective = await permissionsOf(tx, actor.userId);
  return billingWriteAccessOf(effective, actor.userId, 'customer.refund');
}

@Injectable()
export class CustomerBalanceAdjustmentService {
  constructor(
    @Inject(CustomerBalanceLedgerService) private readonly ledger: CustomerBalanceLedgerService,
  ) {}

  async adjust(
    actor: Actor,
    customerId: string,
    rawBody: unknown,
    context?: AuditContext,
  ): Promise<shared.BalanceAdjustment> {
    return withTenant(actor.tenantId, async (tx) => {
      const access = await refundAccessOf(tx, actor);
      const parsed = shared.adjustCustomerBalanceBodySchema.safeParse(rawBody ?? {});
      if (!parsed.success) throw badRequest();
      const { branchId, amountVnd, reason } = parsed.data;
      const result = await this.ledger.postGrant(
        tx,
        access,
        {
          customerId,
          branchId,
          amountVnd,
          source: 'adjustment',
          reason,
          expiresOn: null,
          orderItemId: null,
        },
        context,
      );
      if (!result.ok) {
        if (result.code === 'BRANCH_UNAVAILABLE') {
          throw new AppException(422, shared.CUSTOMER_ORDER_ERROR_CODES.BRANCH_UNAVAILABLE);
        }
        throw new Error(`unexpected adjustment refusal: ${result.code}`);
      }
      return shared.balanceAdjustmentSchema.parse({
        grantId: result.grantId,
        branchId,
        amountVnd,
        status: 'open',
      });
    });
  }

  async void(
    actor: Actor,
    customerId: string,
    grantId: string,
    rawBody: unknown,
    context?: AuditContext,
  ): Promise<shared.BalanceAdjustment> {
    return withTenant(actor.tenantId, async (tx) => {
      const access = await refundAccessOf(tx, actor);
      const parsed = shared.voidBalanceAdjustmentBodySchema.safeParse(rawBody ?? {});
      if (!parsed.success) throw badRequest();
      const kept = await resolveBillingCustomer(tx, access.customer, customerId);
      const grant = await findGrant(tx, kept, grantId);
      if (grant === undefined) throw scopedNotFound();
      await requireWritable(tx, access, kept, grant.branchId);
      // Only after the scope check: a 409 must not reveal a grant the caller cannot reach.
      if (grant.source !== 'adjustment') throw new AppException(409, CODES.GRANT_NOT_ADJUSTMENT);
      const result = await this.ledger.closeGrant(
        tx,
        { kind: 'user', access },
        { customerId, grantId, reason: 'voided', note: parsed.data.reason },
        context,
      );
      if (!result.ok) {
        if (result.code === 'GRANT_IN_USE') throw new AppException(409, CODES.GRANT_IN_USE);
        throw new Error(`unexpected void refusal: ${result.code}`);
      }
      if (result.status !== 'closed') throw new AppException(409, CODES.GRANT_ALREADY_CLOSED);
      return shared.balanceAdjustmentSchema.parse({
        grantId: grant.id,
        branchId: grant.branchId,
        amountVnd: grant.amountVnd,
        status: 'voided',
      });
    });
  }
}
