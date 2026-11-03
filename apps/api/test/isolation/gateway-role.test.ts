// S2-07a: real spa_gateway login, provisioned tenants, exact projections and runtime denials.
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { closeDatabase, withPlatform, withPlatformTenant } from '../../src/platform/db/index.js';
import { asOwnerTenant, setTenantStatus } from '../support/bare-tenant-fixture.js';
import { createProvisionedTenant } from '../support/provisioned-tenant-fixture.js';
import {
  onFreshConnection,
  onGatewayConnection,
  onRelayConnection,
  sqlState,
  type Query,
} from '../support/db.js';

const listSql = 'SELECT * FROM public.gateway_list_channel_accounts()';
async function fixture() {
  const tenant = await createProvisionedTenant();
  const ids = { running: uuidv7(), stopped: uuidv7(), removed: uuidv7(), oa: uuidv7() };
  await asOwnerTenant(tenant.tenantId, async (c) => {
    const branch = await c.query('SELECT id FROM branches WHERE tenant_id=$1', [tenant.tenantId]);
    const branchId = branch.rows[0]?.id as string;
    for (const [name, id] of Object.entries(ids)) {
      await c.query(
        `INSERT INTO channel_accounts
         (id,tenant_id,branch_id,kind,lifecycle,desired_state,removed_at,self_uid,session_enc,session_key_version)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
        [
          id,
          tenant.tenantId,
          branchId,
          name === 'oa' ? 'zalo_oa' : 'zalo_personal',
          name === 'removed' ? 'removed' : 'active',
          name === 'stopped' || name === 'removed' ? 'stopped' : 'running',
          name === 'removed' ? new Date() : null,
          name === 'running' ? `uid-${id}` : null,
          name === 'running' ? Buffer.from([2]) : null,
          name === 'running' ? 1 : null,
        ],
      );
    }
  });
  return { ...tenant, ...ids };
}
let a: Awaited<ReturnType<typeof fixture>>;
let b: Awaited<ReturnType<typeof fixture>>;
beforeAll(async () => {
  a = await fixture();
  b = await fixture();
  await setTenantStatus(b.tenantId, 'suspended');
});
afterAll(closeDatabase);

// Every probe transaction rolls back, including successful session writes.
const inContext = <T>(tenantId: string, run: (query: Query) => Promise<T>) =>
  onGatewayConnection(async (query) => {
    await query('BEGIN');
    try {
      await query("SELECT set_config('app.tenant_id',$1,true)", [tenantId]);
      return await run(query);
    } finally {
      await query('ROLLBACK');
    }
  });
const denied = (statement: string, params?: unknown[]) =>
  sqlState(inContext(a.tenantId, (q) => q(statement, params)));

it('refuses a different login without exposing the configured value', () => {
  const wrongUser = 'not-the-gateway';
  vi.stubEnv('DB_GATEWAY_USER', wrongUser);
  try {
    expect(() => onGatewayConnection(async () => undefined)).toThrow(
      'DB_GATEWAY_USER and DB_GATEWAY_PASSWORD are invalid',
    );
  } finally {
    vi.unstubAllEnvs();
  }
});

describe('spa_gateway directory', () => {
  it('lists both provisioned tenants, suspended included, running/stopped with exactly three keys', async () => {
    await onGatewayConnection(async (q) => {
      const rows = await q(listSql);
      const own = rows.filter((r) => r.tenant_id === a.tenantId || r.tenant_id === b.tenantId);
      expect(own).toHaveLength(4);
      for (const tenant of [a, b]) {
        expect(own).toContainEqual({
          tenant_id: tenant.tenantId,
          channel_account_id: tenant.running,
          desired_state: 'running',
        });
        expect(own).toContainEqual({
          tenant_id: tenant.tenantId,
          channel_account_id: tenant.stopped,
          desired_state: 'stopped',
        });
      }
      for (const row of rows) {
        expect(Object.keys(row).sort()).toEqual([
          'channel_account_id',
          'desired_state',
          'tenant_id',
        ]);
      }
      expect(await q("SELECT current_setting('app.tenant_id',true) AS context")).toEqual([
        { context: '' },
      ]);
      expect(await sqlState(q('SELECT id FROM channel_accounts'))).toBe('22P02');
    });
  });

  it('provisioning keeps a default routing row and refuses its removal', async () => {
    const readDomains = () =>
      asOwnerTenant(a.tenantId, (c) =>
        c.query('SELECT hostname,is_default FROM tenant_domains WHERE tenant_id=$1', [a.tenantId]),
      );
    const domains = await readDomains();
    expect(domains.rows.length).toBeGreaterThanOrEqual(1);
    expect(domains.rows).toContainEqual({ hostname: a.domain, is_default: true });
    const refused = withPlatformTenant(a.tenantId, (tx) =>
      tx.execute(sql`
      SELECT public.platform_remove_tenant_domain(${a.tenantId}::uuid,${a.adminId}::uuid,
        ${a.domain},NULL,${uuidv7()}::uuid)`),
    );
    expect(await sqlState(refused)).toBe('55000');
    expect((await readDomains()).rows).toEqual(domains.rows);
    const listed = await onGatewayConnection((q) => q(listSql));
    expect(listed.some((r) => r.channel_account_id === a.running)).toBe(true);
  });

  it('refuses a tenant context and every other runtime caller', async () => {
    expect(await denied(listSql)).toBe('42501');
    expect(await sqlState(onFreshConnection((q) => q(listSql)))).toBe('42501');
    expect(await sqlState(onRelayConnection((q) => q(listSql)))).toBe('42501');
    const platform = withPlatform((tx) =>
      tx.execute(sql`SELECT * FROM public.gateway_list_channel_accounts()`),
    );
    expect(await sqlState(platform)).toBe('42501');
  });
});

it('cannot execute any other public SECURITY DEFINER function', async () => {
  const functions = await onGatewayConnection((q) =>
    q(`
    SELECT p.oid::regprocedure::text AS signature,
      has_function_privilege(current_user,p.oid,'EXECUTE') AS executable
    FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
    WHERE n.nspname='public' AND p.prosecdef
      AND p.oid<>'public.gateway_list_channel_accounts()'::regprocedure`),
  );
  expect(functions.length).toBeGreaterThan(0);
  expect(functions.some((f) => /(?:^|\.)provision_tenant\(/.test(String(f.signature)))).toBe(true);
  for (const fn of functions) expect(fn.executable, String(fn.signature)).toBe(false);
});

describe('spa_gateway tenant access', () => {
  it('reads its own session and eight DEK columns; cannot see tenant B', async () => {
    await inContext(a.tenantId, async (q) => {
      const own = await q('SELECT session_enc,self_uid FROM channel_accounts WHERE id=$1', [
        a.running,
      ]);
      expect(own).toEqual([{ session_enc: Buffer.from([2]), self_uid: `uid-${a.running}` }]);
      const other = await q('SELECT session_enc,self_uid FROM channel_accounts WHERE id=$1', [
        b.running,
      ]);
      expect(other).toEqual([]);
      const keys = await q(`SELECT id,tenant_id,key_version,master_key_version,master_key_kcv,
        wrapped_dek_enc,dek_kcv,created_at FROM tenant_encryption_keys`);
      expect(keys).toHaveLength(1);
      expect(keys[0]?.tenant_id).toBe(a.tenantId);
      expect(keys[0]?.created_at).toBeInstanceOf(Date);
      const indexed = await q(
        `SELECT EXISTS (SELECT 1 FROM tenant_index_keys WHERE tenant_id=$1::uuid) AS present`,
        [a.tenantId],
      );
      expect(indexed).toEqual([{ present: true }]);
      const otherIndex = await q('SELECT tenant_id FROM tenant_index_keys WHERE tenant_id=$1', [
        b.tenantId,
      ]);
      expect(otherIndex).toEqual([]);
    });
  });

  it('updates a session within A, affects no rows in B, and rolls back', async () => {
    const before = await asOwnerTenant(a.tenantId, (c) =>
      c.query('SELECT updated_at FROM channel_accounts WHERE id=$1', [a.running]),
    );
    await inContext(a.tenantId, async (q) => {
      const updated = await q(
        `UPDATE channel_accounts SET session_enc=$1,session_key_version=1,updated_at=now()
         WHERE id=$2 RETURNING id`,
        [Buffer.from([1]), a.running],
      );
      expect(updated).toEqual([{ id: a.running }]);
      const own = await q('SELECT session_enc FROM channel_accounts WHERE id=$1', [a.running]);
      expect(own).toEqual([{ session_enc: Buffer.from([1]) }]);
      const other = await q(
        `UPDATE channel_accounts SET session_enc=$1,session_key_version=1
         WHERE id=$2 RETURNING id`,
        [Buffer.from([1]), b.running],
      );
      expect(other).toEqual([]);
    });
    const saved = await asOwnerTenant(a.tenantId, (c) =>
      c.query('SELECT session_enc,updated_at FROM channel_accounts WHERE id=$1', [a.running]),
    );
    expect(saved.rows[0]?.session_enc).toEqual(Buffer.from([2]));
    expect((saved.rows[0]?.updated_at as Date).getTime()).toBe(
      (before.rows[0]?.updated_at as Date).getTime(),
    );
  });

  it('refuses removed sessions (CHECK), immutable self_uid and cross-tenant assignment', async () => {
    expect(
      await denied(`UPDATE channel_accounts SET session_enc=$1,session_key_version=1 WHERE id=$2`, [
        Buffer.from([1]),
        a.removed,
      ]),
    ).toBe('23514');
    expect(
      await denied('UPDATE channel_accounts SET self_uid=$1 WHERE id=$2', ['different', a.running]),
    ).toBe('42501');
    expect(
      await denied('UPDATE channel_accounts SET tenant_id=$1 WHERE id=$2', [b.tenantId, a.running]),
    ).toBe('42501');
  });

  it.each([
    'SELECT * FROM channel_accounts',
    'SELECT display_name FROM channel_accounts',
    "UPDATE channel_accounts SET session_state='connected'",
    'INSERT INTO channel_accounts(id) VALUES (gen_random_uuid())',
    'DELETE FROM channel_accounts',
    'INSERT INTO tenant_encryption_keys(id) VALUES (gen_random_uuid())',
    'SELECT updated_at FROM tenant_encryption_keys',
    'INSERT INTO tenant_index_keys(tenant_id) VALUES (NULL)',
    'SELECT * FROM tenant_index_keys',
    'SELECT wrapped_index_key_enc FROM tenant_index_keys',
    'UPDATE tenant_index_keys SET tenant_id=tenant_id',
    'DELETE FROM tenant_index_keys',
    'SELECT * FROM tenants',
    'SELECT * FROM tenant_domains',
    'SELECT * FROM channel_account_status_events',
    ...[
      'messages',
      'customers',
      'conversations',
      'users',
      'audit_logs',
      'outbox_events',
      'message_keys',
      'attachments',
      'channel_events_raw',
    ].flatMap((table) => [
      `SELECT * FROM ${table}`,
      `INSERT INTO ${table}(tenant_id) VALUES (NULL)`,
      `UPDATE ${table} SET tenant_id=tenant_id`,
      `DELETE FROM ${table}`,
    ]),
  ])('denies %s with 42501', async (statement) => {
    expect(await denied(statement)).toBe('42501');
  });
});
