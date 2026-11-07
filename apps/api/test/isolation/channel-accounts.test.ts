// S2-03 / migration 0032: spa_app column privileges and tenant isolation.
// Broad Drizzle operations fail closed; repositories must explicitly project and INSERT columns.
// Owner-side catalog, constraints, removal and retention: db/channel-accounts.test.sql.
import { eq, sql, type SQL } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, describe, expect, it } from 'vitest';
import {
  branches,
  users,
  channelAccounts,
  channelAccountStatusEvents,
} from '../../src/db/schema/index.js';
import { closeDatabase, withPlatformTenant, withTenant } from '../../src/platform/db/index.js';
import { asOwnerTenant } from '../support/bare-tenant-fixture.js';
import { createTestTenant } from '../support/tenant-fixture.js';
import { failureOf, sqlState, errorSqlState } from '../support/db.js';

const asApp = (tenantId: string, statement: SQL) =>
  withTenant(tenantId, (tx) => tx.execute(statement));
const projection = {
  id: channelAccounts.id,
  tenantId: channelAccounts.tenantId,
  branchId: channelAccounts.branchId,
  kind: channelAccounts.kind,
  lifecycle: channelAccounts.lifecycle,
  desiredState: channelAccounts.desiredState,
  sessionState: channelAccounts.sessionState,
  statusReason: channelAccounts.statusReason,
  closeCode: channelAccounts.closeCode,
  statusChangedAt: channelAccounts.statusChangedAt,
  lastEventAt: channelAccounts.lastEventAt,
  lastProbeAt: channelAccounts.lastProbeAt,
  lastConnectedAt: channelAccounts.lastConnectedAt,
  lastStatusAt: channelAccounts.lastStatusAt,
  displayName: channelAccounts.displayName,
  selfUid: channelAccounts.selfUid,
  sessionKeyVersion: channelAccounts.sessionKeyVersion,
  sendLimits: channelAccounts.sendLimits,
  removedAt: channelAccounts.removedAt,
  createdBy: channelAccounts.createdBy,
  createdAt: channelAccounts.createdAt,
  updatedAt: channelAccounts.updatedAt,
};
async function accountTenant() {
  const tenantId = await createTestTenant('Channel schema');
  const [branchId, userId, id] = [uuidv7(), uuidv7(), uuidv7()];
  await withTenant(tenantId, async (tx) => {
    await tx.insert(branches).values({ id: branchId, tenantId, name: 'Branch' });
    await tx
      .insert(users)
      .values({ id: userId, tenantId, fullName: 'Owner', email: 'owner@spa.vn' });
    await tx.execute(sql`INSERT INTO channel_accounts (id, tenant_id, branch_id, kind, created_by)
    VALUES (${id}, ${tenantId}, ${branchId}, 'zalo_personal', ${userId})`);
  });
  return { tenantId, branchId, userId, id };
}
const seedSession = (a: Awaited<ReturnType<typeof accountTenant>>) =>
  asOwnerTenant(a.tenantId, (client) =>
    client.query(
      'UPDATE channel_accounts SET session_enc = $1, session_key_version = 1 WHERE id = $2',
      [Buffer.from('x'), a.id],
    ),
  );
const insertEvent = (a: Awaited<ReturnType<typeof accountTenant>>, id = uuidv7()) =>
  asApp(
    a.tenantId,
    sql`INSERT INTO channel_account_status_events
  (id, tenant_id, channel_account_id, from_state, to_state, reason, close_code, at)
  VALUES (${id}, ${a.tenantId}, ${a.id}, NULL, 'disconnected', 'listener_closed', 1006, now())`,
  );

afterAll(closeDatabase);

describe('channel_accounts as spa_app', () => {
  it('raw INSERT of five columns succeeds; Drizzle INSERT is denied (42501)', async () => {
    const a = await accountTenant();
    expect(
      await withTenant(a.tenantId, (tx) => tx.select(projection).from(channelAccounts)),
    ).toHaveLength(1);
    expect(
      await sqlState(
        withTenant(a.tenantId, (tx) =>
          tx.insert(channelAccounts).values({
            tenantId: a.tenantId,
            branchId: a.branchId,
            kind: 'zalo_personal',
            createdBy: a.userId,
          }),
        ),
      ),
    ).toBe('42501');
  });
  it('session reads, SELECT * and empty returning fail; every safe projected column succeeds', async () => {
    const a = await accountTenant();
    await seedSession(a);
    for (const query of [
      sql`SELECT session_enc FROM channel_accounts`,
      sql`SELECT * FROM channel_accounts`,
    ]) {
      expect(await sqlState(asApp(a.tenantId, query))).toBe('42501');
    }
    const error = await failureOf(() =>
      withTenant(a.tenantId, (tx) => tx.select().from(channelAccounts)),
    );
    expect(errorSqlState(error)).toBe('42501');
    expect(
      await sqlState(
        withTenant(a.tenantId, (tx) =>
          tx
            .update(channelAccounts)
            .set({ statusReason: 'test' })
            .where(eq(channelAccounts.id, a.id))
            .returning(),
        ),
      ),
    ).toBe('42501');
    const rows = await withTenant(a.tenantId, (tx) => tx.select(projection).from(channelAccounts));
    expect(rows).toHaveLength(1);
    expect(rows[0]?.sessionKeyVersion).toBe(1);
  });
  it.each([
    'close_code',
    'desired_state',
    'last_connected_at',
    'last_event_at',
    'last_probe_at',
    'last_status_at',
    'lifecycle',
    'removed_at',
    'session_state',
    'status_changed_at',
    'status_reason',
    'updated_at',
  ])('can UPDATE allowed column %s', async (column) => {
    const a = await accountTenant();
    const result = await asApp(
      a.tenantId,
      sql`UPDATE channel_accounts SET ${sql.identifier(column)} = ${sql.identifier(column)} WHERE id = ${a.id}`,
    );
    expect(result.rowCount).toBe(1);
  });
  it.each([
    'session_enc',
    'session_key_version',
    'self_uid',
    'display_name',
    'send_limits',
    'branch_id',
    'kind',
    'created_by',
    'tenant_id',
  ])('cannot UPDATE forbidden column %s', async (column) => {
    const a = await accountTenant();
    expect(
      await sqlState(
        asApp(
          a.tenantId,
          sql`UPDATE channel_accounts SET ${sql.identifier(column)} = DEFAULT WHERE id = ${a.id}`,
        ),
      ),
    ).toBe('42501');
  });
  it('cannot DELETE', async () => {
    const a = await accountTenant();
    expect(
      await sqlState(asApp(a.tenantId, sql`DELETE FROM channel_accounts WHERE id = ${a.id}`)),
    ).toBe('42501');
  });
  it('removal atomically wipes an owner-seeded session', async () => {
    const a = await accountTenant();
    await seedSession(a);
    expect(
      (
        await asApp(
          a.tenantId,
          sql`UPDATE channel_accounts SET lifecycle = 'removed',
   desired_state = 'stopped', removed_at = now() WHERE id = ${a.id}`,
        )
      ).rowCount,
    ).toBe(1);
    const result = await asOwnerTenant(a.tenantId, (client) =>
      client.query(
        'SELECT session_enc IS NULL AND session_key_version IS NULL AS wiped FROM channel_accounts WHERE id = $1',
        [a.id],
      ),
    );
    expect(result.rows).toEqual([{ wiped: true }]);
  });
  it('B cannot see or update A, write A rows, or reference A branch', async () => {
    const a = await accountTenant();
    const b = await accountTenant();
    expect(
      (await asApp(b.tenantId, sql`SELECT id FROM channel_accounts WHERE id = ${a.id}`)).rows,
    ).toEqual([]);
    expect(
      (
        await asApp(
          b.tenantId,
          sql`UPDATE channel_accounts SET status_reason = 'test' WHERE id = ${a.id}`,
        )
      ).rowCount,
    ).toBe(0);
    expect(
      await sqlState(
        asApp(
          b.tenantId,
          sql`INSERT INTO channel_accounts (id, tenant_id, branch_id, kind, created_by)
   VALUES (${uuidv7()}, ${a.tenantId}, ${a.branchId}, 'zalo_personal', ${a.userId})`,
        ),
      ),
    ).toBe('42501');
    expect(
      await sqlState(
        asApp(
          b.tenantId,
          sql`INSERT INTO channel_accounts (id, tenant_id, branch_id, kind, created_by)
   VALUES (${uuidv7()}, ${b.tenantId}, ${a.branchId}, 'zalo_personal', ${b.userId})`,
        ),
      ),
    ).toBe('23503');
  });
});

describe('channel_account_status_events as spa_app', () => {
  it('INSERTs eight columns and SELECTs, but cannot stamp created_at, UPDATE or DELETE', async () => {
    const a = await accountTenant();
    await insertEvent(a);
    const rows = await withTenant(a.tenantId, (tx) => tx.select().from(channelAccountStatusEvents));
    expect(rows).toHaveLength(1);
    expect(rows[0]?.createdAt).toBeInstanceOf(Date);
    expect(
      await sqlState(
        asApp(
          a.tenantId,
          sql`INSERT INTO channel_account_status_events
   (id, tenant_id, channel_account_id, from_state, to_state, reason, close_code, at, created_at)
   VALUES (${uuidv7()}, ${a.tenantId}, ${a.id}, NULL, 'connected', NULL, NULL, now(), now())`,
        ),
      ),
    ).toBe('42501');
    for (const statement of [
      sql`UPDATE channel_account_status_events SET reason = 'test'`,
      sql`DELETE FROM channel_account_status_events`,
    ]) {
      expect(await sqlState(asApp(a.tenantId, statement))).toBe('42501');
    }
  });
  it('B sees none of A history', async () => {
    const a = await accountTenant();
    const b = await accountTenant();
    await insertEvent(a);
    expect(
      (
        await asApp(
          b.tenantId,
          sql`SELECT id FROM channel_account_status_events WHERE channel_account_id = ${a.id}`,
        )
      ).rows,
    ).toEqual([]);
  });
});

it.each(['channel_accounts', 'channel_account_status_events'])(
  'spa_platform cannot SELECT %s',
  async (table) => {
    const a = await accountTenant();
    expect(
      await sqlState(
        withPlatformTenant(a.tenantId, (tx) =>
          tx.execute(sql`SELECT 1 FROM ${sql.identifier(table)}`),
        ),
      ),
    ).toBe('42501');
  },
);
