// The Super Admin tables as the runtime roles see them (S1-15a, migration 0020; CLAUDE.md
// invariants 1 (exception 3), 7 and 8): spa_app and spa_relay are refused every statement on all
// four (42501), with or without a tenant context; spa_platform holds exactly its contract: admins
// without DELETE or key/email change, an append-only server-stamped audit, sessions and refresh
// tokens like spa_app's user_sessions / refresh_tokens. Catalog, constraint and owner-side trigger
// checks: test/db/platform-storage.test.sql. spa_platform cannot delete admins or audit rows, so
// those written here stay behind with fresh e-mails; sessions are revoked and deleted.
import { createHash, randomBytes } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, describe, expect, it } from 'vitest';
import {
  platformAdmins,
  platformAuditLogs,
  platformRefreshTokens,
  platformSessions,
} from '../../src/db/schema/index.js';
import { closeDatabase, type Tx, withPlatform, withTenant } from '../../src/platform/db/index.js';
import { onFreshConnection, onRelayConnection, sqlState } from '../support/db.js';

const DENIED = '42501';
const TABLES = [
  'platform_admins',
  'platform_audit_logs',
  'platform_sessions',
  'platform_refresh_tokens',
];
const HASH = '$argon2id$v=19$m=19456,t=2,p=1$c2FsdA$aGFzaA';
const digest = () => createHash('sha256').update(randomBytes(32)).digest();

const newAdmin = async () => {
  const id = uuidv7();
  await withPlatform((tx) =>
    tx.insert(platformAdmins).values({
      id,
      email: `admin-${id}@example.vn`,
      fullName: 'Quản trị nền tảng',
      passwordHash: HASH,
      totpSecretEnc: randomBytes(52),
    }),
  );
  return id;
};
const audit = (tx: Tx, adminId: string | null, action: string) =>
  tx.execute(sql`INSERT INTO platform_audit_logs (id, admin_id, action, after)
                 VALUES (${uuidv7()}, ${adminId}, ${action}, '{}'::jsonb)`);
/** The atomic consumption S1-15j runs: true when this step was accepted. */
const consumeStep = (tx: Tx, id: string, step: number) =>
  tx
    .update(platformAdmins)
    .set({ lastTotpStep: step })
    .where(
      sql`${platformAdmins.id} = ${id} AND (${platformAdmins.lastTotpStep} IS NULL OR ${platformAdmins.lastTotpStep} < ${step})`,
    )
    .returning({ id: platformAdmins.id })
    .then((rows) => rows.length === 1);

afterAll(async () => {
  await closeDatabase();
});

describe('platform tables as spa_app and spa_relay', () => {
  const statements = (table: string) => [
    `SELECT 1 FROM ${table} LIMIT 1`,
    `SELECT count(*) FROM ${table}`,
    `INSERT INTO ${table} (id) VALUES ('${uuidv7()}')`,
    `UPDATE ${table} SET id = id`,
    `DELETE FROM ${table}`,
    `TRUNCATE ${table}`,
  ];

  it.each(TABLES)('%s: every statement is refused (42501), with or without a tenant', async (t) => {
    for (const statement of statements(t)) {
      const inTenant = withTenant(uuidv7(), (tx) => tx.execute(sql.raw(statement)));
      expect(await sqlState(inTenant), statement).toBe(DENIED);
      expect(await sqlState(onFreshConnection((q) => q(statement))), statement).toBe(DENIED);
      expect(await sqlState(onRelayConnection((q) => q(statement))), statement).toBe(DENIED);
    }
  });

  it('holds no privilege of any kind on them, directly or through PUBLIC', async () => {
    const rows = await onFreshConnection((q) =>
      q(
        `SELECT t, p FROM unnest($1::text[]) AS t,
                unnest(ARRAY['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER']) AS p
          WHERE has_table_privilege(to_regclass('public.' || t), p)
             OR (p IN ('SELECT','INSERT','UPDATE','REFERENCES')
                 AND has_any_column_privilege(to_regclass('public.' || t), p))
             OR to_regclass('public.' || t) IS NULL`,
        [TABLES],
      ),
    );
    expect(rows).toEqual([]);
  });
});

describe('platform_admins as spa_platform', () => {
  it('creates, reads and updates an admin without a tenant context', async () => {
    const id = await newAdmin();
    await withPlatform((tx) =>
      tx
        .update(platformAdmins)
        .set({ failedCount: 3, lockoutLevel: 1, lockedUntil: new Date(Date.now() + 60_000) })
        .where(eq(platformAdmins.id, id)),
    );
    const [row] = await withPlatform((tx) =>
      tx
        .select({ status: platformAdmins.status, failedCount: platformAdmins.failedCount })
        .from(platformAdmins)
        .where(eq(platformAdmins.id, id)),
    );
    expect(row).toEqual({ status: 'active', failedCount: 3 });
  });

  it('cannot delete an admin or change its id, email or created_at (42501)', async () => {
    const id = await newAdmin();
    for (const statement of [
      sql`DELETE FROM platform_admins WHERE id = ${id}`,
      sql`UPDATE platform_admins SET email = 'other@example.vn' WHERE id = ${id}`,
      sql`UPDATE platform_admins SET id = ${uuidv7()} WHERE id = ${id}`,
      sql`UPDATE platform_admins SET created_at = now() WHERE id = ${id}`,
      sql`TRUNCATE platform_admins`,
    ]) {
      expect(await sqlState(withPlatform((tx) => tx.execute(statement)))).toBe(DENIED);
    }
  });

  it('accepts one TOTP step once, also under concurrent consumption', async () => {
    const id = await newAdmin();
    const step = Math.floor(Date.now() / 30_000);
    const results = await Promise.all(
      Array.from({ length: 5 }, () => withPlatform((tx) => consumeStep(tx, id, step))),
    );
    expect(results.filter(Boolean)).toHaveLength(1);
    expect(await withPlatform((tx) => consumeStep(tx, id, step - 1))).toBe(false);
    expect(await withPlatform((tx) => consumeStep(tx, id, step + 1))).toBe(true);
    // A direct write backwards is refused by the trigger (23514).
    expect(
      await sqlState(
        withPlatform((tx) =>
          tx.update(platformAdmins).set({ lastTotpStep: 0 }).where(eq(platformAdmins.id, id)),
        ),
      ),
    ).toBe('23514');
    // A TOTP reset replaces the secret and restarts the step in the same UPDATE.
    await withPlatform((tx) =>
      tx
        .update(platformAdmins)
        .set({ totpSecretEnc: randomBytes(52), lastTotpStep: null })
        .where(eq(platformAdmins.id, id)),
    );
    expect(await withPlatform((tx) => consumeStep(tx, id, step))).toBe(true);
  });
});

describe('platform_audit_logs as spa_platform', () => {
  it('appends with an explicit column list and reads; created_at is server-stamped', async () => {
    const id = await newAdmin();
    await withPlatform(async (tx) => {
      await audit(tx, id, 'platform.auth.login');
      await audit(tx, null, 'platform.auth.login_failed');
    });
    const rows = await withPlatform((tx) =>
      tx
        .select({ action: platformAuditLogs.action })
        .from(platformAuditLogs)
        .where(eq(platformAuditLogs.adminId, id)),
    );
    expect(rows).toEqual([{ action: 'platform.auth.login' }]);
    // Drizzle's insert names created_at (DEFAULT), which spa_platform may not write.
    const viaDrizzle = withPlatform((tx) =>
      tx.insert(platformAuditLogs).values({ action: 'platform.auth.login', adminId: id }),
    );
    expect(await sqlState(viaDrizzle)).toBe(DENIED);
    const stamped = withPlatform((tx) =>
      tx.execute(sql`INSERT INTO platform_audit_logs (id, action, created_at)
                     VALUES (${uuidv7()}, 'platform.auth.login', '2000-01-01')`),
    );
    expect(await sqlState(stamped)).toBe(DENIED);
  });

  it('cannot update, delete or truncate a row (42501); the row is unchanged', async () => {
    const id = await newAdmin();
    await withPlatform((tx) => audit(tx, id, 'platform.auth.logout'));
    for (const statement of [
      sql`UPDATE platform_audit_logs SET action = 'platform.tampered' WHERE admin_id = ${id}`,
      sql`UPDATE platform_audit_logs SET after = NULL WHERE admin_id = ${id}`,
      sql`DELETE FROM platform_audit_logs WHERE admin_id = ${id}`,
      sql`TRUNCATE platform_audit_logs`,
    ]) {
      expect(await sqlState(withPlatform((tx) => tx.execute(statement)))).toBe(DENIED);
    }
    const rows = await withPlatform((tx) =>
      tx
        .select({ action: platformAuditLogs.action, after: platformAuditLogs.after })
        .from(platformAuditLogs)
        .where(eq(platformAuditLogs.adminId, id)),
    );
    expect(rows).toEqual([{ action: 'platform.auth.logout', after: {} }]);
  });
});

describe('platform sessions and refresh tokens as spa_platform', () => {
  it('issues, rotates, revokes and deletes; key columns stay out of reach (42501)', async () => {
    const adminId = await newAdmin();
    const sessionId = uuidv7();
    const hash = digest();
    const hour = 3_600_000;
    await withPlatform(async (tx) => {
      await tx.insert(platformSessions).values({
        id: sessionId,
        adminId,
        idleExpiresAt: new Date(Date.now() + hour),
        expiresAt: new Date(Date.now() + 8 * hour),
      });
      await tx.insert(platformRefreshTokens).values({
        sessionId,
        tokenHash: hash,
        expiresAt: new Date(Date.now() + hour),
      });
    });
    // Rotation marks the token used exactly once.
    const markUsed = () =>
      withPlatform((tx) =>
        tx
          .update(platformRefreshTokens)
          .set({ usedAt: sql`now()` })
          .where(sql`${platformRefreshTokens.tokenHash} = ${hash} AND used_at IS NULL`)
          .returning({ id: platformRefreshTokens.id }),
      );
    expect(await markUsed()).toHaveLength(1);
    expect(await markUsed()).toHaveLength(0);
    for (const statement of [
      sql`UPDATE platform_sessions SET admin_id = ${adminId} WHERE id = ${sessionId}`,
      sql`UPDATE platform_sessions SET expires_at = now() WHERE id = ${sessionId}`,
      sql`UPDATE platform_sessions SET device_label = 'x' WHERE id = ${sessionId}`,
      sql`UPDATE platform_refresh_tokens SET token_hash = ${digest()} WHERE session_id = ${sessionId}`,
      sql`UPDATE platform_refresh_tokens SET expires_at = now() WHERE session_id = ${sessionId}`,
      sql`TRUNCATE platform_sessions CASCADE`,
      // The delete guard keeps a live session (42501 from the trigger).
      sql`DELETE FROM platform_sessions WHERE id = ${sessionId}`,
    ]) {
      expect(await sqlState(withPlatform((tx) => tx.execute(statement)))).toBe(DENIED);
    }
    await withPlatform((tx) =>
      tx
        .update(platformSessions)
        .set({ revokedAt: sql`now()`, revokeReason: 'self' })
        .where(eq(platformSessions.id, sessionId)),
    );
    await withPlatform((tx) =>
      tx.delete(platformSessions).where(eq(platformSessions.id, sessionId)),
    );
    const left = await withPlatform((tx) =>
      tx
        .select({ id: platformRefreshTokens.id })
        .from(platformRefreshTokens)
        .where(eq(platformRefreshTokens.sessionId, sessionId)),
    );
    expect(left).toEqual([]);
  });
});
