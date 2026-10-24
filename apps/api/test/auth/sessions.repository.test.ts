// Session persistence (S1-07d) against the real schema (migration 0017) as spa_app under RLS:
// atomic creation, clamped sliding expiry, rotation that keeps used tokens, reuse revocation (also
// under concurrency), expiry, final revocation and tenant isolation.
import { eq, sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, describe, expect, it } from 'vitest';
import { refreshTokens, tenants, users, userSessions } from '../../src/db/schema/index.js';
import {
  createSession,
  isSessionActive,
  revokeSession,
  revokeUserSessions,
  rotateRefreshToken,
} from '../../src/modules/auth/sessions.repository.js';
import { generateRefreshToken } from '../../src/modules/auth/token.service.js';
import { closeDatabase, withPlatformTenant, withTenant } from '../../src/platform/db/index.js';
import { createTestTenant } from '../support/tenant-fixture.js';

const DAY = 86_400;
const LIFETIMES = { idleSeconds: 30 * DAY, absoluteSeconds: 90 * DAY };
const digest = () => generateRefreshToken().digest;

async function tenantWithUser(name = 'Spa sessions') {
  const tenantId = await createTestTenant(name);
  const userId = uuidv7();
  await withTenant(tenantId, (tx) =>
    tx
      .insert(users)
      .values({ id: userId, tenantId, fullName: 'Lan', email: 'lan@spa.vn', status: 'active' }),
  );
  return { tenantId, userId };
}
const open = (tenantId: string, userId: string, first = digest(), lifetimes = LIFETIMES) =>
  withTenant(tenantId, (tx) =>
    createSession(
      tx,
      { userId, refreshTokenDigest: first, deviceLabel: 'iPhone · Safari' },
      lifetimes,
    ),
  );
const rotate = (tenantId: string, presented: Buffer, next = digest(), ip?: string) =>
  withTenant(tenantId, (tx) =>
    rotateRefreshToken(tx, presented, next, { idleSeconds: LIFETIMES.idleSeconds, ip }),
  );
const sessionRow = (tenantId: string, sessionId: string) =>
  withTenant(tenantId, async (tx) => {
    const [row] = await tx.select().from(userSessions).where(eq(userSessions.id, sessionId));
    const tokens = await tx
      .select()
      .from(refreshTokens)
      .where(eq(refreshTokens.sessionId, sessionId))
      .orderBy(refreshTokens.issuedAt, refreshTokens.id);
    return { session: row!, tokens };
  });
const seconds = (a: Date, b: Date) => Math.round((a.getTime() - b.getTime()) / 1000);

afterAll(async () => {
  await closeDatabase();
});

describe('createSession', () => {
  it('stores the session and its first token digest with database-clock expiries', async () => {
    const { tenantId, userId } = await tenantWithUser();
    const first = digest();
    const created = await open(tenantId, userId, first);
    const { session, tokens } = await sessionRow(tenantId, created.sessionId);
    expect(seconds(session.expiresAt, session.createdAt)).toBe(90 * DAY);
    expect(seconds(session.idleExpiresAt, session.createdAt)).toBe(30 * DAY);
    expect(created).toMatchObject({ userId, expiresAt: session.expiresAt });
    expect(tokens).toHaveLength(1);
    expect(tokens[0]).toMatchObject({
      tokenHash: first,
      usedAt: null,
      expiresAt: session.idleExpiresAt,
    });
    expect(session.revokedAt).toBeNull();
  });

  it('clamps the idle expiry to the absolute one', async () => {
    const { tenantId, userId } = await tenantWithUser();
    const created = await open(tenantId, userId, digest(), {
      idleSeconds: 3600,
      absoluteSeconds: 60,
    });
    expect(created.idleExpiresAt).toEqual(created.expiresAt);
  });

  it('creates both rows or neither (a duplicate digest rolls the session back)', async () => {
    const { tenantId, userId } = await tenantWithUser();
    const taken = digest();
    await open(tenantId, userId, taken);
    await expect(open(tenantId, userId, taken)).rejects.toThrow();
    const sessions = await withTenant(tenantId, (tx) =>
      tx.select().from(userSessions).where(eq(userSessions.userId, userId)),
    );
    expect(sessions).toHaveLength(1);
  });
});

describe('rotateRefreshToken', () => {
  it('marks the old token used, keeps it, issues the next with the slid (clamped) expiry', async () => {
    const { tenantId, userId } = await tenantWithUser();
    const first = digest();
    const created = await open(tenantId, userId, first);
    // Shrink the idle expiry to show the slide; near the absolute end the slide is clamped.
    await withTenant(tenantId, (tx) =>
      tx
        .update(userSessions)
        .set({ idleExpiresAt: sql`now() + interval '1 hour'` })
        .where(eq(userSessions.id, created.sessionId)),
    );
    const next = digest();
    const rotated = await rotate(tenantId, first, next);
    expect(rotated).toMatchObject({ kind: 'rotated', sessionId: created.sessionId, userId });
    const { session, tokens } = await sessionRow(tenantId, created.sessionId);
    expect(seconds(session.idleExpiresAt, session.lastSeenAt)).toBe(30 * DAY);
    expect(tokens.map((t) => [t.tokenHash, t.usedAt !== null])).toEqual([
      [first, true],
      [next, false],
    ]);
    expect(tokens[1]!.expiresAt).toEqual(session.idleExpiresAt);

    // A session one day from its absolute end: the next idle expiry is that end, not now + 30 days.
    const nearEnd = await tenantWithUser();
    const late = digest();
    const short = await open(nearEnd.tenantId, nearEnd.userId, late, {
      idleSeconds: 60,
      absoluteSeconds: DAY,
    });
    const clamped = await rotate(nearEnd.tenantId, late);
    expect(clamped).toMatchObject({
      kind: 'rotated',
      idleExpiresAt: short.expiresAt,
      expiresAt: short.expiresAt,
    });
  });

  it('revokes the whole session on reuse of a used token, and keeps the evidence', async () => {
    const { tenantId, userId } = await tenantWithUser();
    const first = digest();
    const next = digest();
    const created = await open(tenantId, userId, first);
    expect((await rotate(tenantId, first, next)).kind).toBe('rotated');
    expect(await rotate(tenantId, first)).toEqual({
      kind: 'reused',
      sessionId: created.sessionId,
      userId,
    });
    const { session, tokens } = await sessionRow(tenantId, created.sessionId);
    expect(session.revokeReason).toBe('refresh_reuse');
    expect(tokens).toHaveLength(2); // nothing deleted, no replacement issued
    // The thief's (or the user's) current token is dead too; a second replay changes nothing.
    expect(await rotate(tenantId, next)).toMatchObject({ kind: 'revoked' });
    expect(await rotate(tenantId, first)).toMatchObject({ kind: 'revoked' });
  });

  it('two concurrent refreshes with one token: one rotates, the other revokes the session', async () => {
    const { tenantId, userId } = await tenantWithUser();
    const first = digest();
    const created = await open(tenantId, userId, first);
    const outcomes = await Promise.all([rotate(tenantId, first), rotate(tenantId, first)]);
    expect(outcomes.map((o) => o.kind).sort()).toEqual(['reused', 'rotated']);
    expect((await sessionRow(tenantId, created.sessionId)).session.revokeReason).toBe(
      'refresh_reuse',
    );
  });

  it('refuses expired sessions without consuming the token, and unknown or foreign digests', async () => {
    const [a, b] = [await tenantWithUser('Spa A'), await tenantWithUser('Spa B')];
    const first = digest();
    const created = await open(a.tenantId, a.userId, first);
    await withTenant(a.tenantId, (tx) =>
      tx
        .update(userSessions)
        .set({ idleExpiresAt: sql`now() - interval '1 second'` })
        .where(eq(userSessions.id, created.sessionId)),
    );
    expect(await rotate(a.tenantId, first)).toMatchObject({
      kind: 'expired',
      sessionId: created.sessionId,
    });
    expect((await sessionRow(a.tenantId, created.sessionId)).tokens[0]!.usedAt).toBeNull();
    expect(await rotate(a.tenantId, digest())).toEqual({ kind: 'unknown' });
    const inB = digest();
    await open(b.tenantId, b.userId, inB);
    expect(await rotate(a.tenantId, inB)).toEqual({ kind: 'unknown' }); // RLS: B's token is invisible
    expect((await rotate(b.tenantId, inB)).kind).toBe('rotated');
  });
});

describe('rotation details (review round 1)', () => {
  it('a used token is reuse even after its own expiry; an unused expired one only expires', async () => {
    // Database time only: tokens issued with a 1-second idle lifetime expire 1 s later, while the
    // sessions are kept (or made) live.
    const { tenantId, userId } = await tenantWithUser();
    const short = { idleSeconds: 1, absoluteSeconds: 90 * DAY };
    const [used, unused] = [digest(), digest()];
    const a = await open(tenantId, userId, used, short);
    expect((await rotate(tenantId, used)).kind).toBe('rotated'); // session A slid to 30 days
    const b = await open(tenantId, userId, unused, short);
    await new Promise((resolve) => setTimeout(resolve, 1_200));
    await withTenant(tenantId, (tx) =>
      tx
        .update(userSessions)
        .set({ idleExpiresAt: sql`now() + interval '1 hour'` })
        .where(eq(userSessions.id, b.sessionId)),
    );
    expect(await rotate(tenantId, used)).toEqual({
      kind: 'reused',
      sessionId: a.sessionId,
      userId,
    });
    expect((await sessionRow(tenantId, a.sessionId)).session.revokeReason).toBe('refresh_reuse');
    expect(await rotate(tenantId, unused)).toMatchObject({
      kind: 'expired',
      sessionId: b.sessionId,
    });
    const { session, tokens } = await sessionRow(tenantId, b.sessionId);
    expect(session.revokedAt).toBeNull();
    expect(tokens.map((t) => t.usedAt)).toEqual([null]);
  });

  it('records the refresh IP and copies the idle expiry to the token to the microsecond', async () => {
    const { tenantId, userId } = await tenantWithUser();
    const first = digest();
    const created = await open(tenantId, userId, first);
    const next = digest();
    await rotate(tenantId, first, next, '203.0.113.7');
    const exact = await withTenant(tenantId, async (tx) => {
      const { rows } = await tx.execute<{ ip: string; same: boolean; issued: number }>(sql`
        SELECT host(s.last_ip) AS ip,
               bool_and(t.expires_at = s.idle_expires_at) FILTER (WHERE t.used_at IS NULL) AS same,
               count(*)::int AS issued
          FROM user_sessions s JOIN refresh_tokens t ON t.session_id = s.id
         WHERE s.id = ${created.sessionId}::uuid
         GROUP BY s.last_ip`);
      return rows[0];
    });
    expect(exact).toEqual({ ip: '203.0.113.7', same: true, issued: 2 });
  });
});

describe('revocation', () => {
  it('revokes once: the first reason stays, later calls report nothing to audit', async () => {
    const { tenantId, userId } = await tenantWithUser();
    const created = await open(tenantId, userId);
    expect(await withTenant(tenantId, (tx) => revokeSession(tx, created.sessionId, 'self'))).toBe(
      true,
    );
    expect(
      await withTenant(tenantId, (tx) => revokeSession(tx, created.sessionId, 'manager')),
    ).toBe(false);
    expect((await sessionRow(tenantId, created.sessionId)).session.revokeReason).toBe('self');
  });

  it("revokes a user's unrevoked sessions only, in its own tenant", async () => {
    const [a, b] = [await tenantWithUser('Spa A'), await tenantWithUser('Spa B')];
    const [s1, s2, s3] = [
      await open(a.tenantId, a.userId),
      await open(a.tenantId, a.userId),
      await open(a.tenantId, a.userId),
    ];
    await withTenant(a.tenantId, (tx) => revokeSession(tx, s1.sessionId, 'self'));
    const revoked = await withTenant(a.tenantId, (tx) =>
      revokeUserSessions(tx, a.userId, 'user_disabled'),
    );
    expect(revoked).toEqual([s2.sessionId, s3.sessionId].sort());
    expect(
      await withTenant(a.tenantId, (tx) => revokeUserSessions(tx, a.userId, 'user_disabled')),
    ).toEqual([]);
    const other = await open(b.tenantId, b.userId);
    expect(
      await withTenant(a.tenantId, (tx) => revokeUserSessions(tx, b.userId, 'manager')),
    ).toEqual([]);
    expect(
      await withTenant(a.tenantId, (tx) => revokeSession(tx, other.sessionId, 'manager')),
    ).toBe(false);
    expect((await sessionRow(b.tenantId, other.sessionId)).session.revokedAt).toBeNull();
  });
});

describe('isSessionActive (S1-07e: the per-request check, database only)', () => {
  const principalOf = async () => {
    const { tenantId, userId } = await tenantWithUser('Spa status');
    const { sessionId } = await open(tenantId, userId);
    return { tid: tenantId, sub: userId, sid: sessionId };
  };
  const active = (p: { tid: string; sub: string; sid: string }) =>
    withTenant(p.tid, (tx) => isSessionActive(tx, p));

  it('is true only for a live session of this user, an active user and an active tenant', async () => {
    const live = await principalOf();
    expect(await active(live)).toBe(true);

    const revoked = await principalOf();
    await withTenant(revoked.tid, (tx) => revokeSession(tx, revoked.sid, 'self'));
    const idle = await principalOf();
    await withTenant(idle.tid, (tx) =>
      tx
        .update(userSessions)
        .set({ idleExpiresAt: sql`now() - interval '1 second'` })
        .where(eq(userSessions.id, idle.sid)),
    );
    const disabled = await principalOf();
    await withTenant(disabled.tid, (tx) =>
      tx
        .update(users)
        .set({ status: 'disabled', disabledAt: new Date() })
        .where(eq(users.id, disabled.sub)),
    );
    const suspended = await principalOf();
    await withPlatformTenant(suspended.tid, (tx) =>
      tx.update(tenants).set({ status: 'suspended' }).where(eq(tenants.id, suspended.tid)),
    );
    for (const p of [
      revoked,
      idle,
      disabled,
      suspended,
      { ...live, sub: uuidv7() }, // another user's token for this session
      { ...live, sid: uuidv7() },
      { ...live, tid: idle.tid }, // another tenant: RLS hides the session
    ])
      expect(await active(p)).toBe(false);
    expect(await active(live)).toBe(true);
  });
});
