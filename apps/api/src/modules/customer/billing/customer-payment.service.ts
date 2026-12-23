// S19-04a/S20-01a: record, reverse and list customer payments and read the debt summary over the
// S19-02 repositories. One withTenant per call, permissions (403) before input validation (400); scoped repo refusals map to 422/409;
// writes audit in the same transaction with ids, method and VND amount only (never a reason),
// reads write none; every returned reason is masked (stored raw). Nothing logged.
import { Inject, Injectable } from '@nestjs/common';
import * as shared from '@spamkt/shared';
import { type Tx, withTenant } from '../../../platform/db/index.js';
import { AppException } from '../../../platform/errors/problem.filter.js';
import { type AuditContext } from '../../audit/audit-entry.js';
import { AuditWriter } from '../../audit/audit-writer.js';
import { customerAccessOf } from '../customer-scope.js';
import { permissionsOf } from '../customer.service.js';
import {
  type BillingWriteAccess,
  billingWriteAccessOf,
  applyCredit,
  type ApplyCreditResult,
  recordPayment,
  type RecordPaymentResult,
  reversePayment,
  type ReversePaymentResult,
} from './customer-billing.repository.js';
import {
  customerBalance,
  decodeBillingCursor,
  listPayments,
  readPayment,
} from './customer-billing-read.repository.js';
import { settleVoucherOrder } from './voucher-settlement.js';

type Actor = { tenantId: string; userId: string };
const ORDER_CODES = shared.CUSTOMER_ORDER_ERROR_CODES;
const PAYMENT_CODES = shared.CUSTOMER_PAYMENT_ERROR_CODES;
const badRequest = () => new AppException(400, shared.API_ERROR_CODES.BAD_REQUEST);
const withContext = (context?: AuditContext) => (context === undefined ? {} : { context });

function orderRefusal(
  code: 'BRANCH_UNAVAILABLE' | 'ORDER_CUSTOMER_MISMATCH' | 'ORDER_NOT_EDITABLE',
): AppException {
  if (code === 'BRANCH_UNAVAILABLE') return new AppException(422, ORDER_CODES.BRANCH_UNAVAILABLE);
  if (code === 'ORDER_CUSTOMER_MISMATCH')
    return new AppException(422, ORDER_CODES.ORDER_CUSTOMER_MISMATCH);
  return new AppException(409, ORDER_CODES.ORDER_NOT_EDITABLE);
}

function present(payment: shared.CustomerPayment): shared.CustomerPayment {
  return {
    ...payment,
    reason: payment.reason === null ? null : shared.maskPhonesInText(payment.reason),
  };
}

/** Reverses one payment and writes its audit row in the caller's transaction. */
export async function reversePaymentWithAudit(
  tx: Tx,
  audit: AuditWriter,
  actor: Actor,
  access: BillingWriteAccess,
  input: { customerId: string; paymentId: string; reason: string },
  context?: AuditContext,
): Promise<ReversePaymentResult> {
  const result = await reversePayment(tx, access, input);
  if (!result.ok) return result;
  await audit.record(tx, {
    action: 'customer.payment_reversed',
    actor: { kind: 'user', id: actor.userId },
    objectId: result.reversalId,
    after: {
      customerId: result.customerId,
      branchId: result.branchId,
      orderId: result.orderId,
      amountVnd: result.amountVnd,
      method: result.method,
      reversesPaymentId: input.paymentId.toLowerCase(),
    },
    ...withContext(context),
  });
  // S32-05: after the audit; a refusal throws and rolls the reversal back.
  if (result.orderId !== null) {
    await settleVoucherOrder(
      tx,
      audit,
      actor.userId,
      { orderId: result.orderId, cause: { kind: 'reversal' } },
      context,
    );
  }
  return result;
}

@Injectable()
export class CustomerPaymentService {
  constructor(@Inject(AuditWriter) private readonly audit: AuditWriter) {}

  async record(
    actor: Actor,
    customerId: string,
    rawBody: unknown,
    context?: AuditContext,
  ): Promise<shared.RecordedCustomerPayment> {
    return withTenant(actor.tenantId, async (tx) => {
      const { payment, allocations } = await this.recordDetailed(
        tx,
        actor,
        customerId,
        rawBody,
        context,
      );
      // `allocations` only for `credit`: the first ledger row plus how the whole amount was spent.
      return shared.recordedCustomerPaymentSchema.parse(
        allocations ? { ...payment, allocations } : payment,
      );
    });
  }

  /** S20-03b: the whole record inside the caller's transaction; every failure throws. */
  async recordInTx(
    tx: Tx,
    actor: Actor,
    customerId: string,
    rawBody: unknown,
    context?: AuditContext,
  ): Promise<shared.CustomerPayment> {
    return (await this.recordDetailed(tx, actor, customerId, rawBody, context)).payment;
  }

  private async recordDetailed(
    tx: Tx,
    actor: Actor,
    customerId: string,
    rawBody: unknown,
    context?: AuditContext,
  ): Promise<{
    payment: shared.CustomerPayment;
    allocations: shared.CreditAllocation[] | null;
  }> {
    const effective = await permissionsOf(tx, actor.userId);
    const access = billingWriteAccessOf(effective, actor.userId, 'customer.payment');
    const parsed = shared.recordCustomerPaymentBodySchema.safeParse(rawBody ?? {});
    if (!parsed.success) throw badRequest();
    const { branchId, amountVnd, method } = parsed.data;
    const orderId = parsed.data.orderId ?? null;
    const result: ApplyCreditResult | RecordPaymentResult =
      method === 'credit'
        ? await applyCredit(tx, access, { customerId, branchId, amountVnd, orderId: orderId! })
        : await recordPayment(tx, access, {
            customerId,
            branchId,
            amountVnd,
            method,
            orderId,
          });
    if (!result.ok) {
      if (result.code === 'CREDIT_INSUFFICIENT' || result.code === 'CREDIT_EXCEEDS_REMAINING') {
        throw new AppException(422, PAYMENT_CODES[result.code]);
      }
      throw orderRefusal(result.code);
    }
    const allocations: shared.CreditAllocation[] | null =
      'allocations' in result
        ? (result as Extract<ApplyCreditResult, { ok: true }>).allocations.map(
            ({ grantId, amountVnd: sliceVnd }) => ({ grantId, amountVnd: sliceVnd }),
          )
        : null;
    await this.audit.record(tx, {
      action: 'customer.payment_recorded',
      actor: { kind: 'user', id: actor.userId },
      objectId: result.paymentId,
      after: {
        customerId: result.customerId,
        branchId,
        orderId,
        amountVnd,
        method,
        ...(allocations ? { allocations } : {}),
      },
      ...withContext(context),
    });
    // S32-05: a voucher order that is now fully paid gets its grants in this same transaction.
    if (orderId !== null) {
      await settleVoucherOrder(
        tx,
        this.audit,
        actor.userId,
        { orderId, cause: { kind: 'payment', amountVnd } },
        context,
      );
    }
    const stored = present(await readPayment(tx, result.paymentId));
    // A credit may be several ledger rows (grants first, then cash): the payment is the first row
    // carrying the whole amount applied, and `allocations` lists the slices that match the ledger.
    return {
      payment: shared.customerPaymentSchema.parse(
        method === 'credit' ? { ...stored, amountVnd } : stored,
      ),
      allocations,
    };
  }

  async reverse(
    actor: Actor,
    customerId: string,
    paymentId: string,
    rawBody: unknown,
    context?: AuditContext,
  ): Promise<shared.CustomerPayment> {
    return withTenant(actor.tenantId, async (tx) => {
      const effective = await permissionsOf(tx, actor.userId);
      const access = billingWriteAccessOf(effective, actor.userId, 'customer.payment');
      const parsed = shared.reverseCustomerPaymentBodySchema.safeParse(rawBody ?? {});
      if (!parsed.success) throw badRequest();
      const result = await reversePaymentWithAudit(
        tx,
        this.audit,
        actor,
        access,
        { customerId, paymentId, reason: parsed.data.reason },
        context,
      );
      if (!result.ok) throw new AppException(409, PAYMENT_CODES[result.code]);
      return shared.customerPaymentSchema.parse(present(await readPayment(tx, result.reversalId)));
    });
  }

  async list(
    actor: Actor,
    customerId: string,
    rawQuery: unknown,
  ): Promise<shared.CustomerPaymentList> {
    return withTenant(actor.tenantId, async (tx) => {
      const effective = await permissionsOf(tx, actor.userId);
      const access = customerAccessOf(effective, actor.userId);
      const parsed = shared.customerOrderListQuerySchema.safeParse(rawQuery);
      if (!parsed.success) throw badRequest();
      const { cursor, limit } = parsed.data;
      const after = cursor === undefined ? undefined : decodeBillingCursor(cursor);
      if (cursor !== undefined && after === undefined) throw badRequest();
      const page = await listPayments(tx, access, customerId, { after, limit });
      return shared.customerPaymentListSchema.parse({
        items: page.items.map(present),
        nextCursor: page.nextCursor,
      });
    });
  }

  async balance(actor: Actor, customerId: string): Promise<shared.BillingSummary> {
    return withTenant(actor.tenantId, async (tx) => {
      const effective = await permissionsOf(tx, actor.userId);
      const access = customerAccessOf(effective, actor.userId);
      return shared.billingSummarySchema.parse(await customerBalance(tx, access, customerId));
    });
  }
}
