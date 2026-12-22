// S15-15e (A17, ADR 0003 M13/M17; CLAUDE.md invariants 1, 4, 5, 6): friend rows of
// channel_contacts become customers only through findOrCreateCustomer and only with a globalId.
// Real spa_app transactions under RLS; contact rows written by spa_gateway as in production.
// Synthetic UIDs and globalIds; none of them may reach the logs.
import { Writable } from 'node:stream';
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { closeDatabase, withTenant } from '../../../src/platform/db/index.js';
import { createChannelAccount } from '../../../src/modules/channel/channel-account.repository.js';
import {
  armContactSweep,
  CONTACT_SWEEP_BATCH,
  createContactSweepLogger,
  processContactCustomers,
  recomputeNicknamesOfAccount,
} from '../../../src/modules/channel/inbound/contact-sweep.js';
import { applyMerge } from '../../../src/modules/customer/customer-merge.repository.js';
import { lockAccount } from '../../../src/modules/channel/inbound/ingest.js';
import { findOrCreateCustomer } from '../../../src/modules/chat/inbound/thread.repository.js';
import { onGatewayConnection } from '../../support/db.js';
import { createTestTenant } from '../../support/tenant-fixture.js';

// A real SQL error (division by zero, 22012) in the conflict recorder, switched on per test.
const failure = vi.hoisted(() => ({ recordIdentityConflict: false }));
vi.mock('../../../src/modules/customer/zalo-profile-link.js', async (importOriginal) => {
  const real =
    await importOriginal<typeof import('../../../src/modules/customer/zalo-profile-link.js')>();
  const { sql: q } = await import('drizzle-orm');
  return {
    ...real,
    recordIdentityConflict: async (...args: Parameters<typeof real.recordIdentityConflict>) => {
      if (failure.recordIdentityConflict) await args[0].execute(q`SELECT 1 / 0`);
      return real.recordIdentityConflict(...args);
    },
  };
});

const logs: string[] = [];
const secrets: string[] = [];
const logger = createContactSweepLogger(
  'debug',
  new Writable({
    write(chunk: Buffer, _encoding, done) {
      logs.push(chunk.toString());
      done();
    },
  }),
);
const sweep = (tenantId: string, limit?: number) =>
  processContactCustomers(tenantId, { logger, ...(limit ? { limit } : {}) });
const uid = () => {
  const value = `uid-${uuidv7()}`;
  secrets.push(value);
  return value;
};
const gid = () => {
  const value = `synthetic-gid-${uuidv7().replaceAll('-', '')}`;
  secrets.push(value);
  return value;
};

/** A branch, its owner and a zalo_personal account; reuses the tenant when given. */
async function account(tenantId = '') {
  tenantId ||= await createTestTenant(`Contact sweep ${uuidv7()}`);
  const branchId = uuidv7();
  const userId = uuidv7();
  await withTenant(tenantId, async (tx) => {
    await tx.execute(sql`INSERT INTO branches (id, tenant_id, name)
      VALUES (${branchId}, ${tenantId}, ${`Branch ${branchId}`})`);
    await tx.execute(sql`INSERT INTO users (id, tenant_id, full_name, email, status)
      VALUES (${userId}, ${tenantId}, 'Owner', ${`${userId}@example.test`}, 'active')`);
  });
  const kind = 'zalo_personal' as const;
  const result = await withTenant(tenantId, (tx) =>
    createChannelAccount(tx, { tenantId, branchId, createdBy: userId, kind }, 1),
  );
  if (!result.ok) throw new Error('FIXTURE_ACCOUNT_REFUSED');
  return { tenantId, accountId: result.id, userId };
}
type Account = Awaited<ReturnType<typeof account>>;

/** As spa_gateway: the only role that writes the synced columns. */
async function asGateway(tenantId: string, text: string, params: unknown[]) {
  await onGatewayConnection(async (query) => {
    await query('BEGIN');
    try {
      await query("SELECT set_config('app.tenant_id', $1, true)", [tenantId]);
      await query(text, params);
      await query('COMMIT');
    } catch (error) {
      await query('ROLLBACK');
      throw error;
    }
  });
}
async function friend(
  a: Account,
  options: { uid?: string; g?: string | null; isFriend?: boolean } = {},
) {
  const id = uuidv7();
  const external = options.uid ?? uid();
  await asGateway(
    a.tenantId,
    `INSERT INTO channel_contacts (tenant_id, id, channel_account_id, kind, external_id,
       display_name, global_id, is_friend, member_count, last_synced_at)
     VALUES ($1, $2, $3, 'user', $4, 'Friend', $5, $6, NULL, now())`,
    [
      a.tenantId,
      id,
      a.accountId,
      external,
      options.g === undefined ? gid() : options.g,
      options.isFriend ?? true,
    ],
  );
  return { id, uid: external };
}
const rows = <T extends Record<string, unknown>>(tenantId: string, query: ReturnType<typeof sql>) =>
  withTenant(tenantId, async (tx) => (await tx.execute<T>(query)).rows);
const contactOf = async (tenantId: string, id: string) =>
  (
    await rows<{ customer_id: string | null }>(
      tenantId,
      sql`SELECT customer_id FROM channel_contacts WHERE id = ${id}`,
    )
  )[0]!.customer_id;
const state = (tenantId: string) =>
  withTenant(tenantId, async (tx) => ({
    customers: (
      await tx.execute<{ id: string; source: string; provisional: boolean; merged: string | null }>(
        sql`SELECT id, source, provisional, merged_into_id AS merged FROM customers ORDER BY id`,
      )
    ).rows,
    uids: (
      await tx.execute<{ customer_id: string; channel_account_id: string; value: string }>(sql`
        SELECT customer_id, channel_account_id, value FROM customer_identities
        WHERE kind = 'zalo_uid' ORDER BY value`)
    ).rows,
    globalIds: (
      await tx.execute<{ global_id: string; customer_id: string }>(
        sql`SELECT global_id, customer_id FROM customer_global_ids`,
      )
    ).rows,
    conflicts: (
      await tx.execute<{ kind: string; customer_id: string; other_customer_id: string }>(
        sql`SELECT kind, customer_id, other_customer_id FROM customer_identity_conflicts`,
      )
    ).rows,
    created: (
      await tx.execute<{ payload: { customerId: string; source: string } }>(sql`
        SELECT payload FROM outbox_events WHERE event_type = 'customer.created'`)
    ).rows.map((r) => r.payload),
  }));
/** The message path (S15-14): a customer created by ingest for `u` with globalId `g`. */
const fromMessage = (a: Account, u: string, g: string) =>
  withTenant(a.tenantId, async (tx) => {
    const locked = await lockAccount(tx, a.accountId, 'event');
    return findOrCreateCustomer(tx, locked, u, 'Message', null, g);
  });
/** The message path without a globalId: a provisional customer for `u` that holds no g. */
const fromMessageNoG = (a: Account, u: string) =>
  withTenant(a.tenantId, async (tx) => {
    const locked = await lockAccount(tx, a.accountId, 'event');
    return findOrCreateCustomer(tx, locked, u, 'Message');
  });
const merges = (tenantId: string) =>
  rows<{ merged_customer_id: string; kept_customer_id: string; actor_kind: string }>(
    tenantId,
    sql`SELECT merged_customer_id, kept_customer_id, actor_kind FROM customer_merges`,
  );

afterEach(() => {
  for (const secret of secrets) expect(logs.join('')).not.toContain(secret);
  expect(logs.join('')).not.toContain('Friend');
});
afterAll(closeDatabase);

describe('contact sweep (S15-15e)', () => {
  it('turns a friend with a globalId into a provisional zalo_sync customer', async () => {
    const a = await account();
    const g = gid();
    const c = await friend(a, { g });
    expect(await sweep(a.tenantId)).toEqual({ processed: 1, linked: 1, failed: 0, more: false });
    const s = await state(a.tenantId);
    expect(s.customers).toMatchObject([{ source: 'zalo_sync', provisional: true, merged: null }]);
    const id = s.customers[0]!.id;
    expect(s.uids).toEqual([{ customer_id: id, channel_account_id: a.accountId, value: c.uid }]);
    expect(s.globalIds).toEqual([{ global_id: g, customer_id: id }]);
    expect(await contactOf(a.tenantId, c.id)).toBe(id);
    expect(s.created).toEqual([{ customerId: id, source: 'zalo_sync' }]);
  });

  it('joins the same globalId on a second account (other UID) to the same customer', async () => {
    const a = await account();
    const b = await account(a.tenantId);
    const g = gid();
    const ca = await friend(a, { g });
    const cb = await friend(b, { g });
    await sweep(a.tenantId);
    const s = await state(a.tenantId);
    expect(s.customers).toHaveLength(1);
    const id = s.customers[0]!.id;
    expect(s.uids).toHaveLength(2);
    expect(s.uids.every((u) => u.customer_id === id)).toBe(true);
    expect(s.uids.map((u) => u.channel_account_id).sort()).toEqual(
      [a.accountId, b.accountId].sort(),
    );
    expect(await contactOf(a.tenantId, ca.id)).toBe(id);
    expect(await contactOf(a.tenantId, cb.id)).toBe(id);
    expect(s.created).toHaveLength(1);
  });

  it('creates one customer when two sweeps of accounts A and B run in parallel', async () => {
    const a = await account();
    const b = await account(a.tenantId);
    const g = gid();
    const ca = await friend(a, { g });
    const cb = await friend(b, { g });
    const results = await Promise.all([sweep(a.tenantId), sweep(a.tenantId)]);
    expect(results.reduce((n, r) => n + r.failed, 0)).toBe(0);
    expect(results.reduce((n, r) => n + r.linked, 0)).toBe(2);
    const s = await state(a.tenantId);
    expect(s.customers.filter((c) => !c.merged)).toHaveLength(1);
    const id = s.customers[0]!.id;
    expect(await contactOf(a.tenantId, ca.id)).toBe(id);
    expect(await contactOf(a.tenantId, cb.id)).toBe(id);
    expect(s.globalIds).toEqual([{ global_id: g, customer_id: id }]);
  });

  it('links to the customer already owning the globalId from a message', async () => {
    const a = await account();
    const b = await account(a.tenantId);
    const g = gid();
    const owner = await fromMessage(a, uid(), g);
    const c = await friend(b, { g });
    await sweep(a.tenantId);
    const s = await state(a.tenantId);
    expect(s.customers.map((x) => x.id)).toEqual([owner]);
    expect(s.customers[0]!.source).toBe('zalo');
    expect(await contactOf(a.tenantId, c.id)).toBe(owner);
    expect(s.uids.find((u) => u.value === c.uid)).toMatchObject({
      customer_id: owner,
      channel_account_id: b.accountId,
    });
  });

  it('creates no customer for a friend without a globalId', async () => {
    const a = await account();
    const c = await friend(a, { g: null });
    expect(await sweep(a.tenantId)).toEqual({ processed: 0, linked: 0, failed: 0, more: false });
    expect((await state(a.tenantId)).customers).toEqual([]);
    expect(await contactOf(a.tenantId, c.id)).toBeNull();
  });

  it('leaves excluded, gone, unfriended and removed-account rows untouched', async () => {
    const a = await account();
    const removed = await account(a.tenantId);
    const excluded = await friend(a);
    const gone = await friend(a);
    const unfriended = await friend(a, { isFriend: false });
    const onRemoved = await friend(removed);
    await withTenant(a.tenantId, async (tx) => {
      await tx.execute(sql`UPDATE channel_contacts SET excluded_at = now(),
        excluded_by_user_id = ${a.userId}, updated_at = now() WHERE id = ${excluded.id}`);
      await tx.execute(sql`UPDATE channel_accounts SET lifecycle = 'removed',
        desired_state = 'stopped', removed_at = now() WHERE id = ${removed.accountId}`);
    });
    await asGateway(
      a.tenantId,
      'UPDATE channel_contacts SET gone_at = now(), updated_at = now() WHERE id = $1',
      [gone.id],
    );
    expect(await sweep(a.tenantId)).toEqual({ processed: 0, linked: 0, failed: 0, more: false });
    expect((await state(a.tenantId)).customers).toEqual([]);
    for (const c of [excluded, gone, unfriended, onRemoved])
      expect(await contactOf(a.tenantId, c.id)).toBeNull();
  });

  it('processes nothing on a second run and reports more only for a full batch', async () => {
    const a = await account();
    await friend(a);
    await friend(a);
    await friend(a);
    expect(await sweep(a.tenantId, 2)).toMatchObject({ processed: 2, linked: 2, more: true });
    expect(await sweep(a.tenantId, 2)).toMatchObject({ processed: 1, linked: 1, more: false });
    expect(await sweep(a.tenantId)).toEqual({ processed: 0, linked: 0, failed: 0, more: false });
    expect((await state(a.tenantId)).customers).toHaveLength(3);
  });

  it('rotates durably failing rows to the back so a later healthy friend is reached', async () => {
    const a = await account();
    // An empty display name passes channel_contacts but fails customers_display_name_length on
    // every run: a durable failure. Their ids sort before the healthy friend's uuidv7.
    await asGateway(
      a.tenantId,
      `INSERT INTO channel_contacts (tenant_id, id, channel_account_id, kind, external_id,
         display_name, global_id, is_friend, member_count, last_synced_at)
       SELECT $1, ('00' || substr(replace(gen_random_uuid()::text, '-', ''), 3))::uuid, $2, 'user', 'fail-' || i || '-' || $3, '',
         'fail-gid-' || i || '-' || $3, true, NULL, now()
       FROM generate_series(1, $4::int) AS i`,
      [a.tenantId, a.accountId, uuidv7().replaceAll('-', ''), CONTACT_SWEEP_BATCH + 5],
    );
    const healthy = await friend(a);
    expect(await sweep(a.tenantId)).toEqual({
      processed: CONTACT_SWEEP_BATCH,
      linked: 0,
      failed: CONTACT_SWEEP_BATCH,
      more: false,
    });
    expect(await contactOf(a.tenantId, healthy.id)).toBeNull();
    const second = await sweep(a.tenantId);
    expect(second.linked).toBe(1);
    expect(await contactOf(a.tenantId, healthy.id)).not.toBeNull();
    expect((await state(a.tenantId)).customers).toHaveLength(1);
  });

  it('a sweep of tenant B neither reads nor changes tenant A rows', async () => {
    const a = await account();
    const b = await account();
    const c = await friend(a);
    expect(await sweep(b.tenantId)).toEqual({ processed: 0, linked: 0, failed: 0, more: false });
    expect(await contactOf(a.tenantId, c.id)).toBeNull();
    expect((await state(a.tenantId)).customers).toEqual([]);
    expect((await state(b.tenantId)).customers).toEqual([]);
  });

  it('takes the S15-14 conflict path when the g owner already has another UID on the account', async () => {
    const a = await account();
    const g = gid();
    const owner = await fromMessage(a, uid(), g);
    const c = await friend(a, { g });
    expect(await sweep(a.tenantId)).toMatchObject({ processed: 1, linked: 1, failed: 0 });
    const s = await state(a.tenantId);
    expect(s.customers).toHaveLength(2);
    const other = s.customers.find((x) => x.id !== owner)!;
    expect(other).toMatchObject({ provisional: true, source: 'zalo_sync' });
    expect(s.globalIds).toEqual([{ global_id: g, customer_id: owner }]);
    expect(s.conflicts).toEqual([
      { kind: 'global_id', customer_id: other.id, other_customer_id: owner },
    ]);
    expect(await contactOf(a.tenantId, c.id)).toBe(other.id);
  });

  it('arms one sweep job per bucket only when the account has a friend waiting', async () => {
    const a = await account();
    const jobs = () =>
      rows<{ id: string }>(
        a.tenantId,
        sql`SELECT id FROM outbox_events WHERE event_type = 'queue.job'
          AND payload->>'type' = 'channel.contact_sweep'`,
      );
    await withTenant(a.tenantId, (tx) => armContactSweep(tx, a.tenantId, a.accountId));
    expect(await jobs()).toEqual([]);
    await friend(a);
    await withTenant(a.tenantId, (tx) => armContactSweep(tx, a.tenantId, a.accountId));
    await withTenant(a.tenantId, (tx) => armContactSweep(tx, a.tenantId, a.accountId));
    expect(await jobs()).toHaveLength(1);
  });
});

describe('contact sweep applies the friend globalId to a known UID (S15-22a)', () => {
  it('attaches g to the customer already owning the UID without changing its source', async () => {
    const a = await account();
    const g = gid();
    const u = uid();
    const x = await fromMessageNoG(a, u);
    const c = await friend(a, { uid: u, g });
    expect(await sweep(a.tenantId)).toEqual({ processed: 1, linked: 1, failed: 0, more: false });
    const s = await state(a.tenantId);
    expect(s.customers).toMatchObject([{ id: x, source: 'zalo', merged: null }]);
    expect(s.globalIds).toEqual([{ global_id: g, customer_id: x }]);
    expect(await contactOf(a.tenantId, c.id)).toBe(x);
    expect(s.created).toEqual([{ customerId: x, source: 'zalo' }]);
  });

  it('merges a clean provisional UID owner into the g owner as the system, audited without secrets', async () => {
    const a = await account();
    const b = await account(a.tenantId);
    const g = gid();
    const u = uid();
    const y = await fromMessage(b, uid(), g);
    const x = await fromMessageNoG(a, u);
    const c = await friend(a, { uid: u, g });
    expect(await sweep(a.tenantId)).toEqual({ processed: 1, linked: 1, failed: 0, more: false });
    const s = await state(a.tenantId);
    expect(s.customers.find((k) => k.id === x)!.merged).toBe(y);
    expect(await merges(a.tenantId)).toEqual([
      { merged_customer_id: x, kept_customer_id: y, actor_kind: 'system' },
    ]);
    const audit = await rows<{ actor_kind: string; row: string }>(
      a.tenantId,
      sql`SELECT actor_kind, row_to_json(a)::text AS row FROM audit_logs a
        WHERE action = 'customer.merged'`,
    );
    expect(audit).toHaveLength(1);
    expect(audit[0]!.actor_kind).toBe('system');
    expect(audit[0]!.row).not.toContain(u);
    expect(audit[0]!.row).not.toContain(g);
    expect(await contactOf(a.tenantId, c.id)).toBe(y);
    expect(s.globalIds).toEqual([{ global_id: g, customer_id: y }]);
    expect(s.conflicts).toEqual([]);
    expect(await sweep(a.tenantId)).toEqual({ processed: 0, linked: 0, failed: 0, more: false });
    expect(await merges(a.tenantId)).toHaveLength(1);
  });

  it('records a global_id conflict, not a merge, when the UID owner is no longer provisional', async () => {
    const a = await account();
    const b = await account(a.tenantId);
    const g = gid();
    const u = uid();
    const y = await fromMessage(b, uid(), g);
    const x = await fromMessageNoG(a, u);
    await withTenant(a.tenantId, (tx) =>
      tx.execute(sql`UPDATE customers SET provisional = false WHERE id = ${x}`),
    );
    const c = await friend(a, { uid: u, g });
    expect(await sweep(a.tenantId)).toEqual({ processed: 1, linked: 1, failed: 0, more: false });
    const s = await state(a.tenantId);
    expect(await merges(a.tenantId)).toEqual([]);
    expect(s.customers.every((k) => k.merged === null)).toBe(true);
    expect(s.customers.find((k) => k.id === x)!.source).toBe('zalo');
    expect(s.conflicts).toHaveLength(1);
    expect(s.conflicts[0]!.kind).toBe('global_id');
    expect([s.conflicts[0]!.customer_id, s.conflicts[0]!.other_customer_id].sort()).toEqual(
      [x, y].sort(),
    );
    expect(await contactOf(a.tenantId, c.id)).toBe(x);
    expect(s.globalIds).toEqual([{ global_id: g, customer_id: y }]);
    // Linked: not retried, nothing changes.
    expect(await sweep(a.tenantId)).toEqual({ processed: 0, linked: 0, failed: 0, more: false });
    const again = await state(a.tenantId);
    expect(again.conflicts).toEqual(s.conflicts);
    expect(await merges(a.tenantId)).toEqual([]);
  });

  it('keeps the g the UID owner already holds and links without a conflict row', async () => {
    const a = await account();
    const g1 = gid();
    const g2 = gid();
    const u = uid();
    const x = await fromMessage(a, u, g1);
    const c = await friend(a, { uid: u, g: g2 });
    expect(await sweep(a.tenantId)).toEqual({ processed: 1, linked: 1, failed: 0, more: false });
    const s = await state(a.tenantId);
    expect(await contactOf(a.tenantId, c.id)).toBe(x);
    expect(s.globalIds).toEqual([{ global_id: g1, customer_id: x }]);
    expect(s.conflicts).toEqual([]);
    expect(s.customers).toHaveLength(1);
  });

  it('two parallel sweeps over two accounts holding the same g converge without deadlock', async () => {
    const a = await account();
    const b = await account(a.tenantId);
    const g = gid();
    const ua = uid();
    const ub = uid();
    await fromMessageNoG(a, ua);
    await fromMessageNoG(b, ub);
    const ca = await friend(a, { uid: ua, g });
    const cb = await friend(b, { uid: ub, g });
    const results = await Promise.all([sweep(a.tenantId), sweep(a.tenantId)]);
    expect(results.map((r) => r.failed)).toEqual([0, 0]);
    const s = await state(a.tenantId);
    const alive = s.customers.filter((k) => k.merged === null);
    expect(alive).toHaveLength(1);
    const id = alive[0]!.id;
    expect(await contactOf(a.tenantId, ca.id)).toBe(id);
    expect(await contactOf(a.tenantId, cb.id)).toBe(id);
    expect(await merges(a.tenantId)).toHaveLength(1);
    expect(s.conflicts).toEqual([]);
    expect(s.globalIds).toEqual([{ global_id: g, customer_id: id }]);
  });

  it('rolls the contact back when the globalId step fails and finishes it on the next run', async () => {
    const a = await account();
    const b = await account(a.tenantId);
    const g = gid();
    const u = uid();
    await fromMessage(b, uid(), g);
    const x = await fromMessageNoG(a, u);
    await withTenant(a.tenantId, (tx) =>
      tx.execute(sql`UPDATE customers SET provisional = false WHERE id = ${x}`),
    );
    const c = await friend(a, { uid: u, g });
    failure.recordIdentityConflict = true;
    try {
      expect(await sweep(a.tenantId)).toMatchObject({ processed: 1, linked: 0, failed: 1 });
    } finally {
      failure.recordIdentityConflict = false;
    }
    expect(await contactOf(a.tenantId, c.id)).toBeNull();
    expect((await state(a.tenantId)).conflicts).toEqual([]);
    expect(await sweep(a.tenantId)).toMatchObject({ processed: 1, linked: 1, failed: 0 });
    expect(await contactOf(a.tenantId, c.id)).toBe(x);
    expect((await state(a.tenantId)).conflicts).toHaveLength(1);
  });
});

describe('contact alias sync (S29-01)', () => {
  const contactState = (tenantId: string, id: string) =>
    rows<{
      alias_name: string | null;
      alias_synced_at: string | null;
      updated_at: string;
    }>(
      tenantId,
      sql`SELECT alias_name, alias_synced_at, updated_at FROM channel_contacts WHERE id = ${id}`,
    );
  const customerState = (tenantId: string, id: string) =>
    rows<{
      nickname: string | null;
      display_name: string | null;
      full_name: string | null;
      version: number;
    }>(
      tenantId,
      sql`SELECT nickname, display_name, full_name, version FROM customers WHERE id = ${id}`,
    );
  const setAlias = (a: Account, id: string, alias: string | null) =>
    asGateway(
      a.tenantId,
      `UPDATE channel_contacts SET alias_name = $2, alias_changed_at = clock_timestamp(),
        updated_at = now() WHERE id = $1`,
      [id, alias],
    );

  it('applies the alias of a non-friend to the customer of that UID, also one created later', async () => {
    const a = await account();
    const c = await friend(a, { g: null, isFriend: false });
    await setAlias(a, c.id, 'Dino');
    // No customer yet: nothing to apply, and the row stays unmarked.
    expect(await sweep(a.tenantId)).toMatchObject({ processed: 0, failed: 0 });
    const customerId = await withTenant(a.tenantId, async (tx) => {
      const locked = await lockAccount(tx, a.accountId, 'event');
      return findOrCreateCustomer(tx, locked, c.uid, null);
    });
    expect(await sweep(a.tenantId)).toMatchObject({ processed: 1, linked: 0, failed: 0 });
    expect(await customerState(a.tenantId, customerId!)).toMatchObject([{ nickname: 'Dino' }]);
    expect(await contactOf(a.tenantId, c.id)).toBeNull();
    await setAlias(a, c.id, null);
    // A removed alias has no name to apply; the stale nickname must still be cleared.
    await sweep(a.tenantId);
    expect(await customerState(a.tenantId, customerId!)).toMatchObject([{ nickname: null }]);
  });

  it('copies the friend alias into customers.nickname and falls back to null when removed', async () => {
    const a = await account();
    const c = await friend(a, { g: gid() });
    await setAlias(a, c.id, 'Chị Hà VIP');
    expect(await sweep(a.tenantId)).toMatchObject({ processed: 1, linked: 1, failed: 0 });
    const id = await contactOf(a.tenantId, c.id);
    expect(id).not.toBeNull();
    expect(await customerState(a.tenantId, id!)).toEqual([
      {
        nickname: 'Chị Hà VIP',
        display_name: 'Friend',
        full_name: null,
        version: 1,
      },
    ]);
    expect((await contactState(a.tenantId, c.id))[0]).toMatchObject({
      alias_name: 'Chị Hà VIP',
    });
    const synced = (await contactState(a.tenantId, c.id))[0]!;
    expect(synced.alias_synced_at).toBe(synced.updated_at);

    await setAlias(a, c.id, 'Tên mới');
    expect(await sweep(a.tenantId)).toMatchObject({ processed: 1, linked: 0, failed: 0 });
    expect((await customerState(a.tenantId, id!))[0]?.nickname).toBe('Tên mới');
    expect((await customerState(a.tenantId, id!))[0]?.version).toBe(1);

    await setAlias(a, c.id, null);
    expect(await sweep(a.tenantId)).toMatchObject({ processed: 1, linked: 0, failed: 0 });
    expect((await customerState(a.tenantId, id!))[0]?.nickname).toBeNull();
    expect((await customerState(a.tenantId, id!))[0]?.version).toBe(1);
    expect(await sweep(a.tenantId)).toEqual({ processed: 0, linked: 0, failed: 0, more: false });
  });

  it('uses the newest synced non-empty alias across linked accounts of one customer', async () => {
    const a = await account();
    const b = await account(a.tenantId);
    const g = gid();
    const ca = await friend(a, { g });
    const cb = await friend(b, { g });
    await setAlias(a, ca.id, 'Alias A');
    await setAlias(b, cb.id, 'Alias B');
    await sweep(a.tenantId);
    const id = (await state(a.tenantId)).customers[0]!.id;
    expect(await contactOf(a.tenantId, ca.id)).toBe(id);
    expect(await contactOf(a.tenantId, cb.id)).toBe(id);
    // B's alias changed last: it wins. Removing it falls back to A's.
    expect((await customerState(a.tenantId, id))[0]?.nickname).toBe('Alias B');
    await setAlias(b, cb.id, null);
    await sweep(a.tenantId);
    expect((await customerState(a.tenantId, id))[0]?.nickname).toBe('Alias A');
  });

  it('keeps the most recently changed alias, and drops those of a removed account', async () => {
    const a = await account();
    const b = await account(a.tenantId);
    const g = gid();
    const ca = await friend(a, { g });
    const cb = await friend(b, { g });
    await setAlias(b, cb.id, 'Alias B');
    await setAlias(a, ca.id, 'Alias A');
    await sweep(a.tenantId);
    const id = (await state(a.tenantId)).customers[0]!.id;
    expect((await customerState(a.tenantId, id))[0]?.nickname).toBe('Alias A');
    await withTenant(a.tenantId, async (tx) => {
      await tx.execute(
        sql`UPDATE channel_accounts SET lifecycle = 'removed', desired_state = 'stopped', removed_at = now()
          WHERE id = ${a.accountId}`,
      );
      await recomputeNicknamesOfAccount(tx, a.accountId);
    });
    expect((await customerState(a.tenantId, id))[0]?.nickname).toBe('Alias B');
  });

  it('names the kept customer right away when a non-friend with an alias is merged into it', async () => {
    const a = await account();
    const stranger = await friend(a, { g: null, isFriend: false });
    await setAlias(a, stranger.id, 'Dino');
    const [from, to] = await withTenant(a.tenantId, async (tx) => {
      const locked = await lockAccount(tx, a.accountId, 'event');
      return [
        (await findOrCreateCustomer(tx, locked, stranger.uid, null))!,
        (await findOrCreateCustomer(tx, locked, uid(), null))!,
      ];
    });
    await sweep(a.tenantId);
    await withTenant(a.tenantId, (tx) =>
      applyMerge(tx, { keptId: to, mergedId: from, actor: { kind: 'system' } }),
    );
    expect(await customerState(a.tenantId, to)).toMatchObject([{ nickname: 'Dino' }]);
  });

  it('does not overwrite a manual full name', async () => {
    const a = await account();
    const u = uid();
    const owner = await fromMessage(a, u, gid());
    await withTenant(a.tenantId, (tx) =>
      tx.execute(sql`UPDATE customers SET full_name = 'Tên spa đặt' WHERE id = ${owner}`),
    );
    const c = await friend(a, { uid: u });
    await setAlias(a, c.id, 'Biệt danh');
    await sweep(a.tenantId);
    expect(await customerState(a.tenantId, owner)).toEqual([
      {
        nickname: 'Biệt danh',
        display_name: 'Friend',
        full_name: 'Tên spa đặt',
        version: 1,
      },
    ]);
  });

  it('arms a sweep when a linked contact alias is dirty', async () => {
    const a = await account();
    const c = await friend(a, { g: gid() });
    await sweep(a.tenantId);
    const count = async () =>
      (
        await rows<{ n: number }>(
          a.tenantId,
          sql`SELECT count(*)::int AS n FROM outbox_events WHERE event_type = 'queue.job'
            AND payload->>'type' = 'channel.contact_sweep'`,
        )
      )[0]!.n;
    expect(await count()).toBe(0);
    await setAlias(a, c.id, 'Cần đồng bộ');
    await withTenant(a.tenantId, (tx) => armContactSweep(tx, a.tenantId, a.accountId));
    expect(await count()).toBe(1);
    await withTenant(a.tenantId, (tx) => armContactSweep(tx, a.tenantId, a.accountId));
    expect(await count()).toBe(1);
  });
});
