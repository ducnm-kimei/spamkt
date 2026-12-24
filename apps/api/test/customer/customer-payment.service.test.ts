// S19-04a: record/reverse customer payments through CustomerPaymentService against real
// spa_app/RLS in withTenant. Covers scoped permissions (403/404), tenant isolation, merged lineage,
// 422/409 refusals, phone masking, same-transaction audit/outbox, rollback when audit fails and
// the concurrent reversal, same-order payment and cancel-vs-record races.
import { maskPhonesInText } from '@spamkt/shared';
import { type SQL, sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AuditWriter } from '../../src/modules/audit/audit-writer.js';
import {
  customerBalance,
  readPayment,
} from '../../src/modules/customer/billing/customer-billing-read.repository.js';
import { CustomerOrderService } from '../../src/modules/customer/billing/customer-order.service.js';
import { CustomerPaymentService } from '../../src/modules/customer/billing/customer-payment.service.js';
import { customerAccessOf } from '../../src/modules/customer/customer-scope.js';
import { permissionsOf } from '../../src/modules/customer/customer.service.js';
import { closeDatabase, type Tx, withTenant } from '../../src/platform/db/index.js';
import { AppException } from '../../src/platform/errors/problem.filter.js';
import { buildProfileWorld, type Key, type ProfileWorld } from './customer-profile-fixture.js';

let w: ProfileWorld;
let service: CustomerPaymentService;
let orders: CustomerOrderService;
let serviceId: string;
let archivedBranchId: string;

type Counts = { payments: number; audits: number; outbox: number };
type AuditRow = {
  id: string;
  outbox_event_id: string;
  action: string;
  actor_kind: string;
  actor_id: string;
  object_type: string;
  object_id: string;
  before: unknown;
  after: unknown;
};
type OutboxRow = {
  id: string;
  event_type: string;
  payload_version: number;
  payload: unknown;
};
type PaymentRow = {
  id: string;
  customer_id: string;
  order_id: string | null;
  branch_id: string;
  amount_vnd: string;
  method: string;
  kind: string;
  reverses_payment_id: string | null;
  reason: string | null;
  actor_user_id: string;
};

const actorOf = (key: Key, tenantId = w.ta) => ({
  tenantId,
  userId: w.actors[key].userId,
});
const paymentBody = (
  overrides: {
    branchId?: string;
    amountVnd?: number;
    method?: string;
    orderId?: string | null;
  } = {},
) => ({
  branchId: w.B,
  amountVnd: 100_000,
  method: 'cash',
  ...overrides,
});
const reverseBody = () => ({ reason: 'Goi 0912345678' });

async function failure(run: () => Promise<unknown>): Promise<AppException> {
  try {
    await run();
  } catch (error) {
    expect(error).toBeInstanceOf(AppException);
    if (!(error instanceof AppException)) throw error;
    return error;
  }
  throw new Error('EXPECTED_FAILURE');
}

async function expectFailure(run: () => Promise<unknown>, status: number, code: string) {
  const error = await failure(run);
  expect(error.getStatus()).toBe(status);
  expect(error.code).toBe(code);
}

async function query<T extends Record<string, unknown>>(statement: SQL) {
  return withTenant(w.ta, async (tx) => (await tx.execute<T>(statement)).rows);
}

async function counts(): Promise<Counts> {
  const [row] = await query<Counts>(sql`SELECT
    (SELECT count(*)::int FROM customer_payments) AS "payments",
    (SELECT count(*)::int FROM audit_logs) AS "audits",
    (SELECT count(*)::int FROM outbox_events) AS "outbox"`);
  return row!;
}

async function createOrder(customerId: string, branchId = w.B, priceVnd = 100_000) {
  const order = await orders.create(actorOf('owner'), customerId, {
    branchId,
    items: [{ kind: 'service', serviceId, unitPriceVnd: priceVnd }],
  });
  return order.id;
}

async function newCustomer(): Promise<string> {
  const id = uuidv7();
  await withTenant(w.ta, (tx) =>
    tx.execute(sql`INSERT INTO customers (id, tenant_id, source)
      VALUES (${id}, ${w.ta}, 'manual')`),
  );
  return id;
}

/** AuditWriter fake that writes for real, signals the holder pid, then waits for release. */
function gated(): { writer: AuditWriter; entered: Promise<number>; release: () => void } {
  const real = new AuditWriter();
  let onEntered!: (pid: number) => void;
  const entered = new Promise<number>((resolve) => {
    onEntered = resolve;
  });
  let onRelease!: () => void;
  const released = new Promise<void>((resolve) => {
    onRelease = resolve;
  });
  const writer = {
    record: async (tx: Tx, entry: Parameters<AuditWriter['record']>[1]) => {
      const recorded = await real.record(tx, entry);
      const { rows } = await tx.execute<{ pid: number }>(sql`SELECT pg_backend_pid() AS pid`);
      onEntered(rows[0]!.pid);
      await released;
      return recorded;
    },
  } as unknown as AuditWriter;
  return { writer, entered, release: onRelease };
}

async function waitBlockedBy(holderPid: number): Promise<void> {
  const deadline = Date.now() + 5_000;
  for (;;) {
    const [row] = await query<{ blocked: number }>(sql`SELECT count(*)::int AS "blocked"
      FROM pg_stat_activity
      WHERE ${holderPid}::int = ANY(pg_blocking_pids(pid))`);
    if ((row?.blocked ?? 0) > 0) return;
    if (Date.now() > deadline) throw new Error(`no session blocked by ${holderPid}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

beforeAll(async () => {
  w = await buildProfileWorld('customer-payment');
  service = new CustomerPaymentService(new AuditWriter());
  orders = new CustomerOrderService(new AuditWriter());
  serviceId = uuidv7();
  archivedBranchId = uuidv7();
  await withTenant(w.ta, async (tx) => {
    await tx.execute(sql`INSERT INTO services (id, tenant_id, name, duration_minutes, cleanup_minutes)
      VALUES (${serviceId}, ${w.ta}, ${`Payment service ${serviceId}`}, 30, 0)`);
    await tx.execute(sql`INSERT INTO branches (id, tenant_id, name, status, archived_at)
      VALUES (${archivedBranchId}, ${w.ta}, ${`Archived branch ${archivedBranchId}`},
        'archived', now())`);
    await tx.execute(sql`INSERT INTO role_permissions (tenant_id, role_id, permission_key, scope)
      SELECT tenant_id, role_id, 'customer.payment', 'branch'
      FROM user_branch_roles
      WHERE tenant_id = ${w.ta} AND user_id = ${w.actors.editB.userId}`);
  });
}, 60_000);

afterAll(async () => {
  await w?.server.app.close();
  await closeDatabase();
});

describe('CustomerPaymentService', () => {
  it.each([
    { key: 'owner' as const, customerKey: 'kB' as const },
    { key: 'mgrB' as const, customerKey: 'kB' as const },
    { key: 'saleB' as const, customerKey: 'kSale' as const },
  ])('$key records and reverses a payment on $customerKey', async ({ key, customerKey }) => {
    const customerId = w.k[customerKey];
    const recorded = await service.record(actorOf(key), customerId, paymentBody());
    expect(recorded).toMatchObject({
      orderId: null,
      branchId: w.B,
      branchName: 'Branch B',
      amountVnd: 100_000,
      method: 'cash',
      kind: 'payment',
      reversesPaymentId: null,
      reason: null,
      actorUserId: w.actors[key].userId,
      reversed: false,
    });

    const raw = 'Goi 0912345678';
    const reversal = await service.reverse(actorOf(key), customerId, recorded.id, { reason: raw });
    expect(reversal).toMatchObject({
      orderId: recorded.orderId,
      branchId: recorded.branchId,
      branchName: 'Branch B',
      amountVnd: recorded.amountVnd,
      method: recorded.method,
      kind: 'reversal',
      reversesPaymentId: recorded.id,
      actorUserId: w.actors[key].userId,
      reversed: false,
    });
    expect(reversal.reason).toBe(maskPhonesInText(raw));
    expect(reversal.reason).not.toContain('0912345678');

    const rows = await query<PaymentRow>(
      sql`SELECT id, customer_id, order_id, branch_id, amount_vnd::text AS amount_vnd, method,
          kind, reverses_payment_id, reason, actor_user_id
        FROM customer_payments WHERE id IN (${recorded.id}, ${reversal.id})
        ORDER BY kind`,
    );
    expect(rows).toHaveLength(2);
    const [paymentRow, reversalRow] = rows as [PaymentRow, PaymentRow];
    expect(paymentRow).toMatchObject({
      id: recorded.id,
      customer_id: customerId,
      order_id: null,
      branch_id: w.B,
      amount_vnd: '100000',
      method: 'cash',
      kind: 'payment',
      reverses_payment_id: null,
      reason: null,
      actor_user_id: w.actors[key].userId,
    });
    expect(reversalRow).toMatchObject({
      id: reversal.id,
      customer_id: customerId,
      order_id: null,
      branch_id: w.B,
      amount_vnd: '100000',
      method: 'cash',
      kind: 'reversal',
      reverses_payment_id: recorded.id,
      reason: raw,
      actor_user_id: w.actors[key].userId,
    });

    const original = await withTenant(w.ta, (tx) => readPayment(tx, recorded.id));
    expect(original.reversed).toBe(true);
  });

  it.each(['ktvB', 'doctor'] as const)(
    '%s gets 403 on record and reverse even with an invalid body',
    async (key) => {
      await expectFailure(() => service.record(actorOf(key), w.k.kB, {}), 403, 'PERMISSION_DENIED');
      await expectFailure(
        () => service.reverse(actorOf(key), w.k.kB, uuidv7(), {}),
        403,
        'PERMISSION_DENIED',
      );
    },
  );

  it('returns 404 outside the customer scope: saleB on kB, editB at C, editB on kC', async () => {
    await expectFailure(
      () => service.record(actorOf('saleB'), w.k.kB, paymentBody()),
      404,
      'NOT_FOUND',
    );
    await expectFailure(
      () => service.record(actorOf('editB'), w.k.kB, paymentBody({ branchId: w.C })),
      404,
      'NOT_FOUND',
    );
    await expectFailure(
      () => service.record(actorOf('editB'), w.k.kC, paymentBody()),
      404,
      'NOT_FOUND',
    );
    const onB = await service.record(actorOf('owner'), w.k.kB, paymentBody());
    await expectFailure(
      () => service.reverse(actorOf('saleB'), w.k.kB, onB.id, reverseBody()),
      404,
      'NOT_FOUND',
    );
  });

  it('lets editB record at B on kB and refuses reversing a payment taken at C', async () => {
    const recorded = await service.record(actorOf('editB'), w.k.kB, paymentBody());
    expect(recorded.branchId).toBe(w.B);
    const atC = await service.record(actorOf('owner'), w.k.kB, paymentBody({ branchId: w.C }));
    expect(atC.branchId).toBe(w.C);
    await expectFailure(
      () => service.reverse(actorOf('editB'), w.k.kB, atC.id, reverseBody()),
      404,
      'NOT_FOUND',
    );
  });

  it('returns 404 for tenant A ids from tenant B, kForeign and bad customer ids', async () => {
    const foreignActor = actorOf('ownerT2', w.tb);
    const randomPayment = uuidv7();
    await expectFailure(
      () => service.record(foreignActor, w.k.kB, paymentBody()),
      404,
      'NOT_FOUND',
    );
    await expectFailure(
      () => service.reverse(foreignActor, w.k.kB, randomPayment, reverseBody()),
      404,
      'NOT_FOUND',
    );
    await expectFailure(
      () => service.record(actorOf('owner'), w.k.kForeign, paymentBody()),
      404,
      'NOT_FOUND',
    );
    await expectFailure(
      () => service.reverse(actorOf('owner'), w.k.kForeign, randomPayment, reverseBody()),
      404,
      'NOT_FOUND',
    );
    for (const bad of ['bad', uuidv7()]) {
      await expectFailure(
        () => service.record(actorOf('owner'), bad, paymentBody()),
        404,
        'NOT_FOUND',
      );
      await expectFailure(
        () => service.reverse(actorOf('owner'), bad, randomPayment, reverseBody()),
        404,
        'NOT_FOUND',
      );
    }
  });

  it('returns 404 for unknown, malformed or another customer payment ids and cross-tenant ids', async () => {
    const onB = await service.record(actorOf('owner'), w.k.kB, paymentBody());
    const onC = await service.record(actorOf('owner'), w.k.kC, paymentBody({ branchId: w.C }));
    for (const paymentId of [uuidv7(), 'bad', onC.id]) {
      await expectFailure(
        () => service.reverse(actorOf('owner'), w.k.kB, paymentId, reverseBody()),
        404,
        'NOT_FOUND',
      );
    }
    await expectFailure(
      () => service.reverse(actorOf('ownerT2', w.tb), w.k.kForeign, onB.id, reverseBody()),
      404,
      'NOT_FOUND',
    );
  });

  it('refuses reversing twice and reversing a reversal with 409 codes', async () => {
    const recorded = await service.record(actorOf('owner'), w.k.kB, paymentBody());
    const reversal = await service.reverse(actorOf('owner'), w.k.kB, recorded.id, reverseBody());
    await expectFailure(
      () => service.reverse(actorOf('owner'), w.k.kB, recorded.id, reverseBody()),
      409,
      'PAYMENT_ALREADY_REVERSED',
    );
    await expectFailure(
      () => service.reverse(actorOf('owner'), w.k.kB, reversal.id, reverseBody()),
      409,
      'PAYMENT_NOT_REVERSIBLE',
    );
  });

  it('maps order mismatches to 422 ORDER_CUSTOMER_MISMATCH', async () => {
    const orderC = await createOrder(w.k.kC, w.C);
    for (const orderId of [orderC, uuidv7()]) {
      await expectFailure(
        () => service.record(actorOf('owner'), w.k.kB, paymentBody({ orderId })),
        422,
        'ORDER_CUSTOMER_MISMATCH',
      );
    }
  });

  it('refuses recording on a cancelled order but reverses its earlier payment', async () => {
    const order = await createOrder(w.k.kB);
    const recorded = await service.record(
      actorOf('owner'),
      w.k.kB,
      paymentBody({ orderId: order }),
    );
    await orders.cancel(actorOf('owner'), w.k.kB, order, { reason: 'Cancelled' });
    await expectFailure(
      () => service.record(actorOf('owner'), w.k.kB, paymentBody({ orderId: order })),
      409,
      'ORDER_NOT_EDITABLE',
    );
    const reversal = await service.reverse(actorOf('owner'), w.k.kB, recorded.id, reverseBody());
    expect(reversal.orderId).toBe(order);
  });

  it('maps an archived branch to 422 BRANCH_UNAVAILABLE', async () => {
    await expectFailure(
      () => service.record(actorOf('owner'), w.k.kB, paymentBody({ branchId: archivedBranchId })),
      422,
      'BRANCH_UNAVAILABLE',
    );
  });

  it('stores the order owner (merged profile) on the payment, audit and reversal', async () => {
    const mergedOrderId = uuidv7();
    await withTenant(w.ta, (tx) =>
      tx.execute(sql`INSERT INTO customer_orders (id, tenant_id, customer_id, branch_id, created_by)
        VALUES (${mergedOrderId}, ${w.ta}, ${w.k.kMerged}, ${w.B}, ${w.actors.owner.userId})`),
    );
    const recorded = await service.record(
      actorOf('owner'),
      w.k.kB,
      paymentBody({ orderId: mergedOrderId }),
    );
    expect(recorded.orderId).toBe(mergedOrderId);
    const [paymentRow] = await query<{ customer_id: string }>(
      sql`SELECT customer_id FROM customer_payments WHERE id = ${recorded.id}`,
    );
    expect(paymentRow?.customer_id).toBe(w.k.kMerged);
    const [recordedAudit] = await query<AuditRow>(
      sql`SELECT id, outbox_event_id, action, actor_kind, actor_id, object_type, object_id,
          before, after FROM audit_logs
        WHERE object_id = ${recorded.id} AND action = 'customer.payment_recorded'`,
    );
    expect(recordedAudit?.after).toEqual({
      customerId: w.k.kMerged,
      branchId: w.B,
      orderId: mergedOrderId,
      amountVnd: 100_000,
      method: 'cash',
    });

    const reversal = await service.reverse(actorOf('owner'), w.k.kB, recorded.id, reverseBody());
    const [reversalRow] = await query<{ customer_id: string }>(
      sql`SELECT customer_id FROM customer_payments WHERE id = ${reversal.id}`,
    );
    expect(reversalRow?.customer_id).toBe(w.k.kMerged);
    const [reversalAudit] = await query<AuditRow>(
      sql`SELECT id, outbox_event_id, action, actor_kind, actor_id, object_type, object_id,
          before, after FROM audit_logs
        WHERE object_id = ${reversal.id} AND action = 'customer.payment_reversed'`,
    );
    expect(reversalAudit?.after).toEqual({
      customerId: w.k.kMerged,
      branchId: w.B,
      orderId: mergedOrderId,
      amountVnd: 100_000,
      method: 'cash',
      reversesPaymentId: recorded.id,
    });
  });

  it('writes exact audit and outbox payloads without the raw reason, and masks the returned reason', async () => {
    const reason = 'Goi 0912345678';
    const order = await createOrder(w.k.kB);
    const before = await counts();
    const recorded = await service.record(
      actorOf('owner'),
      w.k.kB,
      paymentBody({ orderId: order, amountVnd: 250_000, method: 'transfer' }),
    );
    const afterRecord = await counts();
    expect(afterRecord.audits - before.audits).toBe(1);
    expect(afterRecord.outbox - before.outbox).toBe(1);
    const reversal = await service.reverse(actorOf('owner'), w.k.kB, recorded.id, { reason });
    const afterReverse = await counts();
    expect(afterReverse.audits - afterRecord.audits).toBe(1);
    expect(afterReverse.outbox - afterRecord.outbox).toBe(1);

    const expectedRecorded = {
      customerId: w.k.kB,
      branchId: w.B,
      orderId: order,
      amountVnd: 250_000,
      method: 'transfer',
    };
    const [recordedAudit] = await query<AuditRow>(
      sql`SELECT id, outbox_event_id, action, actor_kind, actor_id, object_type, object_id,
          before, after FROM audit_logs
        WHERE object_id = ${recorded.id} AND action = 'customer.payment_recorded'`,
    );
    expect(recordedAudit).toMatchObject({
      action: 'customer.payment_recorded',
      actor_kind: 'user',
      actor_id: w.actors.owner.userId,
      object_type: 'customer_payment',
      object_id: recorded.id,
    });
    expect(recordedAudit!.before).toBeNull();
    expect(recordedAudit!.after).toEqual(expectedRecorded);

    const expectedReversed = {
      customerId: w.k.kB,
      branchId: w.B,
      orderId: order,
      amountVnd: 250_000,
      method: 'transfer',
      reversesPaymentId: recorded.id,
    };
    const [reversedAudit] = await query<AuditRow>(
      sql`SELECT id, outbox_event_id, action, actor_kind, actor_id, object_type, object_id,
          before, after FROM audit_logs
        WHERE object_id = ${reversal.id} AND action = 'customer.payment_reversed'`,
    );
    expect(reversedAudit).toMatchObject({
      action: 'customer.payment_reversed',
      actor_kind: 'user',
      actor_id: w.actors.owner.userId,
      object_type: 'customer_payment',
      object_id: reversal.id,
    });
    expect(reversedAudit!.before).toBeNull();
    expect(reversedAudit!.after).toEqual(expectedReversed);

    const recordedEvents = await query<OutboxRow>(
      sql`SELECT id, event_type, payload_version, payload FROM outbox_events
        WHERE id = ${recordedAudit!.outbox_event_id}`,
    );
    expect(recordedEvents).toHaveLength(1);
    expect(recordedEvents[0]).toMatchObject({
      event_type: 'audit.customer.payment_recorded',
      payload_version: 1,
    });
    expect(recordedEvents[0]!.payload).toEqual({
      action: 'customer.payment_recorded',
      actor: { kind: 'user', id: w.actors.owner.userId },
      object: { type: 'customer_payment', id: recorded.id },
      before: null,
      after: expectedRecorded,
    });

    const reversedEvents = await query<OutboxRow>(
      sql`SELECT id, event_type, payload_version, payload FROM outbox_events
        WHERE id = ${reversedAudit!.outbox_event_id}`,
    );
    expect(reversedEvents).toHaveLength(1);
    expect(reversedEvents[0]).toMatchObject({
      event_type: 'audit.customer.payment_reversed',
      payload_version: 1,
    });
    expect(reversedEvents[0]!.payload).toEqual({
      action: 'customer.payment_reversed',
      actor: { kind: 'user', id: w.actors.owner.userId },
      object: { type: 'customer_payment', id: reversal.id },
      before: null,
      after: expectedReversed,
    });

    for (const value of [recordedAudit, reversedAudit, recordedEvents[0], reversedEvents[0]]) {
      const text = JSON.stringify(value);
      expect(text).not.toContain('0912345678');
      expect(text).not.toContain('Goi');
    }

    const masked = maskPhonesInText(reason);
    expect(masked).not.toContain('0912345678');
    expect(reversal.reason).toBe(masked);
    expect(JSON.stringify(reversal)).not.toContain('0912345678');
    const [stored] = await query<{ reason: string }>(
      sql`SELECT reason FROM customer_payments WHERE id = ${reversal.id}`,
    );
    expect(stored?.reason).toBe(reason);
  });

  it('leaves payment, audit and outbox counts unchanged on refused calls', async () => {
    const recorded = await service.record(actorOf('owner'), w.k.kB, paymentBody());
    await service.reverse(actorOf('owner'), w.k.kB, recorded.id, reverseBody());
    const orderC = await createOrder(w.k.kC, w.C);
    const before = await counts();
    await expectFailure(
      () => service.reverse(actorOf('owner'), w.k.kB, recorded.id, reverseBody()),
      409,
      'PAYMENT_ALREADY_REVERSED',
    );
    await expectFailure(
      () => service.record(actorOf('owner'), w.k.kB, paymentBody({ orderId: orderC })),
      422,
      'ORDER_CUSTOMER_MISMATCH',
    );
    await expectFailure(
      () => service.record(actorOf('owner'), w.k.kB, paymentBody({ branchId: archivedBranchId })),
      422,
      'BRANCH_UNAVAILABLE',
    );
    await expectFailure(
      () => service.reverse(actorOf('owner'), w.k.kB, uuidv7(), reverseBody()),
      404,
      'NOT_FOUND',
    );
    expect(await counts()).toEqual(before);
  });

  it('rolls back the payment and reversal when the audit writer throws', async () => {
    let attempts = 0;
    const failing = {
      record: async (): Promise<never> => {
        attempts += 1;
        throw new Error('AUDIT_STUB');
      },
    } as unknown as AuditWriter;
    const failingService = new CustomerPaymentService(failing);

    const beforeRecord = await counts();
    await expect(failingService.record(actorOf('owner'), w.k.kB, paymentBody())).rejects.toThrow(
      'AUDIT_STUB',
    );
    expect(attempts).toBe(1);
    expect(await counts()).toEqual(beforeRecord);

    const recorded = await service.record(actorOf('owner'), w.k.kB, paymentBody());
    const beforeReverse = await counts();
    await expect(
      failingService.reverse(actorOf('owner'), w.k.kB, recorded.id, reverseBody()),
    ).rejects.toThrow('AUDIT_STUB');
    expect(attempts).toBe(2);
    expect(await counts()).toEqual(beforeReverse);
    const original = await withTenant(w.ta, (tx) => readPayment(tx, recorded.id));
    expect(original.reversed).toBe(false);
  });

  it('serializes two reversals: the loser gets 409 and only one reversal is stored', async () => {
    const recorded = await service.record(actorOf('owner'), w.k.kB, paymentBody());
    const gate = gated();
    const gatedService = new CustomerPaymentService(gate.writer);
    const first = gatedService.reverse(actorOf('owner'), w.k.kB, recorded.id, reverseBody());
    let second: Promise<AppException | 'ok'> | undefined;
    try {
      const holderPid = await gate.entered;
      second = service.reverse(actorOf('owner'), w.k.kB, recorded.id, reverseBody()).then(
        () => 'ok' as const,
        (error: unknown): AppException => error as AppException,
      );
      await waitBlockedBy(holderPid);
    } finally {
      gate.release();
    }
    const firstResult = await first;
    expect(firstResult.kind).toBe('reversal');
    const outcome = await second!;
    expect(outcome).toBeInstanceOf(AppException);
    const error = outcome as AppException;
    expect(error.getStatus()).toBe(409);
    expect(error.code).toBe('PAYMENT_ALREADY_REVERSED');

    const reversals = await query<{ id: string }>(
      sql`SELECT id FROM customer_payments WHERE reverses_payment_id = ${recorded.id}`,
    );
    expect(reversals).toHaveLength(1);
    expect(reversals[0]!.id).toBe(firstResult.id);
    const audits = await query<{ id: string; outbox_event_id: string }>(
      sql`SELECT id, outbox_event_id FROM audit_logs
          WHERE action = 'customer.payment_reversed'
            AND after ->> 'reversesPaymentId' = ${recorded.id}`,
    );
    expect(audits).toHaveLength(1);
    const outbox = await query<{ id: string }>(
      sql`SELECT id FROM outbox_events WHERE id = ${audits[0]!.outbox_event_id}`,
    );
    expect(outbox).toHaveLength(1);
  }, 15_000);

  it('serializes two payments on one order: the second waits for the first, both succeed', async () => {
    const customerId = await newCustomer();
    const totalVnd = 300_000;
    const order = await createOrder(customerId, w.B, totalVnd);
    const gate = gated();
    const gatedService = new CustomerPaymentService(gate.writer);
    const first = gatedService.record(
      actorOf('owner'),
      customerId,
      paymentBody({ orderId: order, amountVnd: 120_000 }),
    );
    let second: ReturnType<CustomerPaymentService['record']> | undefined;
    try {
      const holderPid = await gate.entered;
      second = service.record(
        actorOf('owner'),
        customerId,
        paymentBody({ orderId: order, amountVnd: 80_000, method: 'transfer' }),
      );
      await waitBlockedBy(holderPid);
    } finally {
      gate.release();
    }
    const firstResult = await first;
    expect(firstResult.kind).toBe('payment');
    const secondResult = await second!;
    expect(secondResult.kind).toBe('payment');

    const rows = await query<{ id: string }>(
      sql`SELECT id FROM customer_payments WHERE order_id = ${order}`,
    );
    expect(rows).toHaveLength(2);
    const audits = await query<{ id: string }>(
      sql`SELECT id FROM audit_logs
          WHERE action = 'customer.payment_recorded' AND after ->> 'orderId' = ${order}`,
    );
    expect(audits).toHaveLength(2);
    const balance = await withTenant(w.ta, async (tx) => {
      const effective = await permissionsOf(tx, w.actors.owner.userId);
      return customerBalance(tx, customerAccessOf(effective, w.actors.owner.userId), customerId);
    });
    expect(balance.debtVnd).toBe(totalVnd - 120_000 - 80_000);
  }, 15_000);

  it('refuses recording when a concurrent cancel commits first', async () => {
    const order = await createOrder(w.k.kB);
    const gate = gated();
    const gatedOrders = new CustomerOrderService(gate.writer);
    const cancelling = gatedOrders.cancel(actorOf('owner'), w.k.kB, order, {
      reason: 'Race cancel',
    });
    let recording: Promise<AppException | 'ok'> | undefined;
    try {
      const holderPid = await gate.entered;
      recording = service.record(actorOf('owner'), w.k.kB, paymentBody({ orderId: order })).then(
        () => 'ok' as const,
        (error: unknown): AppException => error as AppException,
      );
      await waitBlockedBy(holderPid);
    } finally {
      gate.release();
    }
    const cancelled = await cancelling;
    expect(cancelled.status).toBe('cancelled');
    const outcome = await recording!;
    expect(outcome).toBeInstanceOf(AppException);
    const error = outcome as AppException;
    expect(error.getStatus()).toBe(409);
    expect(error.code).toBe('ORDER_NOT_EDITABLE');
    const rows = await query<{ id: string }>(
      sql`SELECT id FROM customer_payments WHERE order_id = ${order}`,
    );
    expect(rows).toEqual([]);
  }, 15_000);

  it('denies saleB record after customer.payment is deleted (403)', async () => {
    await withTenant(w.ta, (tx) =>
      tx.execute(sql`DELETE FROM role_permissions
        WHERE tenant_id = ${w.ta} AND permission_key = 'customer.payment'
          AND role_id = (
            SELECT role_id FROM user_branch_roles
            WHERE tenant_id = ${w.ta} AND user_id = ${w.actors.saleB.userId}
          )`),
    );
    await expectFailure(
      () => service.record(actorOf('saleB'), w.k.kSale, paymentBody()),
      403,
      'PERMISSION_DENIED',
    );
  });
});
