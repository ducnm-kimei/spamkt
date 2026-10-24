// users and user_credentials as the runtime roles see them (S1-05a, migration 0014; CLAUDE.md
// invariants 1, 3 and 7). Tenant-isolated under FORCE RLS: tenant A never reads, changes or deletes
// tenant B's staff or credentials, and cannot write rows for B. spa_app creates and reads both,
// updates profile / login / lockout columns only, deletes nothing; spa_platform has no privilege on
// either table, even inside a tenant. The password hash lives in user_credentials only: a staff list
// selects from users without ever touching it. Owner-side catalog and constraint checks:
// test/db/users-credentials.test.sql. Tenants are never deleted: fresh UUID v7 tenants per test.
import { asc, sql, type SQL } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, describe, expect, it } from 'vitest';
import { userCredentials, users } from '../../src/db/schema/index.js';
import { closeDatabase, withPlatformTenant, withTenant } from '../../src/platform/db/index.js';
import {
  errorSqlState,
  failureOf,
  onFreshConnection,
  spyClientQueries,
  sqlState,
} from '../support/db.js';
import { createTestTenant } from '../support/tenant-fixture.js';

const DENIED = '42501';
// A syntactically valid argon2id PHC string (test value, not a real password's hash).
const HASH = '$argon2id$v=19$m=19456,t=2,p=1$c2FsdHNhbHQ$aGFzaGhhc2hoYXNo';

/** A tenant with one active user holding a credential, and one invited user without. */
async function staffedTenant(name = 'Spa staff') {
  const tenantId = await createTestTenant(name);
  const [userId, invitedId] = [uuidv7(), uuidv7()];
  await withTenant(tenantId, async (tx) => {
    await tx.insert(users).values([
      { id: userId, tenantId, fullName: 'Chủ', email: 'owner@spa.vn', status: 'active' },
      { id: invitedId, tenantId, fullName: 'Sale', phoneE164: '+84901234567' },
    ]);
    await tx.insert(userCredentials).values({ tenantId, userId, passwordHash: HASH });
  });
  return { tenantId, userId, invitedId };
}
/** What tenant `id` sees through spa_app: its users and credential rows. */
const snapshot = (id: string) =>
  withTenant(id, async (tx) => ({
    users: await tx.select().from(users).orderBy(asc(users.id)),
    credentials: await tx.select().from(userCredentials).orderBy(asc(userCredentials.userId)),
  }));
const asApp = (id: string, statement: SQL) => withTenant(id, (tx) => tx.execute(statement));

afterAll(async () => {
  await closeDatabase();
});

describe('users / user_credentials: tenant isolation', () => {
  it("A sees only its own rows; updates aimed at B's rows reach nothing", async () => {
    const [a, b] = [await staffedTenant('Spa A'), await staffedTenant('Spa B')];
    const beforeB = await snapshot(b.tenantId);
    const seen = await snapshot(a.tenantId);
    expect(seen.users.map((u) => u.tenantId)).toEqual([a.tenantId, a.tenantId]);
    expect(seen.credentials).toEqual([expect.objectContaining({ userId: a.userId })]);
    for (const statement of [
      sql`UPDATE users SET full_name = 'X' WHERE tenant_id = ${b.tenantId}`,
      sql`UPDATE user_credentials SET failed_count = 9 WHERE user_id = ${b.userId}`,
    ]) {
      expect((await asApp(a.tenantId, statement)).rowCount).toBe(0);
    }
    expect(await snapshot(b.tenantId)).toEqual(beforeB);
  });

  it("A cannot create users or credentials for B (WITH CHECK, 42501), even for B's user", async () => {
    const [a, b] = [await staffedTenant('Spa A'), await staffedTenant('Spa B')];
    const beforeB = await snapshot(b.tenantId);
    const user = withTenant(a.tenantId, (tx) =>
      tx.insert(users).values({ tenantId: b.tenantId, fullName: 'Lạ', email: 'x@spa.vn' }),
    );
    expect(await sqlState(user)).toBe(DENIED);
    const credential = withTenant(a.tenantId, (tx) =>
      tx
        .insert(userCredentials)
        .values({ tenantId: b.tenantId, userId: b.invitedId, passwordHash: HASH }),
    );
    expect(await sqlState(credential)).toBe(DENIED);
    // The composite key: no users row has (tenant_id = A, id = B's user), so 23503. RLS plays no
    // part here (FK checks bypass it); the FK alone keeps a credential inside its user's tenant.
    const crossed = withTenant(a.tenantId, (tx) =>
      tx
        .insert(userCredentials)
        .values({ tenantId: a.tenantId, userId: b.invitedId, passwordHash: HASH }),
    );
    expect(await sqlState(crossed)).toBe('23503');
    expect(await snapshot(b.tenantId)).toEqual(beforeB);
  });

  it('same email and phone in two tenants are two separate users', async () => {
    const [a, b] = [await staffedTenant('Spa A'), await staffedTenant('Spa B')];
    const emails = async (id: string) =>
      (await snapshot(id)).users.map((u) => `${u.email ?? ''}|${u.phoneE164 ?? ''}`).sort();
    expect(await emails(a.tenantId)).toEqual(await emails(b.tenantId));
  });

  it.each(['users', 'user_credentials'])(
    '%s: fails closed on a fresh connection without app.tenant_id',
    async (table) => {
      await staffedTenant();
      const error = await failureOf(() => onFreshConnection((q) => q(`SELECT * FROM ${table}`)));
      expect(errorSqlState(error)).toBe('42704');
    },
  );
});

describe('users / user_credentials as spa_app: exact privileges', () => {
  it('updates profile, status, login metadata and lockout state through Drizzle', async () => {
    const a = await staffedTenant();
    await withTenant(a.tenantId, async (tx) => {
      await tx.update(users).set({ fullName: 'Chủ mới', lastLoginAt: new Date() });
      await tx.update(users).set({ status: 'disabled', disabledAt: new Date() });
      await tx
        .update(userCredentials)
        .set({ failedCount: 3, lockoutLevel: 1, lockedUntil: new Date(), passwordHash: HASH });
    });
    const after = await snapshot(a.tenantId);
    expect(after.users.every((u) => u.fullName === 'Chủ mới' && u.status === 'disabled')).toBe(
      true,
    );
    expect(after.credentials[0]).toMatchObject({ failedCount: 3, lockoutLevel: 1 });
  });

  it.each([
    ['users.id', sql`UPDATE users SET id = id`],
    ['users.tenant_id', sql`UPDATE users SET tenant_id = tenant_id`],
    ['users.created_at', sql`UPDATE users SET created_at = now()`],
    ['users DELETE', sql`DELETE FROM users`],
    ['user_credentials.user_id', sql`UPDATE user_credentials SET user_id = user_id`],
    ['user_credentials.tenant_id', sql`UPDATE user_credentials SET tenant_id = tenant_id`],
    ['user_credentials.created_at', sql`UPDATE user_credentials SET created_at = now()`],
    // Owned by the trigger: it follows password_hash (test/db/users-credentials.test.sql).
    [
      'user_credentials.password_changed_at',
      sql`UPDATE user_credentials SET password_changed_at = now()`,
    ],
    ['user_credentials DELETE', sql`DELETE FROM user_credentials`],
    ['TRUNCATE', sql`TRUNCATE users, user_credentials`],
  ])('cannot change %s (42501); rows unchanged', async (_what, statement) => {
    const a = await staffedTenant();
    const before = await snapshot(a.tenantId);
    expect(await sqlState(asApp(a.tenantId, statement))).toBe(DENIED);
    expect(await snapshot(a.tenantId)).toEqual(before);
  });
});

describe('users / user_credentials as spa_platform: no privilege, even inside a tenant', () => {
  it.each([
    sql`SELECT 1 FROM users`,
    sql`SELECT 1 FROM user_credentials`,
    sql`INSERT INTO users (id, tenant_id, full_name, email)
          VALUES (gen_random_uuid(), current_setting('app.tenant_id')::uuid, 'P', 'p@spa.vn')`,
    sql`UPDATE users SET full_name = 'P'`,
    sql`UPDATE user_credentials SET failed_count = 0`,
    sql`DELETE FROM users`,
    sql`DELETE FROM user_credentials`,
  ])('is denied %# (42501)', async (statement) => {
    const a = await staffedTenant();
    const before = await snapshot(a.tenantId);
    expect(await sqlState(withPlatformTenant(a.tenantId, (tx) => tx.execute(statement)))).toBe(
      DENIED,
    );
    expect(await snapshot(a.tenantId)).toEqual(before);
  });
});

describe('credential separation (CLAUDE.md invariant 7)', () => {
  it('users has no password_hash column (42703)', async () => {
    const a = await staffedTenant();
    expect(await sqlState(asApp(a.tenantId, sql`SELECT password_hash FROM users`))).toBe('42703');
  });

  it('a staff-list projection never references user_credentials or password_hash', async () => {
    const a = await staffedTenant();
    const spy = spyClientQueries();
    let rows: Record<string, unknown>[];
    try {
      rows = await withTenant(a.tenantId, (tx) =>
        tx
          .select({
            id: users.id,
            fullName: users.fullName,
            email: users.email,
            phoneE164: users.phoneE164,
            status: users.status,
            lastLoginAt: users.lastLoginAt,
          })
          .from(users)
          .orderBy(asc(users.fullName), asc(users.id))
          .limit(50),
      );
    } finally {
      spy.restore();
    }
    const listSql = spy.calls.map((c) => c.text).filter((t) => /\bfrom "users"/i.test(t));
    expect(listSql).toHaveLength(1);
    expect(listSql[0]).not.toMatch(/user_credentials|password_hash/i);
    expect(spy.calls.some((c) => /user_credentials|password_hash/i.test(c.text))).toBe(false);
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      expect(Object.keys(row).sort()).toEqual(
        ['email', 'fullName', 'id', 'lastLoginAt', 'phoneE164', 'status'].sort(),
      );
    }
  });
});
