// Super Admin sessions (S1-15e; US-ADM-01) against the Compose Postgres as spa_platform: creation
// on the database clock, liveness (session and admin), rotation, strict reuse detection with the
// revocation kept, concurrent refreshes, bulk revocation under the admin lock.
import { createHash, randomBytes } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, describe, expect, it } from 'vitest';
import {
  platformAdmins,
  platformRefreshTokens,
  platformSessions,
} from '../../src/db/schema/index.js';
import {
  createPlatformSession,
  isPlatformSessionActive,
  revokeAdminSessions,
  revokePlatformSession,
  rotatePlatformRefreshToken,
} from '../../src/modules/platform/auth/sessions.repository.js';
import { closeDatabase, withPlatform } from '../../src/platform/db/index.js';

const HASH = '$argon2id$v=19$m=19456,t=2,p=1$c2FsdA$aGFzaA';
const LIFETIMES = { idleSeconds: 3600, absoluteSeconds: 8 * 3600 };
const digest = () => createHash('sha256').update(randomBytes(32)).digest();

const newAdmin = async () => {
  const id = uuidv7();
  const email = `sessions-${id}@example.vn`;
  await withPlatform((tx) =>
    tx.insert(platformAdmins).values({
      id,
      email,
      fullName: 'Quản trị',
      passwordHash: HASH,
      totpSecretEnc: randomBytes(52),
    }),
  );
  return { id, email };
};
const login = async (adminId: string, lifetimes = LIFETIMES) => {
  const token = digest();
  const times = await withPlatform((tx) =>
    createPlatformSession(tx, { adminId, refreshTokenDigest: token, ip: '192.0.2.9' }, lifetimes),
  );
  return { token, ...times! };
};
const rotate = (presented: Buffer, next = digest()) =>
  withPlatform((tx) =>
    rotatePlatformRefreshToken(tx, presented, next, { idleSeconds: LIFETIMES.idleSeconds }),
  );
const active = (sub: string, sid: string) =>
  withPlatform((tx) => isPlatformSessionActive(tx, { sub, sid }));
const reasonOf = async (sessionId: string) =>
  (
    await withPlatform((tx) =>
      tx
        .select({ reason: platformSessions.revokeReason })
        .from(platformSessions)
        .where(eq(platformSessions.id, sessionId)),
    )
  )[0]?.reason;

afterAll(async () => {
  await closeDatabase();
});

describe('createPlatformSession / isPlatformSessionActive', () => {
  it('opens a live session on the database clock, idle clamped to the absolute expiry', async () => {
    const { id } = await newAdmin();
    const s = await login(id);
    expect(s.expiresAt.getTime() - s.idleExpiresAt.getTime()).toBe(7 * 3600 * 1000);
    expect(await active(id, s.sessionId)).toBe(true);
    expect(await active(uuidv7(), s.sessionId)).toBe(false);
    const short = await login(id, { idleSeconds: 3600, absoluteSeconds: 60 });
    expect(short.idleExpiresAt).toEqual(short.expiresAt);
    const [token] = await withPlatform((tx) =>
      tx
        .select({ expiresAt: platformRefreshTokens.expiresAt })
        .from(platformRefreshTokens)
        .where(eq(platformRefreshTokens.sessionId, s.sessionId)),
    );
    expect(token!.expiresAt).toEqual(s.idleExpiresAt);
  });

  it('is inactive once revoked, expired, or the admin disabled', async () => {
    const { id } = await newAdmin();
    const a = await login(id);
    const b = await login(id);
    expect(await withPlatform((tx) => revokePlatformSession(tx, a.sessionId, 'self'))).toBe(true);
    expect(await withPlatform((tx) => revokePlatformSession(tx, a.sessionId, 'self'))).toBe(false);
    expect(await active(id, a.sessionId)).toBe(false);
    await withPlatform((tx) =>
      tx
        .update(platformSessions)
        .set({ idleExpiresAt: sql`now() - interval '1 second'` })
        .where(eq(platformSessions.id, b.sessionId)),
    );
    expect(await active(id, b.sessionId)).toBe(false);
    const c = await login(id);
    await withPlatform((tx) =>
      tx.update(platformAdmins).set({ status: 'disabled' }).where(eq(platformAdmins.id, id)),
    );
    expect(await active(id, c.sessionId)).toBe(false);
    // A disabled admin gets no new session and no rotation (no token issued).
    const refused = await withPlatform((tx) =>
      createPlatformSession(tx, { adminId: id, refreshTokenDigest: digest() }, LIFETIMES),
    );
    expect(refused).toBeUndefined();
    expect(await rotate(c.token)).toEqual({
      kind: 'admin_inactive',
      sessionId: c.sessionId,
      adminId: id,
    });
    const issued = await withPlatform((tx) =>
      tx
        .select({ id: platformRefreshTokens.id })
        .from(platformRefreshTokens)
        .where(eq(platformRefreshTokens.sessionId, c.sessionId)),
    );
    expect(issued).toHaveLength(1);
  });

  it('waits for a concurrent disable on the admin row lock, then refuses the session', async () => {
    const { id } = await newAdmin();
    let release!: () => void;
    let disabled!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const updated = new Promise<void>((resolve) => (disabled = resolve));
    const disabling = withPlatform(async (tx) => {
      await tx.update(platformAdmins).set({ status: 'disabled' }).where(eq(platformAdmins.id, id));
      disabled();
      await gate;
    });
    await updated;
    let settled = false;
    const creating = withPlatform((tx) =>
      createPlatformSession(tx, { adminId: id, refreshTokenDigest: digest() }, LIFETIMES),
    ).finally(() => (settled = true));
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(settled).toBe(false); // blocked on the admin row lock
    release();
    await disabling;
    expect(await creating).toBeUndefined();
  });
});

describe('rotatePlatformRefreshToken', () => {
  it('rotates, then treats the old token as reuse: the session is revoked and stays revoked', async () => {
    const { id } = await newAdmin();
    const s = await login(id);
    const next = digest();
    expect(await rotate(s.token, next)).toMatchObject({ kind: 'rotated', sessionId: s.sessionId });
    expect(await rotate(s.token)).toEqual({ kind: 'reused', sessionId: s.sessionId, adminId: id });
    expect(await reasonOf(s.sessionId)).toBe('refresh_reuse');
    expect(await active(id, s.sessionId)).toBe(false);
    expect(await rotate(next)).toMatchObject({ kind: 'revoked' });
    expect(await rotate(s.token)).toMatchObject({ kind: 'revoked' });
    expect(await rotate(digest())).toEqual({ kind: 'unknown' });
  });

  it('serialises concurrent refreshes with one token: one rotation, one reuse', async () => {
    const { id } = await newAdmin();
    const s = await login(id);
    const kinds = (await Promise.all([rotate(s.token), rotate(s.token)])).map((r) => r.kind);
    expect(kinds.sort()).toEqual(['reused', 'rotated']);
    expect(await reasonOf(s.sessionId)).toBe('refresh_reuse');
  });

  it('reports an expired session without changing it', async () => {
    const { id } = await newAdmin();
    const s = await login(id);
    await withPlatform((tx) =>
      tx
        .update(platformSessions)
        .set({ idleExpiresAt: sql`now() - interval '1 second'` })
        .where(eq(platformSessions.id, s.sessionId)),
    );
    expect(await rotate(s.token)).toMatchObject({ kind: 'expired', sessionId: s.sessionId });
    expect(await reasonOf(s.sessionId)).toBeNull();
  });
});

describe('revokeAdminSessions', () => {
  it('revokes every live session of the admin once (taking its lock), no expired or other one', async () => {
    const { id } = await newAdmin();
    const other = await newAdmin();
    const sessions = [await login(id), await login(id)];
    const revokedBefore = await login(id);
    await withPlatform((tx) => revokePlatformSession(tx, revokedBefore.sessionId, 'self'));
    const expired = await login(id);
    await withPlatform((tx) =>
      tx
        .update(platformSessions)
        .set({ idleExpiresAt: sql`now() - interval '1 second'` })
        .where(eq(platformSessions.id, expired.sessionId)),
    );
    const theirs = await login(other.id);
    const revoked = await withPlatform((tx) => revokeAdminSessions(tx, id, 'password_changed'));
    expect(revoked).toEqual(sessions.map((s) => s.sessionId).sort());
    expect(await reasonOf(revokedBefore.sessionId)).toBe('self');
    expect(await reasonOf(expired.sessionId)).toBeNull();
    expect(await active(other.id, theirs.sessionId)).toBe(true);
    expect(await withPlatform((tx) => revokeAdminSessions(tx, id, 'totp_reset'))).toEqual([]);
  });
});
