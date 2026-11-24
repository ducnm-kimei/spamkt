// S6-06a: applyOptOutChange writes opt_outs, opt_out_events, audit and outbox in one transaction.
import { afterAll, beforeAll, expect, it } from 'vitest';
import { AuditWriter } from '../../src/modules/audit/audit-writer.js';
import { isCustomerOptedOut } from '../../src/modules/customer/opt-out.repository.js';
import {
  applyOptOutChange,
  type OptOutChange,
} from '../../src/modules/customer/opt-out-write.repository.js';
import { fixture, withTenant, sql, uuid } from '../booking/appointments-write.fixture.js';

let f: Awaited<ReturnType<typeof fixture>>;
const audit = new AuditWriter();
beforeAll(async () => {
  f = await fixture();
});
afterAll(async () => {
  await f?.close();
});

async function customer(): Promise<string> {
  const id = uuid();
  await withTenant(f.tenant, (tx) =>
    tx.execute(sql`INSERT INTO customers(id,tenant_id,primary_branch_id,source)
      VALUES (${id},${f.tenant},${f.branch},'manual')`),
  );
  return id;
}
const keyword = (id = uuid()): OptOutChange => ({
  action: 'opted_out',
  source: 'customer_keyword',
  message: { id, sentAt: new Date().toISOString() },
});
const staffOut = (): OptOutChange => ({
  action: 'opted_out',
  source: 'staff',
  reasonCode: 'customer_request',
  actorUserId: f.actors.owner.userId,
});
const staffIn = (): OptOutChange => ({
  action: 'opted_in',
  source: 'staff',
  reasonCode: 'entered_by_mistake',
  actorUserId: f.actors.owner.userId,
});
const apply = (id: string, change: OptOutChange) =>
  withTenant(f.tenant, (tx) => applyOptOutChange(tx, audit, id, change));
async function counts(id: string) {
  return withTenant(f.tenant, async (tx) => {
    const one = async (q: ReturnType<typeof sql>) =>
      Number((await tx.execute<{ n: string }>(q)).rows[0]!.n);
    return {
      events: await one(
        sql`SELECT count(*) AS n FROM opt_out_events WHERE customer_id=${id}::uuid`,
      ),
      audit: await one(
        sql`SELECT count(*) AS n FROM audit_logs WHERE action='customer.opt_out_changed' AND object_id=${id}::uuid`,
      ),
      outbox: await one(
        sql`SELECT count(*) AS n FROM outbox_events WHERE event_type='customer.opted_out' AND payload->>'customerId'=${id}`,
      ),
    };
  });
}

// Polls until a backend of this database waits on a row lock taken by the opt-out writer.
async function optOutWaitingOnLock(): Promise<void> {
  for (let i = 0; i < 200; i++) {
    const { rows } = await withTenant(f.tenant, (tx) =>
      tx.execute(sql`SELECT 1 FROM pg_stat_activity
                      WHERE datname = current_database() AND wait_event_type = 'Lock'
                        AND query LIKE '%FOR NO KEY UPDATE%'`),
    );
    if (rows.length > 0) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error('opt-out writer never waited on a lock');
}
// True once another transaction can lock the row without waiting.
async function lockableNow(id: string): Promise<boolean> {
  try {
    await withTenant(f.tenant, (tx) =>
      tx.execute(sql`SELECT 1 FROM customers WHERE id=${id}::uuid FOR NO KEY UPDATE NOWAIT`),
    );
    return true;
  } catch (error) {
    if (pgCode(error) === '55P03') return false;
    throw error;
  }
}
function pgCode(error: unknown): string | undefined {
  const e = error as { code?: string; cause?: { code?: string } };
  return e.cause?.code ?? e.code;
}

it('records a keyword opt-out with event, audit and outbox', async () => {
  const c = await customer();
  expect(await apply(c, keyword())).toEqual({ changed: true, keptCustomerId: c });
  const row = await withTenant(f.tenant, async (tx) => ({
    out: (
      await tx.execute<{ status: string; source: string }>(
        sql`SELECT status, source FROM opt_outs WHERE customer_id=${c}::uuid`,
      )
    ).rows[0],
    ev: (
      await tx.execute<{ reason_code: string; actor_user_id: string | null }>(
        sql`SELECT reason_code, actor_user_id FROM opt_out_events WHERE customer_id=${c}::uuid`,
      )
    ).rows,
    audit: (
      await tx.execute<{ actor_kind: string; after: unknown }>(
        sql`SELECT actor_kind, after FROM audit_logs WHERE object_id=${c}::uuid AND action='customer.opt_out_changed'`,
      )
    ).rows,
    outbox: (
      await tx.execute<{ payload: unknown }>(
        sql`SELECT payload FROM outbox_events WHERE event_type='customer.opted_out' AND payload->>'customerId'=${c}`,
      )
    ).rows,
  }));
  expect(row.out).toMatchObject({ status: 'opted_out', source: 'customer_keyword' });
  expect(row.ev).toEqual([{ reason_code: 'keyword', actor_user_id: null }]);
  expect(row.audit).toHaveLength(1);
  expect(row.audit[0]!.actor_kind).toBe('system');
  expect(row.outbox).toHaveLength(1);
  expect(row.audit[0]!.after).toEqual({
    action: 'opted_out',
    source: 'customer_keyword',
    reasonCode: 'keyword',
  });
  expect(row.outbox[0]!.payload).toEqual({ customerId: c });
});

it('ignores a replay of the same message and another message once opted out', async () => {
  const c = await customer();
  const msg = uuid();
  await apply(c, keyword(msg));
  const before = await counts(c);
  expect((await apply(c, keyword(msg))).changed).toBe(false);
  expect((await apply(c, keyword())).changed).toBe(false);
  expect(await counts(c)).toEqual(before);
});

it('writes on the kept profile of a merged one', async () => {
  const kept = await customer();
  const merged = await customer();
  await withTenant(f.tenant, (tx) =>
    tx.execute(
      sql`UPDATE customers SET merged_into_id=${kept}, merged_at=now() WHERE id=${merged}`,
    ),
  );
  expect(await apply(merged, keyword())).toEqual({ changed: true, keptCustomerId: kept });
  const rows = await withTenant(f.tenant, (tx) =>
    tx.execute<{ customer_id: string }>(
      sql`SELECT customer_id FROM opt_outs WHERE customer_id IN (${kept},${merged})`,
    ),
  );
  expect(rows.rows.map((r) => r.customer_id)).toEqual([kept]);
  for (const id of [kept, merged])
    expect(await withTenant(f.tenant, (tx) => isCustomerOptedOut(tx, id))).toBe(true);
});

it('opts in every opted_out row of the lineage with one audit', async () => {
  const kept = await customer();
  const merged = await customer();
  await withTenant(f.tenant, (tx) =>
    tx.execute(sql`INSERT INTO opt_outs(tenant_id,customer_id,status,source,changed_by,changed_at)
      VALUES (${f.tenant},${merged},'opted_out','staff',${f.actors.owner.userId},now())`),
  );
  await withTenant(f.tenant, (tx) =>
    tx.execute(
      sql`UPDATE customers SET merged_into_id=${kept}, merged_at=now() WHERE id=${merged}`,
    ),
  );
  await apply(kept, staffOut()).then((r) => expect(r.changed).toBe(false));
  expect((await apply(kept, staffIn())).changed).toBe(true);
  const after = await withTenant(f.tenant, async (tx) => ({
    open: (
      await tx.execute(
        sql`SELECT 1 FROM opt_outs WHERE customer_id IN (${kept},${merged}) AND status='opted_out'`,
      )
    ).rows.length,
    events: (
      await tx.execute(
        sql`SELECT 1 FROM opt_out_events WHERE action='opted_in' AND customer_id IN (${kept},${merged})`,
      )
    ).rows.length,
    audits: (
      await tx.execute(
        sql`SELECT 1 FROM audit_logs WHERE action='customer.opt_out_changed' AND object_id=${kept}::uuid`,
      )
    ).rows.length,
  }));
  expect(after).toEqual({ open: 0, events: 1, audits: 1 });
});

it('staff opt-out then opt-in; opt-in without opt-out changes nothing', async () => {
  const c = await customer();
  expect((await apply(c, staffIn())).changed).toBe(false);
  expect((await apply(c, staffOut())).changed).toBe(true);
  expect((await apply(c, staffIn())).changed).toBe(true);
  expect(await withTenant(f.tenant, (tx) => isCustomerOptedOut(tx, c))).toBe(false);
  expect((await counts(c)).events).toBe(2);
});

it('re-reads the lineage root after the lock when a merge commits meanwhile', async () => {
  const x = await customer();
  const y = await customer();
  await withTenant(f.tenant, (tx) =>
    tx.execute(sql`INSERT INTO opt_outs(tenant_id,customer_id,status,source,changed_by,changed_at)
      VALUES (${f.tenant},${y},'opted_out','staff',${f.actors.owner.userId},now())`),
  );
  let locked!: () => void;
  const lockTaken = new Promise<void>((r) => (locked = r));
  let release!: () => void;
  const released = new Promise<void>((r) => (release = r));
  // The "merge": holds the X lock, then points X at Y and commits.
  const merge = withTenant(f.tenant, async (tx) => {
    await tx.execute(sql`SELECT 1 FROM customers WHERE id=${x}::uuid FOR UPDATE`);
    locked();
    await released;
    await tx.execute(sql`UPDATE customers SET merged_into_id=${y}, merged_at=now() WHERE id=${x}`);
  });
  await lockTaken;
  const optIn = apply(x, staffIn()); // reads kept=X, then waits on the X lock
  await optOutWaitingOnLock();
  release();
  await merge;
  expect(await optIn).toEqual({ changed: true, keptCustomerId: y });
  expect(await withTenant(f.tenant, (tx) => isCustomerOptedOut(tx, y))).toBe(false);
});

it('holds one customer lock: releases the merged-away row before waiting on the root', async () => {
  const x = await customer();
  const y = await customer();
  await withTenant(f.tenant, (tx) =>
    tx.execute(sql`INSERT INTO opt_outs(tenant_id,customer_id,status,source,changed_by,changed_at)
      VALUES (${f.tenant},${y},'opted_out','staff',${f.actors.owner.userId},now())`),
  );
  const gate = () => {
    let open!: () => void;
    const opened = new Promise<void>((r) => (open = r));
    return { open, opened };
  };
  const yHeld = gate();
  const yRelease = gate();
  // Holds Y so the opt-out, after following X to Y, has to wait on Y. FOR SHARE: blocks the
  // opt-out's FOR NO KEY UPDATE but not the merge guard's FOR SHARE on Y (no test deadlock).
  const holder = withTenant(f.tenant, async (tx) => {
    await tx.execute(sql`SELECT 1 FROM customers WHERE id=${y}::uuid FOR SHARE`);
    yHeld.open();
    await yRelease.opened;
  });
  await yHeld.opened;
  const xHeld = gate();
  const mergeRelease = gate();
  const merge = withTenant(f.tenant, async (tx) => {
    await tx.execute(sql`SELECT 1 FROM customers WHERE id=${x}::uuid FOR UPDATE`);
    xHeld.open();
    await mergeRelease.opened;
    await tx.execute(sql`UPDATE customers SET merged_into_id=${y}, merged_at=now() WHERE id=${x}`);
  });
  await xHeld.opened;
  const optIn = apply(x, staffIn()); // reads kept=X, waits on X
  await optOutWaitingOnLock();
  mergeRelease.open();
  await merge;
  // The opt-out now waits on Y; it must not still hold X.
  let free = false;
  for (let i = 0; i < 200 && !free; i++) {
    free = await lockableNow(x);
    if (!free) await new Promise((r) => setTimeout(r, 25));
  }
  expect(free).toBe(true);
  await optOutWaitingOnLock();
  yRelease.open();
  await holder;
  expect(await optIn).toEqual({ changed: true, keptCustomerId: y });
});

it('acts on the root when called with a merged-away id and audits the root', async () => {
  const kept = await customer();
  const merged = await customer();
  await withTenant(f.tenant, (tx) =>
    tx.execute(
      sql`UPDATE customers SET merged_into_id=${kept}, merged_at=now() WHERE id=${merged}`,
    ),
  );
  await apply(merged, staffOut());
  expect(await counts(kept)).toEqual({ events: 1, audit: 1, outbox: 1 });
  expect(await counts(merged)).toEqual({ events: 0, audit: 0, outbox: 0 });
});

it('throws CUSTOMER_NOT_FOUND for a non-uuid id', async () => {
  await expect(apply('not-a-uuid', keyword())).rejects.toThrow('CUSTOMER_NOT_FOUND');
});

it('fails without a tenant and for a customer of another tenant', async () => {
  const c = await customer();
  const missing = await withTenant(f.tenant, async (tx) => {
    await tx.execute(sql`SELECT set_config('app.tenant_id', '', true)`);
    return applyOptOutChange(tx, audit, c, keyword());
  }).catch((error: unknown) => error);
  expect(pgCode(missing)).toBe('22P02'); // current_setting('app.tenant_id')::uuid on ''
  await expect(
    withTenant(f.tenant, (tx) => applyOptOutChange(tx, audit, uuid(), keyword())),
  ).rejects.toThrow('CUSTOMER_NOT_FOUND');
  await expect(
    withTenant(f.foreignTenant, (tx) => applyOptOutChange(tx, audit, c, keyword())),
  ).rejects.toThrow('CUSTOMER_NOT_FOUND');
});
