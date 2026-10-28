// Super Admin refresh and logout orchestration (S1-15k; US-ADM-01) on the Compose Postgres as
// spa_platform: rotation, reuse revocation committed with its audit before the refusal, disabled
// admins and revoked/expired sessions refused, logout audited, audit failure rolling state back.
// Sessions are opened with the repository (no login service); every admin is fresh, so rows left
// by earlier runs (platform_audit_logs is append-only) never match.
import { randomBytes } from 'node:crypto';
import { asc, eq, sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, describe, expect, it } from 'vitest';
import {
  platformAdmins,
  platformAuditLogs,
  platformRefreshTokens,
  platformSessions,
} from '../../src/db/schema/index.js';
import { AuditError } from '../../src/modules/audit/audit-entry.js';
import { generateRefreshToken } from '../../src/modules/auth/token.service.js';
import { PlatformAuditWriter } from '../../src/modules/platform/audit/platform-audit-writer.js';
import { verifyPlatformAccessToken } from '../../src/modules/platform/auth/platform-token.service.js';
import { PlatformSessionService } from '../../src/modules/platform/auth/session.service.js';
import {
  createPlatformSession,
  isPlatformSessionActive,
} from '../../src/modules/platform/auth/sessions.repository.js';
import { loadApiConfig } from '../../src/platform/config/config.module.js';
import { closeDatabase, withPlatform } from '../../src/platform/db/index.js';

const config = loadApiConfig({ ...process.env, NODE_ENV: 'test' }, { scrubSecrets: false });
const auth = config.platformAuth!;
const audit = new PlatformAuditWriter();
const service = new PlatformSessionService({ audit, auth });
const HASH = '$argon2id$v=19$m=19456,t=2,p=1$c2FsdA$aGFzaA';

/** An audit writer that fails after the state change it would audit. */
class FailingAuditWriter extends PlatformAuditWriter {
  override record(): never {
    throw new AuditError('AUDIT_DB_FAILED');
  }
}
const failing = new PlatformSessionService({ audit: new FailingAuditWriter(), auth });

const randomIp = () => `198.51.100.${1 + (randomBytes(1)[0]! % 250)}`;

/** A fresh active admin with one platform session; returns the raw first refresh token. */
async function loggedIn(absoluteSeconds = auth.refreshAbsoluteTtlSeconds) {
  const adminId = uuidv7();
  const first = generateRefreshToken();
  const ctx = { ip: randomIp(), requestId: uuidv7() };
  const times = await withPlatform(async (tx) => {
    await tx.insert(platformAdmins).values({
      id: adminId,
      email: `session-${adminId}@example.vn`,
      fullName: 'Quản trị',
      passwordHash: HASH,
      totpSecretEnc: randomBytes(52),
    });
    return createPlatformSession(
      tx,
      { adminId, refreshTokenDigest: first.digest, ip: ctx.ip },
      {
        idleSeconds: auth.refreshIdleTtlSeconds,
        absoluteSeconds,
      },
    );
  });
  const sessionId = times!.sessionId;
  return {
    adminId,
    sessionId,
    refreshToken: first.token,
    ctx,
    principal: { sub: adminId, sid: sessionId },
  };
}

const auditOf = (adminId: string) =>
  withPlatform(async (tx) =>
    (
      await tx
        .select({ action: platformAuditLogs.action, after: platformAuditLogs.after })
        .from(platformAuditLogs)
        .where(eq(platformAuditLogs.adminId, adminId))
        .orderBy(asc(platformAuditLogs.createdAt), asc(platformAuditLogs.id))
    ).map((r) => {
      const after = r.after as { reason?: string; by?: string } | null;
      return [r.action, after?.reason, after?.by].filter(Boolean).join('/');
    }),
  );
const sessionOf = async (sessionId: string) =>
  (
    await withPlatform((tx) =>
      tx.select().from(platformSessions).where(eq(platformSessions.id, sessionId)),
    )
  )[0]!;
const usedOf = (sessionId: string) =>
  withPlatform(async (tx) =>
    (
      await tx
        .select({ usedAt: platformRefreshTokens.usedAt })
        .from(platformRefreshTokens)
        .where(eq(platformRefreshTokens.sessionId, sessionId))
        .orderBy(asc(platformRefreshTokens.issuedAt), asc(platformRefreshTokens.id))
    ).map((t) => t.usedAt !== null),
  );
const active = (p: { sub: string; sid: string }) =>
  withPlatform((tx) => isPlatformSessionActive(tx, p));

afterAll(async () => {
  await closeDatabase();
});

describe('PlatformSessionService.refresh', () => {
  it('rotates: a new refresh and platform access token for the same session, the old token used', async () => {
    const s = await loggedIn();
    const out = await service.refresh(s.ctx, s.refreshToken);
    expect(out.kind).toBe('success');
    if (out.kind !== 'success') return;
    expect(out).toMatchObject({ sessionId: s.sessionId, adminId: s.adminId });
    expect(out.expiresIn).toBe(auth.accessTokenTtlSeconds);
    expect(out.refreshToken).not.toBe(s.refreshToken);
    expect(await verifyPlatformAccessToken(auth, out.accessToken)).toMatchObject(s.principal);
    expect(out.refreshExpiresAt.getTime()).toBeLessThanOrEqual(
      Date.now() + auth.refreshIdleTtlSeconds * 1000 + 5000,
    );
    expect(await usedOf(s.sessionId)).toEqual([true, false]);
    expect((await sessionOf(s.sessionId)).lastIp).toBe(s.ctx.ip);
    expect((await service.refresh(s.ctx, out.refreshToken)).kind).toBe('success');
    expect(await auditOf(s.adminId)).toEqual([]); // a rotation is not audited
  });

  it('reuse revokes the session and its audit commits although the answer is invalid', async () => {
    const s = await loggedIn();
    const next = await service.refresh(s.ctx, s.refreshToken);
    expect(next.kind).toBe('success');
    expect(await service.refresh(s.ctx, s.refreshToken)).toEqual({ kind: 'invalid' });
    expect((await sessionOf(s.sessionId)).revokeReason).toBe('refresh_reuse');
    expect(await auditOf(s.adminId)).toEqual([
      'platform.auth.session_revoked/refresh_reuse/system',
    ]);
    expect(await active(s.principal)).toBe(false); // the unexpired access token dies with it
    // The legitimate holder's newer token is dead too, and nothing more is audited.
    expect(next.kind === 'success' && (await service.refresh(s.ctx, next.refreshToken))).toEqual({
      kind: 'invalid',
    });
    expect(await auditOf(s.adminId)).toHaveLength(1);
  });

  it('concurrent refreshes with one token: one success, the other revokes the session', async () => {
    const s = await loggedIn();
    const outs = await Promise.all([
      service.refresh(s.ctx, s.refreshToken),
      service.refresh(s.ctx, s.refreshToken),
    ]);
    expect(outs.map((o) => o.kind).sort()).toEqual(['invalid', 'success']);
    expect((await sessionOf(s.sessionId)).revokeReason).toBe('refresh_reuse');
    expect(await auditOf(s.adminId)).toEqual([
      'platform.auth.session_revoked/refresh_reuse/system',
    ]);
  });

  it('refuses malformed and unknown tokens and a disabled admin, consuming nothing', async () => {
    const s = await loggedIn();
    for (const bad of [undefined, '', 'abc', 42, 'A'.repeat(43), generateRefreshToken().token])
      expect(await service.refresh(s.ctx, bad)).toEqual({ kind: 'invalid' });
    await withPlatform((tx) =>
      tx.update(platformAdmins).set({ status: 'disabled' }).where(eq(platformAdmins.id, s.adminId)),
    );
    expect(await service.refresh(s.ctx, s.refreshToken)).toEqual({ kind: 'invalid' });
    expect(await usedOf(s.sessionId)).toEqual([false]);
    expect(await active(s.principal)).toBe(false);
    expect(await auditOf(s.adminId)).toEqual([]);
  });

  it('refuses an idle-expired or absolutely expired session without revoking it', async () => {
    // Idle: spa_platform may move idle_expires_at (rotation slides it).
    const idle = await loggedIn();
    await withPlatform((tx) =>
      tx
        .update(platformSessions)
        .set({ idleExpiresAt: sql`now() - interval '1 second'` })
        .where(eq(platformSessions.id, idle.sessionId)),
    );
    // Absolute: expires_at is not writable by spa_platform, so a one-second session runs out.
    const absolute = await loggedIn(1);
    await new Promise((resolve) => setTimeout(resolve, 1100));
    for (const s of [idle, absolute]) {
      expect(await service.refresh(s.ctx, s.refreshToken)).toEqual({ kind: 'invalid' });
      expect((await sessionOf(s.sessionId)).revokedAt).toBeNull();
      expect(await usedOf(s.sessionId)).toEqual([false]);
      expect(await auditOf(s.adminId)).toEqual([]);
    }
  });

  it('a failing reuse audit rolls the revocation back and propagates', async () => {
    const s = await loggedIn();
    expect((await service.refresh(s.ctx, s.refreshToken)).kind).toBe('success');
    await expect(failing.refresh(s.ctx, s.refreshToken)).rejects.toBeInstanceOf(AuditError);
    expect((await sessionOf(s.sessionId)).revokedAt).toBeNull();
    expect(await auditOf(s.adminId)).toEqual([]);
  });
});

describe('PlatformSessionService.logout', () => {
  it('revokes the current session with platform.auth.logout and session_revoked, once', async () => {
    const s = await loggedIn();
    expect(await service.logout(s.ctx, s.principal)).toBe(true);
    expect(await service.logout(s.ctx, s.principal)).toBe(false);
    expect(await auditOf(s.adminId)).toEqual([
      'platform.auth.logout',
      'platform.auth.session_revoked/self/admin',
    ]);
    expect((await sessionOf(s.sessionId)).revokeReason).toBe('self');
    expect(await active(s.principal)).toBe(false);
    expect(await service.refresh(s.ctx, s.refreshToken)).toEqual({ kind: 'invalid' });
  });

  it("never revokes another admin's session or an unknown one", async () => {
    const [a, b] = [await loggedIn(), await loggedIn()];
    expect(await service.logout(a.ctx, { sub: uuidv7(), sid: a.sessionId })).toBe(false);
    expect(await service.logout(a.ctx, { sub: a.adminId, sid: b.sessionId })).toBe(false);
    expect(await service.logout(a.ctx, { sub: a.adminId, sid: uuidv7() })).toBe(false);
    expect((await service.refresh(a.ctx, a.refreshToken)).kind).toBe('success');
    expect((await service.refresh(b.ctx, b.refreshToken)).kind).toBe('success');
    expect([...(await auditOf(a.adminId)), ...(await auditOf(b.adminId))]).toEqual([]);
  });

  it('a failing audit leaves the session live', async () => {
    const s = await loggedIn();
    await expect(failing.logout(s.ctx, s.principal)).rejects.toBeInstanceOf(AuditError);
    expect((await sessionOf(s.sessionId)).revokedAt).toBeNull();
    expect(await active(s.principal)).toBe(true);
    expect(await auditOf(s.adminId)).toEqual([]);
  });
});
