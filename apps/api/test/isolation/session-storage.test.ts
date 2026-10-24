// user_sessions and refresh_tokens as the runtime roles see them (S1-06a, migration 0017; CLAUDE.md
// invariants 1, 3 and 7). Tenant-isolated under FORCE RLS: tenant A never reads, changes or deletes
// tenant B's sessions or tokens, and cannot write rows for B or point at B's user or session.
// spa_app issues, lists, slides, revokes and deletes sessions, marks tokens used and deletes them;
// deleting a session cascades to its own tokens only. spa_platform and spa_relay have nothing.
// Owner-side catalog and constraint checks: test/db/session-storage.test.sql. Fresh tenants per
// test (tenants are never deleted).
import { createHash } from 'node:crypto';
import { and, asc, eq, gt, isNull, sql, type SQL } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, describe, expect, it } from 'vitest';
import { refreshTokens, users, userSessions } from '../../src/db/schema/index.js';
import { closeDatabase, withPlatformTenant, withTenant } from '../../src/platform/db/index.js';
import { errorSqlState, failureOf, onFreshConnection, sqlState } from '../support/db.js';
import { createTestTenant } from '../support/tenant-fixture.js';

const DENIED = '42501';
const DAY = 86_400_000;
const digest = (token: string) => createHash('sha256').update(token).digest();
const inDays = (days: number) => new Date(Date.now() + days * DAY);

/** A tenant with one user, one session and two refresh tokens (the same digests in every tenant). */
async function sessionTenant(name = 'Spa sessions') {
  const tenantId = await createTestTenant(name);
  const [userId, sessionId] = [uuidv7(), uuidv7()];
  await withTenant(tenantId, async (tx) => {
    await tx.insert(users).values({ id: userId, tenantId, fullName: 'Chủ', email: 'owner@spa.vn' });
    await tx.insert(userSessions).values({
      id: sessionId,
      tenantId,
      userId,
      idleExpiresAt: inDays(30),
      expiresAt: inDays(90),
      deviceLabel: 'iPhone · Safari',
      lastIp: '203.0.113.7',
    });
    await tx.insert(refreshTokens).values(
      ['first', 'second'].map((t) => ({
        tenantId,
        sessionId,
        tokenHash: digest(t),
        expiresAt: inDays(30),
      })),
    );
  });
  return { tenantId, userId, sessionId };
}
/** What tenant `id` sees through spa_app. */
const snapshot = (id: string) =>
  withTenant(id, async (tx) => ({
    sessions: await tx.select().from(userSessions).orderBy(asc(userSessions.id)),
    tokens: await tx.select().from(refreshTokens).orderBy(asc(refreshTokens.id)),
  }));
const asApp = (id: string, statement: SQL) => withTenant(id, (tx) => tx.execute(statement));

afterAll(async () => {
  await closeDatabase();
});

describe('user_sessions / refresh_tokens: tenant isolation', () => {
  it("A sees only its own rows; updates and deletes aimed at B's rows reach nothing", async () => {
    const [a, b] = [await sessionTenant('Spa A'), await sessionTenant('Spa B')];
    const beforeB = await snapshot(b.tenantId);
    const seen = await snapshot(a.tenantId);
    expect(seen.sessions.map((s) => s.id)).toEqual([a.sessionId]);
    expect(seen.tokens.map((t) => t.sessionId)).toEqual([a.sessionId, a.sessionId]);
    for (const statement of [
      sql`UPDATE user_sessions SET revoked_at = now(), revoke_reason = 'manager' WHERE id = ${b.sessionId}`,
      sql`UPDATE refresh_tokens SET used_at = now() WHERE session_id = ${b.sessionId}`,
      sql`DELETE FROM refresh_tokens WHERE tenant_id = ${b.tenantId}`,
      sql`DELETE FROM user_sessions WHERE id = ${b.sessionId}`,
    ]) {
      expect((await asApp(a.tenantId, statement)).rowCount).toBe(0);
    }
    expect(await snapshot(b.tenantId)).toEqual(beforeB);
  });

  it("A cannot write rows for B (42501) nor reference B's user or session (23503)", async () => {
    const [a, b] = [await sessionTenant('Spa A'), await sessionTenant('Spa B')];
    const beforeB = await snapshot(b.tenantId);
    const session = (tenantId: string, userId: string) =>
      withTenant(a.tenantId, (tx) =>
        tx
          .insert(userSessions)
          .values({ tenantId, userId, idleExpiresAt: inDays(1), expiresAt: inDays(1) }),
      );
    const token = (tenantId: string, sessionId: string) =>
      withTenant(a.tenantId, (tx) =>
        tx
          .insert(refreshTokens)
          .values({ tenantId, sessionId, tokenHash: digest('third'), expiresAt: inDays(1) }),
      );
    expect(await sqlState(session(b.tenantId, b.userId))).toBe(DENIED);
    expect(await sqlState(token(b.tenantId, b.sessionId))).toBe(DENIED);
    // The composite keys: no (tenant A, B's id) row exists; FK checks bypass RLS, the key alone
    // keeps a session inside its user's tenant and a token inside its session's tenant.
    expect(await sqlState(session(a.tenantId, b.userId))).toBe('23503');
    expect(await sqlState(token(a.tenantId, b.sessionId))).toBe('23503');
    expect(await snapshot(b.tenantId)).toEqual(beforeB);
  });

  it('a digest is unique within a tenant (23505) and reusable in another', async () => {
    const [a, b] = [await sessionTenant('Spa A'), await sessionTenant('Spa B')];
    const hashes = async (id: string) =>
      (await snapshot(id)).tokens.map((t) => t.tokenHash.toString('hex')).sort();
    expect(await hashes(a.tenantId)).toEqual(await hashes(b.tenantId));
    const duplicate = withTenant(a.tenantId, (tx) =>
      tx.insert(refreshTokens).values({
        tenantId: a.tenantId,
        sessionId: a.sessionId,
        tokenHash: digest('first'),
        expiresAt: inDays(1),
      }),
    );
    expect(await sqlState(duplicate)).toBe('23505');
  });

  it.each(['user_sessions', 'refresh_tokens'])(
    '%s: fails closed on a fresh connection without app.tenant_id',
    async (table) => {
      await sessionTenant();
      const error = await failureOf(() => onFreshConnection((q) => q(`SELECT * FROM ${table}`)));
      expect(errorSqlState(error)).toBe('42704');
    },
  );
});

describe('user_sessions / refresh_tokens as spa_app: exact privileges', () => {
  it('slides, rotates and revokes through Drizzle; a revocation is final', async () => {
    const a = await sessionTenant();
    await withTenant(a.tenantId, async (tx) => {
      await tx
        .update(userSessions)
        .set({ lastSeenAt: new Date(), idleExpiresAt: inDays(31), lastIp: '198.51.100.1' });
      await tx
        .update(refreshTokens)
        .set({ usedAt: new Date() })
        .where(eq(refreshTokens.tokenHash, digest('first')));
      await tx.update(userSessions).set({ revokedAt: new Date(), revokeReason: 'refresh_reuse' });
    });
    const after = await snapshot(a.tenantId);
    expect(after.sessions[0]).toMatchObject({
      lastIp: '198.51.100.1',
      revokeReason: 'refresh_reuse',
    });
    expect(after.tokens.filter((t) => t.usedAt !== null)).toHaveLength(1);
    // Undoing, rewording or re-marking is accepted and ignored: the first values stay.
    await withTenant(a.tenantId, async (tx) => {
      await tx.update(userSessions).set({ revokedAt: null, revokeReason: null });
      await tx.update(userSessions).set({ revokedAt: new Date(), revokeReason: 'manager' });
      await tx.update(refreshTokens).set({ usedAt: null });
    });
    const final = (await snapshot(a.tenantId)).sessions[0];
    expect(final?.revokedAt).toEqual(after.sessions[0]?.revokedAt);
    expect(final?.revokeReason).toBe('refresh_reuse');
    const used = (await snapshot(a.tenantId)).tokens.map((t) => t.usedAt);
    expect(used).toEqual(after.tokens.map((t) => t.usedAt));
  });

  it('reuse detection: marking used WHERE used_at IS NULL returns the row once', async () => {
    const a = await sessionTenant();
    const mark = () =>
      withTenant(a.tenantId, (tx) =>
        tx
          .update(refreshTokens)
          .set({ usedAt: new Date() })
          .where(and(eq(refreshTokens.tokenHash, digest('first')), isNull(refreshTokens.usedAt)))
          .returning({ id: refreshTokens.id }),
      );
    expect(await mark()).toHaveLength(1);
    expect(await mark()).toEqual([]);
  });

  it('a bulk revoke over revoked and live sessions succeeds and keeps the first reason', async () => {
    const a = await sessionTenant();
    const other = uuidv7();
    await withTenant(a.tenantId, async (tx) => {
      await tx.insert(userSessions).values({
        id: other,
        tenantId: a.tenantId,
        userId: a.userId,
        idleExpiresAt: inDays(1),
        expiresAt: inDays(1),
        revokedAt: new Date(),
        revokeReason: 'self',
      });
      await tx
        .update(userSessions)
        .set({ revokedAt: new Date(), revokeReason: 'user_disabled' })
        .where(eq(userSessions.userId, a.userId));
    });
    const reasons = (await snapshot(a.tenantId)).sessions.map((s) => [s.id, s.revokeReason]);
    expect(Object.fromEntries(reasons)).toEqual({
      [a.sessionId]: 'user_disabled',
      [other]: 'self',
    });
  });

  it('deleting a revoked session removes its own tokens only; B is untouched', async () => {
    const [a, b] = [await sessionTenant('Spa A'), await sessionTenant('Spa B')];
    const other = uuidv7();
    await withTenant(a.tenantId, async (tx) => {
      await tx.insert(userSessions).values({
        id: other,
        tenantId: a.tenantId,
        userId: a.userId,
        idleExpiresAt: inDays(1),
        expiresAt: inDays(1),
      });
      await tx.insert(refreshTokens).values({
        tenantId: a.tenantId,
        sessionId: other,
        tokenHash: digest('other'),
        expiresAt: inDays(1),
      });
    });
    const beforeB = await snapshot(b.tenantId);
    const remove = () =>
      withTenant(a.tenantId, (tx) =>
        tx.delete(userSessions).where(eq(userSessions.id, a.sessionId)),
      );
    // Delete guards: a live session, and an unexpired token of a live session, stay (42501).
    expect(await sqlState(remove())).toBe(DENIED);
    const dropToken = withTenant(a.tenantId, (tx) =>
      tx.delete(refreshTokens).where(eq(refreshTokens.sessionId, a.sessionId)),
    );
    expect(await sqlState(dropToken)).toBe(DENIED);
    await withTenant(a.tenantId, (tx) =>
      tx
        .update(userSessions)
        .set({ revokedAt: new Date(), revokeReason: 'self' })
        .where(eq(userSessions.id, a.sessionId)),
    );
    await remove();
    const after = await snapshot(a.tenantId);
    expect(after.sessions.map((s) => s.id)).toEqual([other]);
    expect(after.tokens.map((t) => t.sessionId)).toEqual([other]);
    expect(await snapshot(b.tenantId)).toEqual(beforeB);
  });

  it('effective sessions of a user: unrevoked with both expiries in the future', async () => {
    const a = await sessionTenant();
    const past = new Date(Date.now() - 1000);
    const extra = [
      { idleExpiresAt: past, expiresAt: inDays(1) },
      // Absolute expiry passed (idle may not exceed it, so both are in the past).
      { idleExpiresAt: past, expiresAt: past },
      { idleExpiresAt: inDays(1), expiresAt: inDays(1), revokedAt: past, revokeReason: 'self' },
    ] as const;
    const effective = await withTenant(a.tenantId, async (tx) => {
      await tx
        .insert(userSessions)
        .values(extra.map((s) => ({ ...s, tenantId: a.tenantId, userId: a.userId })));
      return tx
        .select({ id: userSessions.id })
        .from(userSessions)
        .where(
          and(
            eq(userSessions.tenantId, a.tenantId),
            eq(userSessions.userId, a.userId),
            isNull(userSessions.revokedAt),
            gt(userSessions.idleExpiresAt, sql`now()`),
            gt(userSessions.expiresAt, sql`now()`),
          ),
        );
    });
    expect(effective).toEqual([{ id: a.sessionId }]);
  });

  it.each([
    ['user_sessions.id', sql`UPDATE user_sessions SET id = id`],
    ['user_sessions.tenant_id', sql`UPDATE user_sessions SET tenant_id = tenant_id`],
    ['user_sessions.user_id', sql`UPDATE user_sessions SET user_id = user_id`],
    ['user_sessions.expires_at', sql`UPDATE user_sessions SET expires_at = expires_at`],
    ['user_sessions.device_label', sql`UPDATE user_sessions SET device_label = 'X'`],
    ['user_sessions.otp_verified_at', sql`UPDATE user_sessions SET otp_verified_at = now()`],
    ['user_sessions.created_at', sql`UPDATE user_sessions SET created_at = now()`],
    ['refresh_tokens.tenant_id', sql`UPDATE refresh_tokens SET tenant_id = tenant_id`],
    ['refresh_tokens.session_id', sql`UPDATE refresh_tokens SET session_id = session_id`],
    ['refresh_tokens.token_hash', sql`UPDATE refresh_tokens SET token_hash = token_hash`],
    ['refresh_tokens.issued_at', sql`UPDATE refresh_tokens SET issued_at = issued_at`],
    ['refresh_tokens.expires_at', sql`UPDATE refresh_tokens SET expires_at = expires_at`],
    ['TRUNCATE', sql`TRUNCATE refresh_tokens, user_sessions`],
  ])('cannot change %s (42501); rows unchanged', async (_what, statement) => {
    const a = await sessionTenant();
    const before = await snapshot(a.tenantId);
    expect(await sqlState(asApp(a.tenantId, statement))).toBe(DENIED);
    expect(await snapshot(a.tenantId)).toEqual(before);
  });
});

describe('user_sessions / refresh_tokens as spa_platform: no privilege, even inside a tenant', () => {
  it.each([
    sql`SELECT 1 FROM user_sessions`,
    sql`SELECT 1 FROM refresh_tokens`,
    sql`UPDATE user_sessions SET last_seen_at = now()`,
    sql`UPDATE refresh_tokens SET used_at = now()`,
    sql`DELETE FROM refresh_tokens`,
    sql`DELETE FROM user_sessions`,
  ])('is denied %# (42501)', async (statement) => {
    const a = await sessionTenant();
    const before = await snapshot(a.tenantId);
    expect(await sqlState(withPlatformTenant(a.tenantId, (tx) => tx.execute(statement)))).toBe(
      DENIED,
    );
    expect(await snapshot(a.tenantId)).toEqual(before);
  });
});
