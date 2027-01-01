// Pool construction and query failures with mocks: no database connection is opened. The
// channel_contacts tests (S15-15c) at the end hand the real Pool over and need Postgres.
import { v7 as uuidv7 } from 'uuid';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEV_MASTER_KEY } from '@spamkt/shared/crypto';
import type { ContactGroup, ContactUser } from '../channel/contacts.js';
import { loadGatewayConfig } from '../config.js';
import {
  CONTACT_SQL,
  createGatewayDb,
  GROUP_HISTORY_SQL,
  type AvatarRow,
  DB_CONNECT_TIMEOUT_MS,
  DB_IDLE_TRANSACTION_TIMEOUT_MS,
  DB_QUERY_TIMEOUT_MS,
  DB_STATEMENT_TIMEOUT_MS,
} from './gateway-db.js';

const mocks = vi.hoisted(() => ({ Pool: vi.fn(), on: vi.fn(), end: vi.fn(async () => undefined) }));
vi.mock('pg', () => ({ default: { Pool: mocks.Pool } }));
beforeEach(() => {
  vi.clearAllMocks();
  mocks.Pool.mockImplementation(function () {
    return { on: mocks.on, end: mocks.end };
  });
});
it('bounds pool acquisition, queries, statements and idle transactions', async () => {
  const config = loadGatewayConfig({
    NODE_ENV: 'test',
    DB_HOST: 'postgres',
    DB_NAME: 'test',
    DB_GATEWAY_PASSWORD: 'secret',
    DB_POOL_MAX: '3',
  });
  const db = createGatewayDb(config.db!);
  expect(mocks.Pool).toHaveBeenCalledWith(
    expect.objectContaining({
      max: 3,
      application_name: 'zalo-gateway',
      connectionTimeoutMillis: 5_000,
      query_timeout: 6_000,
      statement_timeout: 5_000,
      idle_in_transaction_session_timeout: 10_000,
    }),
  );
  expect(DB_CONNECT_TIMEOUT_MS).toBe(5_000);
  expect(DB_STATEMENT_TIMEOUT_MS).toBeLessThan(DB_QUERY_TIMEOUT_MS);
  expect(DB_IDLE_TRANSACTION_TIMEOUT_MS).toBeGreaterThan(DB_QUERY_TIMEOUT_MS);
  await db.close();
  expect(mocks.end).toHaveBeenCalledTimes(1);
});

it.each([
  ['23505', 'channel_accounts_active_self_uid_key', 'ACCOUNT_IN_USE'],
  ['23505', 'another_unique', 'DB_FAILED'],
  ['42501', 'channel_accounts_active_self_uid_key', 'DB_FAILED'],
])(
  'maps only the session identity unique violation (%s, %s)',
  async (code, constraint, expected) => {
    const query = vi.fn(async (sql: string) => {
      if (sql.startsWith('UPDATE'))
        throw Object.assign(new Error('database failure'), { code, constraint });
      return { rows: [], rowCount: 0 };
    });
    const release = vi.fn();
    mocks.Pool.mockImplementationOnce(function () {
      return {
        on: mocks.on,
        end: mocks.end,
        connect: async () => ({ query, release }),
      };
    });
    const config = loadGatewayConfig({
      NODE_ENV: 'test',
      DB_HOST: 'postgres',
      DB_NAME: 'test',
      DB_GATEWAY_PASSWORD: 'secret',
    });
    const db = createGatewayDb(config.db!);
    await expect(
      db.withTenant('0199c000-0000-7000-8000-000000000001', (q) =>
        q.writeSession(
          '0199c000-0000-7000-8000-0000000000a1',
          Buffer.from('sealed'),
          1,
          '123',
          'Private Name',
        ),
      ),
    ).rejects.toMatchObject({ code: expected, message: expected });
    expect(query).toHaveBeenCalledWith('ROLLBACK');
    expect(release).toHaveBeenCalledOnce();
    await db.close();
  },
);

// S26-01: syncAvatars with a mocked client: the savepoint protocol and the two fixed statements.
describe('syncAvatars (mocked client)', () => {
  const T = '0199c000-0000-7000-8000-000000000001';
  const A = '0199c000-0000-7000-8000-0000000000a1';
  const rowsOf = (n: number, withUrl = true): AvatarRow[] =>
    Array.from({ length: n }, (_, i) => ({
      kind: 'user',
      externalId: `u${i}`,
      avatarUrl: withUrl ? `https://s120-ava-talk.zadn.vn/${i}.jpg` : null,
    }));
  function open(failOn?: (sql: string) => boolean) {
    const sqls: string[] = [];
    const query = vi.fn<
      (sql: string, params?: unknown[]) => Promise<{ rows: never[]; rowCount: number }>
    >(async (sql) => {
      sqls.push(sql);
      if (failOn?.(sql))
        throw Object.assign(new Error('boom https://secret.zadn.vn/x'), { code: '23514' });
      return { rows: [], rowCount: 2 };
    });
    const release = vi.fn();
    mocks.Pool.mockImplementationOnce(function () {
      return { on: mocks.on, end: mocks.end, connect: async () => ({ query, release }) };
    });
    const db = createGatewayDb(
      loadGatewayConfig({
        NODE_ENV: 'test',
        DB_HOST: 'postgres',
        DB_NAME: 'test',
        DB_GATEWAY_PASSWORD: 'secret',
      }).db!,
    );
    return { db, query, sqls, release };
  }
  const [, , , , upsertSql, clearSql] = CONTACT_SQL;

  it('issues SAVEPOINT, the upsert for rows with a URL, the clear for rows without, then RELEASE', async () => {
    const { db, query, sqls } = open();
    const rows: AvatarRow[] = [
      { kind: 'user', externalId: 'u1', avatarUrl: 'https://s120-ava-talk.zadn.vn/1.jpg' },
      { kind: 'group', externalId: 'g1', avatarUrl: null },
      { kind: 'group', externalId: 'g2', avatarUrl: 'https://s120-ava-talk.zadn.vn/2.jpg' },
    ];
    expect(await db.withTenant(T, (q) => q.syncAvatars(A, rows))).toBe(4);
    expect(sqls).toEqual([
      'BEGIN',
      "SELECT set_config('app.tenant_id', $1, true)",
      'SAVEPOINT avatar_sync',
      upsertSql,
      clearSql,
      'RELEASE SAVEPOINT avatar_sync',
      'COMMIT',
    ]);
    const params = (sql: string) =>
      query.mock.calls.find(([text]) => text === sql)?.[1] as unknown[];
    const up = params(upsertSql);
    expect(up[0]).toBe(A);
    expect((up[1] as string[]).length).toBe(2);
    expect(up.slice(2)).toEqual([
      ['user', 'group'],
      ['u1', 'g2'],
      ['https://s120-ava-talk.zadn.vn/1.jpg', 'https://s120-ava-talk.zadn.vn/2.jpg'],
    ]);
    expect(params(clearSql)).toEqual([A, ['group'], ['g1']]);
    await db.close();
  });

  it('skips the statement it has no rows for', async () => {
    const onlyNull = open();
    await onlyNull.db.withTenant(T, (q) => q.syncAvatars(A, rowsOf(2, false)));
    expect(onlyNull.sqls).toEqual([
      'BEGIN',
      "SELECT set_config('app.tenant_id', $1, true)",
      'SAVEPOINT avatar_sync',
      clearSql,
      'RELEASE SAVEPOINT avatar_sync',
      'COMMIT',
    ]);
    const onlyUrl = open();
    await onlyUrl.db.withTenant(T, (q) => q.syncAvatars(A, rowsOf(2)));
    expect(onlyUrl.sqls).toContain(upsertSql);
    expect(onlyUrl.sqls).not.toContain(clearSql);
  });

  it('writes nothing for no rows and refuses more than 500', async () => {
    const empty = open();
    expect(await empty.db.withTenant(T, (q) => q.syncAvatars(A, []))).toBe(0);
    expect(empty.sqls).toEqual(['BEGIN', "SELECT set_config('app.tenant_id', $1, true)", 'COMMIT']);
    const big = open();
    await expect(big.db.withTenant(T, (q) => q.syncAvatars(A, rowsOf(501)))).rejects.toThrow(
      RangeError,
    );
    expect(big.sqls).not.toContain('SAVEPOINT avatar_sync');
    expect(big.sqls).toContain('ROLLBACK');
  });

  it('rolls back to the savepoint, releases it and returns null when a statement fails; the outer COMMIT still runs', async () => {
    const { db, sqls, release } = open((sql) => sql === upsertSql);
    const result = await db.withTenant(T, async (q) => {
      const written = await q.syncAvatars(A, rowsOf(2));
      return written;
    });
    expect(result).toBeNull();
    expect(sqls).toEqual([
      'BEGIN',
      "SELECT set_config('app.tenant_id', $1, true)",
      'SAVEPOINT avatar_sync',
      upsertSql,
      'ROLLBACK TO SAVEPOINT avatar_sync',
      'RELEASE SAVEPOINT avatar_sync',
      'COMMIT',
    ]);
    expect(release).toHaveBeenCalledWith();
  });

  it('rethrows when the savepoint cannot be rolled back, so the outer transaction rolls back', async () => {
    const { db, sqls, release } = open(
      (sql) => sql === clearSql || sql === 'ROLLBACK TO SAVEPOINT avatar_sync',
    );
    await expect(db.withTenant(T, (q) => q.syncAvatars(A, rowsOf(2, false)))).rejects.toMatchObject(
      { code: 'DB_FAILED', message: 'DB_FAILED' },
    );
    expect(sqls).toContain('ROLLBACK');
    expect(sqls).not.toContain('COMMIT');
    expect(release).toHaveBeenCalledWith(expect.any(Error));
  });

  it('keeps the two statements fixed, tenant-scoped and inside the spa_gateway grants', () => {
    for (const sql of [upsertSql, clearSql]) {
      expect(sql).toContain("current_setting('app.tenant_id')::uuid");
      expect(sql).not.toMatch(/\bDELETE\b/i);
      for (const column of [
        'storage_key',
        'mime_type',
        'status',
        'attempts',
        'last_error',
        'fetched_at',
      ])
        expect(sql).not.toContain(column);
    }
    expect(upsertSql).toContain('IS DISTINCT FROM');
    expect(clearSql).not.toMatch(/INSERT/i);
  });
});

// S15-15c, real Postgres (tools): channel_contacts as spa_gateway under RLS. `pg` is mocked above,
// so these tests hand the real Pool to createGatewayDb; fixtures stay under their own tenant.
describe('channel_contacts as spa_gateway (DB)', () => {
  const env = {
    ...process.env,
    NODE_ENV: 'test',
    ZALO_ACCOUNTS: undefined,
    ZALO_CREDENTIALS_KEY_FILE: undefined,
    CRYPTO_MASTER_KEY: DEV_MASTER_KEY,
    CRYPTO_MASTER_KEY_FILE: undefined,
    CRYPTO_MASTER_KEY_VERSION: '1',
    CRYPTO_MASTER_KEYRING_FILE: undefined,
  };
  let real: typeof import('pg');
  let owner: import('pg').Pool;
  let db: ReturnType<typeof createGatewayDb>;
  const user = (externalId: string, globalId: string | null = null): ContactUser => ({
    kind: 'user',
    externalId,
    displayName: 'Chị Lan',
    globalId,
    isFriend: true,
    avatarUrl: null,
  });
  const group = (externalId: string): ContactGroup => ({
    kind: 'group',
    externalId,
    displayName: 'Nhóm VIP',
    memberCount: 4,
    avatarUrl: null,
  });
  const AVATAR = (n: string) => `https://s120-ava-talk.zadn.vn/${n}.jpg`;
  const av = (kind: 'user' | 'group', externalId: string, n: string | null): AvatarRow => ({
    kind,
    externalId,
    avatarUrl: n === null ? null : AVATAR(n),
  });
  type AvatarDb = {
    external_id: string;
    kind: string;
    source_url: string | null;
    status: string;
    attempts: number;
    last_error: string | null;
    updated_at: Date;
  };
  const avatarRows = (tenantId: string) =>
    asOwner(tenantId, async (c) => {
      const r = await c.query<AvatarDb>(
        'SELECT external_id, kind, source_url, status, attempts, last_error, updated_at FROM channel_avatars WHERE tenant_id = $1 ORDER BY kind, external_id',
        [tenantId],
      );
      return r.rows;
    });

  async function asOwner<T>(tenant: string, fn: (c: import('pg').PoolClient) => Promise<T>) {
    const c = await owner.connect();
    try {
      await c.query('BEGIN');
      await c.query("SELECT set_config('app.tenant_id', $1, true)", [tenant]);
      const result = await fn(c);
      await c.query('COMMIT');
      return result;
    } catch (error) {
      await c.query('ROLLBACK');
      throw error;
    } finally {
      c.release();
    }
  }
  async function fixture() {
    const tenantId = uuidv7();
    const branch = uuidv7();
    const account = uuidv7();
    const slug = `c-${uuidv7().replaceAll('-', '').slice(-20)}`;
    await asOwner(tenantId, async (c) => {
      await c.query('INSERT INTO tenants (id, tenant_id, name, slug) VALUES ($1, $1, $2, $3)', [
        tenantId,
        'Contact sync test',
        slug,
      ]);
      await c.query('INSERT INTO tenant_domains (id, tenant_id, hostname) VALUES ($1, $2, $3)', [
        uuidv7(),
        tenantId,
        `${slug}.spa.localhost`,
      ]);
      await c.query('INSERT INTO branches (id, tenant_id, name) VALUES ($1, $2, $3)', [
        branch,
        tenantId,
        'Contact branch',
      ]);
      await c.query(
        'INSERT INTO channel_accounts (id, tenant_id, branch_id, kind) VALUES ($1, $2, $3, $4)',
        [account, tenantId, branch, 'zalo_personal'],
      );
    });
    return { tenantId, account };
  }
  type Row = {
    id: string;
    kind: string;
    external_id: string;
    global_id: string | null;
    display_name: string | null;
    alias_name: string | null;
    member_count: number | null;
    is_friend: boolean | null;
    gone_at: Date | null;
    last_synced_at: Date;
    updated_at: Date;
  };
  const rows = (tenantId: string) =>
    asOwner(tenantId, async (c) => {
      const r = await c.query<Row>(
        'SELECT id, kind, external_id, display_name, alias_name, global_id, is_friend, member_count, gone_at, last_synced_at, updated_at FROM channel_contacts WHERE tenant_id = $1 ORDER BY kind, external_id',
        [tenantId],
      );
      return r.rows;
    });

  beforeAll(async () => {
    const actual = await vi.importActual<typeof import('pg')>('pg');
    real = (actual as unknown as { default?: typeof import('pg') }).default ?? actual; // CJS
    owner = new real.Pool({
      host: process.env.DB_HOST,
      port: Number(process.env.DB_PORT ?? '5432'),
      database: process.env.DB_NAME,
      user: process.env.DB_MIGRATOR_USER,
      password: process.env.DB_MIGRATOR_PASSWORD,
      max: 2,
    });
  });
  beforeEach(() => {
    mocks.Pool.mockImplementation(function (options: import('pg').PoolConfig) {
      return new real.Pool(options);
    });
    db = createGatewayDb(loadGatewayConfig(env).db!);
  });
  afterEach(async () => {
    await db.close();
  });
  afterAll(async () => {
    await owner.end();
  });

  it('upserts idempotently: stable ids, updated_at stays when nothing the sweep reads changed, a null globalId keeps the stored one', async () => {
    const { tenantId, account } = await fixture();
    const t1 = new Date('2026-12-12T01:00:00Z');
    const t2 = new Date('2026-12-12T02:00:00Z');
    const snapshot = [user('1001', 'G1001'), user('1002'), group('2001')];
    expect(await db.withTenant(tenantId, (q) => q.upsertContacts(account, t1, snapshot))).toBe(3);
    const first = await rows(tenantId);
    await new Promise((r) => setTimeout(r, 20));
    const again = [
      { ...user('1001', null), displayName: 'Tên mới' },
      user('1002'),
      { ...group('2001'), memberCount: 8 },
    ];
    expect(await db.withTenant(tenantId, (q) => q.upsertContacts(account, t2, again))).toBe(3);
    const second = await rows(tenantId);
    expect(second).toHaveLength(3);
    expect(second.map((r) => r.id)).toEqual(first.map((r) => r.id));
    for (const [i, row] of second.entries()) {
      // Nothing the alias sweep reads changed (a name alone is not one): nothing looks dirty.
      expect(row.updated_at).toEqual(first[i]!.updated_at);
      expect(row.last_synced_at.toISOString()).toBe(t2.toISOString());
    }
    expect(second.find((r) => r.external_id === '1001')?.global_id).toBe('G1001');
    expect(second.find((r) => r.external_id === '1001')?.display_name).toBe('Tên mới');
    expect(second.find((r) => r.kind === 'group')).toMatchObject({
      global_id: null,
      is_friend: null,
      member_count: 8,
    });
    expect(await db.withTenant(tenantId, (q) => q.lastContactSync(account))).toEqual(t2);
  });

  it('writes aliases only when the alias list answered; an unknown alias keeps the stored one', async () => {
    const { tenantId, account } = await fixture();
    const t1 = new Date('2026-12-12T01:00:00Z');
    const t2 = new Date('2026-12-12T02:00:00Z');
    const t3 = new Date('2026-12-12T03:00:00Z');
    const withAlias = (aliasName?: string | null) =>
      aliasName === undefined ? user('1001', 'G1001') : { ...user('1001', 'G1001'), aliasName };
    await db.withTenant(tenantId, (q) => q.upsertContacts(account, t1, [withAlias('Chị Hà')]));
    expect((await rows(tenantId))[0]?.alias_name).toBe('Chị Hà');
    await db.withTenant(tenantId, (q) => q.upsertContacts(account, t2, [withAlias()]));
    expect((await rows(tenantId))[0]?.alias_name).toBe('Chị Hà');
    await db.withTenant(tenantId, (q) => q.upsertContacts(account, t3, [withAlias(null)]));
    expect((await rows(tenantId))[0]?.alias_name).toBeNull();
  });

  it('stores the Zalo account status and keeps it when a sync has none', async () => {
    const { tenantId, account } = await fixture();
    const sync = async (h: number, accountStatus?: number) => {
      const row = {
        ...user('1001', 'G1001'),
        ...(accountStatus === undefined ? {} : { accountStatus }),
      };
      await db.withTenant(tenantId, (q) =>
        q.upsertContacts(account, new Date(`2026-12-12T0${h}:00:00Z`), [row, group('2001')]),
      );
      return asOwner(tenantId, async (c) => {
        const r = await c.query<{ account_status: number | null }>(
          "SELECT account_status FROM channel_contacts WHERE tenant_id = $1 AND kind = 'user'",
          [tenantId],
        );
        return r.rows[0]?.account_status;
      });
    };
    expect(await sync(1)).toBeNull();
    expect(await sync(2, 3)).toBe(3);
    expect(await sync(3)).toBe(3);
    expect(await sync(4, 0)).toBe(0);
  });

  it('stores a phone, keeps it when a sync has none, and moves phone_changed_at only on a change', async () => {
    const { tenantId, account } = await fixture();
    const at = (h: number) => new Date(`2026-12-12T0${h}:00:00Z`);
    const sync = async (h: number, phone?: string) => {
      const row = { ...user('1001', 'G1001'), ...(phone === undefined ? {} : { phone }) };
      await db.withTenant(tenantId, (q) => q.upsertContacts(account, at(h), [row, group('2001')]));
      return asOwner(tenantId, async (c) => {
        const r = await c.query<{ phone: string | null; phone_changed_at: Date | null }>(
          "SELECT phone, phone_changed_at FROM channel_contacts WHERE tenant_id = $1 AND kind = 'user'",
          [tenantId],
        );
        return r.rows[0];
      });
    };
    expect(await sync(1)).toEqual({ phone: null, phone_changed_at: null });
    expect(await sync(2, '+84912345678')).toEqual({
      phone: '+84912345678',
      phone_changed_at: at(2),
    });
    expect(await sync(3)).toEqual({ phone: '+84912345678', phone_changed_at: at(2) });
    expect(await sync(4, '+84912345678')).toEqual({
      phone: '+84912345678',
      phone_changed_at: at(2),
    });
    expect(await sync(5, '+84912345679')).toEqual({
      phone: '+84912345679',
      phone_changed_at: at(5),
    });
  });

  it('marks gone only the older rows of that kind, and clears gone when seen again', async () => {
    const { tenantId, account } = await fixture();
    const t1 = new Date('2026-12-12T01:00:00Z');
    const t2 = new Date('2026-12-12T02:00:00Z');
    const t3 = new Date('2026-12-12T03:00:00Z');
    await db.withTenant(tenantId, (q) =>
      q.upsertContacts(account, t1, [user('1001'), user('1002'), group('2001')]),
    );
    await db.withTenant(tenantId, (q) => q.upsertContacts(account, t2, [user('1001')]));
    expect(await db.withTenant(tenantId, (q) => q.markContactsGone(account, 'user', t2))).toBe(1);
    const after = await rows(tenantId);
    expect(after.find((r) => r.external_id === '1002')).toMatchObject({ is_friend: false });
    expect(after.find((r) => r.external_id === '1002')?.gone_at?.toISOString()).toBe(
      t2.toISOString(),
    );
    expect(after.find((r) => r.external_id === '1001')?.gone_at).toBeNull();
    expect(after.find((r) => r.kind === 'group')?.gone_at).toBeNull();
    expect(await db.withTenant(tenantId, (q) => q.markContactsGone(account, 'user', t2))).toBe(0);
    await db.withTenant(tenantId, (q) => q.upsertContacts(account, t3, [user('1002')]));
    expect((await rows(tenantId)).find((r) => r.external_id === '1002')).toMatchObject({
      gone_at: null,
      is_friend: true,
    });
  });

  it('keeps tenants apart: tenant B neither sees nor marks tenant A rows', async () => {
    const a = await fixture();
    const b = await fixture();
    const t1 = new Date('2026-12-12T01:00:00Z');
    await db.withTenant(a.tenantId, (q) => q.upsertContacts(a.account, t1, [user('1001')]));
    expect(await db.withTenant(b.tenantId, (q) => q.lastContactSync(a.account))).toBeNull();
    const later = new Date('2026-12-13T01:00:00Z');
    expect(
      await db.withTenant(b.tenantId, (q) => q.markContactsGone(a.account, 'user', later)),
    ).toBe(0);
    // Tenant B cannot write a row for tenant A's account (composite FK + RLS WITH CHECK).
    await expect(
      db.withTenant(b.tenantId, (q) => q.upsertContacts(a.account, t1, [user('1001')])),
    ).rejects.toMatchObject({ code: 'DB_FAILED' });
    expect((await rows(a.tenantId))[0]?.gone_at).toBeNull();
  });

  it('never names a column spa_gateway lacks; reading customer_id is refused (42501)', async () => {
    for (const sql of CONTACT_SQL) {
      for (const column of ['customer_id', 'excluded_by_user_id', 'excluded_at', 'created_at'])
        expect(sql).not.toContain(column);
      expect(sql).not.toMatch(/\bDELETE\b/i);
      // EXCLUDED reads require SELECT too: the write-only fields must come from the input CTE.
      expect(sql).not.toMatch(/EXCLUDED\.(display_name|member_count)/i);
    }
    const { tenantId } = await fixture();
    const gateway = new real.Pool({ ...loadGatewayConfig(env).db!, max: 1 });
    const c = await gateway.connect();
    try {
      await c.query('BEGIN');
      await c.query("SELECT set_config('app.tenant_id', $1, true)", [tenantId]);
      await expect(c.query('SELECT customer_id FROM channel_contacts')).rejects.toMatchObject({
        code: '42501',
      });
    } finally {
      await c.query('ROLLBACK').catch(() => undefined);
      c.release();
      await gateway.end();
    }
  });

  describe('group history once per group (S15-15d)', () => {
    const t1 = new Date('2026-12-12T01:00:00Z');
    const t2 = new Date('2026-12-12T02:00:00Z');
    const pulledAt = new Date('2026-12-12T03:00:00Z');
    const toPull = (tenantId: string, account: string) =>
      db.withTenant(tenantId, (q) => q.groupsToPull(account, 10));

    it('lists only groups never pulled, not excluded and not gone, in random order', async () => {
      const { tenantId, account } = await fixture();
      await db.withTenant(tenantId, (q) =>
        q.upsertContacts(account, t1, [
          group('3001'),
          group('3002'),
          group('3003'),
          group('3004'),
          user('1001'),
        ]),
      );
      await db.withTenant(tenantId, (q) => q.upsertContacts(account, t2, [group('3005')]));
      const staff = uuidv7();
      await asOwner(tenantId, async (c) => {
        await c.query(
          "INSERT INTO users (id, tenant_id, full_name, email, status) VALUES ($1, $2, 'Owner', $3, 'active')",
          [staff, tenantId, `${staff}@t.vn`],
        );
        await c.query(
          "UPDATE channel_contacts SET excluded_at = now(), excluded_by_user_id = $2 WHERE tenant_id = $1 AND external_id = '3002'",
          [tenantId, staff],
        );
      });
      await asOwner(tenantId, (c) =>
        c.query(
          "UPDATE channel_contacts SET gone_at = now() WHERE tenant_id = $1 AND external_id = '3003'",
          [tenantId],
        ),
      );
      const pulled = (await rows(tenantId)).find((r) => r.external_id === '3004')!;
      expect(await db.withTenant(tenantId, (q) => q.markHistoryPulled(pulled.id, pulledAt))).toBe(
        1,
      );
      const listed = await toPull(tenantId, account);
      const byExternal = new Map((await rows(tenantId)).map((r) => [r.external_id, r.id]));
      expect([...listed].sort((a, b) => a.externalId.localeCompare(b.externalId))).toEqual([
        { id: byExternal.get('3001'), externalId: '3001' },
        { id: byExternal.get('3005'), externalId: '3005' },
      ]);
      const one = await db.withTenant(tenantId, (q) => q.groupsToPull(account, 1));
      expect(one).toHaveLength(1);
      expect(['3001', '3005']).toContain(one[0]?.externalId);
    });

    it('marks a group pulled once: a second call updates 0 rows and keeps the first time', async () => {
      const { tenantId, account } = await fixture();
      await db.withTenant(tenantId, (q) => q.upsertContacts(account, t1, [group('3001')]));
      const [g] = await toPull(tenantId, account);
      expect(await db.withTenant(tenantId, (q) => q.markHistoryPulled(g!.id, pulledAt))).toBe(1);
      expect(await db.withTenant(tenantId, (q) => q.markHistoryPulled(g!.id, t2))).toBe(0);
      expect(await toPull(tenantId, account)).toEqual([]);
      const stored = await asOwner(tenantId, (c) =>
        c.query<{ history_pulled_at: Date }>(
          'SELECT history_pulled_at FROM channel_contacts WHERE id = $1',
          [g!.id],
        ),
      );
      expect(stored.rows[0]?.history_pulled_at.toISOString()).toBe(pulledAt.toISOString());
      // A resync keeps the mark: the history is never pulled twice.
      await db.withTenant(tenantId, (q) => q.upsertContacts(account, t2, [group('3001')]));
      expect(await toPull(tenantId, account)).toEqual([]);
    });

    it('keeps tenants apart: tenant B neither lists nor marks tenant A groups', async () => {
      const a = await fixture();
      const b = await fixture();
      await db.withTenant(a.tenantId, (q) => q.upsertContacts(a.account, t1, [group('3001')]));
      const [g] = await toPull(a.tenantId, a.account);
      expect(await toPull(b.tenantId, a.account)).toEqual([]);
      expect(await db.withTenant(b.tenantId, (q) => q.markHistoryPulled(g!.id, pulledAt))).toBe(0);
      expect(await toPull(a.tenantId, a.account)).toEqual([g]);
    });

    it('names no column spa_gateway lacks and bounds the limit', async () => {
      // A random pick per run: a group that always fails cannot starve the others (every resync
      // rewrites updated_at/last_synced_at, so no stored order can remember a failure).
      expect(GROUP_HISTORY_SQL[0]).toMatch(/ORDER BY random\(\) LIMIT \$2$/);
      for (const sql of GROUP_HISTORY_SQL) {
        expect(sql).toContain("tenant_id = current_setting('app.tenant_id')::uuid");
        for (const column of ['customer_id', 'excluded_by_user_id', 'created_at'])
          expect(sql).not.toContain(column);
        expect(sql).not.toMatch(/\bDELETE\b/i);
      }
      const { tenantId, account } = await fixture();
      for (const limit of [0, 101, 1.5])
        await expect(
          db.withTenant(tenantId, (q) => q.groupsToPull(account, limit)),
        ).rejects.toThrow(RangeError);
    });
  });

  describe('channel_avatars as spa_gateway (S26-01, DB)', () => {
    const sync = (tenantId: string, account: string, rows: AvatarRow[]) =>
      db.withTenant(tenantId, (q) => q.syncAvatars(account, rows));

    it('writes a URL once: the same URL again writes 0 rows and keeps updated_at', async () => {
      const { tenantId, account } = await fixture();
      expect(
        await sync(tenantId, account, [av('user', '1001', 'a'), av('group', '2001', 'g')]),
      ).toBe(2);
      const first = await avatarRows(tenantId);
      expect(first.map((r) => [r.kind, r.external_id, r.source_url, r.status])).toEqual([
        ['group', '2001', AVATAR('g'), 'pending'],
        ['user', '1001', AVATAR('a'), 'pending'],
      ]);
      await new Promise((r) => setTimeout(r, 20));
      expect(
        await sync(tenantId, account, [av('user', '1001', 'a'), av('group', '2001', 'g')]),
      ).toBe(0);
      const second = await avatarRows(tenantId);
      expect(second.map((r) => r.updated_at.getTime())).toEqual(
        first.map((r) => r.updated_at.getTime()),
      );
    });

    it('a changed URL resets the fetch state to pending (trigger), read as owner', async () => {
      const { tenantId, account } = await fixture();
      await sync(tenantId, account, [av('user', '1001', 'a')]);
      await asOwner(tenantId, (c) =>
        c.query(
          "UPDATE channel_avatars SET status = 'failed', attempts = 3, last_error = 'fetch_failed' WHERE tenant_id = $1",
          [tenantId],
        ),
      );
      expect(await sync(tenantId, account, [av('user', '1001', 'b')])).toBe(1);
      expect(await avatarRows(tenantId)).toMatchObject([
        { source_url: AVATAR('b'), status: 'pending', attempts: 0, last_error: null },
      ]);
    });

    it('a null URL clears a stored source and never inserts a row for an unknown uid', async () => {
      const { tenantId, account } = await fixture();
      await sync(tenantId, account, [av('user', '1001', 'a')]);
      expect(
        await sync(tenantId, account, [av('user', '1001', null), av('user', '9999', null)]),
      ).toBe(1);
      expect(await avatarRows(tenantId)).toMatchObject([
        { external_id: '1001', source_url: null, status: 'pending' },
      ]);
      expect(await sync(tenantId, account, [av('user', '1001', null)])).toBe(0);
      expect(await avatarRows(tenantId)).toHaveLength(1);
    });

    it('keeps tenants and accounts apart', async () => {
      const a = await fixture();
      const b = await fixture();
      await sync(a.tenantId, a.account, [av('user', '1001', 'a')]);
      await sync(b.tenantId, b.account, [av('user', '1001', 'b')]);
      // Tenant B clearing tenant A's account touches nothing; writing for it is refused (FK + RLS) -> null.
      expect(await sync(b.tenantId, a.account, [av('user', '1001', null)])).toBe(0);
      expect(await sync(b.tenantId, a.account, [av('user', '1002', 'x')])).toBeNull();
      expect(await avatarRows(a.tenantId)).toMatchObject([{ source_url: AVATAR('a') }]);
      expect(await avatarRows(b.tenantId)).toMatchObject([{ source_url: AVATAR('b') }]);
    });

    it('a failing avatar statement returns null and leaves the contacts of the same transaction committed', async () => {
      const { tenantId, account } = await fixture();
      const t1 = new Date('2026-12-12T01:00:00Z');
      const result = await db.withTenant(tenantId, async (q) => {
        await q.upsertContacts(account, t1, [user('1001'), group('2001')]);
        // external_id violates the table's CHECK: the statement fails inside the savepoint.
        return q.syncAvatars(account, [av('user', 'bad id', 'a')]);
      });
      expect(result).toBeNull();
      expect(await rows(tenantId)).toHaveLength(2);
      expect(await avatarRows(tenantId)).toEqual([]);
    });
  });

  it('refuses oversized batches without writing rows', async () => {
    const { tenantId, account } = await fixture();
    await expect(
      db.withTenant(tenantId, (q) =>
        q.upsertContacts(
          account,
          new Date(),
          Array.from({ length: 501 }, (_, i) => user(String(i))),
        ),
      ),
    ).rejects.toThrow(RangeError);
    expect(await rows(tenantId)).toEqual([]);
  });
});
