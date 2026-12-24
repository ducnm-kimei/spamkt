// S33-07: the world of the package exchange flow (sell a package -> use it at the desk -> convert
// sessions -> buy goods with the balance -> return goods), over real HTTP + Postgres. Tenant A has
// the portal booking world plus a warehouse, one product in two costed lots and a second service;
// `x` is the customer of the flow, with a portal session. Synthetic data; no external service.
import {
  customerOrderSchema,
  type CustomerPackage,
  customerPackageSaleSchema,
  customerPackageSchema,
  type CustomerPackageUsage,
  customerPackageUsageListSchema,
  type CustomerPaymentRecordMethod,
  PLAN_FEATURE_CUSTOMER_APP,
  PLAN_FEATURE_CUSTOMER_APP_PHASE2,
  recordedCustomerPaymentSchema,
} from '@spamkt/shared';
import { v7 as uuid } from 'uuid';
import { expect } from 'vitest';
import { AppointmentWalkInService } from '../../src/modules/booking/appointment-walk-in.service.js';
import { todayPlus } from '../customer/customer-balance-fixture.js';
import { seedProduct, seedStock, seedWarehouse } from '../customer/sale-stock-fixture.js';
import { setPlan } from '../portal/portal-billing.fixture.js';
import { bookingWorld } from '../portal/portal-booking.fixture.js';
import { packageSeeds } from '../portal/portal-packages.fixture.js';
import type { PortalActor } from '../portal/portal.fixture.js';
import type { Reply } from '../support/http.js';
import { createTestPlan } from '../support/provisioned-tenant-fixture.js';
import { json } from '../support/session-http.js';

/** The reason of every write of the flow: a marker that no reply to a customer may show. */
export const EXCHANGE_REASON = 'zz-exchange-reason';

type PackageRef = Pick<CustomerPackage, 'id'>;
export interface ReturnLine {
  orderItemId: string;
  quantity: number;
  valueVnd: number;
  handling?: 'restock' | 'discard';
}

/** The parsed body of a reply that must have `status`. */
export function bodyOf(reply: Reply, status: number) {
  expect(reply.status, reply.text).toBe(status);
  return json(reply.text);
}

export async function exchangeWorld() {
  const w = await bookingWorld();
  const { f } = w;
  const svc1 = f.svc;
  const svc2 = (await packageSeeds(w).extras()).serviceId;
  const planId = await createTestPlan(3, 10, {
    features: ['inventory', PLAN_FEATURE_CUSTOMER_APP, PLAN_FEATURE_CUSTOMER_APP_PHASE2],
  });
  await setPlan(f.ta, planId);
  await setPlan(f.tb, planId);
  const x = await w.newUser('a');

  const branchId = f.branchA;
  const ownerId = f.actors.owner.userId;
  const warehouseId = await seedWarehouse(f.ta, {
    branchId,
    name: `Exchange ${uuid()}`,
    isDefault: true,
  });
  const productId = await seedProduct(f.ta, ownerId, 200_000);
  await seedStock(f.ta, ownerId, {
    warehouseId,
    productId,
    lots: [
      {
        lotCode: 'L1',
        quantity: '3',
        unitCostVnd: 40_000,
        expiryDate: await todayPlus({ tenantId: f.ta }, 60),
      },
      {
        lotCode: 'L2',
        quantity: '5',
        unitCostVnd: 50_000,
        expiryDate: await todayPlus({ tenantId: f.ta }, 120),
      },
    ],
  });
  const startDay = await todayPlus({ tenantId: f.ta }, 0);

  // The server clock of the walk-ins: a slot inside the opening hours and the shift of `tech`, so
  // the flow does not depend on the hour it runs at.
  const at = new Date(w.slot());
  Object.assign(f.app.get(AppointmentWalkInService, { strict: false }), {
    startsAt: () => Promise.resolve(at),
  });

  const base = `/customers/${x.customerId}`;
  const post = (path: string, body: unknown, headers?: Record<string, string>) =>
    f.call('owner', 'POST', path, body, headers);
  /** GET as the owner; must answer 200. */
  const read = async (path: string) => bodyOf(await f.call('owner', 'GET', path), 200);

  /** Six sessions on two lines for 2,600,000 less 200,000, not paid yet. */
  const sellPackage = async () =>
    customerPackageSaleSchema.parse(
      bodyOf(
        await post(`${base}/package-sales`, {
          package: {
            title: 'Goi tuy chon',
            items: [
              { serviceId: svc1, sessionsIncluded: 4, priceVnd: 2_000_000 },
              { serviceId: svc2, sessionsIncluded: 2, priceVnd: 600_000 },
            ],
          },
          sale: { branchId, discountVnd: 200_000 },
        }),
        201,
      ),
    );

  const packageOf = async (pkg: PackageRef) =>
    customerPackageSchema.parse(await read(`${base}/packages/${pkg.id}`));
  const usagesOf = async (pkg: PackageRef): Promise<CustomerPackageUsage[]> =>
    customerPackageUsageListSchema.parse(await read(`${base}/packages/${pkg.id}/usages`)).items;
  /** The id of the only conversion of the package. */
  const conversionIdOf = async (pkg: PackageRef): Promise<string> => {
    const found = (await usagesOf(pkg)).filter((usage) => usage.kind === 'conversion');
    expect(found).toHaveLength(1);
    return found[0]!.id;
  };

  const walkIn = (
    actor: PortalActor,
    customerId: string,
    body: unknown,
    key: string = uuid(),
  ): Promise<Reply> =>
    f.call(actor, 'POST', `/customers/${customerId}/walk-in`, body, { 'idempotency-key': key });
  /** One finished walk-in of `x` with `tech`, charged to the package line `itemId`. */
  const useOneSession = async (itemId: string) => {
    const key = uuid();
    const body = {
      branchId,
      serviceId: svc1,
      performerUserId: f.actors.tech.userId,
      customerPackageItemId: itemId,
      finish: 'complete',
    };
    const reply = bodyOf(await walkIn('owner', x.customerId, body, key), 200);
    return { appointmentId: reply.id as string, key, body };
  };

  /** Converts at the current version of the package; the raw reply. */
  const tryConvert = async (
    pkg: PackageRef,
    itemId: string,
    sessions: number,
    valuePerSessionVnd: number,
  ): Promise<Reply> =>
    post(`${base}/packages/${pkg.id}/convert`, {
      branchId,
      version: (await packageOf(pkg)).version,
      itemId,
      sessions,
      valuePerSessionVnd,
      reason: EXCHANGE_REASON,
    });
  const convert = async (...input: Parameters<typeof tryConvert>) =>
    customerPackageSchema.parse(bodyOf(await tryConvert(...input), 201));
  const reverseConversion = (pkg: PackageRef, usageId: string) =>
    post(`${base}/packages/${pkg.id}/conversions/${usageId}/reverse`, { reason: EXCHANGE_REASON });

  const order = async (item: { kind: 'product' | 'service' } & Record<string, unknown>) =>
    customerOrderSchema.parse(
      bodyOf(
        await post(`${base}/orders`, {
          branchId,
          items: [item],
          ...(item.kind === 'product' ? { warehouseId } : {}),
        }),
        201,
      ),
    );
  const cancelOrder = (orderId: string) =>
    post(`${base}/orders/${orderId}/cancel`, { reason: EXCHANGE_REASON });

  /** Records a payment on the order; returns its id. */
  const pay = async (orderId: string, amountVnd: number, method: CustomerPaymentRecordMethod) =>
    recordedCustomerPaymentSchema.parse(
      bodyOf(await post(`${base}/payments`, { branchId, amountVnd, method, orderId }), 201),
    ).id;
  const reversePayment = (paymentId: string) =>
    post(`${base}/payments/${paymentId}/reverse`, { reason: EXCHANGE_REASON });

  const returnGoods = (orderId: string, line: ReturnLine, key: string = uuid()) =>
    post(
      `${base}/orders/${orderId}/returns`,
      { reason: EXCHANGE_REASON, lines: [line] },
      { 'idempotency-key': key },
    );

  return {
    w,
    x,
    svc1,
    svc2,
    branchId,
    warehouseId,
    productId,
    startDay,
    base,
    read,
    sellPackage,
    packageOf,
    usagesOf,
    conversionIdOf,
    walkIn,
    useOneSession,
    tryConvert,
    convert,
    reverseConversion,
    order,
    cancelOrder,
    pay,
    reversePayment,
    returnGoods,
  };
}
export type ExchangeWorld = Awaited<ReturnType<typeof exchangeWorld>>;
