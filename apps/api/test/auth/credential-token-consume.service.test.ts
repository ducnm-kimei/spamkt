// Credential-link consumption (S1-10d) as spa_app under RLS: one-time use, expiry, supersession,
// activation and reset effects, sessions revoked, limiter admission/forgiveness, a real two-connection
// race (consume vs consume, consume vs reissue), cross-tenant, and no secret in audit or outbox.
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { userCredentials, users } from '../../src/db/schema/index.js';
import { AuditWriter } from '../../src/modules/audit/audit-writer.js';
import {
  CredentialTokenConsumeService,
  CredentialTokenRateLimitedError,
} from '../../src/modules/auth/credential-token-consume.service.js';
import { issueCredentialLink } from '../../src/modules/auth/credential-link.service.js';
import { credentialTokenDigest } from '../../src/modules/auth/credential-token.repository.js';
import { LoginLimiterError } from '../../src/modules/auth/login-limiter.js';
import { createOtpChallenge, readOtpChallenge } from '../../src/modules/auth/otp.repository.js';
import { PasswordService } from '../../src/modules/auth/password.service.js';
import { createSession } from '../../src/modules/auth/sessions.repository.js';
import { generateRefreshToken } from '../../src/modules/auth/token.service.js';
import { PermissionChanges } from '../../src/modules/rbac/permission-change.js';
import type { PermissionCache } from '../../src/modules/rbac/permission-cache.js';
import { closeDatabase, withTenant } from '../../src/platform/db/index.js';
import { createTestTenant } from '../support/tenant-fixture.js';

const passwords = new PasswordService();
const writer = new AuditWriter();
const invalidate = vi.fn(async () => true);
const admit = vi.fn();
const forgive = vi.fn(async () => true);
const service = new CredentialTokenConsumeService(
  { admit, forgive } as never,
  passwords,
  writer,
  new PermissionChanges({ invalidate } as unknown as PermissionCache, writer, {
    warn: () => undefined,
  }),
);
const OLD = 'Mật khẩu cũ 12345';
const NEW = 'Mật khẩu mới 67890';
let OLD_HASH = '';
beforeAll(async () => {
  OLD_HASH = await passwords.hash(OLD);
});
afterAll(closeDatabase);
const outcome = (p: Promise<unknown>) =>
  p.then(
    () => 'ok',
    (e: { getStatus?: () => number; code?: string }) => `${e.getStatus?.()} ${e.code}`,
  );

async function fixture() {
  admit.mockReset().mockResolvedValue({ allowed: true, ticket: { key: 'k', member: 'm' } });
  forgive.mockClear();
  invalidate.mockClear();
  const tenantId = await createTestTenant('Spa consume');
  const ids = { invited: uuidv7(), active: uuidv7(), disabled: uuidv7(), mgr: uuidv7() };
  await withTenant(tenantId, async (tx) => {
    await tx.insert(users).values([
      { id: ids.invited, tenantId, fullName: 'Mới', email: 'moi@spa.vn', status: 'invited' },
      { id: ids.active, tenantId, fullName: 'Lan', email: 'lan@spa.vn', status: 'active' },
      { id: ids.mgr, tenantId, fullName: 'Quản lý', email: 'q@spa.vn', status: 'active' },
      {
        ...{ id: ids.disabled, tenantId, fullName: 'Tắt', email: 'tat@spa.vn' },
        status: 'disabled' as const,
        disabledAt: new Date(),
      },
    ]);
    await tx.insert(userCredentials).values([
      { tenantId, userId: ids.active, passwordHash: OLD_HASH, failedCount: 4 },
      { tenantId, userId: ids.disabled, passwordHash: OLD_HASH },
    ]);
    for (const uid of [ids.active, ids.active, ids.disabled]) {
      await createSession(
        tx,
        { userId: uid, refreshTokenDigest: generateRefreshToken().digest },
        { idleSeconds: 3600, absoluteSeconds: 86_400 },
      );
    }
  });
  const issue = (userId: string, purpose: 'activation' | 'password_reset') =>
    withTenant(tenantId, (tx) =>
      issueCredentialLink(tx, writer, { tenantId, actorUserId: ids.mgr, userId, purpose }),
    ).then((r) => r.token);
  const consume = (token: string, over: Record<string, unknown> = {}, tenant = tenantId) =>
    service.consume({ tenantId: tenant, ip: '203.0.113.7', token, newPassword: NEW, ...over });
  return { tenantId, ids, issue, consume };
}
const q = <T extends Record<string, unknown>>(tenantId: string, query: ReturnType<typeof sql>) =>
  withTenant(tenantId, async (tx) => (await tx.execute<T>(query)).rows);
const BAD = '400 CREDENTIAL_TOKEN_INVALID';

describe('activation', () => {
  it('sets the credential, activates once, revokes sessions, audits without secrets', async () => {
    const f = await fixture();
    const token = await f.issue(f.ids.invited, 'activation');
    expect(await outcome(f.consume(token))).toBe('ok');
    const [u] = await q<{ status: string; h: string }>(
      f.tenantId,
      sql`SELECT u.status, c.password_hash AS h FROM users u JOIN user_credentials c ON c.user_id = u.id WHERE u.id = ${f.ids.invited}`,
    );
    expect(u!.status).toBe('active');
    expect(await passwords.verify(u!.h, NEW)).toBe(true);
    expect(invalidate).toHaveBeenCalledWith(f.tenantId, [f.ids.invited]);
    expect(forgive).toHaveBeenCalledTimes(1);
    const audits = await q<{ action: string; j: string }>(
      f.tenantId,
      sql`SELECT action, row_to_json(audit_logs)::text AS j FROM audit_logs WHERE action = 'user.password_set'`,
    );
    expect(audits).toHaveLength(1);
    expect(audits[0]!.j).toContain('activation');
    const all = JSON.stringify([
      await q(f.tenantId, sql`SELECT row_to_json(audit_logs) FROM audit_logs`),
      await q(f.tenantId, sql`SELECT row_to_json(outbox_events) FROM outbox_events`),
    ]);
    for (const secret of [token, NEW, u!.h, '$argon2']) expect(all).not.toContain(secret);
    expect(await outcome(f.consume(token))).toBe(BAD); // reuse
  });
});

describe('password reset', () => {
  it('retires an outstanding OTP challenge of the user', async () => {
    const f = await fixture();
    const id = uuidv7();
    await withTenant(f.tenantId, (tx) =>
      createOtpChallenge(tx, {
        tenantId: f.tenantId,
        userId: f.ids.active,
        id,
        sessionDraftId: uuidv7(),
        digest: Buffer.alloc(32, 1),
        channel: 'fake',
      }),
    );
    expect(await outcome(f.consume(await f.issue(f.ids.active, 'password_reset')))).toBe('ok');
    const row = await withTenant(f.tenantId, (tx) => readOtpChallenge(tx, f.tenantId, id, false));
    expect(row?.live).toBe(false);
  });

  it('replaces the hash, clears lockout, revokes all sessions and refresh tokens atomically', async () => {
    const f = await fixture();
    const token = await f.issue(f.ids.active, 'password_reset');
    expect(await outcome(f.consume(token))).toBe('ok');
    const [c] = await q<{ h: string; n: number; locked: number }>(
      f.tenantId,
      sql`SELECT password_hash AS h, failed_count AS n, lockout_level AS locked FROM user_credentials WHERE user_id = ${f.ids.active}`,
    );
    expect(await passwords.verify(c!.h, NEW)).toBe(true);
    expect(c).toMatchObject({ n: 0, locked: 0 });
    const live = await q<{ n: number }>(
      f.tenantId,
      sql`SELECT count(*)::int AS n FROM user_sessions WHERE user_id = ${f.ids.active} AND revoked_at IS NULL`,
    );
    expect(live[0]!.n).toBe(0);
    const events = await q<{ event_type: string }>(
      f.tenantId,
      sql`SELECT event_type FROM outbox_events WHERE event_type = 'user.sessions_revoked'`,
    );
    expect(events).toHaveLength(1);
    const other = await q<{ n: number }>(
      f.tenantId,
      sql`SELECT count(*)::int AS n FROM user_sessions WHERE user_id = ${f.ids.disabled} AND revoked_at IS NULL`,
    );
    expect(other[0]!.n).toBe(1); // another user's session is untouched
    expect(await outcome(f.consume(token))).toBe(BAD);
  });

  it('never revives a disabled account and keeps the link unconsumed', async () => {
    const f = await fixture();
    const token = await f.issue(f.ids.active, 'password_reset');
    await withTenant(f.tenantId, (tx) =>
      tx.execute(
        sql`UPDATE users SET status = 'disabled', disabled_at = now() WHERE id = ${f.ids.active}`,
      ),
    );
    expect(await outcome(f.consume(token))).toBe(BAD);
    const [row] = await q<{ live: boolean }>(
      f.tenantId,
      sql`SELECT consumed_at IS NULL AS live FROM user_credential_tokens`,
    );
    expect(row!.live).toBe(true);
    const [u] = await q<{ status: string }>(
      f.tenantId,
      sql`SELECT status FROM users WHERE id = ${f.ids.active}`,
    );
    expect(u!.status).toBe('disabled');
  });
});

describe('invalid links', () => {
  it('an expired link reads like any other invalid one', async () => {
    const f = await fixture();
    const token = `${'B'.repeat(42)}Q`;
    await withTenant(f.tenantId, (tx) =>
      tx.execute(sql`INSERT INTO user_credential_tokens
        (id, tenant_id, user_id, purpose, token_hash, expires_at)
        VALUES (${uuidv7()}, ${f.tenantId}, ${f.ids.active}, 'password_reset',
          ${credentialTokenDigest(token)}, now() + interval '1 millisecond')`),
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(await outcome(f.consume(token))).toBe(BAD);
  });

  it('activating a disabled user is invalid and writes nothing', async () => {
    const f = await fixture();
    const token = await f.issue(f.ids.invited, 'activation');
    await withTenant(f.tenantId, (tx) =>
      tx.execute(
        sql`UPDATE users SET status = 'disabled', disabled_at = now() WHERE id = ${f.ids.invited}`,
      ),
    );
    expect(await outcome(f.consume(token))).toBe(BAD);
    const [u] = await q<{ status: string; n: number }>(
      f.tenantId,
      sql`SELECT u.status, (SELECT count(*)::int FROM user_credentials c WHERE c.user_id = u.id) AS n FROM users u WHERE u.id = ${f.ids.invited}`,
    );
    expect(u).toMatchObject({ status: 'disabled', n: 0 });
    expect(forgive).not.toHaveBeenCalled();
  });

  it('activating an invited user who already has a credential is invalid, link unconsumed', async () => {
    const f = await fixture();
    const token = await f.issue(f.ids.invited, 'activation');
    await withTenant(f.tenantId, (tx) =>
      tx.insert(userCredentials).values({
        tenantId: f.tenantId,
        userId: f.ids.invited,
        passwordHash: OLD_HASH,
      }),
    );
    expect(await outcome(f.consume(token))).toBe(BAD);
    const [row] = await q<{ live: boolean }>(
      f.tenantId,
      sql`SELECT consumed_at IS NULL AS live FROM user_credential_tokens WHERE user_id = ${f.ids.invited}`,
    );
    expect(row!.live).toBe(true);
    const [u] = await q<{ status: string }>(
      f.tenantId,
      sql`SELECT status FROM users WHERE id = ${f.ids.invited}`,
    );
    expect(u!.status).toBe('invited');
  });

  it('a weak password is 400 for any token, costs no lookup and is not counted', async () => {
    const f = await fixture();
    const token = await f.issue(f.ids.active, 'password_reset');
    for (const t of [token, 'A'.repeat(43), 'not-a-token']) {
      forgive.mockClear();
      expect(await outcome(f.consume(t, { newPassword: 'ngắn' }))).toBe('400 PASSWORD_POLICY');
      expect(forgive).toHaveBeenCalledTimes(1);
    }
    forgive.mockClear();
    expect(await outcome(f.consume('A'.repeat(43)))).toBe(BAD);
    expect(forgive).not.toHaveBeenCalled(); // failed-link attempts stay counted
  });

  it('unknown, malformed, superseded and cross-tenant all read alike', async () => {
    const f = await fixture();
    const other = await fixture();
    const first = await f.issue(f.ids.active, 'password_reset');
    const second = await f.issue(f.ids.active, 'password_reset');
    const results = await Promise.all([
      outcome(f.consume(first)),
      outcome(f.consume('not-a-token')),
      outcome(f.consume('A'.repeat(43))),
      outcome(other.consume(second, {}, other.tenantId)),
    ]);
    expect(results).toEqual([BAD, BAD, BAD, BAD]);
    expect(await outcome(f.consume(second))).toBe('ok');
  });

  it('a weak password leaves the link usable (policy against the locked identifiers)', async () => {
    const f = await fixture();
    const token = await f.issue(f.ids.active, 'password_reset');
    expect(await outcome(f.consume(token, { newPassword: 'lan@spa.vn' }))).toBe(
      '400 PASSWORD_POLICY',
    );
    expect(await outcome(f.consume(token, { newPassword: 'ngắn' }))).toBe('400 PASSWORD_POLICY');
    expect(await outcome(f.consume(token))).toBe('ok');
  });
});

describe('limiter', () => {
  it('admits before any lookup; a refusal or Redis failure stops everything', async () => {
    const f = await fixture();
    const token = await f.issue(f.ids.active, 'password_reset');
    admit.mockResolvedValueOnce({ allowed: false, retryAfterSeconds: 7, firstRefusal: true });
    await expect(f.consume(token)).rejects.toBeInstanceOf(CredentialTokenRateLimitedError);
    admit.mockRejectedValueOnce(new LoginLimiterError());
    expect(await outcome(f.consume(token))).toBe('503 SERVICE_UNAVAILABLE');
    expect(forgive).not.toHaveBeenCalled();
    expect(await outcome(f.consume('bad'))).toBe(BAD);
    expect(forgive).not.toHaveBeenCalled(); // a failure keeps its reservation
    expect(admit).toHaveBeenCalledTimes(3);
    expect(await outcome(f.consume(token))).toBe('ok');
    expect(forgive).toHaveBeenCalledTimes(1);
  });
});

describe('races', () => {
  it('two simultaneous consumes: one wins, one password_set, one revocation event', async () => {
    const f = await fixture();
    const token = await f.issue(f.ids.active, 'password_reset');
    const r = await Promise.all([f.consume(token), f.consume(token)].map(outcome));
    expect(r.sort()).toEqual([BAD, 'ok'].sort());
    const [n] = await q<{ a: number; e: number }>(
      f.tenantId,
      sql`SELECT (SELECT count(*)::int FROM audit_logs WHERE action = 'user.password_set') AS a,
                 (SELECT count(*)::int FROM outbox_events WHERE event_type = 'user.sessions_revoked') AS e`,
    );
    expect(n).toEqual({ a: 1, e: 1 });
  });

  it.each(['password_reset', 'activation'] as const)(
    'consume racing a reissue (%s) neither deadlocks nor leaves two live links',
    async (purpose) => {
      const f = await fixture();
      const uid = purpose === 'activation' ? f.ids.invited : f.ids.active;
      const token = await f.issue(uid, purpose);
      const [c, fresh] = await Promise.all([
        outcome(f.consume(token)),
        f.issue(uid, purpose).then(
          () => 'ok',
          () => 'failed',
        ),
      ]);
      expect(['ok', BAD]).toContain(c);
      if (purpose === 'password_reset') expect(fresh).toBe('ok');
      const live = await q<{ n: number }>(
        f.tenantId,
        sql`SELECT count(*)::int AS n FROM user_credential_tokens WHERE consumed_at IS NULL AND user_id = ${uid}`,
      );
      // Consume first: its link is spent and the reissue (reset) leaves 1; reissue first: 1 live, consume invalid.
      expect(live[0]!.n).toBeLessThanOrEqual(1);
    },
  );
});
