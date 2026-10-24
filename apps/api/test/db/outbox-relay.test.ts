// S0-08a: spa_relay, the outbox relay role (migration 0006, 010-roles.sh), as seen by itself and by
// spa_app (CLAUDE.md invariants 1 and 8, tenant-data skill: the one documented cross-tenant
// exception). spa_relay reads pending outbox_events of every tenant without app.tenant_id and may
// set published_at on a pending row, nothing else: no other table, column or command, no
// attributes, memberships, ownership or default privileges. spa_app keeps its fail-closed tenant
// policy and still cannot update published_at.
//
// Fixtures use fresh random UUID v7 tenants (created as spa_platform, test/support/tenant-fixture.ts)
// and their events are written through withTenant as spa_app; every
// relay statement is limited to those tenants, so rows of other suites are never claimed or marked.
// Rows stay behind (neither role may DELETE them), hidden from other tenants by RLS.
import { inspect } from 'node:util';
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  DatabaseConfigError,
  loadRelayDatabaseConfig,
} from '../../src/platform/config/database.js';
import { closeDatabase, withTenant } from '../../src/platform/db/index.js';
import { onFreshConnection, onRelayConnection, type Query, sqlState } from '../support/db.js';
import { createTestTenant } from '../support/tenant-fixture.js';

const relay = (text: string, params?: unknown[]) => onRelayConnection((q) => q(text, params));
const asApp = (text: string, params?: unknown[]) => onFreshConnection((q) => q(text, params));

/** Creates a tenant and `count` pending outbox events for it; returns the event ids in id order. */
async function tenantWithEvents(count: number): Promise<{ tenantId: string; events: string[] }> {
  const tenantId = uuidv7();
  const events = Array.from({ length: count }, () => uuidv7());
  await createTestTenant('Spa relay', tenantId);
  await withTenant(tenantId, async (tx) => {
    for (const id of events) {
      await tx.execute(sql`INSERT INTO outbox_events (id, tenant_id, event_type, payload_version, payload)
        VALUES (${id}, ${tenantId}, 'tenant.updated', 1, '{"n": 1}')`);
    }
  });
  return { tenantId, events };
}

// The claim the relay runs (S0-08a2), limited to this suite's tenants: pending rows of every tenant,
// oldest first like outbox_events_relay_claim_idx, locked without blocking FK checks (FOR KEY SHARE).
const CLAIM = `SELECT tenant_id, id FROM outbox_events
  WHERE published_at IS NULL AND tenant_id = ANY($1::uuid[])
  ORDER BY created_at, id LIMIT $2 FOR NO KEY UPDATE SKIP LOCKED`;
const MARK = `UPDATE outbox_events SET published_at = now()
  WHERE tenant_id = $1 AND id = $2 AND published_at IS NULL`;

describe('loadRelayDatabaseConfig', () => {
  const SECRET = 'sentinel-Relay-Secret-4e2a';
  const env = {
    DB_HOST: 'postgres',
    DB_PORT: '5432',
    DB_NAME: 'spamkt',
    DB_RELAY_USER: 'spa_relay',
    DB_RELAY_PASSWORD: SECRET,
  };

  it('parses the relay credentials and keeps the password out of serialization', () => {
    const config = loadRelayDatabaseConfig(env);
    expect(config.password()).toBe(SECRET);
    expect(config).toMatchObject({ host: 'postgres', port: 5432, database: 'spamkt' });
    expect(config.user).toBe('spa_relay');
    const copy = { ...config };
    for (const text of [
      JSON.stringify(config),
      inspect(config),
      JSON.stringify(copy),
      inspect(copy),
    ]) {
      expect(text).not.toContain(SECRET);
    }
  });

  it('a spread copy keeps the password function, and pg connects with it', async () => {
    const copy = { ...loadRelayDatabaseConfig() };
    expect(typeof copy.password).toBe('function');
    const rows = await onRelayConnection((q) => q('SELECT current_user AS who'), copy);
    expect(rows).toEqual([{ who: 'spa_relay' }]);
  });

  it.each([
    [{ DB_RELAY_USER: 'spa_app' }, ['DB_RELAY_USER']],
    [{ DB_RELAY_USER: undefined }, ['DB_RELAY_USER']],
    [{ DB_RELAY_PASSWORD: '' }, ['DB_RELAY_PASSWORD']],
    [{ DB_PORT: '54x' }, ['DB_PORT']],
  ])('refuses %o, naming only the variables', (override, variables) => {
    const run = () => loadRelayDatabaseConfig({ ...env, ...override });
    expect(run).toThrow(DatabaseConfigError);
    try {
      run();
    } catch (error) {
      expect((error as DatabaseConfigError).variables).toEqual(variables);
      expect(String(error)).not.toContain(SECRET);
    }
  });
});

describe('spa_relay role (010-roles.sh)', () => {
  it('connects as spa_relay without elevated attributes, memberships or owned objects', async () => {
    const [role] = await relay(
      `SELECT current_user AS who, rolsuper, rolbypassrls, rolcreatedb, rolcreaterole,
              rolreplication, rolcanlogin,
              (SELECT count(*)::int FROM pg_auth_members WHERE member = r.oid) AS memberships,
              (SELECT count(*)::int FROM pg_shdepend d WHERE d.refclassid = 'pg_authid'::regclass
                  AND d.refobjid = r.oid AND d.deptype = 'o') AS owned,
              (SELECT count(*)::int FROM pg_default_acl a, aclexplode(a.defaclacl) e
                WHERE e.grantee = r.oid OR a.defaclrole = r.oid) AS default_acls,
              has_database_privilege(r.oid, current_database(), 'CREATE') AS db_create,
              has_database_privilege(r.oid, current_database(), 'TEMPORARY') AS db_temp,
              has_schema_privilege(r.oid, 'public', 'CREATE') AS schema_create
         FROM pg_roles r WHERE r.rolname = current_user`,
    );
    expect(role).toEqual({
      who: 'spa_relay',
      rolsuper: false,
      rolbypassrls: false,
      rolcreatedb: false,
      rolcreaterole: false,
      rolreplication: false,
      rolcanlogin: true,
      memberships: 0,
      owned: 0,
      default_acls: 0,
      db_create: false,
      db_temp: false,
      schema_create: false,
    });
  });

  it('holds SELECT + UPDATE(published_at) on outbox_events and nothing on any other relation', async () => {
    const rows = await relay(
      `SELECT c.relname AS rel, p AS privilege
         FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace,
              unnest('{SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER}'::text[]) AS p
        WHERE n.nspname NOT IN ('pg_catalog', 'information_schema') AND n.nspname NOT LIKE 'pg\\_%'
          AND c.relkind IN ('r', 'p', 'v', 'm', 'f', 'S')
          AND (has_table_privilege(current_user, c.oid, p)
               OR (p IN ('SELECT', 'INSERT', 'UPDATE', 'REFERENCES')
                   AND has_any_column_privilege(current_user, c.oid, p)))
        ORDER BY 1, 2`,
    );
    expect(rows).toEqual([
      { rel: 'outbox_events', privilege: 'SELECT' },
      { rel: 'outbox_events', privilege: 'UPDATE' }, // column-level only, below
    ]);
    const columns = await relay(
      `SELECT a.attname AS col FROM pg_attribute a
        WHERE a.attrelid = 'public.outbox_events'::regclass AND a.attnum > 0 AND NOT a.attisdropped
          AND has_column_privilege(current_user, a.attrelid, a.attnum, 'UPDATE') ORDER BY 1`,
    );
    expect(columns).toEqual([{ col: 'published_at' }]);
    const [{ table_update: tableUpdate }] = (await relay(
      `SELECT has_table_privilege(current_user, 'public.outbox_events', 'UPDATE') AS table_update`,
    )) as [{ table_update: boolean }];
    expect(tableUpdate).toBe(false);
  });

  it('may execute no function outside the system schemas', async () => {
    const rows = await relay(
      `SELECT p.oid::regprocedure::text AS fn FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname NOT IN ('pg_catalog', 'information_schema')
          AND has_function_privilege(current_user, p.oid, 'EXECUTE')`,
    );
    expect(rows).toEqual([]);
  });

  it('migration 0006: FORCE RLS kept; tenant policy for spa_app/spa_migrator, relay policies for spa_relay', async () => {
    const rows = await asApp(
      `SELECT c.relrowsecurity AS rls, c.relforcerowsecurity AS force, p.polname AS name,
              p.polcmd AS cmd, p.polpermissive AS permissive, p.polroles::regrole[]::text[] AS roles,
              pg_get_expr(p.polqual, p.polrelid) AS using, pg_get_expr(p.polwithcheck, p.polrelid) AS check
         FROM pg_class c JOIN pg_policy p ON p.polrelid = c.oid
        WHERE c.oid = 'public.outbox_events'::regclass ORDER BY p.polname`,
    );
    const tenant = "(tenant_id = (current_setting('app.tenant_id'::text))::uuid)";
    const base = { rls: true, force: true, permissive: true };
    expect(rows).toEqual([
      {
        ...base,
        name: 'relay_mark_published',
        cmd: 'w',
        roles: ['spa_relay'],
        using: '(published_at IS NULL)',
        check:
          "((published_at IS NOT NULL) AND (published_at >= created_at) AND (published_at <= (now() + '00:01:00'::interval)))",
      },
      {
        ...base,
        name: 'relay_read',
        cmd: 'r',
        roles: ['spa_relay'],
        using: "((published_at IS NULL) OR (published_at > (now() - '1 day'::interval)))",
        check: null,
      },
      {
        ...base,
        name: 'tenant_isolation',
        cmd: '*',
        roles: ['spa_app', 'spa_migrator'],
        using: tenant,
        check: tenant,
      },
    ]);
  });
});

describe('outbox_events pending indexes (migrations 0003, 0006)', () => {
  it('keeps the tenant-led index for spa_app and adds the cross-tenant claim index', async () => {
    const rows = await asApp(
      `SELECT indexname AS name, indexdef AS def FROM pg_indexes
        WHERE schemaname = 'public' AND tablename = 'outbox_events'
          AND indexname IN ('outbox_events_pending_idx', 'outbox_events_relay_claim_idx')
        ORDER BY 1`,
    );
    const partial = 'WHERE (published_at IS NULL)';
    expect(rows).toEqual([
      {
        name: 'outbox_events_pending_idx',
        def: `CREATE INDEX outbox_events_pending_idx ON public.outbox_events USING btree (tenant_id, created_at, id) ${partial}`,
      },
      {
        name: 'outbox_events_relay_claim_idx',
        def: `CREATE INDEX outbox_events_relay_claim_idx ON public.outbox_events USING btree (created_at, id) ${partial}`,
      },
    ]);
  });
});

describe('spa_relay on outbox_events (migration 0006)', () => {
  let a: { tenantId: string; events: string[] };
  let b: { tenantId: string; events: string[] };

  beforeAll(async () => {
    a = await tenantWithEvents(3);
    b = await tenantWithEvents(2);
  });
  afterAll(async () => {
    await closeDatabase();
  });

  it('reads pending events of tenants A and B without app.tenant_id, in claim order', async () => {
    const rows = await onRelayConnection(async (q) => {
      const [setting] = await q(`SELECT current_setting('app.tenant_id', true) AS tenant`);
      expect(setting?.tenant ?? null).toBeNull();
      return q(
        `SELECT tenant_id, id FROM outbox_events
          WHERE published_at IS NULL AND tenant_id = ANY($1::uuid[])
          ORDER BY created_at, id`,
        [[a.tenantId, b.tenantId]],
      );
    });
    // a's transaction ran before b's (created_at = transaction start); within one, ids are UUID v7.
    expect(rows).toEqual([
      ...a.events.map((id) => ({ tenant_id: a.tenantId, id })),
      ...b.events.map((id) => ({ tenant_id: b.tenantId, id })),
    ]);
  });

  it.each([
    ['SELECT 1 FROM tenants LIMIT 1'],
    ['SELECT 1 FROM branches LIMIT 1'],
    ['SELECT 1 FROM audit_logs LIMIT 1'],
    ['SELECT 1 FROM tenant_encryption_keys LIMIT 1'],
    ['SELECT 1 FROM tenant_index_keys LIMIT 1'],
    ['TRUNCATE outbox_events'],
    ['DELETE FROM outbox_events WHERE false'],
    [
      `INSERT INTO outbox_events (id, tenant_id, event_type, payload_version, payload)
       VALUES (gen_random_uuid(), gen_random_uuid(), 'tenant.updated', 1, '{}')`,
    ],
    ["UPDATE outbox_events SET payload = '{}' WHERE false"],
    ['UPDATE outbox_events SET tenant_id = tenant_id WHERE false'],
    ['UPDATE outbox_events SET event_type = event_type WHERE false'],
    ['UPDATE outbox_events SET updated_at = now() WHERE false'],
    ['UPDATE outbox_events SET published_at = now(), updated_at = now() WHERE false'],
  ])('denies %s', async (statement) => {
    // Without a tenant, planning a PUBLIC tenant policy may fail first (42704): denied either way.
    expect(['42501', '42704']).toContain(await sqlState(relay(statement)));
    // With a tenant set, the privilege check itself refuses (a tenant does not widen spa_relay).
    const withTenantSet = onRelayConnection(async (q) => {
      await q(`SELECT set_config('app.tenant_id', $1, false)`, [a.tenantId]);
      return q(statement);
    });
    expect(await sqlState(withTenantSet)).toBe('42501');
  });

  it('marks a pending row once; cannot un-publish, re-mark or keep a row pending', async () => {
    const [first, second] = a.events as [string, string];
    expect(await relay(`${MARK} RETURNING id`, [a.tenantId, first])).toEqual([{ id: first }]);
    const update = (set: string, id: string) =>
      relay(
        `UPDATE outbox_events SET published_at = ${set} WHERE tenant_id = $1 AND id = $2
             RETURNING id`,
        [a.tenantId, id],
      );
    // A published row is out of reach of the UPDATE policy: no change, no error.
    expect(await update('NULL', first)).toEqual([]);
    expect(await update("now() + interval '1 day'", first)).toEqual([]);
    // A pending row cannot be updated into a still-pending one (WITH CHECK).
    expect(await sqlState(update('NULL', second))).toBe('42501');
    const [row] = await relay(
      `SELECT published_at IS NOT NULL AS published, updated_at = created_at AS untouched
         FROM outbox_events WHERE tenant_id = $1 AND id = $2`,
      [a.tenantId, first],
    );
    expect(row).toEqual({ published: true, untouched: true });
  });

  it.each([
    ["'-infinity'::timestamptz"],
    ["'infinity'::timestamptz"],
    ["now() + interval '2 minutes'"],
    ["created_at - interval '1 millisecond'"],
    ["'2000-01-01T00:00:00Z'::timestamptz"],
  ])('refuses published_at = %s (WITH CHECK), the row stays pending', async (value) => {
    const { tenantId, events } = await tenantWithEvents(1);
    const id = events[0] as string;
    const update = relay(
      `UPDATE outbox_events SET published_at = ${value} WHERE tenant_id = $1 AND id = $2`,
      [tenantId, id],
    );
    expect(await sqlState(update)).toBe('42501');
    const pending = await relay(
      `SELECT id FROM outbox_events WHERE tenant_id = $1 AND published_at IS NULL`,
      [tenantId],
    );
    expect(pending).toEqual([{ id }]);
  });

  it('accepts a stamp up to a minute ahead of the server clock (clock skew)', async () => {
    const { tenantId, events } = await tenantWithEvents(1);
    const marked = await relay(
      `UPDATE outbox_events SET published_at = now() + interval '30 seconds'
        WHERE tenant_id = $1 AND id = $2 AND published_at IS NULL RETURNING id`,
      [tenantId, events[0]],
    );
    expect(marked).toEqual([{ id: events[0] }]);
  });

  it('sees pending and recently published rows, not published history older than a day', async () => {
    const { tenantId, events } = await tenantWithEvents(2);
    const [done, open] = events as [string, string];
    await relay(MARK, [tenantId, done]);
    // A row published moments ago stays visible (UPDATE ... RETURNING, checking a mark).
    const seen = await relay(
      `SELECT id, published_at IS NULL AS pending FROM outbox_events WHERE tenant_id = $1 ORDER BY id`,
      [tenantId],
    );
    expect(seen).toEqual([
      { id: done, pending: false },
      { id: open, pending: true },
    ]);
    // No role can backdate published_at (WITH CHECK above, no grant to spa_app), so a day-old row is
    // checked against the policy's own predicate, read from the catalog (asserted above).
    const [{ qual }] = (await asApp(
      `SELECT pg_get_expr(polqual, polrelid) AS qual FROM pg_policy
        WHERE polrelid = 'public.outbox_events'::regclass AND polname = 'relay_read'`,
    )) as [{ qual: string }];
    const visible = await relay(
      `SELECT label FROM (VALUES
          ('pending', NULL::timestamptz),
          ('an hour ago', now() - interval '1 hour'),
          ('a day and a second ago', now() - interval '1 day 1 second'),
          ('a month ago', now() - interval '30 days')) AS v(label, published_at)
        WHERE ${qual} ORDER BY label`,
    );
    expect(visible).toEqual([{ label: 'an hour ago' }, { label: 'pending' }]);
  });

  it('claims with FOR NO KEY UPDATE: FK checks (FOR KEY SHARE) are not blocked, updates are', async () => {
    const { tenantId, events } = await tenantWithEvents(1);
    const lock = (mode: string) =>
      relay(`SELECT id FROM outbox_events WHERE tenant_id = $1 AND id = $2 FOR ${mode} NOWAIT`, [
        tenantId,
        events[0],
      ]);
    await onRelayConnection(async (one) => {
      await one('BEGIN');
      expect(await one(CLAIM, [[tenantId], 10])).toEqual([{ tenant_id: tenantId, id: events[0] }]);
      // What audit_logs' foreign key check takes on the referenced row: granted.
      expect(await lock('KEY SHARE')).toEqual([{ id: events[0] }]);
      // A conflicting lock waits for the claim (NOWAIT: 55P03), so FOR UPDATE was not used instead.
      expect(await sqlState(lock('NO KEY UPDATE'))).toBe('55P03');
      await one('ROLLBACK');
    });
    expect(CLAIM).toMatch(/FOR NO KEY UPDATE SKIP LOCKED$/);
  });

  it('two relay sessions claim disjoint rows (FOR NO KEY UPDATE SKIP LOCKED)', async () => {
    const c = await tenantWithEvents(4);
    const tenants = [c.tenantId];
    const ids = (rows: Awaited<ReturnType<Query>>) => rows.map((r) => r.id as string);
    await onRelayConnection(async (one) => {
      await one('BEGIN');
      const claimedByOne = ids(await one(CLAIM, [tenants, 2]));
      expect(claimedByOne).toEqual(c.events.slice(0, 2));
      await onRelayConnection(async (two) => {
        await two('BEGIN');
        // The second relay skips the locked rows instead of waiting for them.
        const claimedByTwo = ids(await two(CLAIM, [tenants, 10]));
        expect(claimedByTwo).toEqual(c.events.slice(2));
        await two('ROLLBACK'); // a failed batch: its rows stay pending
      });
      for (const id of claimedByOne) await one(MARK, [c.tenantId, id]);
      await one('COMMIT');
    });
    const pending = ids(await relay(CLAIM, [tenants, 10]));
    expect(pending).toEqual(c.events.slice(2));
  });

  describe('spa_app is unchanged', () => {
    it('still fails without tenant context and sees only its own tenant', async () => {
      expect(await sqlState(asApp('SELECT count(*) FROM outbox_events'))).toBe('42704');
      const seen = await withTenant(b.tenantId, (tx) =>
        tx.execute(sql`SELECT DISTINCT tenant_id FROM outbox_events`),
      );
      expect(seen.rows).toEqual([{ tenant_id: b.tenantId }]);
    });

    it('still cannot update published_at, even of its own pending events', async () => {
      const update = withTenant(b.tenantId, (tx) =>
        tx.execute(
          sql`UPDATE outbox_events SET published_at = now() WHERE tenant_id = ${b.tenantId}`,
        ),
      );
      expect(await sqlState(update)).toBe('42501');
    });
  });
});
