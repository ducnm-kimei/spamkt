// S33-04a: POST /customers/:id/balance-adjustments and .../:gid/void over real HTTP, spa_app under RLS
// (V1, V12; CLAUDE.md invariants 1, 2, 7, 8, 11). Balance added with a reason is not money
// collected; it can be voided once, and only while nobody has spent it. editB holds customer.refund
// at branch B until the last test. No external service.
import {
  balanceAdjustmentSchema,
  billingSummarySchema,
  customerOrderSchema,
  customerPackageSaleSchema,
  PLAN_FEATURE_CUSTOMER_APP,
} from '@spamkt/shared';
import { sql, type SQL } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closeDatabase, withTenant } from '../../src/platform/db/index.js';
import { insertSubscription } from '../support/bare-tenant-fixture.js';
import { createTestPlan } from '../support/provisioned-tenant-fixture.js';
import { codeOf, json } from '../support/session-http.js';
import {
  buildProfileWorld,
  type Key,
  problemOf,
  type ProfileWorld,
  request,
} from './customer-profile-fixture.js';

let w: ProfileWorld;
let serviceId: string;
let archivedBranch: string;

const AMOUNT = 200_000;
const REASON = 'zz-adjust-reason-marker';

type Reply = Awaited<ReturnType<typeof request>>;

const inTenant = async <T extends Record<string, unknown>>(query: SQL) =>
  (await withTenant(w.ta, (tx) => tx.execute<T>(query))).rows;

/** A customer of branch B (1-1 conversation on B's Zalo), so a scope of B covers them. */
async function newCustomer(): Promise<string> {
  const id = uuidv7();
  await inTenant(
    sql`INSERT INTO customers (id, tenant_id, source) VALUES (${id}, ${w.ta}, 'manual')`,
  );
  await inTenant(sql`INSERT INTO conversations (id, tenant_id, branch_id, channel_account_id,
      customer_id, thread_type, thread_id, status, status_at, last_message_at)
    SELECT ${uuidv7()}::uuid, tenant_id, branch_id, channel_account_id, ${id}::uuid, 'user',
      ${`thr-${uuidv7()}`}, 'open', now(), now()
    FROM conversations WHERE id = ${w.cv.cvB}`);
  return id;
}

const adjust = (key: Key, customerId: string, patch: Record<string, unknown> = {}) =>
  request(w, key, 'POST', `/customers/${customerId}/balance-adjustments`, {
    branchId: w.B,
    amountVnd: AMOUNT,
    reason: REASON,
    ...patch,
  });
const voidIt = (
  key: Key,
  customerId: string,
  grantId: string,
  body: unknown = { reason: REASON },
) => request(w, key, 'POST', `/customers/${customerId}/balance-adjustments/${grantId}/void`, body);

const ok = (reply: Reply, status = 201) => {
  expect(reply.status, reply.text).toBe(status);
  return json(reply.text);
};
const adjustmentOf = (reply: Reply) => {
  const body = ok(reply);
  expect(reply.headers['cache-control']).toBe('no-store');
  return balanceAdjustmentSchema.parse(body);
};
/** The owner adds balance; answers the grant's id. */
const granted = async (customerId: string, patch: Record<string, unknown> = {}) =>
  adjustmentOf(await adjust('owner', customerId, patch)).grantId;

const summaryOf = async (customerId: string) =>
  billingSummarySchema.parse(
    ok(await request(w, 'owner', 'GET', `/customers/${customerId}/billing`), 200),
  );
const ledgerRow = async (id: string) =>
  (
    await inTenant(sql`SELECT kind, grant_source AS "source", amount_vnd::float8 AS "amountVnd",
        expires_on::text AS "expiresOn", reason, actor_user_id::text AS "actorUserId",
        customer_id::text AS "customerId", branch_id::text AS "branchId"
      FROM customer_payments WHERE id = ${id}::uuid`)
  )[0];
const closesOf = (grantId: string) =>
  inTenant(sql`SELECT close_reason AS "closeReason", amount_vnd::float8 AS "amountVnd",
      actor_user_id::text AS "actorUserId"
    FROM customer_payments WHERE kind = 'grant_close' AND grant_id = ${grantId}::uuid`);
const auditsOf = async (grantId: string) =>
  (
    await inTenant<{ action: string }>(sql`SELECT action FROM audit_logs
      WHERE object_id = ${grantId}::uuid ORDER BY action`)
  ).map((row) => row.action);

/** Row counts a refused call must leave as they were (tests in one file run one at a time). */
const countsOf = async () =>
  (
    await inTenant(sql`SELECT
      (SELECT count(*)::int FROM customer_payments) AS "ledger",
      (SELECT count(*)::int FROM audit_logs) AS "audits"`)
  )[0];
async function refused(code: string, call: () => Promise<Reply>): Promise<Reply> {
  const before = await countsOf();
  const reply = await call();
  expect(codeOf(reply)).toBe(code);
  expect(await countsOf()).toEqual(before);
  return reply;
}

async function order(customerId: string, item: Record<string, unknown>, branchId = w.B) {
  const reply = await request(w, 'owner', 'POST', `/customers/${customerId}/orders`, {
    branchId,
    items: [item],
  });
  return customerOrderSchema.parse(ok(reply)).id;
}
const pay = async (
  customerId: string,
  orderId: string,
  amountVnd: number,
  method: 'cash' | 'credit',
  branchId = w.B,
) =>
  ok(
    await request(w, 'owner', 'POST', `/customers/${customerId}/payments`, {
      branchId,
      amountVnd,
      method,
      orderId,
    }),
  );

/** The only grant of the customer with this source. */
async function grantFrom(customerId: string, source: string): Promise<string> {
  const rows = await inTenant<{ id: string }>(sql`SELECT id::text AS id FROM customer_payments
    WHERE kind = 'grant' AND grant_source = ${source} AND customer_id = ${customerId}::uuid`);
  expect(rows).toHaveLength(1);
  return rows[0]!.id;
}
/** The grant of a voucher sold at `branchId` and paid in full. */
async function voucherGrant(customerId: string, branchId = w.B): Promise<string> {
  const voucherId = uuidv7();
  await inTenant(sql`INSERT INTO vouchers
    (id, tenant_id, name, face_value_vnd, sale_price_vnd, created_by, updated_by)
    VALUES (${voucherId}, ${w.ta}, ${`Voucher ${voucherId}`}, 1000000, 700000,
      ${w.actors.owner.userId}, ${w.actors.owner.userId})`);
  const orderId = await order(
    customerId,
    { kind: 'voucher', voucherId, unitPriceVnd: 700_000 },
    branchId,
  );
  await pay(customerId, orderId, 700_000, 'cash', branchId);
  return grantFrom(customerId, 'voucher');
}

beforeAll(async () => {
  w = await buildProfileWorld('balance-adjustment');
  const planId = await createTestPlan(3, 10, { features: [PLAN_FEATURE_CUSTOMER_APP] });
  await insertSubscription(w.ta, { planId, branchQuota: 3, userQuota: 10 });
  [serviceId, archivedBranch] = [uuidv7(), uuidv7()];
  await withTenant(w.ta, async (tx) => {
    await tx.execute(sql`INSERT INTO services (id, tenant_id, name, duration_minutes, cleanup_minutes)
      VALUES (${serviceId}, ${w.ta}, ${`Adjustment service ${serviceId}`}, 30, 0)`);
    await tx.execute(sql`INSERT INTO branch_services (tenant_id, branch_id, service_id)
      VALUES (${w.ta}, ${w.B}, ${serviceId}) ON CONFLICT DO NOTHING`);
    await tx.execute(sql`INSERT INTO branches (id, tenant_id, name, status, archived_at)
      VALUES (${archivedBranch}, ${w.ta}, 'Closed', 'archived', now())`);
    await tx.execute(sql`INSERT INTO role_permissions (tenant_id, role_id, permission_key, scope)
      SELECT tenant_id, role_id, 'customer.refund', 'branch' FROM user_branch_roles
      WHERE tenant_id = ${w.ta} AND user_id = ${w.actors.editB.userId} AND branch_id = ${w.B}`);
  });
}, 60_000);

afterAll(async () => {
  await w?.server.app.close();
  await closeDatabase();
});

describe('adding balance', () => {
  it.each(['owner', 'mgrB', 'editB'] as const)(
    '%s adds balance to kB at B: the balance grows, the money collected does not',
    async (key) => {
      const before = await summaryOf(w.k.kB);
      const made = adjustmentOf(await adjust(key, w.k.kB));
      expect(made).toEqual({
        grantId: expect.any(String),
        branchId: w.B,
        amountVnd: AMOUNT,
        status: 'open',
      });
      const after = await summaryOf(w.k.kB);
      expect(after.creditAvailableVnd).toBe(before.creditAvailableVnd + AMOUNT);
      expect(after.grantCreditVnd).toBe(before.grantCreditVnd + AMOUNT);
      expect(after.collectedVnd).toBe(before.collectedVnd);
      expect(await ledgerRow(made.grantId)).toEqual({
        kind: 'grant',
        source: 'adjustment',
        amountVnd: AMOUNT,
        expiresOn: null,
        reason: REASON,
        actorUserId: w.actors[key].userId,
        customerId: w.k.kB,
        branchId: w.B,
      });
      expect(await auditsOf(made.grantId)).toEqual(['customer.balance_granted']);
    },
  );

  it('a merged profile: the balance goes to the kept customer, and is voided through either id', async () => {
    const grantId = await granted(w.k.kMerged);
    expect(await ledgerRow(grantId)).toMatchObject({ customerId: w.k.kB });
    expect(adjustmentOf(await voidIt('owner', w.k.kMerged, grantId)).status).toBe('voided');
  });

  it('an archived branch answers 422 BRANCH_UNAVAILABLE', async () => {
    await refused('422 BRANCH_UNAVAILABLE', () =>
      adjust('owner', w.k.kB, { branchId: archivedBranch }),
    );
  });

  it.each([
    ['amountVnd 0', { amountVnd: 0 }],
    ['amountVnd 1.5', { amountVnd: 1.5 }],
    ['a blank reason', { reason: '   ' }],
    ['an expiry', { expiresOn: '2099-01-01' }],
  ])('%s answers 400 BAD_REQUEST', async (_name, patch) => {
    await refused('400 BAD_REQUEST', () => adjust('owner', w.k.kB, patch));
  });
});

describe('voiding an adjustment', () => {
  it('takes the whole amount back with one voided close; the second void answers 409', async () => {
    const customerId = await newCustomer();
    const before = await summaryOf(customerId);
    const grantId = await granted(customerId);
    // The path id is compared after lower-casing.
    expect(adjustmentOf(await voidIt('owner', customerId, grantId.toUpperCase()))).toEqual({
      grantId,
      branchId: w.B,
      amountVnd: AMOUNT,
      status: 'voided',
    });
    const after = await summaryOf(customerId);
    expect(after.creditAvailableVnd).toBe(before.creditAvailableVnd);
    expect(after.grantCreditVnd).toBe(before.grantCreditVnd);
    expect(after.collectedVnd).toBe(before.collectedVnd);
    const closes = [
      { closeReason: 'voided', amountVnd: AMOUNT, actorUserId: w.actors.owner.userId },
    ];
    expect(await closesOf(grantId)).toEqual(closes);
    expect(await auditsOf(grantId)).toEqual([
      'customer.balance_grant_closed',
      'customer.balance_granted',
    ]);
    await refused('409 GRANT_ALREADY_CLOSED', () => voidIt('owner', customerId, grantId));
    expect(await closesOf(grantId)).toEqual(closes);
  });

  it('two parallel voids answer one 201 and one 409', async () => {
    const customerId = await newCustomer();
    const grantId = await granted(customerId);
    const replies = await Promise.all([
      voidIt('owner', customerId, grantId),
      voidIt('mgrB', customerId, grantId),
    ]);
    expect(replies.map(codeOf).sort()).toEqual(['201', '409 GRANT_ALREADY_CLOSED']);
    expect(await closesOf(grantId)).toHaveLength(1);
    expect(await auditsOf(grantId)).toHaveLength(2);
  });

  it('409 GRANT_IN_USE once a part of it paid an order', async () => {
    const customerId = await newCustomer();
    const grantId = await granted(customerId);
    const orderId = await order(customerId, { kind: 'service', serviceId, unitPriceVnd: 50_000 });
    await pay(customerId, orderId, 50_000, 'credit');
    const before = await summaryOf(customerId);
    await refused('409 GRANT_IN_USE', () => voidIt('owner', customerId, grantId));
    expect(await summaryOf(customerId)).toEqual(before);
  });

  it('409 GRANT_NOT_ADJUSTMENT for the balance of a voucher', async () => {
    const customerId = await newCustomer();
    const grantId = await voucherGrant(customerId);
    await refused('409 GRANT_NOT_ADJUSTMENT', () => voidIt('owner', customerId, grantId));
    expect((await summaryOf(customerId)).grantCreditVnd).toBe(1_000_000);
  });

  it('409 GRANT_NOT_ADJUSTMENT for the balance of converted package sessions', async () => {
    const customerId = await newCustomer();
    const sold = await request(w, 'owner', 'POST', `/customers/${customerId}/package-sales`, {
      package: {
        title: 'Goi cham soc',
        branchId: w.B,
        items: [{ serviceId, sessionsIncluded: 4, priceVnd: 800_000 }],
      },
      sale: { branchId: w.B, discountVnd: 0 },
      payment: { amountVnd: 800_000, method: 'cash' },
    });
    const { package: pkg } = customerPackageSaleSchema.parse(ok(sold));
    ok(
      await request(w, 'owner', 'POST', `/customers/${customerId}/packages/${pkg.id}/convert`, {
        branchId: w.B,
        itemId: pkg.items[0]!.id,
        sessions: 1,
        valuePerSessionVnd: 200_000,
        reason: 'Doi buoi',
        version: pkg.version,
      }),
    );
    const grantId = await grantFrom(customerId, 'session_conversion');
    await refused('409 GRANT_NOT_ADJUSTMENT', () => voidIt('owner', customerId, grantId));
    expect((await summaryOf(customerId)).grantCreditVnd).toBe(200_000);
  });

  it('a blank reason or an extra key answers 400 BAD_REQUEST', async () => {
    const customerId = await newCustomer();
    const grantId = await granted(customerId);
    for (const body of [{ reason: '  ' }, {}, { reason: REASON, amountVnd: 1 }])
      await refused('400 BAD_REQUEST', () => voidIt('owner', customerId, grantId, body));
  });
});

describe('permissions and scope', () => {
  it.each(['saleB', 'ktvB', 'doctor', 'viewAll'] as const)(
    '%s is denied both routes (403), before the body is read',
    async (key) => {
      const grantId = await granted(w.k.kB);
      await refused('403 PERMISSION_DENIED', () => adjust(key, w.k.kB));
      await refused('403 PERMISSION_DENIED', () => adjust(key, w.k.kB, { amountVnd: 0 }));
      await refused('403 PERMISSION_DENIED', () => voidIt(key, w.k.kB, grantId));
      await refused('403 PERMISSION_DENIED', () => voidIt(key, w.k.kB, grantId, {}));
    },
  );

  it('customer.refund at B reaches neither branch C, a customer outside B nor balance given at C', async () => {
    const atC = await granted(w.k.kB, { branchId: w.C });
    const grantOfC = await granted(w.k.kC, { branchId: w.C });
    await refused('404 NOT_FOUND', () => adjust('editB', w.k.kB, { branchId: w.C }));
    await refused('404 NOT_FOUND', () => adjust('editB', w.k.kC));
    await refused('404 NOT_FOUND', () => voidIt('editB', w.k.kB, atC));
    await refused('404 NOT_FOUND', () => voidIt('editB', w.k.kC, grantOfC));
  });

  it('balance of another source given at C is a 404 at B, not a 409 that reveals it', async () => {
    const customerId = await newCustomer();
    const grantId = await voucherGrant(customerId, w.C);
    await refused('404 NOT_FOUND', () => voidIt('editB', customerId, grantId));
    await refused('409 GRANT_NOT_ADJUSTMENT', () => voidIt('owner', customerId, grantId));
  });

  it('another tenant, malformed ids and balance of another customer give the same 404 body', async () => {
    const ofB = await granted(w.k.kB);
    const ofC = await granted(w.k.kC, { branchId: w.C });
    const createCalls = [
      () => adjust('ownerT2', w.k.kB),
      () => adjust('owner', w.k.kForeign),
      () => adjust('owner', 'not-a-uuid'),
    ];
    const voidCalls = [
      () => voidIt('ownerT2', w.k.kB, ofB),
      () => voidIt('ownerT2', w.k.kForeign, ofB),
      () => voidIt('owner', w.k.kForeign, ofB),
      () => voidIt('owner', 'not-a-uuid', ofB),
      () => voidIt('owner', w.k.kB, 'not-a-uuid'),
      () => voidIt('owner', w.k.kB, uuidv7()),
      () => voidIt('owner', w.k.kB, ofC),
    ];
    const bodiesOf = async (calls: (() => Promise<Reply>)[]) => {
      const bodies = [];
      for (const call of calls) bodies.push(problemOf((await refused('404 NOT_FOUND', call)).text));
      for (const body of bodies.slice(1)) expect(body).toEqual(bodies[0]);
      return bodies[0]!;
    };
    const created = await bodiesOf(createCalls);
    const voided = await bodiesOf(voidCalls);
    // `instance` is the route pattern, the only field allowed to differ between the two routes.
    expect({ ...voided, instance: created.instance }).toEqual(created);
  });
});

describe('the reason stays in the ledger', () => {
  it('a phone in a reason is in no answer, audit row, outbox event or log line', async () => {
    const phone = '0912345678';
    const reason = `Goi ${phone} zz-leak-marker`;
    const customerId = await newCustomer();
    const made = await adjust('owner', customerId, { reason });
    const { grantId } = adjustmentOf(made);
    const undone = await voidIt('owner', customerId, grantId, { reason });
    expect(adjustmentOf(undone).status).toBe('voided');
    expect(await ledgerRow(grantId)).toMatchObject({ reason });
    const billing = await request(w, 'owner', 'GET', `/customers/${customerId}/billing`);
    ok(billing, 200);
    const audits = await inTenant(
      sql`SELECT after FROM audit_logs WHERE after->>'customerId' = ${customerId}`,
    );
    expect(audits).toHaveLength(2);
    const outbox = await inTenant(sql`SELECT payload FROM outbox_events`);
    expect(outbox.length).toBeGreaterThan(0);
    const places = {
      made: made.text,
      undone: undone.text,
      billing: billing.text,
      audits: JSON.stringify(audits),
      outbox: JSON.stringify(outbox),
      logs: w.logs.join(''),
    };
    for (const [place, text] of Object.entries(places)) {
      expect(text, place).not.toContain(phone);
      expect(text, place).not.toContain('zz-leak-marker');
    }
  });
});

describe('revocation (last)', () => {
  it('editB is denied on the next request once customer.refund is gone', async () => {
    const grantId = adjustmentOf(await adjust('editB', w.k.kB)).grantId;
    await inTenant(sql`DELETE FROM role_permissions
      WHERE tenant_id = ${w.ta} AND permission_key = 'customer.refund' AND role_id IN (
        SELECT role_id FROM user_branch_roles
        WHERE tenant_id = ${w.ta} AND user_id = ${w.actors.editB.userId})`);
    await refused('403 PERMISSION_DENIED', () => adjust('editB', w.k.kB));
    await refused('403 PERMISSION_DENIED', () => voidIt('editB', w.k.kB, grantId));
  });
});
