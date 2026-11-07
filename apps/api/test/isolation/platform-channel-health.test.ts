// S2-18a, migration 0039, Q-25 (b): real logins on platform_channel_health and
// channel_health_sync. spa_platform reads every tenant's rows and nothing else of the channel
// data; spa_app only syncs its own tenant's account through the function, never reads the table.
// Owner-side catalog, drops, the 60-second rule and reconcile: db/platform-channel-health.test.sql.
import { sql, type SQL } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  closeDatabase,
  withPlatform,
  withPlatformTenant,
  withTenant,
} from '../../src/platform/db/index.js';
import { asOwnerTenant } from '../support/bare-tenant-fixture.js';
import { createTestTenant } from '../support/tenant-fixture.js';
import {
  onFreshConnection,
  onGatewayConnection,
  onRelayConnection,
  sqlState,
} from '../support/db.js';

const COLUMNS = [
  'account_tenant_id',
  'channel_account_id',
  'close_code',
  'kind',
  'last_event_at',
  'last_probe_at',
  'recent_drops',
  'session_state',
  'status_changed_at',
  'status_reason',
  'synced_at',
];

async function fixture(name: string, sessionState: string) {
  const tenantId = await createTestTenant(name);
  const [branchId, accountId] = [uuidv7(), uuidv7()];
  await asOwnerTenant(tenantId, async (c) => {
    await c.query('INSERT INTO branches (id, tenant_id, name) VALUES ($1, $2, $3)', [
      branchId,
      tenantId,
      `${name} branch`,
    ]);
    await c.query(
      `INSERT INTO channel_accounts (id, tenant_id, branch_id, kind, session_state, status_reason,
         close_code, last_event_at, last_probe_at, self_uid, display_name, session_enc, session_key_version)
       VALUES ($1, $2, $3, 'zalo_personal', $4, 'listener_closed', 1006, now(), now(), $5, $6, $7, 1)`,
      [accountId, tenantId, branchId, sessionState, `uid-${accountId}`, name, Buffer.from([7])],
    );
  });
  return { tenantId, accountId };
}
const syncAsApp = (tenantId: string, accountId: string) =>
  withTenant(tenantId, (tx) =>
    tx.execute(sql`SELECT public.channel_health_sync(${accountId}::uuid)`),
  );
const platformRows = (ids: string[]) =>
  withPlatform(async (tx) => {
    const result = await tx.execute(
      sql`SELECT * FROM platform_channel_health WHERE channel_account_id IN (${sql.join(
        ids.map((id) => sql`${id}::uuid`),
        sql`, `,
      )}) ORDER BY channel_account_id`,
    );
    return result.rows;
  });

let a: Awaited<ReturnType<typeof fixture>>;
let b: Awaited<ReturnType<typeof fixture>>;
beforeAll(async () => {
  a = await fixture('Health iso A', 'disconnected');
  b = await fixture('Health iso B', 'connected');
  await syncAsApp(a.tenantId, a.accountId);
  await syncAsApp(b.tenantId, b.accountId);
});
afterAll(closeDatabase);

describe('spa_platform on platform_channel_health', () => {
  it('reads the rows of both tenants, with the D1 columns only', async () => {
    const rows = await platformRows([a.accountId, b.accountId]);
    expect(rows).toHaveLength(2);
    for (const row of rows) expect(Object.keys(row).sort()).toEqual(COLUMNS);
    const byId = new Map(rows.map((r) => [String(r.channel_account_id), r] as const));
    expect(byId.get(a.accountId)).toMatchObject({
      account_tenant_id: a.tenantId,
      kind: 'zalo_personal',
      session_state: 'disconnected',
      status_reason: 'listener_closed',
      close_code: 1006,
    });
    expect(byId.get(b.accountId)).toMatchObject({
      account_tenant_id: b.tenantId,
      session_state: 'connected',
    });
    const text = JSON.stringify(rows);
    for (const secret of ['uid-', 'Health iso', 'branch']) expect(text).not.toContain(secret);
  });

  it.each([
    sql`INSERT INTO platform_channel_health (channel_account_id, account_tenant_id, kind, session_state, status_changed_at)
        VALUES (gen_random_uuid(), gen_random_uuid(), 'zalo_personal', 'connected', now())`,
    sql`UPDATE platform_channel_health SET session_state = 'connected'`,
    sql`DELETE FROM platform_channel_health`,
    sql`TRUNCATE platform_channel_health`,
  ])('cannot write the table directly (42501): %#', async (statement) => {
    expect(await sqlState(withPlatform((tx) => tx.execute(statement)))).toBe('42501');
  });

  it('cannot execute channel_health_sync, with or without a tenant context (42501)', async () => {
    const call = sql`SELECT public.channel_health_sync(${a.accountId}::uuid)`;
    expect(await sqlState(withPlatform((tx) => tx.execute(call)))).toBe('42501');
    expect(await sqlState(withPlatformTenant(a.tenantId, (tx) => tx.execute(call)))).toBe('42501');
  });

  // S2-18 done criterion: no channel, chat or customer data, not even inside the target tenant.
  const reads: [string, SQL][] = [
    ['channel_accounts', sql`SELECT id FROM channel_accounts`],
    ['channel_accounts.session_enc', sql`SELECT session_enc FROM channel_accounts`],
    ['messages', sql`SELECT 1 FROM messages`],
    ['customers', sql`SELECT 1 FROM customers`],
    ['conversations', sql`SELECT 1 FROM conversations`],
    ['channel_events_raw', sql`SELECT 1 FROM channel_events_raw`],
  ];
  it.each(reads)('cannot read %s (42501 or 42704) under withPlatform', async (_name, statement) => {
    // Without a tenant, planning a PUBLIC tenant policy may fail first (42704): denied either way.
    expect(['42501', '42704']).toContain(
      await sqlState(withPlatform((tx) => tx.execute(statement))),
    );
  });
  it.each(reads)('cannot read %s (42501) under withPlatformTenant', async (_name, statement) => {
    expect(await sqlState(withPlatformTenant(a.tenantId, (tx) => tx.execute(statement)))).toBe(
      '42501',
    );
  });
});

describe('other runtime roles on platform_channel_health', () => {
  it('spa_app cannot read the table, even in its own tenant (42501)', async () => {
    expect(
      await sqlState(
        withTenant(a.tenantId, (tx) => tx.execute(sql`SELECT 1 FROM platform_channel_health`)),
      ),
    ).toBe('42501');
  });

  it('spa_relay and spa_gateway cannot read the table (42501)', async () => {
    const read = 'SELECT 1 FROM platform_channel_health';
    expect(await sqlState(onRelayConnection((q) => q(read)))).toBe('42501');
    expect(await sqlState(onGatewayConnection((q) => q(read)))).toBe('42501');
  });

  it('spa_app syncs its own account only; another tenant account is not found (P0002)', async () => {
    const [beforeB] = await platformRows([b.accountId]);
    await asOwnerTenant(a.tenantId, (c) =>
      c.query(
        `UPDATE channel_accounts SET session_state = 'connected', status_reason = NULL,
           close_code = NULL, status_changed_at = now() WHERE id = $1`,
        [a.accountId],
      ),
    );
    await syncAsApp(a.tenantId, a.accountId);
    const [afterA] = await platformRows([a.accountId]);
    expect(afterA).toMatchObject({
      account_tenant_id: a.tenantId,
      session_state: 'connected',
      status_reason: null,
      close_code: null,
    });
    expect(await sqlState(syncAsApp(a.tenantId, b.accountId))).toBe('P0002');
    const [afterB] = await platformRows([b.accountId]);
    expect(afterB?.account_tenant_id).toBe(b.tenantId);
    expect(Date.parse(String(afterB?.synced_at))).toBe(Date.parse(String(beforeB?.synced_at)));
    expect(afterB?.session_state).toBe(beforeB?.session_state);
  });

  it('spa_app without a tenant context cannot sync (42501)', async () => {
    const call = 'SELECT public.channel_health_sync($1::uuid)';
    expect(await sqlState(onFreshConnection((q) => q(call, [a.accountId])))).toBe('42501');
  });
});
