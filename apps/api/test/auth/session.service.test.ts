// Refresh and logout orchestration (S1-07g) on the Compose Postgres and Redis.
import { eq, sql } from 'drizzle-orm';
import { Redis } from 'ioredis';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { refreshTokens, userCredentials, users, userSessions } from '../../src/db/schema/index.js';
import { AuditWriter } from '../../src/modules/audit/audit-writer.js';
import { AUTH_REDIS_OPTIONS, LoginLimiter } from '../../src/modules/auth/login-limiter.js';
import { LoginService } from '../../src/modules/auth/login.service.js';
import { PasswordService } from '../../src/modules/auth/password.service.js';
import { SessionService } from '../../src/modules/auth/session.service.js';
import { verifyAccessToken } from '../../src/modules/auth/token.service.js';
import { loadApiConfig, redisOptions } from '../../src/platform/config/config.module.js';
import { closeDatabase, withTenant } from '../../src/platform/db/index.js';
import { createProvisionedTenantId } from '../support/provisioned-tenant-fixture.js';

const config = loadApiConfig({ ...process.env, NODE_ENV: 'test' });
const auth = config.auth!;
const redis = new Redis({
  ...redisOptions(config.redis),
  ...AUTH_REDIS_OPTIONS,
  lazyConnect: true,
});
const passwords = new PasswordService();
const audit = new AuditWriter();
const sessions = new SessionService({ audit, auth });
const PASSWORD = 'refresh-me-please';
let hash = '';
let ipSeq = 1;

beforeAll(async () => {
  await redis.connect();
  hash = await passwords.hash(PASSWORD);
});
afterAll(async () => {
  await redis.quit();
  await closeDatabase();
});

/** A tenant with one active user, logged in once. */
async function loggedIn() {
  const tenantId = await createProvisionedTenantId('Spa refresh');
  const userId = uuidv7();
  await withTenant(tenantId, async (tx) => {
    await tx
      .insert(users)
      .values({ id: userId, tenantId, fullName: 'Lan', email: 'lan@spa.vn', status: 'active' });
    await tx.insert(userCredentials).values({ tenantId, userId, passwordHash: hash });
  });
  const ctx = { tenantId, ip: `192.0.2.${ipSeq++ % 250}` };
  const login = new LoginService({
    passwords,
    limiter: new LoginLimiter(redis, auth),
    audit,
    auth,
  });
  const out = await login.login(ctx, { identifier: 'lan@spa.vn', password: PASSWORD });
  if (out.kind !== 'success') throw new Error('login failed');
  expect(out.userId).toBe(userId);
  return { ctx, ...out };
}
const actions = (tenantId: string) =>
  withTenant(tenantId, async (tx) => {
    const { rows } = await tx.execute<{
      action: string;
      actor_kind: string;
      reason: string | null;
    }>(
      sql`SELECT action, actor_kind, after ->> 'reason' AS reason FROM audit_logs
           WHERE action <> 'auth.login_succeeded'
             AND action <> 'platform.tenant.created' ORDER BY created_at, id`,
    );
    return rows.map((r) => `${r.action}/${r.actor_kind}/${r.reason ?? ''}`);
  });

describe('SessionService.refresh', () => {
  it('rotates: a new refresh and access token for the same session, the old token used', async () => {
    const first = await loggedIn();
    const out = await sessions.refresh(first.ctx, first.refreshToken);
    expect(out.kind).toBe('success');
    if (out.kind !== 'success') return;
    expect(out.sessionId).toBe(first.sessionId);
    expect(out.refreshToken).not.toBe(first.refreshToken);
    expect(await verifyAccessToken(auth, out.accessToken)).toMatchObject({
      tid: first.ctx.tenantId,
      sub: first.userId,
      sid: first.sessionId,
    });
    const again = await sessions.refresh(first.ctx, out.refreshToken);
    expect(again.kind).toBe('success');
  });

  it('reuse revokes the session and its audit commits although the answer is invalid', async () => {
    const first = await loggedIn();
    const next = await sessions.refresh(first.ctx, first.refreshToken);
    expect(await sessions.refresh(first.ctx, first.refreshToken)).toEqual({ kind: 'invalid' });
    expect(await actions(first.ctx.tenantId)).toEqual([
      'auth.session_revoked/system/refresh_reuse',
    ]);
    // The legitimate holder's newer token is dead too.
    expect(
      next.kind === 'success' && (await sessions.refresh(first.ctx, next.refreshToken)),
    ).toEqual({ kind: 'invalid' });
    expect(await actions(first.ctx.tenantId)).toHaveLength(1);
  });

  it('refuses malformed and unknown tokens, and a disabled user without consuming the token', async () => {
    const first = await loggedIn();
    for (const bad of [undefined, '', 'abc', 42, 'A'.repeat(43)])
      expect(await sessions.refresh(first.ctx, bad)).toEqual({ kind: 'invalid' });
    await withTenant(first.ctx.tenantId, (tx) =>
      tx
        .update(users)
        .set({ status: 'disabled', disabledAt: new Date() })
        .where(eq(users.id, first.userId)),
    );
    expect(await sessions.refresh(first.ctx, first.refreshToken)).toEqual({ kind: 'invalid' });
    const tokens = await withTenant(first.ctx.tenantId, (tx) =>
      tx.select().from(refreshTokens).where(eq(refreshTokens.sessionId, first.sessionId)),
    );
    expect(tokens.map((t) => t.usedAt)).toEqual([null]); // rolled back: no rotation happened
  });
});

describe('SessionService.logout', () => {
  it('revokes the current session with auth.logout and auth.session_revoked, once', async () => {
    const first = await loggedIn();
    const principal = { sub: first.userId, sid: first.sessionId };
    expect(await sessions.logout(first.ctx, principal)).toBe(true);
    expect(await sessions.logout(first.ctx, principal)).toBe(false);
    expect(await actions(first.ctx.tenantId)).toEqual([
      'auth.logout/user/',
      'auth.session_revoked/user/self',
    ]);
    const [session] = await withTenant(first.ctx.tenantId, (tx) =>
      tx.select().from(userSessions).where(eq(userSessions.id, first.sessionId)),
    );
    expect(session!.revokeReason).toBe('self');
    expect(await sessions.refresh(first.ctx, first.refreshToken)).toEqual({ kind: 'invalid' });
  });

  it("never revokes another user's or another tenant's session", async () => {
    const [a, b] = [await loggedIn(), await loggedIn()];
    expect(await sessions.logout(a.ctx, { sub: uuidv7(), sid: a.sessionId })).toBe(false);
    expect(await sessions.logout(a.ctx, { sub: b.userId, sid: b.sessionId })).toBe(false);
    expect((await sessions.refresh(a.ctx, a.refreshToken)).kind).toBe('success');
    expect((await sessions.refresh(b.ctx, b.refreshToken)).kind).toBe('success');
    expect(await actions(a.ctx.tenantId)).toEqual([]);
  });
});
