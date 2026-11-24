// S6-02a: isCustomerOptedOut reads opt_outs across the merge lineage, under tenant RLS.
import { afterAll, beforeAll, expect, it } from 'vitest';
import {
  isCustomerOptedOut,
  optedOutCustomerIds,
} from '../../src/modules/customer/opt-out.repository.js';
import { fixture, withTenant, sql, uuid } from '../booking/appointments-write.fixture.js';

let f: Awaited<ReturnType<typeof fixture>>;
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
async function merge(merged: string, kept: string) {
  await withTenant(f.tenant, (tx) =>
    tx.execute(
      sql`UPDATE customers SET merged_into_id=${kept}, merged_at=now() WHERE id=${merged}`,
    ),
  );
}
async function setStatus(customerId: string, status: 'opted_out' | 'opted_in') {
  await withTenant(f.tenant, (tx) =>
    tx.execute(sql`INSERT INTO opt_outs(tenant_id,customer_id,status,source,changed_by,changed_at)
      VALUES (${f.tenant},${customerId},${status},'staff',${f.actors.owner.userId},now())
      ON CONFLICT (tenant_id, customer_id) DO UPDATE
      SET status=excluded.status, changed_at=excluded.changed_at, updated_at=now()`),
  );
}
const optedOut = (customerId: string, tenant = f.tenant) =>
  withTenant(tenant, (tx) => isCustomerOptedOut(tx, customerId));

it('is false without a row and for an unknown id', async () => {
  const c = await customer();
  expect(await optedOut(c)).toBe(false);
  expect(await optedOut(uuid())).toBe(false);
});

it('follows the current status of the row', async () => {
  const c = await customer();
  await setStatus(c, 'opted_out');
  expect(await optedOut(c)).toBe(true);
  await setStatus(c, 'opted_in');
  expect(await optedOut(c)).toBe(false);
});

it('applies an opt-out of a merged profile to the kept profile and to itself', async () => {
  const kept = await customer();
  const merged = await customer();
  await merge(merged, kept);
  await setStatus(merged, 'opted_out');
  expect(await optedOut(kept)).toBe(true);
  expect(await optedOut(merged)).toBe(true);
});

it('applies an opt-out of the kept profile to a merged profile', async () => {
  const kept = await customer();
  const merged = await customer();
  await merge(merged, kept);
  await setStatus(kept, 'opted_out');
  expect(await optedOut(merged)).toBe(true);
});

it('applies an opt-out between two merged siblings, and clears when the lineage opts in', async () => {
  const kept = await customer();
  const a = await customer();
  const b = await customer();
  await merge(a, kept);
  await merge(b, kept);
  await setStatus(a, 'opted_out');
  expect(await optedOut(b)).toBe(true);
  await setStatus(a, 'opted_in');
  await setStatus(b, 'opted_in');
  await setStatus(kept, 'opted_in');
  expect(await optedOut(a)).toBe(false);
  expect(await optedOut(b)).toBe(false);
  expect(await optedOut(kept)).toBe(false);
});

it('does not see an opt-out of another tenant', async () => {
  const c = await customer();
  await withTenant(f.foreignTenant, (tx) =>
    tx.execute(sql`INSERT INTO opt_outs(tenant_id,customer_id,status,source,changed_by,changed_at)
      VALUES (${f.foreignTenant},${f.foreignCustomer},'opted_out','staff',${f.actors.foreign.userId},now())`),
  );
  expect(await optedOut(f.foreignCustomer)).toBe(false);
  expect(await optedOut(c)).toBe(false);
  expect(await optedOut(f.foreignCustomer, f.foreignTenant)).toBe(true);
});

it('fails without tenant context instead of returning false', async () => {
  const c = await customer();
  await setStatus(c, 'opted_out');
  await expect(
    withTenant(f.tenant, async (tx) => {
      await tx.execute(sql`SELECT set_config('app.tenant_id', '', true)`);
      return isCustomerOptedOut(tx, c);
    }),
  ).rejects.toThrow();
});

const batch = (ids: string[], tenant = f.tenant) =>
  withTenant(tenant, (tx) => optedOutCustomerIds(tx, ids));

it('batch: empty input is an empty set without a query; a non-uuid throws', async () => {
  expect(await batch([])).toEqual(new Set());
  await expect(batch(['nope'])).rejects.toThrow();
});

it('batch: returns only the opted-out ids, merged lineage both ways, opt-in clears', async () => {
  const a = await customer();
  const b = await customer();
  const kept = await customer();
  const merged = await customer();
  await merge(merged, kept);
  await setStatus(a, 'opted_out');
  await setStatus(merged, 'opted_out');
  expect(await batch([a, b, kept, merged])).toEqual(new Set([a, kept, merged]));
  await setStatus(a, 'opted_in');
  expect(await batch([a, b])).toEqual(new Set());
});

it('batch: an uppercase input id of an opted-out customer is returned as given', async () => {
  const a = await customer();
  const b = await customer();
  await setStatus(a, 'opted_out');
  const upper = a.toUpperCase();
  const set = await batch([upper, b.toUpperCase()]);
  expect(set.has(upper)).toBe(true);
  expect(set).toEqual(new Set([upper]));
  // Both spellings of the same id: each input string is in the set.
  expect(await batch([a, upper])).toEqual(new Set([a, upper]));
});

it('batch: another tenant id is never in the set; no tenant context fails', async () => {
  await withTenant(f.foreignTenant, (tx) =>
    tx.execute(sql`INSERT INTO opt_outs(tenant_id,customer_id,status,source,changed_by,changed_at)
      VALUES (${f.foreignTenant},${f.foreignCustomer},'opted_out','staff',${f.actors.foreign.userId},now())
      ON CONFLICT (tenant_id, customer_id) DO NOTHING`),
  );
  expect(await batch([f.foreignCustomer])).toEqual(new Set());
  expect(await batch([f.foreignCustomer], f.foreignTenant)).toEqual(new Set([f.foreignCustomer]));
  const c = await customer();
  await expect(
    withTenant(f.tenant, async (tx) => {
      await tx.execute(sql`SELECT set_config('app.tenant_id', '', true)`);
      return optedOutCustomerIds(tx, [c]);
    }),
  ).rejects.toThrow();
});
