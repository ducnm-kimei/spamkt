// S20-03b: sell a package atomically: package + one-line package order + optional payment in one
// withTenant. Permissions (403) before any parse (400); every failure throws inside the callback
// so the whole sale rolls back. Not idempotent. Audit is written by the three InTx methods.
import { Inject, Injectable } from '@nestjs/common';
import * as shared from '@spamkt/shared';
import { withTenant } from '../../../platform/db/index.js';
import { AppException } from '../../../platform/errors/problem.filter.js';
import { type AuditContext } from '../../audit/audit-entry.js';
import { requirePortalPlan } from '../../portal/portal-gate.js';
import { permissionsOf } from '../customer.service.js';
import { CustomerPackageService } from '../packages/customer-package.service.js';
import { billingWriteAccessOf } from './customer-billing.repository.js';
import { CustomerOrderService } from './customer-order.service.js';
import { CustomerPaymentService } from './customer-payment.service.js';

type Actor = { tenantId: string; userId: string };

@Injectable()
export class CustomerPackageSaleService {
  constructor(
    @Inject(CustomerPackageService) private readonly packages: CustomerPackageService,
    @Inject(CustomerOrderService) private readonly orders: CustomerOrderService,
    @Inject(CustomerPaymentService) private readonly payments: CustomerPaymentService,
  ) {}

  async create(
    actor: Actor,
    customerId: string,
    rawBody: unknown,
    context?: AuditContext,
  ): Promise<shared.CustomerPackageSale> {
    return withTenant(actor.tenantId, async (tx) => {
      const effective = await permissionsOf(tx, actor.userId);
      billingWriteAccessOf(effective, actor.userId, 'customer.package');
      billingWriteAccessOf(effective, actor.userId, 'customer.order');
      await requirePortalPlan(tx);
      const wantsPayment =
        typeof rawBody === 'object' &&
        rawBody !== null &&
        (rawBody as { payment?: unknown }).payment != null;
      if (wantsPayment) billingWriteAccessOf(effective, actor.userId, 'customer.payment');
      const parsed = shared.customerPackageSaleBodySchema.safeParse(rawBody ?? {});
      if (!parsed.success) throw new AppException(400, shared.API_ERROR_CODES.BAD_REQUEST);
      const { sale, payment } = parsed.data;
      // S31-01: a custom package takes a discount on its line prices, a template a unit price.
      const custom = parsed.data.package['catalogPackageId'] === undefined;
      const { discountVnd } = sale;
      if (custom !== (discountVnd !== undefined))
        throw new AppException(400, shared.API_ERROR_CODES.BAD_REQUEST);
      const pkg = await this.packages.createInTx(
        tx,
        actor,
        customerId,
        parsed.data.package,
        context,
        discountVnd === undefined ? undefined : { discountVnd },
      );
      const order = await this.orders.createInTx(
        tx,
        actor,
        customerId,
        {
          branchId: sale.branchId,
          items: [
            {
              kind: 'package',
              customerPackageId: pkg.id,
              unitPriceVnd: custom ? pkg.referencePriceVnd : sale.unitPriceVnd,
            },
          ],
        },
        context,
      );
      const paid =
        payment == null
          ? null
          : await this.payments.recordInTx(
              tx,
              actor,
              customerId,
              {
                branchId: sale.branchId,
                amountVnd: payment.amountVnd,
                method: payment.method,
                orderId: order.id,
              },
              context,
            );
      return shared.customerPackageSaleSchema.parse({ package: pkg, order, payment: paid });
    });
  }
}
