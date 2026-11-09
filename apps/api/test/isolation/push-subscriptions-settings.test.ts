// S3-05a, migration 0048: push_subscriptions and user_notification_settings column grants and RLS
// with real login roles. Envelopes and blind indexes are fake bytes, never a real endpoint or key.
// Filtering by user (user A never sees B's devices through the API) is the S3-14 repository's job.
import { randomBytes } from 'node:crypto';
import { sql, type SQL } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, describe, expect, it } from 'vitest';
import { users, userSessions } from '../../src/db/schema/index.js';
import {
  closeDatabase,
  withTenant,
  withPlatform,
  withPlatformTenant,
} from '../../src/platform/db/index.js';
import { createTestTenant } from '../support/tenant-fixture.js';
import {
  onFreshConnection,
  onGatewayConnection,
  onRelayConnection,
  failureOf,
  errorSqlState,
  sqlState,
} from '../support/db.js';

const tables = ['push_subscriptions', 'user_notification_settings'] as const;
const asApp = (tenantId: string, statement: SQL) =>
  withTenant(tenantId, (tx) => tx.execute(statement));
const envelope = Buffer.alloc(40, 0xab);
const DAY = 86_400_000;

async function fixture() {
  const tenantId = await createTestTenant('Push subscriptions settings');
  const userId = uuidv7();
  const sessionId = uuidv7();
  await withTenant(tenantId, async (tx) => {
    await tx.insert(users).values({ id: userId, tenantId, fullName: 'User', email: 'user@spa.vn' });
    await tx.insert(userSessions).values({
      id: sessionId,
      tenantId,
      userId,
      idleExpiresAt: new Date(Date.now() + DAY),
      expiresAt: new Date(Date.now() + 30 * DAY),
    });
  });
  return { tenantId, userId, sessionId };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;

function insertSubscription(
  a: Fixture,
  id: string = uuidv7(),
  bidx: Buffer = randomBytes(32),
): SQL {
  return sql`INSERT INTO push_subscriptions
    (id,tenant_id,user_id,session_id,platform,device_label,endpoint_enc,p256dh_enc,auth_enc,key_version,endpoint_bidx)
    VALUES (${id},${a.tenantId},${a.userId},${a.sessionId},'android','Android · Chrome',
      ${envelope},${envelope},${envelope},1,${bidx})`;
}

const insertSettings = (a: Fixture) =>
  sql`INSERT INTO user_notification_settings (tenant_id,user_id) VALUES (${a.tenantId},${a.userId})`;

const insertRow = (table: (typeof tables)[number], a: Fixture) =>
  table === 'push_subscriptions' ? insertSubscription(a) : insertSettings(a);

afterAll(closeDatabase);

describe('push subscriptions and notification settings with real roles', () => {
  it('spa_app inserts a subscription and settings and reads them back', async () => {
    const a = await fixture();
    const id = uuidv7();
    expect((await asApp(a.tenantId, insertSubscription(a, id))).rowCount).toBe(1);
    expect((await asApp(a.tenantId, insertSettings(a))).rowCount).toBe(1);
    const subs = await asApp(a.tenantId, sql`SELECT * FROM push_subscriptions`);
    expect(subs.rows).toHaveLength(1);
    expect(subs.rows[0]).toMatchObject({
      id,
      tenant_id: a.tenantId,
      user_id: a.userId,
      session_id: a.sessionId,
      endpoint_enc: envelope,
      failure_count: 0,
    });
    const settings = await asApp(a.tenantId, sql`SELECT * FROM user_notification_settings`);
    expect(settings.rows).toHaveLength(1);
    expect(settings.rows[0]).toMatchObject({
      user_id: a.userId,
      push_enabled: true,
      kinds_disabled: [],
      quiet_enabled: false,
      quiet_mode: 'custom',
    });
  });

  it.each([
    ['user_id', sql`user_id`],
    ['session_id', sql`session_id`],
    ['platform', sql`'ios'`],
    ['device_label', sql`'iPhone · Safari'`],
    ['endpoint_enc', sql`${envelope}`],
    ['p256dh_enc', sql`${envelope}`],
    ['auth_enc', sql`${envelope}`],
    ['key_version', sql`2`],
    ['last_success_at', sql`now()`],
    ['last_failure_at', sql`now()`],
    ['failure_count', sql`failure_count + 1`],
    ['updated_at', sql`now()`],
  ] as const)('permits subscription UPDATE of %s', async (column, value) => {
    const a = await fixture();
    await asApp(a.tenantId, insertSubscription(a));
    const result = await asApp(
      a.tenantId,
      sql`UPDATE push_subscriptions SET ${sql.identifier(column)} = ${value}`,
    );
    expect(result.rowCount).toBe(1);
  });

  it.each(['endpoint_bidx', 'tenant_id', 'id', 'created_at'] as const)(
    'refuses subscription UPDATE of %s',
    async (column) => {
      const a = await fixture();
      await asApp(a.tenantId, insertSubscription(a));
      expect(
        await sqlState(
          asApp(
            a.tenantId,
            sql`UPDATE push_subscriptions SET ${sql.identifier(column)} = ${sql.identifier(column)}`,
          ),
        ),
      ).toBe('42501');
    },
  );

  it('re-registering an endpoint upserts on the blind index (same device, other user)', async () => {
    const a = await fixture();
    const other = { ...a, userId: uuidv7(), sessionId: uuidv7() };
    await withTenant(a.tenantId, async (tx) => {
      await tx
        .insert(users)
        .values({ id: other.userId, tenantId: a.tenantId, fullName: 'Other', email: 'o@spa.vn' });
      await tx.insert(userSessions).values({
        id: other.sessionId,
        tenantId: a.tenantId,
        userId: other.userId,
        idleExpiresAt: new Date(Date.now() + DAY),
        expiresAt: new Date(Date.now() + 30 * DAY),
      });
    });
    const id = uuidv7();
    const bidx = randomBytes(32);
    await asApp(a.tenantId, insertSubscription(a, id, bidx));
    expect(await sqlState(asApp(a.tenantId, insertSubscription(other, uuidv7(), bidx)))).toBe(
      '23505',
    );
    const upsert = sql`${insertSubscription(other, uuidv7(), bidx)}
      ON CONFLICT (tenant_id, endpoint_bidx) DO UPDATE
      SET user_id = EXCLUDED.user_id, session_id = EXCLUDED.session_id,
          failure_count = 0, updated_at = now()`;
    expect((await asApp(a.tenantId, upsert)).rowCount).toBe(1);
    const rows = await asApp(
      a.tenantId,
      sql`SELECT id, user_id, session_id FROM push_subscriptions`,
    );
    expect(rows.rows).toEqual([{ id, user_id: other.userId, session_id: other.sessionId }]);
  });

  it('refuses a session of another user (composite FK)', async () => {
    const a = await fixture();
    const otherUser = uuidv7();
    await withTenant(a.tenantId, (tx) =>
      tx
        .insert(users)
        .values({ id: otherUser, tenantId: a.tenantId, fullName: 'O', email: 'o@spa.vn' }),
    );
    expect(await sqlState(asApp(a.tenantId, insertSubscription({ ...a, userId: otherUser })))).toBe(
      '23503',
    );
  });

  it('permits subscription DELETE', async () => {
    const a = await fixture();
    const id = uuidv7();
    await asApp(a.tenantId, insertSubscription(a, id));
    const result = await asApp(a.tenantId, sql`DELETE FROM push_subscriptions WHERE id = ${id}`);
    expect(result.rowCount).toBe(1);
  });

  it('spa_app deleting a revoked session removes its subscriptions (cascade)', async () => {
    const a = await fixture();
    await asApp(a.tenantId, insertSubscription(a));
    await asApp(
      a.tenantId,
      sql`UPDATE user_sessions SET revoked_at = now(), revoke_reason = 'self' WHERE id = ${a.sessionId}`,
    );
    const deleted = await asApp(
      a.tenantId,
      sql`DELETE FROM user_sessions WHERE id = ${a.sessionId}`,
    );
    expect(deleted.rowCount).toBe(1);
    const rows = await asApp(a.tenantId, sql`SELECT id FROM push_subscriptions`);
    expect(rows.rows).toHaveLength(0);
  });

  it.each([
    ['push_enabled', sql`false`],
    ['kinds_disabled', sql`ARRAY['message','sla']::text[]`],
    ['quiet_mode', sql`'custom'`],
    ['quiet_start', sql`'22:00'::time`],
    ['quiet_end', sql`'07:00'::time`],
    ['updated_at', sql`now()`],
  ] as const)('permits settings UPDATE of %s', async (column, value) => {
    const a = await fixture();
    await asApp(a.tenantId, insertSettings(a));
    const result = await asApp(
      a.tenantId,
      sql`UPDATE user_notification_settings SET ${sql.identifier(column)} = ${value}`,
    );
    expect(result.rowCount).toBe(1);
  });

  it('permits enabling quiet hours across midnight through an upsert', async () => {
    const a = await fixture();
    const upsert = sql`INSERT INTO user_notification_settings
        (tenant_id,user_id,quiet_enabled,quiet_start,quiet_end)
      VALUES (${a.tenantId},${a.userId},true,'22:00','07:00')
      ON CONFLICT (tenant_id, user_id) DO UPDATE
      SET quiet_enabled = EXCLUDED.quiet_enabled, quiet_start = EXCLUDED.quiet_start,
          quiet_end = EXCLUDED.quiet_end, updated_at = now()`;
    expect((await asApp(a.tenantId, upsert)).rowCount).toBe(1);
    expect((await asApp(a.tenantId, upsert)).rowCount).toBe(1);
    const rows = await asApp(
      a.tenantId,
      sql`SELECT quiet_enabled, quiet_start, quiet_end FROM user_notification_settings`,
    );
    expect(rows.rows).toEqual([
      { quiet_enabled: true, quiet_start: '22:00:00', quiet_end: '07:00:00' },
    ]);
  });

  it.each(['tenant_id', 'user_id', 'created_at'] as const)(
    'refuses settings UPDATE of %s',
    async (column) => {
      const a = await fixture();
      await asApp(a.tenantId, insertSettings(a));
      expect(
        await sqlState(
          asApp(
            a.tenantId,
            sql`UPDATE user_notification_settings
              SET ${sql.identifier(column)} = ${sql.identifier(column)}`,
          ),
        ),
      ).toBe('42501');
    },
  );

  it('refuses settings DELETE', async () => {
    const a = await fixture();
    await asApp(a.tenantId, insertSettings(a));
    expect(await sqlState(asApp(a.tenantId, sql`DELETE FROM user_notification_settings`))).toBe(
      '42501',
    );
  });

  it.each(tables)('%s refuses TRUNCATE', async (table) => {
    const a = await fixture();
    expect(await sqlState(asApp(a.tenantId, sql`TRUNCATE ${sql.identifier(table)}`))).toBe('42501');
  });

  it.each(tables)(
    '%s hides A from B, rejects wrong tenant and cross-tenant user',
    async (table) => {
      const a = await fixture();
      const b = await fixture();
      await asApp(a.tenantId, insertRow(table, a));
      await asApp(b.tenantId, insertRow(table, b));
      const rows = await asApp(b.tenantId, sql`SELECT * FROM ${sql.identifier(table)}`);
      expect(rows.rows).toHaveLength(1);
      expect(rows.rows[0]).toMatchObject({ tenant_id: b.tenantId, user_id: b.userId });
      expect(await sqlState(asApp(b.tenantId, insertRow(table, a)))).toBe('42501');
      expect(
        await sqlState(
          asApp(b.tenantId, insertRow(table, { ...b, userId: a.userId, sessionId: a.sessionId })),
        ),
      ).toBe('23503');
    },
  );

  it('B cannot UPDATE or DELETE a subscription of A', async () => {
    const a = await fixture();
    const b = await fixture();
    const id = uuidv7();
    await asApp(a.tenantId, insertSubscription(a, id));
    const updated = await asApp(
      b.tenantId,
      sql`UPDATE push_subscriptions SET failure_count = 9 WHERE id = ${id}`,
    );
    expect(updated.rowCount).toBe(0);
    const deleted = await asApp(b.tenantId, sql`DELETE FROM push_subscriptions WHERE id = ${id}`);
    expect(deleted.rowCount).toBe(0);
    const still = await asApp(
      a.tenantId,
      sql`SELECT failure_count FROM push_subscriptions WHERE id = ${id}`,
    );
    expect(still.rows).toEqual([{ failure_count: 0 }]);
  });

  it.each(tables)('%s fails closed without tenant context', async (table) => {
    const a = await fixture();
    await asApp(a.tenantId, insertRow(table, a));
    const error = await failureOf(() =>
      onFreshConnection((q) => q(`SELECT * FROM public.${table}`)),
    );
    expect(errorSqlState(error)).toBe('42704');
  });

  it.each(tables)('%s denies platform, gateway and relay reads and writes', async (table) => {
    const a = await fixture();
    await asApp(a.tenantId, insertRow(table, a));
    const read = sql`SELECT 1 FROM public.${sql.identifier(table)}`;
    expect(await sqlState(withPlatformTenant(a.tenantId, (tx) => tx.execute(read)))).toBe('42501');
    expect(
      await sqlState(withPlatformTenant(a.tenantId, (tx) => tx.execute(insertRow(table, a)))),
    ).toBe('42501');
    // Without tenant context, planning the PUBLIC RLS policy can fail with 42704
    // before the ACL check (as in clinical-profiles-photos.test.ts). Both deny access.
    expect(['42501', '42704']).toContain(await sqlState(withPlatform((tx) => tx.execute(read))));
    expect(
      await sqlState(
        onGatewayConnection(async (q) => {
          await q('BEGIN');
          try {
            await q("SELECT set_config('app.tenant_id',$1,true)", [a.tenantId]);
            return await q(`SELECT 1 FROM public.${table}`);
          } finally {
            await q('ROLLBACK');
          }
        }),
      ),
    ).toBe('42501');
    expect(['42501', '42704']).toContain(
      await sqlState(onRelayConnection((q) => q(`SELECT 1 FROM public.${table}`))),
    );
  });
});
