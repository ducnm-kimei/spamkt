// Migration 0000 (tenants, branches) as seen by spa_app, the role the API runs as, against the Compose
// Postgres that `make test` migrates first. Only spa_app credentials (DB_*) are used: no superuser or
// migrator fallback. Fixtures are written in short transactions that set the tenant context
// themselves; S0-02c replaces this raw handling with withTenant and adds the full isolation suite.
import { readdirSync, readFileSync } from 'node:fs';
import pg from 'pg';
import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import { eq } from 'drizzle-orm';
import { v7 as uuidv7, version as uuidVersion } from 'uuid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadAppDatabaseConfig } from '../../src/platform/config/database.js';
import * as schema from '../../src/db/schema/index.js';

const TABLES = ['tenants', 'branches'] as const;
const config = loadAppDatabaseConfig();
const clients: pg.Client[] = [];

async function connect(): Promise<pg.Client> {
  const client = new pg.Client(config);
  clients.push(client);
  await client.connect();
  return client;
}

// BEGIN, transaction-local tenant context, fn, COMMIT; ROLLBACK and rethrow on any error.
async function inTenant<T>(client: pg.Client, tenantId: string, fn: () => Promise<T>): Promise<T> {
  await client.query('BEGIN');
  try {
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [tenantId]);
    const result = await fn();
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  }
}

async function sqlState(promise: Promise<unknown>): Promise<string | undefined> {
  try {
    await promise;
  } catch (error) {
    // Drizzle wraps driver errors (DrizzleQueryError); the SQLSTATE is on the pg error.
    const { code, cause } = error as { code?: string; cause?: { code?: string } };
    return code ?? cause?.code;
  }
  throw new Error('expected the statement to fail');
}

describe('migration 0000: tenants and branches', () => {
  let client: pg.Client;
  let db: NodePgDatabase<typeof schema>;
  const tenantId = uuidv7();
  let branchId: string;

  beforeAll(async () => {
    client = await connect();
    db = drizzle({ client, schema });
    // A populated table, so "missing context" cases cannot pass on a zero-row scan.
    branchId = await inTenant(client, tenantId, async () => {
      await db.insert(schema.tenants).values({ id: tenantId, tenantId, name: 'Spa test' });
      const [branch] = await db
        .insert(schema.branches)
        .values({ tenantId, name: 'Cơ sở 1' })
        .returning();
      return branch!.id;
    });
  });

  afterAll(async () => {
    try {
      await inTenant(client, tenantId, async () => {
        await db.delete(schema.branches).where(eq(schema.branches.tenantId, tenantId));
        await db.delete(schema.tenants).where(eq(schema.tenants.id, tenantId));
      });
    } finally {
      await Promise.all(clients.map((c) => c.end()));
    }
  });

  it('connects as spa_app, without elevated attributes', async () => {
    const { rows } = await client.query(
      `SELECT current_user AS who, rolsuper, rolbypassrls, rolcreatedb, rolcreaterole
         FROM pg_roles WHERE rolname = current_user`,
    );
    expect(rows).toEqual([
      {
        who: 'spa_app',
        rolsuper: false,
        rolbypassrls: false,
        rolcreatedb: false,
        rolcreaterole: false,
      },
    ]);
  });

  it('denies DDL to spa_app', async () => {
    expect(await sqlState(client.query('CREATE TABLE public.s0_02b_probe (id int)'))).toBe('42501');
    expect(await sqlState(client.query('CREATE SCHEMA s0_02b_probe'))).toBe('42501');
    expect(await sqlState(client.query('ALTER TABLE tenants DISABLE ROW LEVEL SECURITY'))).toBe(
      '42501',
    );
    expect(await sqlState(client.query('DROP POLICY tenant_isolation ON branches'))).toBe('42501');
  });

  it.each(TABLES)('%s: owned by spa_migrator, ENABLE + FORCE RLS, tenant policy', async (table) => {
    const { rows } = await client.query(
      `SELECT pg_get_userbyid(c.relowner) AS owner, c.relrowsecurity, c.relforcerowsecurity,
              p.polname, p.polpermissive, p.polcmd, p.polroles::regrole[]::text[] AS roles,
              pg_get_expr(p.polqual, p.polrelid) AS using_expr,
              pg_get_expr(p.polwithcheck, p.polrelid) AS check_expr
         FROM pg_class c JOIN pg_policy p ON p.polrelid = c.oid
        WHERE c.oid = to_regclass('public.' || $1)`,
      [table],
    );
    const expr = "(tenant_id = (current_setting('app.tenant_id'::text))::uuid)";
    expect(rows).toEqual([
      {
        owner: 'spa_migrator',
        relrowsecurity: true,
        relforcerowsecurity: true,
        polname: 'tenant_isolation',
        polpermissive: true,
        polcmd: '*',
        roles: ['-'], // PUBLIC
        using_expr: expr,
        check_expr: expr,
      },
    ]);
  });

  it.each(TABLES)('%s: spa_app has CRUD only', async (table) => {
    const privileges = [
      'SELECT',
      'INSERT',
      'UPDATE',
      'DELETE',
      'TRUNCATE',
      'REFERENCES',
      'TRIGGER',
    ];
    const { rows } = await client.query(
      `SELECT p AS privilege, has_table_privilege('spa_app', to_regclass('public.' || $1), p) AS granted
         FROM unnest($2::text[]) AS p`,
      [table, privileges],
    );
    expect(Object.fromEntries(rows.map((r) => [r.privilege, r.granted]))).toEqual({
      SELECT: true,
      INSERT: true,
      UPDATE: true,
      DELETE: true,
      TRUNCATE: false,
      REFERENCES: false,
      TRIGGER: false,
    });
  });

  it.each(TABLES)('%s: query without tenant context fails on a fresh connection', async (table) => {
    const fresh = await connect();
    // 42704: unrecognized configuration parameter "app.tenant_id".
    expect(await sqlState(fresh.query(`SELECT count(*) FROM ${table}`))).toBe('42704');
  });

  it.each(TABLES)('%s: query fails after a tenant transaction ended', async (table) => {
    const reused = await connect();
    await inTenant(reused, tenantId, () => reused.query(`SELECT 1 FROM ${table}`));
    // After SET LOCAL ends the setting exists but is empty: the uuid cast must fail (22P02).
    expect(await sqlState(reused.query(`SELECT count(*) FROM ${table}`))).toBe('22P02');
    await reused.query('BEGIN');
    await reused.query("SELECT set_config('app.tenant_id', $1, true)", [tenantId]);
    await reused.query('ROLLBACK');
    expect(await sqlState(reused.query(`SELECT count(*) FROM ${table}`))).toBe('22P02');
  });

  it('sees its own rows inside the tenant context', async () => {
    const rows = await inTenant(client, tenantId, () => db.select().from(schema.branches));
    expect(rows.map((r) => r.id)).toEqual([branchId]);
  });

  it('generates UUID v7 ids and UTC timestamps in the app defaults', async () => {
    const [branch] = await inTenant(client, tenantId, () =>
      db.select().from(schema.branches).where(eq(schema.branches.id, branchId)),
    );
    expect(uuidVersion(branch!.id)).toBe(7);
    expect(branch!.createdAt).toBeInstanceOf(Date);
    expect(branch!.updatedAt.getTime()).toBeGreaterThanOrEqual(branch!.createdAt.getTime());
    const { rows } = await client.query(
      `SELECT table_name || '.' || column_name AS col, data_type FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = ANY($1) AND column_name IN ('created_at', 'updated_at')
        ORDER BY 1`,
      [TABLES],
    );
    expect(rows).toEqual(
      [
        'branches.created_at',
        'branches.updated_at',
        'tenants.created_at',
        'tenants.updated_at',
      ].map((col) => ({ col, data_type: 'timestamp with time zone' })),
    );
  });

  it('rejects a tenant whose tenant_id differs from its id (CHECK)', async () => {
    const other = uuidv7();
    const insert = inTenant(client, tenantId, () =>
      db.insert(schema.tenants).values({ id: other, tenantId, name: 'x' }),
    );
    expect(await sqlState(insert)).toBe('23514');
  });

  it('rejects a branch of a tenant that does not exist (composite FK)', async () => {
    const missing = uuidv7();
    const insert = inTenant(client, missing, () =>
      db.insert(schema.branches).values({ tenantId: missing, name: 'x' }),
    );
    expect(await sqlState(insert)).toBe('23503');
  });

  it('rejects writing a row for another tenant (WITH CHECK)', async () => {
    const insert = inTenant(client, uuidv7(), () =>
      db.insert(schema.branches).values({ tenantId, name: 'x' }),
    );
    expect(await sqlState(insert)).toBe('42501');
  });
});

// drizzle's migrator applies only migrations whose journal `when` is newer than the last applied one,
// so a branch whose migration was generated before one merged from dev would be silently skipped.
interface JournalEntry {
  idx: number;
  when: number;
  tag: string;
}

function journalProblems(entries: JournalEntry[], sqlFiles: string[]): string[] {
  const problems = entries.flatMap((entry, i) => {
    const prev = entries[i - 1];
    if (entry.idx !== i) return [`${entry.tag}: idx ${entry.idx}, expected ${i}`];
    if (prev && entry.when <= prev.when) return [`${entry.tag}: when is not after ${prev.tag}`];
    return [];
  });
  const tags = new Set(entries.map((e) => e.tag));
  const files = new Set(sqlFiles.map((f) => f.replace(/\.sql$/, '')));
  problems.push(...[...files].filter((f) => !tags.has(f)).map((f) => `${f}.sql: no journal entry`));
  problems.push(...[...tags].filter((t) => !files.has(t)).map((t) => `${t}: no .sql file`));
  return problems;
}

describe('migration journal', () => {
  const a = { idx: 0, when: 100, tag: '0000_a' };
  const b = { idx: 1, when: 200, tag: '0001_b' };
  it.each([
    { name: 'ordered', entries: [a, b], files: ['0000_a.sql', '0001_b.sql'], problems: [] },
    {
      name: 'older when after a merge',
      entries: [a, { ...b, when: 50 }],
      files: ['0000_a.sql', '0001_b.sql'],
      problems: ['0001_b: when is not after 0000_a'],
    },
    {
      name: 'equal when',
      entries: [a, { ...b, when: 100 }],
      files: ['0000_a.sql', '0001_b.sql'],
      problems: ['0001_b: when is not after 0000_a'],
    },
    {
      name: 'idx gap',
      entries: [a, { ...b, idx: 2 }],
      files: ['0000_a.sql', '0001_b.sql'],
      problems: ['0001_b: idx 2, expected 1'],
    },
    {
      name: 'missing pieces',
      entries: [a],
      files: ['0001_b.sql'],
      problems: ['0001_b.sql: no journal entry', '0000_a: no .sql file'],
    },
  ])('journalProblems: $name', ({ entries, files, problems }) => {
    expect(journalProblems(entries, files)).toEqual(problems);
  });

  it('apps/api/db/migrations: journal strictly increasing, one entry per .sql file', () => {
    const dir = new URL('../../db/migrations/', import.meta.url);
    const journal = JSON.parse(readFileSync(new URL('meta/_journal.json', dir), 'utf8')) as {
      entries: JournalEntry[];
    };
    const sqlFiles = readdirSync(dir).filter((f) => f.endsWith('.sql'));
    expect(journal.entries.length).toBeGreaterThan(0);
    expect(journalProblems(journal.entries, sqlFiles)).toEqual([]);
  });
});
