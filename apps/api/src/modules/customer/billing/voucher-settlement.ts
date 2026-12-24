// S32-05b: turns a voucher order's money into balance. Every payment, reversal and cancel calls it
// inside its own transaction: a fully paid order gets one grant of the face value per voucher line,
// a reversal or cancel that undoes the sale voids them. A refusal throws 409 so the whole caller
// transaction (payment, order status, audit) rolls back: never catch it. The caller has checked the
// permission and scope of its own route; voiding a grant also needs customer.refund, checked here.
// Ledger rows go through the single writer repository (not the ledger service, which would re-check
// the caller's scope and refuse an archived order branch). Lock order: the customer billing lock
// before any order row lock. Audit has the ledger service's actions and fields.
import * as shared from '@spamkt/shared';
import type { Tx } from '../../../platform/db/index.js';
import { AppException } from '../../../platform/errors/problem.filter.js';
import { type AuditContext } from '../../audit/audit-entry.js';
import type { AuditWriter } from '../../audit/audit-writer.js';
import { permissionsOf } from '../customer.service.js';
import {
  closeGrant,
  lockCustomerBilling,
  postGrant,
  readBalanceState,
  readVoucherOrder,
} from './customer-balance-ledger.repository.js';
import { billingWriteAccessOf, requireWritable } from './customer-billing.repository.js';

const CODES = shared.CUSTOMER_PAYMENT_ERROR_CODES;

export async function settleVoucherOrder(
  tx: Tx,
  audit: AuditWriter,
  actorUserId: string,
  input: { orderId: string; cause: shared.VoucherSettlementCause },
  context?: AuditContext,
): Promise<void> {
  const orderId = input.orderId.toLowerCase();
  const found = await readVoucherOrder(tx, orderId);
  if (found === undefined) return;
  const { kept } = found;
  await lockCustomerBilling(tx, kept);
  // Re-read under the lock: a concurrent settlement may have granted in between.
  const order = (await readVoucherOrder(tx, orderId))!;
  const state = await readBalanceState(tx, kept);
  const plan = shared.planVoucherSettlement(state, orderId, order.lines, input.cause);
  const withContext = context === undefined ? {} : { context };
  const actor = { kind: 'user' as const, id: actorUserId };

  if (plan.kind === 'noop') return;
  if (plan.kind === 'refuse') throw new AppException(409, CODES[plan.code]);

  if (plan.kind === 'grant') {
    for (const line of order.lines.filter((l) => plan.itemIds.includes(l.itemId))) {
      const result = await postGrant(tx, {
        kept,
        branchId: order.branchId,
        amountVnd: line.faceValueVnd,
        source: 'voucher',
        // Cut by code points (the reason limit), never through a surrogate pair.
        reason: [...`Bán voucher ${line.name}`].slice(0, shared.BILLING_REASON_MAX).join(''),
        expiresOn: line.expiresOn,
        orderItemId: line.itemId,
        actorUserId,
      });
      if (!result.ok) {
        if (result.code === 'GRANT_EXPIRY_IN_PAST')
          throw new AppException(409, CODES.VOUCHER_EXPIRED);
        throw new Error(`voucher grant refused: ${result.code}`);
      }
      if (!result.created) continue;
      await audit.record(tx, {
        action: 'customer.balance_granted',
        actor,
        objectId: result.grantId,
        after: {
          customerId: kept,
          branchId: order.branchId,
          amountVnd: line.faceValueVnd,
          source: 'voucher',
          expiresOn: line.expiresOn,
          orderItemId: line.itemId,
        },
        ...withContext,
      });
    }
    return;
  }

  // V12 (S32-07): voiding needs customer.refund over this customer at the order's branch, on top of
  // the permission of the calling route. 403/404 rolls the whole caller transaction back.
  const effective = await permissionsOf(tx, actorUserId);
  await requireWritable(
    tx,
    billingWriteAccessOf(effective, actorUserId, 'customer.refund'),
    kept,
    order.branchId,
  );

  for (const grantId of plan.grantIds) {
    const result = await closeGrant(tx, { grantId, reason: 'voided', kept, actorUserId });
    if (!result.ok) {
      if (result.code === 'GRANT_IN_USE') throw new AppException(409, CODES.VOUCHER_IN_USE);
      throw new Error(`voucher grant close refused: ${result.code}`);
    }
    if (result.status !== 'closed') continue;
    await audit.record(tx, {
      action: 'customer.balance_grant_closed',
      actor,
      objectId: grantId,
      after: { customerId: kept, grantId, amountVnd: result.amountVnd, closeReason: 'voided' },
      ...withContext,
    });
  }
}
