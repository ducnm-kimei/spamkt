// S15-15e (A17, ADR 0003 M13/M17; CLAUDE.md invariants 1, 4, 5, 6): friend rows of
// channel_contacts become customers only through findOrCreateCustomer and only with a globalId.
// Real spa_app transactions under RLS; contact rows written by spa_gateway as in production.
// Synthetic UIDs and globalIds; none of them may reach the logs.
import { Writable } from 'node:stream';
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { closeDatabase, withTenant } from '../../../src/platform/db/index.js';
import { createChannelAccount } from '../../../src/modules/channel/channel-account.repository.js';
import {
  armContactSweep,
  CONTACT_SWEEP_BATCH,
  createContactSweepLogger,
  processContactCustomers,
} from '../../../src/modules/channel/inbound/contact-sweep.js';
import { lockAccount } from '../../../src/modules/channel/inbound/ingest.js';
import { findOrCreateCustomer } from '../../../src/modules/chat/inbound/thread.repository.js';
import { onGatewayConnection } from '../../support/db.js';
import { createTestTenant } from '../../support/tenant-fixture.js';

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
