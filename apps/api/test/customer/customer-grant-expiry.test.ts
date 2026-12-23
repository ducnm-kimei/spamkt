// S32-07: the daily job that closes what is left of overdue grants (`grant_close`/`expired`, system
// actor, audit in the same transaction) against real spa_app/RLS. The runner is driven directly; the
// clock is injected, "overdue" is judged by the database clock.
import { createLogger } from '@spamkt/logger';
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { AuditWriter } from '../../src/modules/audit/audit-writer.js';
import {
  createCustomerBalanceExpiryHandlers,
  grantExpiryStart,
} from '../../src/modules/customer/billing/customer-balance-expiry.job.js';
import { expiredOpenGrantIds } from '../../src/modules/customer/billing/customer-balance-ledger.repository.js';
import { CustomerBalanceLedgerService } from '../../src/modules/customer/billing/customer-balance-ledger.service.js';
import { closeDatabase, withTenant } from '../../src/platform/db/index.js';
import type { JobRunner } from '../../src/platform/queue/index.js';
import { WORKER_REGISTRATIONS } from '../../src/platform/queue/worker.module.js';
import {
  type BalanceWorld,
  balanceWorld,
  inTenant,
  makeOrder,
  mergeIntoKept,
  rawCredit,
  rawGrant,
  rows,
  todayPlus,
} from './customer-balance-fixture.js';

afterAll(closeDatabase);

const M = 1_000_000;
const JOB = 'customer_balance.expire';

interface Options {
  /** Milliseconds added to 00:05 of the job day. */
  offsetMs?: number;
  batch?: number;
  ledger?: CustomerBalanceLedgerService;
}

async function run(w: BalanceWorld, options: Options = {}) {
  const day = await todayPlus(w, 0);
  const lines: string[] = [];
  const logger = createLogger('warn', { write: (line) => void lines.push(String(line)) });
  const handlers = createCustomerBalanceExpiryHandlers({
    now: () => grantExpiryStart(day) + (options.offsetMs ?? 0),
    logger,
    ...(options.batch === undefined ? {} : { batch: options.batch }),
    ...(options.ledger === undefined ? {} : { ledger: options.ledger }),
  });
  const delay = vi.fn(async (ms: number): Promise<never> => {
    throw new Error(`DELAYED ${ms}`);
  });
  const jobId = uuidv7();
  const done = (handlers[JOB]![1] as JobRunner).run(
    { day },
    {
      tenantId: w.tenantId,
      jobId,
      inTenant: (fn) => withTenant(w.tenantId, fn),
      delay,
      rateLimit: delay,
    },
  );
  return { done, delay, lines, jobId };
}

const runOk = async (w: BalanceWorld, options: Options = {}) => {
  const result = await run(w, options);
  await result.done;
  return result;
};

const closes = (w: BalanceWorld) =>
  rows<{ grantId: string; amount: number; actor: string | null; reason: string }>(
    w,
    sql`SELECT grant_id::text AS "grantId", amount_vnd::int AS "amount",
        actor_user_id::text AS "actor", close_reason AS "reason"
      FROM customer_payments WHERE kind = 'grant_close'`,
  );
const closedIds = async (w: BalanceWorld) => (await closes(w)).map((c) => c.grantId).sort();
const audits = (w: BalanceWorld) =>
  rows<{ objectId: string; actorKind: string }>(
    w,
    sql`SELECT object_id::text AS "objectId", actor_kind AS "actorKind"
      FROM audit_logs WHERE action = 'customer.balance_grant_closed'`,
  );

const overdue = async (w: BalanceWorld, amountVnd = M, customerId?: string) =>
  rawGrant(w, {
    expiresOn: await todayPlus(w, -1),
    amountVnd,
    ...(customerId === undefined ? {} : { customerId }),
  });

/** A ledger whose audit write fails for `objectId` (every grant when undefined). */
const failingLedger = (objectId?: string) => {
  const real = new AuditWriter();
  return new CustomerBalanceLedgerService({
    record: async (...args: Parameters<AuditWriter['record']>) => {
      const entry = args[1] as { objectId?: string | null };
      if (objectId === undefined || entry.objectId === objectId) throw new Error('AUDIT_STUB');
      return real.record(...args);
    },
  } as unknown as AuditWriter);
};

describe('customer_balance.expire', () => {
  it('closes what is left of a grant that expired yesterday, as the system', async () => {
    const w = await balanceWorld();
    const grantId = await overdue(w, 3 * M);
    await rawCredit(w, { orderId: await makeOrder(w, M), grantId, amountVnd: M });

    await runOk(w);

    expect(await closes(w)).toEqual([{ grantId, amount: 2 * M, actor: null, reason: 'expired' }]);
    expect(await audits(w)).toEqual([{ objectId: grantId, actorKind: 'system' }]);
  });

  it('keeps a grant whose last day is today and a grant without a last day', async () => {
    const w = await balanceWorld();
    await rawGrant(w, { expiresOn: await todayPlus(w, 0), amountVnd: M });
    await rawGrant(w, { expiresOn: null, amountVnd: M });

    await runOk(w);

    expect(await closes(w)).toEqual([]);
    expect(await audits(w)).toEqual([]);
  });

  it('skips a fully spent grant, which is not even a candidate', async () => {
    const w = await balanceWorld();
    const spent = await overdue(w);
    await rawCredit(w, { orderId: await makeOrder(w, M), grantId: spent, amountVnd: M });
    const open = await overdue(w);
    const today = await todayPlus(w, 0);

    expect(await inTenant(w, (tx) => expiredOpenGrantIds(tx, today, undefined, 10))).toEqual([
      open,
    ]);
    await runOk(w);

    expect(await closedIds(w)).toEqual([open]);
  });

  it('writes one row and one audit when run twice, also in parallel', async () => {
    const w = await balanceWorld();
    await overdue(w);

    await Promise.all([runOk(w), runOk(w)]);
    await runOk(w);

    expect(await closes(w)).toHaveLength(1);
    expect(await audits(w)).toHaveLength(1);
  });

  it('rolls the ledger row back when the audit fails, and logs a fixed code only', async () => {
    const w = await balanceWorld();
    const grantId = await overdue(w);

    const { lines, jobId } = await runOk(w, { ledger: failingLedger() });

    expect(await closes(w)).toEqual([]);
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0]!)).toMatchObject({
      code: 'GRANT_EXPIRY_FAILED',
      count: 1,
      tenantId: w.tenantId,
      requestId: jobId,
    });
    expect(lines[0]).not.toContain(grantId);
    expect(lines[0]).not.toContain(w.kept);
    expect(lines[0]).not.toContain('AUDIT_STUB');
  });

  it('goes on with the other grants when one fails', async () => {
    const w = await balanceWorld();
    const bad = await overdue(w);
    const good = await overdue(w);

    await runOk(w, { ledger: failingLedger(bad), batch: 1 });

    expect(await closedIds(w)).toEqual([good]);
  });

  it('closes every grant across several batches', async () => {
    const w = await balanceWorld();
    const ids: string[] = [];
    for (let i = 0; i < 5; i++) ids.push(await overdue(w));

    await runOk(w, { batch: 2 });

    expect(await closedIds(w)).toEqual([...ids].sort());
    expect(await audits(w)).toHaveLength(5);
  });

  it('closes the grant of a customer that was merged', async () => {
    const w = await balanceWorld();
    const grantId = await overdue(w, M, w.merged);
    await mergeIntoKept(w);

    await runOk(w);

    expect(await closedIds(w)).toEqual([grantId]);
  });

  it('never touches another tenant', async () => {
    const a = await balanceWorld();
    const b = await balanceWorld();
    const mine = await overdue(a);
    await overdue(b);

    await runOk(a);

    expect(await closedIds(a)).toEqual([mine]);
    expect(await closes(b)).toEqual([]);
  });

  it('waits until 00:05 of its day and writes nothing', async () => {
    const w = await balanceWorld();
    await overdue(w);

    const { done, delay } = await run(w, { offsetMs: -1_234 });

    await expect(done).rejects.toThrow('DELAYED 1234');
    expect(delay).toHaveBeenCalledWith(1_234);
    expect(await closes(w)).toEqual([]);
  });

  it('writes nothing when nothing is overdue', async () => {
    const w = await balanceWorld();

    await runOk(w);

    expect(await closes(w)).toEqual([]);
    expect(await audits(w)).toEqual([]);
  });

  it('is registered on the maintenance queue of the production worker', () => {
    const maintenance = WORKER_REGISTRATIONS.find((r) => r.queue === 'maintenance');
    expect(Object.keys(maintenance!.handlers)).toContain(JOB);
  });
});
