// S33-01d (Q-106): the money of an order behind converted package sessions, against real spa_app and
// RLS. Conversions here are worth 0 (postGrant returns null): the locks must hold for those too.
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { lockCustomerBilling } from '../../src/modules/customer/billing/customer-balance-ledger.repository.js';
import {
  applyCredit,
  cancelOrder,
  insertOrder,
  reversePayment,
} from '../../src/modules/customer/billing/customer-billing.repository.js';
import {
  orderHasOpenConversion,
  packageOrderPaid,
} from '../../src/modules/customer/billing/package-conversion-order.repository.js';
import {
  applyAutoUsage,
  convertSessions,
  reverseConversion,
  useSession,
} from '../../src/modules/customer/packages/customer-package-ledger.repository.js';
import { closeDatabase, type Tx } from '../../src/platform/db/index.js';
import { asOwnerTenant } from '../support/bare-tenant-fixture.js';
import {
  type BalanceWorld,
  balanceWorld,
  cash,
  inTenant,
  makeOrder,
  mergeIntoKept,
  rawGrant,
  rows,
} from './customer-balance-fixture.js';

afterAll(closeDatabase);

const PRICE = 300_000;
type Pack = { id: string; itemId: string };

/** A package of ten sessions, on no order yet. */
async function pack(w: BalanceWorld, customerId = w.kept): Promise<Pack> {
  const id = uuidv7();
  const itemId = uuidv7();
  await inTenant(w, async (tx) => {
    await tx.execute(sql`INSERT INTO customer_packages (id, tenant_id, customer_id, title, created_by)
      VALUES (${id}, ${w.tenantId}, ${customerId}, 'Package', ${w.userId})`);
    await tx.execute(sql`INSERT INTO customer_package_items
      (id, tenant_id, package_id, service_id, sessions_included)
      VALUES (${itemId}, ${w.tenantId}, ${id}, ${w.serviceId}, 10)`);
  });
  return { id, itemId };
}

async function sell(w: BalanceWorld, p: Pack, unitPriceVnd = PRICE, customerId = w.kept) {
  const result = await inTenant(w, (tx) =>
    insertOrder(tx, w.access, {
      customerId,
      branchId: w.branchId,
      items: [{ kind: 'package' as const, customerPackageId: p.id, unitPriceVnd }],
    }),
  );
  if (!result.ok) throw new Error(`seed sale failed: ${result.code}`);
  return result.orderId;
}

/** A package sold on one order that is fully paid in cash. */
async function soldAndPaid(w: BalanceWorld) {
  const p = await pack(w);
  const orderId = await sell(w, p);
  const paymentId = await cash(w, orderId, PRICE);
  return { p, orderId, paymentId };
}

const paid = (w: BalanceWorld, packageId: string) =>
  inTenant(w, (tx) => packageOrderPaid(tx, w.kept, packageId));
const cancel = (w: BalanceWorld, orderId: string) =>
  inTenant(w, (tx) =>
    cancelOrder(tx, w.access, { customerId: w.kept, orderId, reason: 'Mistake' }),
  );
const reverse = (w: BalanceWorld, paymentId: string) =>
  inTenant(w, (tx) =>
    reversePayment(tx, w.access, { customerId: w.kept, paymentId, reason: 'Mistake' }),
  );

async function convert(w: BalanceWorld, p: Pack, sessions = 1): Promise<string> {
  const result = await inTenant(w, (tx) =>
    convertSessions(tx, {
      packageId: p.id,
      itemId: p.itemId,
      sessions,
      reason: 'Convert',
      actorUserId: w.userId,
      postGrant: () => Promise.resolve(null),
    }),
  );
  if (!result.ok) throw new Error(`seed conversion failed: ${result.code}`);
  return result.usageId;
}

async function undo(w: BalanceWorld, p: Pack, usageId: string): Promise<void> {
  const result = await inTenant(w, (tx) =>
    reverseConversion(tx, {
      packageId: p.id,
      usageId,
      reason: 'Mistake',
      actorUserId: w.userId,
      closeGrant: () => Promise.reject(new Error('no grant to close')),
    }),
  );
  if (!result.ok) throw new Error(`seed undo failed: ${result.code}`);
}

/** Every order, ledger and usage row of the tenant. */
const snapshot = async (w: BalanceWorld) => ({
  orders: await rows(w, sql`SELECT * FROM customer_orders ORDER BY id`),
  payments: await rows(w, sql`SELECT * FROM customer_payments ORDER BY id`),
  usages: await rows(w, sql`SELECT * FROM customer_package_usages ORDER BY id`),
});

describe('packageOrderPaid', () => {
  it.each([
    { name: 'paid in full', amounts: [PRICE], expected: true },
    { name: 'paid in two parts', amounts: [100_000, PRICE - 100_000], expected: true },
    { name: 'overpaid', amounts: [PRICE + 50_000], expected: true },
    { name: 'one dong short', amounts: [PRICE - 1], expected: false },
    { name: 'not paid', amounts: [], expected: false },
  ])('$name: $expected', async ({ amounts, expected }) => {
    const w = await balanceWorld();
    const p = await pack(w);
    const orderId = await sell(w, p);
    for (const amount of amounts) await cash(w, orderId, amount);
    expect(await paid(w, p.id)).toBe(expected);
  });

  it('is false again once the payment is reversed', async () => {
    const w = await balanceWorld();
    const { p, paymentId } = await soldAndPaid(w);
    expect(await paid(w, p.id)).toBe(true);
    expect(await reverse(w, paymentId)).toMatchObject({ ok: true });
    expect(await paid(w, p.id)).toBe(false);
  });

  it('counts an order paid with granted balance', async () => {
    const w = await balanceWorld();
    const p = await pack(w);
    const orderId = await sell(w, p);
    await rawGrant(w, { expiresOn: null, amountVnd: PRICE });
    // The balance pays only what is spent on the order.
    expect(await paid(w, p.id)).toBe(false);
    const applied = await inTenant(w, (tx) =>
      applyCredit(tx, w.access, {
        customerId: w.kept,
        orderId,
        branchId: w.branchId,
        amountVnd: PRICE,
      }),
    );
    expect(applied).toMatchObject({ ok: true });
    expect(await paid(w, p.id)).toBe(true);
  });

  it('counts an order of 0 dong as paid', async () => {
    const w = await balanceWorld();
    const p = await pack(w);
    await sell(w, p, 0);
    expect(await paid(w, p.id)).toBe(true);
  });

  it('is false for a package on no order, whatever else the customer paid', async () => {
    const w = await balanceWorld();
    const p = await pack(w);
    await cash(w, await makeOrder(w, PRICE), PRICE);
    await cash(w, null, PRICE);
    expect(await paid(w, p.id)).toBe(false);
  });

  it('is false when the only order was cancelled, even with its payment kept', async () => {
    const w = await balanceWorld();
    const { p, orderId } = await soldAndPaid(w);
    expect(await cancel(w, orderId)).toMatchObject({ ok: true });
    expect(await paid(w, p.id)).toBe(false);
  });

  it('looks at the new order after a cancelled one', async () => {
    const w = await balanceWorld();
    const { p, orderId } = await soldAndPaid(w);
    expect(await cancel(w, orderId)).toMatchObject({ ok: true });
    const again = await sell(w, p);
    expect(await paid(w, p.id)).toBe(false);
    await cash(w, again, PRICE);
    expect(await paid(w, p.id)).toBe(true);
  });

  it('follows an order of a profile merged into the kept customer', async () => {
    const w = await balanceWorld();
    const p = await pack(w, w.merged);
    const orderId = await sell(w, p, PRICE, w.merged);
    await cash(w, orderId, PRICE - 1, w.merged);
    await mergeIntoKept(w);
    expect(await paid(w, p.id)).toBe(false);
    await cash(w, orderId, 1);
    expect(await paid(w, p.id)).toBe(true);
  });

  it('never sees the order of another customer or another tenant', async () => {
    const w = await balanceWorld();
    const other = await balanceWorld();
    const { p } = await soldAndPaid(w);
    expect(await paid(other, p.id)).toBe(false);
    expect(await inTenant(other, (tx) => packageOrderPaid(tx, w.kept, p.id))).toBe(false);
    expect(await inTenant(w, (tx) => packageOrderPaid(tx, w.merged, p.id))).toBe(false);
  });
});

describe('cancelOrder with converted sessions', () => {
  const REFUSED = { ok: false, code: 'ORDER_NOT_EDITABLE' };

  it('refuses while a conversion is open and writes nothing', async () => {
    const w = await balanceWorld();
    const { p, orderId } = await soldAndPaid(w);
    await convert(w, p, 3);
    const before = await snapshot(w);
    expect(await cancel(w, orderId)).toEqual(REFUSED);
    expect(await snapshot(w)).toEqual(before);
  });

  it('cancels only after every conversion is undone', async () => {
    const w = await balanceWorld();
    const { p, orderId } = await soldAndPaid(w);
    const first = await convert(w, p, 2);
    const second = await convert(w, p, 1);
    await undo(w, p, first);
    expect(await cancel(w, orderId)).toEqual(REFUSED);
    await undo(w, p, second);
    expect(await cancel(w, orderId)).toMatchObject({ ok: true });
  });

  it('still cancels an order whose sessions were only used', async () => {
    const w = await balanceWorld();
    const { p, orderId } = await soldAndPaid(w);
    const used = await inTenant(w, (tx) =>
      useSession(tx, {
        packageId: p.id,
        itemId: p.itemId,
        reason: 'Manual',
        actorUserId: w.userId,
      }),
    );
    expect(used).toMatchObject({ ok: true });
    const appointmentId = await completedAppointment(w);
    expect(await inTenant(w, (tx) => applyAutoUsage(tx, appointmentId))).toMatchObject({
      status: 'used',
      packageId: p.id,
    });
    expect(await cancel(w, orderId)).toMatchObject({ ok: true });
  });

  it('leaves the other orders of the customer alone', async () => {
    const w = await balanceWorld();
    const { p, orderId } = await soldAndPaid(w);
    const sibling = await soldAndPaid(w);
    const service = await makeOrder(w, 100_000);
    await convert(w, p);
    expect(await inTenant(w, (tx) => orderHasOpenConversion(tx, orderId))).toBe(true);
    expect(await cancel(w, sibling.orderId)).toMatchObject({ ok: true });
    expect(await cancel(w, service)).toMatchObject({ ok: true });
    expect(await cancel(w, orderId)).toEqual(REFUSED);
  });
});

/** A visit completed an hour from now, so it is later than the package it uses. */
async function completedAppointment(w: BalanceWorld): Promise<string> {
  const id = uuidv7();
  const at = new Date(Date.now() + 3_600_000).toISOString();
  await inTenant(w, async (tx) => {
    await tx.execute(sql`INSERT INTO branch_services (tenant_id, branch_id, service_id)
      VALUES (${w.tenantId}, ${w.branchId}, ${w.serviceId})`);
    await tx.execute(sql`INSERT INTO branch_performers (tenant_id, branch_id, user_id)
      VALUES (${w.tenantId}, ${w.branchId}, ${w.userId})`);
  });
  await asOwnerTenant(w.tenantId, async (client) => {
    await client.query(
      `INSERT INTO appointments (id, tenant_id, customer_id, branch_id, service_id,
         performer_user_id, starts_at, ends_at, blocked_until, status, source, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7::timestamptz - interval '1 hour', $7::timestamptz,
         $7::timestamptz, 'completed', 'staff', $6)`,
      [id, w.tenantId, w.kept, w.branchId, w.serviceId, w.userId, at],
    );
    await client.query(
      `INSERT INTO appointment_status_history
         (id, tenant_id, appointment_id, from_status, to_status, actor_kind, created_at)
       VALUES ($1, $2, $3, 'in_progress', 'completed', 'system', $4::timestamptz)`,
      [uuidv7(), w.tenantId, id, at],
    );
  });
  return id;
}

describe('reversePayment with converted sessions', () => {
  it('keeps the money of the order until the conversion is undone', async () => {
    const w = await balanceWorld();
    const { p, paymentId } = await soldAndPaid(w);
    const usageId = await convert(w, p, 2);
    const before = await snapshot(w);
    expect(await reverse(w, paymentId)).toEqual({ ok: false, code: 'PAYMENT_NOT_REVERSIBLE' });
    expect(await snapshot(w)).toEqual(before);
    await undo(w, p, usageId);
    expect(await reverse(w, paymentId)).toMatchObject({ ok: true, amountVnd: PRICE });
  });

  it('gives back a mistyped payment while the order stays fully paid (Q-107)', async () => {
    const w = await balanceWorld();
    const p = await pack(w);
    const orderId = await sell(w, p);
    const wrong = await cash(w, orderId, PRICE * 10);
    const usageId = await convert(w, p);
    const refused = { ok: false, code: 'PAYMENT_NOT_REVERSIBLE' };
    expect(await reverse(w, wrong)).toEqual(refused);
    const right = await cash(w, orderId, PRICE);
    expect(await reverse(w, wrong)).toMatchObject({ ok: true, amountVnd: PRICE * 10 });
    expect(await reverse(w, right)).toEqual(refused);
    await undo(w, p, usageId);
    expect(await reverse(w, right)).toMatchObject({ ok: true, amountVnd: PRICE });
  });

  it('gives back the payment of a cancelled order after the package was sold again', async () => {
    const w = await balanceWorld();
    const { p, orderId, paymentId } = await soldAndPaid(w);
    expect(await cancel(w, orderId)).toMatchObject({ ok: true });
    const again = await sell(w, p);
    const newPayment = await cash(w, again, PRICE);
    await convert(w, p);
    expect(await reverse(w, paymentId)).toMatchObject({ ok: true, orderId });
    expect(await reverse(w, newPayment)).toEqual({ ok: false, code: 'PAYMENT_NOT_REVERSIBLE' });
  });
});

describe('a conversion racing the money of its order', () => {
  /** As the conversion route does: the payment check runs in postGrant, under the package lock. */
  const convertIfPaid = (w: BalanceWorld, p: Pack) =>
    inTenant(w, (tx) =>
      convertSessions(tx, {
        packageId: p.id,
        itemId: p.itemId,
        sessions: 1,
        reason: 'Convert',
        actorUserId: w.userId,
        postGrant: async () => {
          if (!(await packageOrderPaid(tx, w.kept, p.id))) throw new Error('UNPAID');
          return null;
        },
      }),
    ).catch((error: unknown) => {
      // Anything else (a deadlock, say) fails the test.
      if (error instanceof Error && error.message === 'UNPAID') return { ok: false as const };
      throw error;
    });

  it.each([
    { name: 'cancelOrder', code: 'ORDER_NOT_EDITABLE' },
    { name: 'reversePayment', code: 'PAYMENT_NOT_REVERSIBLE' },
  ])('lets exactly one of a conversion and $name through', async ({ name, code }) => {
    const w = await balanceWorld();
    for (let round = 0; round < 5; round += 1) {
      const { p, orderId, paymentId } = await soldAndPaid(w);
      const [conversion, money] = await Promise.all([
        convertIfPaid(w, p),
        name === 'cancelOrder' ? cancel(w, orderId) : reverse(w, paymentId),
      ]);
      expect([conversion.ok, money.ok].filter(Boolean)).toHaveLength(1);
      if (!money.ok) expect(money.code).toBe(code);
      const [usage] = await rows<{ n: number }>(
        w,
        sql`SELECT count(*)::int AS n FROM customer_package_usages WHERE package_id = ${p.id}`,
      );
      expect(usage!.n).toBe(conversion.ok ? 1 : 0);
    }
  });

  /** Runs `work` in a transaction that then stays open until `release`. */
  async function hold<T>(w: BalanceWorld, work: (tx: Tx) => Promise<T>) {
    let release!: () => void;
    let ready!: (pid: number) => void;
    const released = new Promise<void>((resolve) => (release = resolve));
    const held = new Promise<number>((resolve) => (ready = resolve));
    const done = inTenant(w, async (tx) => {
      const result = await work(tx);
      const pid = await tx.execute<{ pid: number }>(sql`SELECT pg_backend_pid() AS pid`);
      ready(pid.rows[0]!.pid);
      await released;
      return result;
    });
    const pid = await Promise.race([
      held,
      done.then((): never => {
        throw new Error('the transaction ended before it was held');
      }),
    ]);
    return { pid, release, done };
  }
  const blockedBy = (w: BalanceWorld, pid: number) =>
    vi.waitFor(
      async () => {
        const [row] = await rows<{ n: number }>(
          w,
          sql`SELECT count(*)::int AS n FROM pg_stat_activity
            WHERE usename = current_user AND wait_event_type = 'Lock'
              AND ${pid}::int = ANY(pg_blocking_pids(pid))`,
        );
        expect(row!.n).toBeGreaterThan(0);
      },
      { timeout: 5000, interval: 20 },
    );

  it('makes a reversal wait for a conversion when a merge gave them different billing locks', async () => {
    const w = await balanceWorld();
    const p = await pack(w, w.merged);
    const orderId = await sell(w, p, PRICE, w.merged);
    const paymentId = await cash(w, orderId, PRICE, w.merged);
    // The reversal has resolved its customer before the merge and waits for that billing lock.
    const gate = await hold(w, (tx) => lockCustomerBilling(tx, w.merged));
    const reversal = inTenant(w, (tx) =>
      reversePayment(tx, w.access, { customerId: w.merged, paymentId, reason: 'Mistake' }),
    );
    const open: (() => void)[] = [gate.release];
    try {
      await blockedBy(w, gate.pid);
      await mergeIntoKept(w);
      // The conversion runs for the kept customer, under the other billing lock.
      const conversion = await hold(w, (tx) =>
        convertSessions(tx, {
          packageId: p.id,
          itemId: p.itemId,
          sessions: 1,
          reason: 'Convert',
          actorUserId: w.userId,
          postGrant: async () => {
            expect(await packageOrderPaid(tx, w.kept, p.id)).toBe(true);
            return null;
          },
        }),
      );
      open.push(conversion.release);
      gate.release();
      await blockedBy(w, conversion.pid);
      conversion.release();
      expect(await conversion.done).toMatchObject({ ok: true });
      expect(await reversal).toEqual({ ok: false, code: 'PAYMENT_NOT_REVERSIBLE' });
    } finally {
      for (const release of open) release();
      await Promise.allSettled([gate.done, reversal]);
    }
  });

  it('makes a reversal wait for another reversal of the order under a different billing lock', async () => {
    const w = await balanceWorld();
    const p = await pack(w, w.merged);
    const orderId = await sell(w, p, PRICE, w.merged);
    const first = await cash(w, orderId, PRICE, w.merged);
    const second = await cash(w, orderId, PRICE, w.merged);
    await convert(w, p);
    // This reversal has resolved its customer before the merge and waits for that billing lock.
    const gate = await hold(w, (tx) => lockCustomerBilling(tx, w.merged));
    const late = inTenant(w, (tx) =>
      reversePayment(tx, w.access, {
        customerId: w.merged,
        paymentId: first,
        reason: 'Mistake',
      }),
    );
    const open: (() => void)[] = [gate.release];
    try {
      await blockedBy(w, gate.pid);
      await mergeIntoKept(w);
      // The other one runs for the kept customer and holds the order row.
      const early = await hold(w, (tx) =>
        reversePayment(tx, w.access, { customerId: w.kept, paymentId: second, reason: 'Mistake' }),
      );
      open.push(early.release);
      gate.release();
      await blockedBy(w, early.pid);
      early.release();
      expect(await early.done).toMatchObject({ ok: true, orderId });
      // One payment is left: it must see that, not the two it could have read before waiting.
      expect(await late).toEqual({ ok: false, code: 'PAYMENT_NOT_REVERSIBLE' });
    } finally {
      for (const release of open) release();
      await Promise.allSettled([gate.done, late]);
    }
  });
});
