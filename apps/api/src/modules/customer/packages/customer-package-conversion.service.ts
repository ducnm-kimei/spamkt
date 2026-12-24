// S33-01b (V10, Q-102, Q-106): turns remaining sessions of a package line into granted balance, and
// undoes it while none of that balance is spent. One withTenant per call; permission (403), plan
// (403) and body validation (400) come in that order, before any lookup; then the scoped 404s. The
// usage row, the balance grant and both audit entries share the transaction and nothing is caught, so
// any failure rolls everything back. Locks: package, items, billing, order
// (package-conversion-order.repository). Audit carries ids and amounts only. Nothing logged.
import { Inject, Injectable } from '@nestjs/common';
import * as shared from '@spamkt/shared';
import { type Tx, withTenant } from '../../../platform/db/index.js';
import { AppException } from '../../../platform/errors/problem.filter.js';
import { type AuditContext } from '../../audit/audit-entry.js';
import { AuditWriter } from '../../audit/audit-writer.js';
import { requirePortalPlan } from '../../portal/portal-gate.js';
import { scopedNotFound } from '../../rbac/scope-sql.js';
import { CustomerBalanceLedgerService } from '../billing/customer-balance-ledger.service.js';
import {
  type BillingWriteAccess,
  billingWriteAccessOf,
  branchAvailable,
  requireWritable,
  resolveBillingCustomer,
} from '../billing/customer-billing.repository.js';
import { packageOrderPaid } from '../billing/package-conversion-order.repository.js';
import { permissionsOf } from '../customer.service.js';
import { armPackageReconcile } from './customer-package-auto-use.js';
import {
  type ConvertRefusal,
  convertSessions,
  reverseConversion,
  type ReverseRefusal,
} from './customer-package-ledger.repository.js';
import { lockOwnPackage, readPackage } from './customer-package.repository.js';
import { present } from './customer-package.service.js';

type Actor = { tenantId: string; userId: string };
const CODES = shared.CUSTOMER_PACKAGE_ERROR_CODES;
const badRequest = () => new AppException(400, shared.API_ERROR_CODES.BAD_REQUEST);
const branchUnavailable = () => new AppException(422, CODES.BRANCH_UNAVAILABLE);
const withContext = (context?: AuditContext) => (context === undefined ? {} : { context });

/** A missing package, line or usage is the scoped 404; every other refusal is a 409. */
function refusal(code: ConvertRefusal | ReverseRefusal): AppException {
  switch (code) {
    case 'PACKAGE_NOT_FOUND':
    case 'ITEM_NOT_FOUND':
    case 'USAGE_NOT_FOUND':
      return scopedNotFound();
    default:
      return new AppException(409, CODES[code]);
  }
}

@Injectable()
export class CustomerPackageConversionService {
  constructor(
    @Inject(AuditWriter) private readonly audit: AuditWriter,
    @Inject(CustomerBalanceLedgerService) private readonly ledger: CustomerBalanceLedgerService,
  ) {}

  private async refundAccess(tx: Tx, userId: string): Promise<BillingWriteAccess> {
    const effective = await permissionsOf(tx, userId);
    const access = billingWriteAccessOf(effective, userId, 'customer.refund');
    await requirePortalPlan(tx);
    return access;
  }

  async convert(
    actor: Actor,
    customerId: string,
    packageId: string,
    rawBody: unknown,
    context?: AuditContext,
  ): Promise<shared.CustomerPackage> {
    return withTenant(actor.tenantId, async (tx) => {
      const access = await this.refundAccess(tx, actor.userId);
      const parsed = shared.convertCustomerPackageBodySchema.safeParse(rawBody ?? {});
      if (!parsed.success) throw badRequest();
      const { branchId, itemId, sessions, valuePerSessionVnd, reason, version } = parsed.data;
      const kept = await resolveBillingCustomer(tx, access.customer, customerId);
      const pkg = await lockOwnPackage(tx, kept, packageId);
      await requireWritable(tx, access, kept, pkg.branchId);
      await requireWritable(tx, access, kept, branchId);
      if (!(await branchAvailable(tx, branchId))) throw branchUnavailable();
      if (pkg.version !== version) throw new AppException(409, CODES.VERSION_CONFLICT);

      const amountVnd = sessions * valuePerSessionVnd;
      let grantId: string | null = null;
      const result = await convertSessions(tx, {
        packageId: pkg.id,
        itemId,
        sessions,
        reason,
        actorUserId: actor.userId,
        postGrant: async () => {
          // Q-106, for a value of 0 as well: only sessions the customer has paid for convert.
          if (!(await packageOrderPaid(tx, kept, pkg.id)))
            throw new AppException(409, CODES.PACKAGE_ORDER_UNPAID);
          if (amountVnd === 0) return null;
          const granted = await this.ledger.postGrant(
            tx,
            access,
            {
              customerId: kept,
              branchId,
              amountVnd,
              source: 'session_conversion',
              reason,
              expiresOn: null,
              orderItemId: null,
            },
            context,
          );
          if (!granted.ok) {
            if (granted.code === 'BRANCH_UNAVAILABLE') throw branchUnavailable();
            throw new Error(`conversion grant refused: ${granted.code}`);
          }
          grantId = granted.grantId;
          return grantId;
        },
      });
      if (!result.ok) throw refusal(result.code);
      await this.audit.record(tx, {
        action: 'customer.package_converted',
        actor: { kind: 'user', id: actor.userId },
        objectId: pkg.id,
        after: {
          customerId: kept,
          branchId,
          itemId: result.itemId,
          usageId: result.usageId,
          sessions,
          valuePerSessionVnd,
          amountVnd,
          grantId,
        },
        ...withContext(context),
      });
      return present(await readPackage(tx, access.customer, kept, pkg.id));
    });
  }

  async reverse(
    actor: Actor,
    customerId: string,
    packageId: string,
    usageId: string,
    rawBody: unknown,
    context?: AuditContext,
  ): Promise<shared.CustomerPackage> {
    return withTenant(actor.tenantId, async (tx) => {
      const access = await this.refundAccess(tx, actor.userId);
      const parsed = shared.reverseCustomerPackageConversionBodySchema.safeParse(rawBody ?? {});
      if (!parsed.success) throw badRequest();
      const { reason } = parsed.data;
      const kept = await resolveBillingCustomer(tx, access.customer, customerId);
      const pkg = await lockOwnPackage(tx, kept, packageId);
      await requireWritable(tx, access, kept, pkg.branchId);
      const result = await reverseConversion(tx, {
        packageId: pkg.id,
        usageId,
        reason,
        actorUserId: actor.userId,
        // Also checks the scope over the grant's own branch (404).
        closeGrant: async (grantId) => {
          const closed = await this.ledger.closeGrant(
            tx,
            { kind: 'user', access },
            { customerId: kept, grantId, reason: 'voided', note: reason },
            context,
          );
          if (!closed.ok || closed.status !== 'closed')
            throw new AppException(409, CODES.PACKAGE_CONVERSION_BALANCE_USED);
        },
      });
      if (!result.ok) throw refusal(result.code);
      await this.audit.record(tx, {
        action: 'customer.package_conversion_reversed',
        actor: { kind: 'user', id: actor.userId },
        objectId: pkg.id,
        after: {
          customerId: kept,
          itemId: result.itemId,
          usageId: result.usageId,
          reversesUsageId: usageId.toLowerCase(),
          sessions: result.sessions,
          grantId: result.grantId,
        },
        ...withContext(context),
      });
      // The sessions given back can serve a completed appointment of the last 48 h.
      await armPackageReconcile(tx);
      return present(await readPackage(tx, access.customer, kept, pkg.id));
    });
  }
}
