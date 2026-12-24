// S15-15e (A17, ADR 0003 M13/M17; CLAUDE.md invariants 1, 4, 5, 6): friend rows of
// channel_contacts become customers only through findOrCreateCustomer and only with a globalId.
// Real spa_app transactions under RLS; contact rows written by spa_gateway as in production.
// Synthetic UIDs and globalIds; none of them may reach the logs.
import { Writable } from 'node:stream';
import { PLATFORM_BLOCKED_GLOBAL_IDS } from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { closeDatabase, withTenant } from '../../../src/platform/db/index.js';
import { config } from '../../support/session-http.js';
import { ConfigKeyProvider } from '../../../src/platform/crypto/key-provider.js';
import { CryptoService } from '../../../src/platform/crypto/crypto.service.js';
import { TenantKeyRepository } from '../../../src/platform/crypto/tenant-key.repository.js';
import { createChannelAccount } from '../../../src/modules/channel/channel-account.repository.js';
import {
  armContactSweep,
  CONTACT_SWEEP_BATCH,
  createContactSweepLogger,
  processContactCustomers,
  recomputeNicknamesOfAccount,
} from '../../../src/modules/channel/inbound/contact-sweep.js';
import { ZALO_SEND_LIMITS } from '@spamkt/shared';
import { AuditWriter } from '../../../src/modules/audit/audit-writer.js';
import { applyGlobalId } from '../../../src/modules/customer/customer-global-id.js';
import { applyMerge } from '../../../src/modules/customer/customer-merge.repository.js';
import { lockAccount } from '../../../src/modules/channel/inbound/ingest.js';
import { findOrCreateCustomer } from '../../../src/modules/chat/inbound/thread.repository.js';
import { phoneBlindIndex } from '../../../src/modules/customer/customer-write.service.js';
import { phoneOwner } from '../../../src/modules/customer/zalo-profile-link.js';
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

const crypto = new CryptoService(new ConfigKeyProvider(config), new TenantKeyRepository());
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
  processContactCustomers(tenantId, { logger, crypto, ...(limit ? { limit } : {}) });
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

  it('never links a friend whose globalId is a platform-blocked Zalo system account', async () => {
    const a = await account();
    const system = await friend(a, { g: PLATFORM_BLOCKED_GLOBAL_IDS[0]! });
    const person = await friend(a);
    expect(await sweep(a.tenantId)).toMatchObject({ processed: 1, linked: 1, failed: 0 });
    expect(await contactOf(a.tenantId, system.id)).toBeNull();
    expect(await contactOf(a.tenantId, person.id)).not.toBeNull();
    expect(await sweep(a.tenantId)).toMatchObject({ processed: 0, linked: 0 });
    expect((await state(a.tenantId)).customers).toHaveLength(1);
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

  it('applies the alias of a non-friend to the customer that UID already has', async () => {
    const a = await account();
    const c = await friend(a, { g: null, isFriend: false });
    await setAlias(a, c.id, 'Dino');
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

describe('named strangers (owner decision 24/12/2026)', () => {
  const named = async (a: Account, alias = 'KH0001 Lan', g: string | null = null) => {
    const c = await friend(a, { g, isFriend: false });
    await asGateway(
      a.tenantId,
      `UPDATE channel_contacts SET alias_name = $2, display_name = NULL,
        alias_changed_at = clock_timestamp(), updated_at = now() WHERE id = $1`,
      [c.id, alias],
    );
    return c;
  };
  const lookups = (tenantId: string) =>
    rows<{ uid: string; status: string; wait: number; at: string }>(
      tenantId,
      sql`SELECT uid, status, next_attempt_at::text AS at, round(extract(epoch FROM next_attempt_at - now()))::int AS wait
        FROM zalo_profile_lookups ORDER BY next_attempt_at`,
    );
  const profileJobs = (tenantId: string) =>
    rows(
      tenantId,
      sql`SELECT 1 FROM outbox_events WHERE event_type = 'queue.job'
        AND payload->>'type' = 'channel.profile_sweep'`,
    );
  const nicknames = (tenantId: string) =>
    rows<{ nickname: string | null }>(
      tenantId,
      sql`SELECT nickname FROM customers WHERE merged_into_id IS NULL ORDER BY nickname`,
    );

  it('become provisional zalo_sync customers with their alias, one lookup each and one job', async () => {
    const a = await account();
    const one = await named(a, 'KH0001 Lan');
    const two = await named(a, 'LB0002 Mai');
    await withTenant(a.tenantId, (tx) => armContactSweep(tx, a.tenantId, a.accountId));
    expect(await sweep(a.tenantId)).toMatchObject({ failed: 0, more: false });
    const s = await state(a.tenantId);
    expect(s.customers).toMatchObject([
      { source: 'zalo_sync', provisional: true, merged: null },
      { source: 'zalo_sync', provisional: true, merged: null },
    ]);
    expect(s.created.every((e) => e.source === 'zalo_sync')).toBe(true);
    expect(await nicknames(a.tenantId)).toEqual([
      { nickname: 'KH0001 Lan' },
      { nickname: 'LB0002 Mai' },
    ]);
    const queued = await lookups(a.tenantId);
    expect(queued.map((l) => l.uid).sort()).toEqual([one.uid, two.uid].sort());
    // Later than a customer who writes now.
    for (const l of queued) expect(l).toMatchObject({ status: 'pending' });
    expect(queued[0]!.wait).toBeGreaterThan(600);
    // One batch: due at the very same instant, though each row has its own transaction.
    expect(new Set(queued.map((l) => l.at)).size).toBe(1);
    expect(await profileJobs(a.tenantId)).toHaveLength(1);
    // Nothing left to do: no second customer, lookup or job.
    expect(await sweep(a.tenantId)).toMatchObject({ processed: 0 });
    expect((await state(a.tenantId)).customers).toHaveLength(2);
  });

  it('spreads lookups: one call per slot, slower than the gateway allows, with room for writers', async () => {
    const a = await account();
    await withTenant(a.tenantId, (tx) =>
      tx.execute(sql`INSERT INTO zalo_profile_lookups
          (tenant_id, channel_account_id, uid, status, next_attempt_at)
        SELECT ${a.tenantId}::uuid, ${a.accountId}::uuid, 'seed-' || n, 'pending',
          now() + interval '1 hour' FROM generate_series(1, 90) n`),
    );
    const c = await named(a);
    await sweep(a.tenantId);
    const mine = (await lookups(a.tenantId)).find((l) => l.uid === c.uid)!;
    // 90 people fill two slots of 45; each slot is longer than the gateway's 10-minute gap.
    const slot = 660;
    expect(slot * 1000).toBeGreaterThan(ZALO_SEND_LIMITS.profileGapMs);
    expect(mine.wait).toBeGreaterThan(3 * slot - 5);
    expect(mine.wait).toBeLessThanOrEqual(4 * slot);
  });

  it('merge into the same person of the other branch once the globalId is known', async () => {
    const a = await account();
    const b = await account(a.tenantId);
    const g = gid();
    const known = await friend(a, { g });
    await sweep(a.tenantId);
    const kept = (await contactOf(a.tenantId, known.id))!;
    const c = await named(b, 'LB0003 Hoa');
    await sweep(a.tenantId);
    const uidOwner = (await state(a.tenantId)).uids.find((u) => u.value === c.uid)!.customer_id;
    expect(uidOwner).not.toBe(kept);
    const result = await withTenant(a.tenantId, (tx) =>
      applyGlobalId(tx, {
        globalId: g,
        accountId: b.accountId,
        uidOwner,
        audit: new AuditWriter(),
      }),
    );
    expect(result).toEqual({ outcome: 'merged', customerId: kept });
    expect(await nicknames(a.tenantId)).toEqual([{ nickname: 'LB0003 Hoa' }]);
  });

  it('leaves unnamed, excluded and gone strangers alone, and other tenants', async () => {
    const [a, other] = [await account(), await account()];
    await friend(a, { g: null, isFriend: false });
    const excluded = await named(a);
    const gone = await named(a);
    await named(other);
    await rows(
      a.tenantId,
      sql`UPDATE channel_contacts SET excluded_at = now(), excluded_by_user_id = ${a.userId}
        WHERE id = ${excluded.id}`,
    );
    await asGateway(a.tenantId, 'UPDATE channel_contacts SET gone_at = now() WHERE id = $1', [
      gone.id,
    ]);
    expect(await sweep(a.tenantId)).toMatchObject({ processed: 0 });
    expect((await state(a.tenantId)).customers).toEqual([]);
    expect((await state(other.tenantId)).customers).toEqual([]);
  });
});

describe('contact phones (migration 0141)', () => {
  let n = 0;
  const newPhone = () => {
    const value = `+8491${String(1_000_000 + n++)}`;
    secrets.push(value);
    return value;
  };
  /** What a gateway sync writes when the friend list gives this phone. */
  const setPhone = (a: Account, id: string, value: string) =>
    asGateway(
      a.tenantId,
      `UPDATE channel_contacts SET phone = $2, phone_changed_at = clock_timestamp() WHERE id = $1`,
      [id, value],
    );
  const phones = (tenantId: string) =>
    rows<{ customer_id: string; value: string }>(
      tenantId,
      sql`SELECT customer_id, value FROM customer_identities WHERE kind = 'phone' ORDER BY value`,
    );

  it('puts the phone on the customer in the run that links the friend, searchable by blind index', async () => {
    const a = await account();
    const c = await friend(a);
    const p = newPhone();
    await setPhone(a, c.id, p);
    expect(await sweep(a.tenantId)).toMatchObject({ linked: 1, failed: 0 });
    const customer = await contactOf(a.tenantId, c.id);
    expect(await phones(a.tenantId)).toEqual([{ customer_id: customer, value: p }]);
    const found = await withTenant(a.tenantId, async (tx) => {
      const bidx = await phoneBlindIndex(crypto, tx, a.tenantId, p);
      return phoneOwner(tx, bidx);
    });
    expect(found).toBe(customer);
  });

  it('handles a phone that arrives for an already linked friend, once: a removed phone stays removed', async () => {
    const a = await account();
    const c = await friend(a);
    await sweep(a.tenantId);
    const p = newPhone();
    await setPhone(a, c.id, p);
    expect(await sweep(a.tenantId)).toMatchObject({ processed: 1, failed: 0 });
    expect(await phones(a.tenantId)).toHaveLength(1);
    await rows(a.tenantId, sql`DELETE FROM customer_identities WHERE kind = 'phone'`);
    expect(await sweep(a.tenantId)).toMatchObject({ processed: 0 });
    expect(await phones(a.tenantId)).toEqual([]);
  });

  it('keeps the phone a customer already has', async () => {
    const a = await account();
    const c = await friend(a);
    const [first, second] = [newPhone(), newPhone()];
    await setPhone(a, c.id, first);
    await sweep(a.tenantId);
    await setPhone(a, c.id, second);
    expect(await sweep(a.tenantId)).toMatchObject({ processed: 1, failed: 0 });
    expect((await phones(a.tenantId)).map((r) => r.value)).toEqual([first]);
  });

  it('a friend whose phone belongs to a customer with another globalId stays apart', async () => {
    const a = await account();
    const b = await account(a.tenantId);
    const known = await friend(a, { g: gid() });
    const p = newPhone();
    await setPhone(a, known.id, p);
    await sweep(a.tenantId);
    const fresh = await friend(b, { g: gid() });
    await setPhone(b, fresh.id, p);
    expect(await sweep(a.tenantId)).toMatchObject({ failed: 0 });
    expect(await contactOf(a.tenantId, fresh.id)).not.toBe(await contactOf(a.tenantId, known.id));
    expect((await state(a.tenantId)).conflicts).toMatchObject([{ kind: 'phone' }]);
  });

  it('a friend new to the CRM joins the customer who has their phone and no globalId', async () => {
    const a = await account();
    const p = newPhone();
    const owner = uuidv7();
    await withTenant(a.tenantId, async (tx) => {
      await tx.execute(sql`INSERT INTO customers (id, tenant_id, source, full_name)
        VALUES (${owner}, ${a.tenantId}, 'import', 'Known')`);
      await tx.execute(sql`INSERT INTO customer_identities
        (id, tenant_id, customer_id, kind, value, value_bidx) VALUES (${uuidv7()}, ${a.tenantId},
          ${owner}, 'phone', ${p}, ${await phoneBlindIndex(crypto, tx, a.tenantId, p)})`);
    });
    const fresh = await friend(a);
    await setPhone(a, fresh.id, p);
    expect(await sweep(a.tenantId)).toMatchObject({ linked: 1, failed: 0 });
    expect(await contactOf(a.tenantId, fresh.id)).toBe(owner);
    const s = await state(a.tenantId);
    expect(s.customers).toHaveLength(1);
    expect(s.conflicts).toEqual([]);
  });

  it('records a conflict, never a merge, for a phone another customer holds', async () => {
    const a = await account();
    const [one, two] = [await friend(a), await friend(a)];
    const p = newPhone();
    await setPhone(a, one.id, p);
    await sweep(a.tenantId);
    await setPhone(a, two.id, p);
    expect(await sweep(a.tenantId)).toMatchObject({ failed: 0 });
    expect(await phones(a.tenantId)).toHaveLength(1);
    expect(await merges(a.tenantId)).toEqual([]);
    expect((await state(a.tenantId)).conflicts).toEqual([
      {
        kind: 'phone',
        customer_id: await contactOf(a.tenantId, two.id),
        other_customer_id: await contactOf(a.tenantId, one.id),
      },
    ]);
  });

  it('skips an excluded contact and never touches another tenant', async () => {
    const [a, b] = [await account(), await account()];
    const [ca, cb] = [await friend(a), await friend(b)];
    await sweep(a.tenantId);
    await sweep(b.tenantId);
    await setPhone(a, ca.id, newPhone());
    await setPhone(b, cb.id, newPhone());
    await rows(
      a.tenantId,
      sql`UPDATE channel_contacts SET excluded_at = now(), excluded_by_user_id = ${a.userId}
        WHERE id = ${ca.id}`,
    );
    await sweep(a.tenantId);
    expect(await phones(a.tenantId)).toEqual([]);
    expect(await phones(b.tenantId)).toEqual([]);
  });
});
