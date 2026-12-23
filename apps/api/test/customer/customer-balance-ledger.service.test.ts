// S32-02d: CustomerBalanceLedgerService (audited grant create/close over the single-writer
// repository) against real spa_app/RLS. Covers the four permission cases (allowed, 403, branch scope
// and other tenant 404, archived branch), idempotent repeats, refusals, user and system closes, audit
// and outbox written in the same transaction (ids, VND, enums only, never the free-text reason),
// atomicity with a failing audit writer and the merged customer.
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, describe, expect, it } from 'vitest';
import { AuditWriter } from '../../src/modules/audit/audit-writer.js';
import { spendBalance } from '../../src/modules/customer/billing/customer-balance-ledger.repository.js';
import {
  CustomerBalanceLedgerService,
  type PostGrantInput,
} from '../../src/modules/customer/billing/customer-balance-ledger.service.js';
import {
  type BillingWriteAccess,
  billingWriteAccessOf,
} from '../../src/modules/customer/billing/customer-billing.repository.js';
import { verifiedScope } from '../../src/modules/rbac/scope-sql.js';
import { closeDatabase } from '../../src/platform/db/index.js';
import { AppException } from '../../src/platform/errors/problem.filter.js';
import {
  type BalanceWorld,
  balanceWorld,
  firstItemId,
  inTenant,
  makeOrder,
  makeVoucherOrder,
  mergeIntoKept,
  rawCredit,
  rawGrant,
  rows,
  todayPlus,
} from './customer-balance-fixture.js';

afterAll(closeDatabase);

const M = 1_000_000;
const RAW_REASON = 'Goi 0912345678 khach VIP';
const service = new CustomerBalanceLedgerService(new AuditWriter());
const failingAudit = new CustomerBalanceLedgerService({
  record: async (): Promise<never> => {
    throw new Error('AUDIT_STUB');
  },
} as unknown as AuditWriter);

const all = verifiedScope({ all: true, branchIds: [], assigned: false, own: false });
const inBranches = (branchIds: string[]) =>
  verifiedScope({ all: false, branchIds, assigned: false, own: false });

function accessOf(
  w: BalanceWorld,
  scopes: { view?: ReturnType<typeof inBranches>; write?: ReturnType<typeof inBranches> } = {},
): BillingWriteAccess {
  return billingWriteAccessOf(
    {
      isOwner: false,
      permissions: {
        'customer.view': scopes.view ?? all,
        'customer.payment': scopes.write ?? all,
      },
    },
    w.userId,
    'customer.payment',
  );
}

const grantInput = (w: BalanceWorld, patch: Partial<PostGrantInput> = {}): PostGrantInput => ({
  customerId: w.kept,
  branchId: w.branchId,
  amountVnd: 2 * M,
  source: 'adjustment',
  reason: RAW_REASON,
  expiresOn: null,
  orderItemId: null,
  ...patch,
});

const post = (w: BalanceWorld, patch: Partial<PostGrantInput> = {}, access = accessOf(w)) =>
  inTenant(w, (tx) => service.postGrant(tx, access, grantInput(w, patch)));

async function postOk(w: BalanceWorld, patch: Partial<PostGrantInput> = {}) {
  const result = await post(w, patch);
  if (!result.ok) throw new Error(`grant refused: ${result.code}`);
  return result;
}

const closeAs = (
  w: BalanceWorld,
  grantId: string,
  reason: 'expired' | 'voided',
  access = accessOf(w),
  customerId = w.kept,
  note?: string,
) =>
  inTenant(w, (tx) =>
    service.closeGrant(
      tx,
      { kind: 'user', access },
      { customerId, grantId, reason, ...(note === undefined ? {} : { note }) },
    ),
  );

const closeBySystem = (w: BalanceWorld, grantId: string) =>
  inTenant(w, (tx) => service.closeGrant(tx, { kind: 'system' }, { grantId, reason: 'expired' }));

type Counts = { grants: number; closes: number; audits: number; outbox: number };
async function counts(w: BalanceWorld): Promise<Counts> {
  const [row] = await rows<Counts>(
    w,
    sql`SELECT
      (SELECT count(*)::int FROM customer_payments WHERE kind = 'grant') AS "grants",
      (SELECT count(*)::int FROM customer_payments WHERE kind = 'grant_close') AS "closes",
      (SELECT count(*)::int FROM audit_logs) AS "audits",
      (SELECT count(*)::int FROM outbox_events) AS "outbox"`,
  );
  return row!;
}

type AuditRow = {
  action: string;
  actor_kind: string;
  actor_id: string | null;
  object_type: string;
  object_id: string;
  before: unknown;
  after: Record<string, unknown>;
  outbox_event_id: string;
};
const auditRows = (w: BalanceWorld, action: string) =>
  rows<AuditRow>(
    w,
    sql`SELECT action, actor_kind, actor_id, object_type, object_id, before, after, outbox_event_id
      FROM audit_logs WHERE action = ${action} ORDER BY created_at`,
  );

async function notFound(run: () => Promise<unknown>): Promise<AppException> {
  try {
    await run();
  } catch (error) {
    expect(error).toBeInstanceOf(AppException);
    if (!(error instanceof AppException)) throw error;
    expect(error.getStatus()).toBe(404);
    expect(error.code).toBe('NOT_FOUND');
    return error;
  }
  throw new Error('EXPECTED_FAILURE');
}

describe('postGrant', () => {
  it('posts a grant for the owner scope with one audit row and one outbox event, no free text', async () => {
    const w = await balanceWorld();
    const before = await counts(w);
    const expiresOn = await todayPlus(w, 30);
    const result = await postOk(w, { expiresOn });
    expect(result.created).toBe(true);

    const [grant] = await rows<{ customer_id: string; amount_vnd: string; reason: string }>(
      w,
      sql`SELECT customer_id::text, amount_vnd::text, reason FROM customer_payments
        WHERE id = ${result.grantId}::uuid AND kind = 'grant'`,
    );
    expect(grant).toMatchObject({ customer_id: w.kept, amount_vnd: String(2 * M) });
    const after = await counts(w);
    expect(after.grants - before.grants).toBe(1);
    expect(after.audits - before.audits).toBe(1);
    expect(after.outbox - before.outbox).toBe(1);

    const [audit] = await auditRows(w, 'customer.balance_granted');
    expect(audit).toMatchObject({
      action: 'customer.balance_granted',
      actor_kind: 'user',
      actor_id: w.userId,
      object_type: 'customer_payment',
      object_id: result.grantId,
    });
    expect(audit!.before).toBeNull();
    expect(audit!.after).toEqual({
      customerId: w.kept,
      branchId: w.branchId,
      amountVnd: 2 * M,
      source: 'adjustment',
      expiresOn,
    });
    expect(JSON.stringify(audit!.after)).not.toContain('0912345678');
    const [event] = await rows<{ event_type: string; payload: unknown }>(
      w,
      sql`SELECT event_type, payload FROM outbox_events WHERE id = ${audit!.outbox_event_id}::uuid`,
    );
    expect(event!.event_type).toBe('audit.customer.balance_granted');
    expect(JSON.stringify(event!.payload)).not.toContain('0912345678');
  });

  it('is idempotent on the order item: one grant row and one audit row', async () => {
    const w = await balanceWorld();
    const item = await firstItemId(w, await makeVoucherOrder(w, M));
    const first = await postOk(w, { source: 'voucher', orderItemId: item });
    const again = await postOk(w, { source: 'voucher', orderItemId: item });
    expect(first.created).toBe(true);
    expect(again).toEqual({ ok: true, grantId: first.grantId, created: false });
    const c = await counts(w);
    expect(c.grants).toBe(1);
    expect(c.audits).toBe(1);
    const [audit] = await auditRows(w, 'customer.balance_granted');
    expect(audit!.after).toMatchObject({ source: 'voucher', orderItemId: item, expiresOn: null });
  });

  it('refuses a past expiry with GRANT_EXPIRY_IN_PAST: no row, no audit', async () => {
    const w = await balanceWorld();
    const before = await counts(w);
    const result = await post(w, { expiresOn: await todayPlus(w, -1) });
    expect(result).toEqual({ ok: false, code: 'GRANT_EXPIRY_IN_PAST' });
    expect(await counts(w)).toEqual(before);
  });

  it('permission case 2: a user without the write permission gets 403 PERMISSION_DENIED', () => {
    let thrown: unknown;
    try {
      billingWriteAccessOf(
        { isOwner: false, permissions: { 'customer.view': all } },
        uuidv7(),
        'customer.payment',
      );
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(AppException);
    expect((thrown as AppException).getStatus()).toBe(403);
    expect((thrown as AppException).code).toBe('PERMISSION_DENIED');
  });

  it('permission case 3: a branch scope without a tie to the customer gets 404, 0 rows, 0 audit', async () => {
    const w = await balanceWorld();
    const before = await counts(w);
    const elsewhere = accessOf(w, { view: inBranches([uuidv7()]), write: inBranches([uuidv7()]) });
    await notFound(() => post(w, {}, elsewhere));
    expect(await counts(w)).toEqual(before);
  });

  it('permission case 3: a write scope that excludes the branch gets 404', async () => {
    const w = await balanceWorld();
    const before = await counts(w);
    const narrow = accessOf(w, { write: inBranches([uuidv7()]) });
    await notFound(() => post(w, {}, narrow));
    expect(await counts(w)).toEqual(before);
  });

  it('permission case 3: another tenant customer id and malformed ids are the same 404', async () => {
    const w = await balanceWorld();
    const other = await balanceWorld();
    const before = await counts(w);
    const foreign = await notFound(() => post(w, { customerId: other.kept }));
    const unknown = await notFound(() => post(w, { customerId: uuidv7() }));
    const malformed = await notFound(() => post(w, { customerId: 'not-a-uuid' }));
    expect(foreign.getResponse()).toEqual(unknown.getResponse());
    expect(malformed.getResponse()).toEqual(unknown.getResponse());
    expect(await counts(w)).toEqual(before);
    expect((await counts(other)).grants).toBe(0);
  });

  it('refuses an archived branch with BRANCH_UNAVAILABLE and writes nothing', async () => {
    const w = await balanceWorld();
    const archived = uuidv7();
    await inTenant(w, (tx) =>
      tx.execute(sql`INSERT INTO branches (id, tenant_id, name, status, archived_at)
        VALUES (${archived}, ${w.tenantId}, ${`Archived ${archived}`}, 'archived', now())`),
    );
    const before = await counts(w);
    expect(await post(w, { branchId: archived })).toEqual({
      ok: false,
      code: 'BRANCH_UNAVAILABLE',
    });
    expect(await counts(w)).toEqual(before);
  });

  it('lands on the kept customer when posted via the merged id, and is spendable', async () => {
    const w = await balanceWorld();
    await mergeIntoKept(w);
    const result = await postOk(w, { customerId: w.merged, amountVnd: 2 * M });
    const [grant] = await rows<{ customer_id: string }>(
      w,
      sql`SELECT customer_id::text FROM customer_payments WHERE id = ${result.grantId}::uuid`,
    );
    expect(grant!.customer_id).toBe(w.kept);
    const [audit] = await auditRows(w, 'customer.balance_granted');
    expect(audit!.after.customerId).toBe(w.kept);

    const order = await makeOrder(w, 3 * M);
    const spent = await inTenant(w, (tx) =>
      spendBalance(tx, {
        kept: w.kept,
        orderId: order,
        orderCustomerId: w.kept,
        branchId: w.branchId,
        amountVnd: M,
        actorUserId: w.userId,
      }),
    );
    expect(spent.ok).toBe(true);
    if (spent.ok) expect(spent.rows[0]).toMatchObject({ grantId: result.grantId, amountVnd: M });
  });
});

describe('closeGrant by a user', () => {
  it('voids an unspent grant: closed, one audit row with the user actor and no note text', async () => {
    const w = await balanceWorld();
    const { grantId } = await postOk(w);
    const before = await counts(w);
    const result = await closeAs(w, grantId, 'voided', accessOf(w), w.kept, RAW_REASON);
    expect(result).toMatchObject({ ok: true, status: 'closed', amountVnd: 2 * M });
    const after = await counts(w);
    expect(after.closes - before.closes).toBe(1);
    expect(after.audits - before.audits).toBe(1);
    expect(after.outbox - before.outbox).toBe(1);
    const [audit] = await auditRows(w, 'customer.balance_grant_closed');
    expect(audit).toMatchObject({
      actor_kind: 'user',
      actor_id: w.userId,
      object_type: 'customer_payment',
      object_id: grantId,
    });
    expect(audit!.after).toEqual({
      customerId: w.kept,
      grantId,
      amountVnd: 2 * M,
      closeReason: 'voided',
    });
    expect(JSON.stringify(audit!.after)).not.toContain('0912345678');
    // A second void changes nothing and writes no second audit.
    expect(await closeAs(w, grantId, 'voided')).toEqual({ ok: true, status: 'already' });
    expect((await counts(w)).audits).toBe(after.audits);
  });

  it('refuses GRANT_IN_USE for a spent grant and writes no audit', async () => {
    const w = await balanceWorld();
    const { grantId } = await postOk(w);
    const order = await makeOrder(w, M);
    await rawCredit(w, { orderId: order, grantId, amountVnd: M / 2 });
    const before = await counts(w);
    expect(await closeAs(w, grantId, 'voided')).toEqual({ ok: false, code: 'GRANT_IN_USE' });
    expect(await counts(w)).toEqual(before);
  });

  it("returns 404 for another customer's grant, another tenant's grant and a malformed id", async () => {
    const w = await balanceWorld();
    const other = await balanceWorld();
    const mine = await rawGrant(w, { expiresOn: null, amountVnd: M, customerId: w.merged });
    const theirs = await rawGrant(other, { expiresOn: null, amountVnd: M });
    const before = await counts(w);
    const sibling = await notFound(() => closeAs(w, mine, 'voided'));
    const foreign = await notFound(() => closeAs(w, theirs, 'voided'));
    const malformed = await notFound(() => closeAs(w, 'nope', 'voided'));
    expect(foreign.getResponse()).toEqual(sibling.getResponse());
    expect(malformed.getResponse()).toEqual(sibling.getResponse());
    expect(await counts(w)).toEqual(before);
    expect((await counts(other)).closes).toBe(0);
  });

  it('returns 404 when the write scope excludes the grant branch', async () => {
    const w = await balanceWorld();
    const { grantId } = await postOk(w);
    const before = await counts(w);
    await notFound(() =>
      closeAs(w, grantId, 'voided', accessOf(w, { write: inBranches([uuidv7()]) })),
    );
    expect(await counts(w)).toEqual(before);
  });
});

describe('closeGrant by the system', () => {
  it('closes an expired grant with no actor, audits once as system, then reports already', async () => {
    const w = await balanceWorld();
    const grantId = await rawGrant(w, { expiresOn: await todayPlus(w, -1), amountVnd: 3 * M });
    const before = await counts(w);
    const result = await closeBySystem(w, grantId);
    expect(result).toMatchObject({ ok: true, status: 'closed', amountVnd: 3 * M });
    const [close] = await rows<{ actor_user_id: string | null; close_reason: string }>(
      w,
      sql`SELECT actor_user_id::text, close_reason FROM customer_payments
        WHERE kind = 'grant_close' AND grant_id = ${grantId}::uuid`,
    );
    expect(close).toEqual({ actor_user_id: null, close_reason: 'expired' });
    const [audit] = await auditRows(w, 'customer.balance_grant_closed');
    expect(audit).toMatchObject({ actor_kind: 'system', object_id: grantId });
    expect(audit!.after).toEqual({
      customerId: w.kept,
      grantId,
      amountVnd: 3 * M,
      closeReason: 'expired',
    });
    const mid = await counts(w);
    expect(mid.audits - before.audits).toBe(1);
    expect(mid.outbox - before.outbox).toBe(1);

    expect(await closeBySystem(w, grantId)).toEqual({ ok: true, status: 'already' });
    expect(await counts(w)).toEqual(mid);
  });

  it('reports nothing_left for a fully spent expired grant and writes no audit', async () => {
    const w = await balanceWorld();
    const grantId = await rawGrant(w, { expiresOn: await todayPlus(w, -1), amountVnd: M });
    await rawCredit(w, { orderId: await makeOrder(w, M), grantId, amountVnd: M });
    const before = await counts(w);
    expect(await closeBySystem(w, grantId)).toEqual({ ok: true, status: 'nothing_left' });
    expect(await counts(w)).toEqual(before);
  });

  it('refuses an unexpired grant (GRANT_NOT_EXPIRED) and an unknown one, without audit', async () => {
    const w = await balanceWorld();
    const live = await rawGrant(w, { expiresOn: await todayPlus(w, 5), amountVnd: M });
    const before = await counts(w);
    expect(await closeBySystem(w, live)).toEqual({ ok: false, code: 'GRANT_NOT_EXPIRED' });
    expect(await closeBySystem(w, uuidv7())).toEqual({ ok: false, code: 'GRANT_NOT_FOUND' });
    expect(await closeBySystem(w, 'nope')).toEqual({ ok: false, code: 'GRANT_NOT_FOUND' });
    expect(await counts(w)).toEqual(before);
  });

  it('throws RangeError when the system tries to void', async () => {
    const w = await balanceWorld();
    const grantId = await rawGrant(w, { expiresOn: null, amountVnd: M });
    const before = await counts(w);
    await expect(
      inTenant(w, (tx) =>
        service.closeGrant(tx, { kind: 'system' }, { grantId, reason: 'voided' } as unknown as {
          grantId: string;
          reason: 'expired';
        }),
      ),
    ).rejects.toBeInstanceOf(RangeError);
    expect(await counts(w)).toEqual(before);
  });
});

describe('atomicity', () => {
  it('leaves no grant, audit or outbox row when the transaction throws after postGrant', async () => {
    const w = await balanceWorld();
    const before = await counts(w);
    await expect(
      inTenant(w, async (tx) => {
        const result = await service.postGrant(tx, accessOf(w), grantInput(w));
        expect(result.ok).toBe(true);
        throw new Error('ABORT');
      }),
    ).rejects.toThrow('ABORT');
    expect(await counts(w)).toEqual(before);
  });

  it('rolls the grant back when the audit writer throws', async () => {
    const w = await balanceWorld();
    const before = await counts(w);
    await expect(
      inTenant(w, (tx) => failingAudit.postGrant(tx, accessOf(w), grantInput(w))),
    ).rejects.toThrow('AUDIT_STUB');
    expect(await counts(w)).toEqual(before);
  });

  it('rolls the close back when the audit writer throws', async () => {
    const w = await balanceWorld();
    const { grantId } = await postOk(w);
    const expired = await rawGrant(w, { expiresOn: await todayPlus(w, -1), amountVnd: M });
    const before = await counts(w);
    await expect(
      inTenant(w, (tx) =>
        failingAudit.closeGrant(
          tx,
          { kind: 'user', access: accessOf(w) },
          { customerId: w.kept, grantId, reason: 'voided' },
        ),
      ),
    ).rejects.toThrow('AUDIT_STUB');
    await expect(
      inTenant(w, (tx) =>
        failingAudit.closeGrant(tx, { kind: 'system' }, { grantId: expired, reason: 'expired' }),
      ),
    ).rejects.toThrow('AUDIT_STUB');
    expect(await counts(w)).toEqual(before);
  });
});
