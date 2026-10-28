// Super Admin login (S1-15j; US-ADM-01, Q-16 (a)) on the Compose Postgres (spa_platform) and Redis:
// email + password + TOTP in one request, never a password-only session; one argon2 verification
// per attempt (the dummy for unknown, disabled, locked or malformed); the same `invalid` for every
// refusal; counters committed before the standalone failure audit; replays refused, also
// concurrently; the platform IP limit in its own namespace. Admins written here stay behind
// (spa_platform cannot delete them) with fresh emails; audits are found by admin or request id.
import { randomInt } from 'node:crypto';
import { normalizeEmail } from '@spamkt/shared';
import { eq, inArray } from 'drizzle-orm';
import { Redis } from 'ioredis';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  platformAdmins,
  platformAuditLogs,
  platformRefreshTokens,
  platformSessions,
} from '../../src/db/schema/index.js';
import { AUTH_REDIS_OPTIONS, LoginLimiter } from '../../src/modules/auth/login-limiter.js';
import {
  ARGON2_CONCURRENCY,
  ARGON2_QUEUE_MAX,
  Semaphore,
} from '../../src/modules/auth/login.service.js';
import { PasswordService } from '../../src/modules/auth/password.service.js';
import { refreshTokenDigest } from '../../src/modules/auth/token.service.js';
import { PlatformAuditWriter } from '../../src/modules/platform/audit/platform-audit-writer.js';
import {
  insertAdmin,
  replaceAdminPassword,
  replaceAdminTotp,
  saveAdminLockoutState,
} from '../../src/modules/platform/auth/admins.repository.js';
import {
  PLATFORM_LIMIT_SCOPE,
  PlatformLoginService,
} from '../../src/modules/platform/auth/login.service.js';
import { ConfigPlatformKeyProvider } from '../../src/modules/platform/auth/platform-key-provider.js';
import { PlatformTokenService } from '../../src/modules/platform/auth/platform-token.service.js';
import { hotp, TotpService, totpStep } from '../../src/modules/platform/auth/totp.service.js';
import { loadApiConfig, redisOptions } from '../../src/platform/config/config.module.js';
import { KeyProviderError } from '../../src/platform/crypto/key-provider.js';
import { closeDatabase, withPlatform } from '../../src/platform/db/index.js';

const config = loadApiConfig({ ...process.env, NODE_ENV: 'test' });
const auth = config.auth!;
const platformAuth = config.platformAuth!;
const redis = new Redis({
  ...redisOptions(config.redis),
  ...AUTH_REDIS_OPTIONS,
  lazyConnect: true,
});
const passwords = new PasswordService();
const totp = new TotpService(new ConfigPlatformKeyProvider(config));
const tokens = new PlatformTokenService(config);
const audit = new PlatformAuditWriter();
const PASSWORD = 'Mật khẩu quản trị 123';
const LOCKOUT = { failureThreshold: 3, baseSeconds: 900, maxSeconds: 86_400, maxLevel: 20 };
const NOW = Date.UTC(2026, 9, 28, 3, 0, 15);
const STEP = totpStep(NOW);
let HASH = '';
const verifySpy = vi.spyOn(passwords, 'verify');
const slots = new Semaphore(ARGON2_CONCURRENCY, ARGON2_QUEUE_MAX);
const onConfigError = vi.fn();
const decryptSpy = vi.spyOn(totp, 'decryptSecret');

const limiterOf = (ipLimit = auth.ipLimit) =>
  new LoginLimiter(redis, { ipLimit, jwtSecret: platformAuth.jwtSecret }, 'platform');
const service = (ipLimit = auth.ipLimit) =>
  new PlatformLoginService({
    passwords,
    totp,
    limiter: limiterOf(ipLimit),
    audit,
    tokens,
    sessions: platformAuth,
    lockout: LOCKOUT,
    now: () => NOW,
    slots,
    onConfigError,
  });
// A fresh random IPv6 /64 per attempt context: limiter windows left in Redis by earlier runs (or
// other files) never meet this run's attempts.
const hextet = () => randomInt(1, 0x10000).toString(16); // canonical, as Postgres prints inet
const freshIp = () => `2001:db8:${hextet()}:${hextet()}::1`;
const ctx = () => ({
  ip: freshIp(),
  requestId: uuidv7(),
  deviceLabel: 'Mac · Firefox',
});

/** An active admin with PASSWORD and a fresh TOTP secret, its step consumed before NOW. */
async function admin() {
  const secret = totp.generateSecret();
  const { id, totpSecretEnc } = await totp.sealForNewAdmin(secret);
  const email = normalizeEmail(`Root-${id}@Example.VN`)!;
  await withPlatform((tx) =>
    insertAdmin(tx, {
      id,
      email,
      fullName: 'Quản trị',
      passwordHash: HASH,
      totpSecretEnc,
      confirmedStep: STEP - 5,
    }),
  );
  return { id, email, totpSecretEnc, code: (step = STEP) => hotp(secret, step) };
}
const row = (id: string) =>
  withPlatform(async (tx) => {
    const [r] = await tx.select().from(platformAdmins).where(eq(platformAdmins.id, id));
    return r!;
  });
const sessionsOf = (id: string) =>
  withPlatform((tx) => tx.select().from(platformSessions).where(eq(platformSessions.adminId, id)));
const auditsOf = (where: { adminId?: string; requestIds?: string[] }) =>
  withPlatform((tx) =>
    tx
      .select({
        action: platformAuditLogs.action,
        adminId: platformAuditLogs.adminId,
        after: platformAuditLogs.after,
        requestId: platformAuditLogs.requestId,
        ip: platformAuditLogs.ip,
      })
      .from(platformAuditLogs)
      .where(
        where.adminId
          ? eq(platformAuditLogs.adminId, where.adminId)
          : inArray(platformAuditLogs.requestId, where.requestIds!),
      )
      .orderBy(platformAuditLogs.createdAt, platformAuditLogs.id),
  );
const reasons = async (adminId: string) =>
  (await auditsOf({ adminId })).map((r) => [r.action, (r.after as { reason?: string })?.reason]);

beforeAll(async () => {
  await redis.connect();
  HASH = await passwords.hash(PASSWORD);
});
beforeEach(() => {
  verifySpy.mockClear();
  decryptSpy.mockClear();
});
afterAll(async () => {
  await redis.quit();
  await closeDatabase();
});

describe('PlatformLoginService.login', () => {
  it('logs in with email, password and TOTP: token, session, audit, step consumed, counters reset', async () => {
    const a = await admin();
    await withPlatform((tx) =>
      saveAdminLockoutState(tx, a.id, { failedCount: 2, lockedUntil: null, lockoutLevel: 1 }),
    );
    const c = ctx();
    const out = await service().login(c, {
      email: `  ${a.email.toUpperCase()} `,
      password: PASSWORD,
      totpCode: a.code(),
    });
    expect(out.kind).toBe('success');
    if (out.kind !== 'success') return;
    expect(verifySpy).toHaveBeenCalledTimes(1);
    expect(await tokens.verify(out.accessToken)).toMatchObject({ sub: a.id, sid: out.sessionId });
    expect(out.expiresIn).toBe(900);
    const claims = await tokens.verify(out.accessToken);
    expect(claims.exp - claims.iat).toBe(out.expiresIn); // one source: the signer's lifetime
    expect(out.refreshToken).toMatch(/^[\w-]{43}$/);
    const [session] = await sessionsOf(a.id);
    expect(session).toMatchObject({
      id: out.sessionId,
      deviceLabel: 'Mac · Firefox',
      lastIp: c.ip,
    });
    expect(session!.idleExpiresAt.getTime()).toBe(out.refreshExpiresAt.getTime());
    const [refresh] = await withPlatform((tx) =>
      tx
        .select()
        .from(platformRefreshTokens)
        .where(eq(platformRefreshTokens.sessionId, out.sessionId)),
    );
    expect(refresh!.tokenHash.equals(refreshTokenDigest(out.refreshToken)!)).toBe(true);
    const r = await row(a.id);
    expect(r).toMatchObject({ lastTotpStep: STEP, failedCount: 0, lockoutLevel: 0 });
    expect(r.lastLoginAt).not.toBeNull();
    const rows = await auditsOf({ adminId: a.id });
    expect(rows).toEqual([
      expect.objectContaining({
        action: 'platform.auth.login_succeeded',
        after: { method: 'password_totp', sessionId: out.sessionId },
        requestId: c.requestId,
      }),
    ]);
    // The reservation was forgiven, in the platform namespace only.
    const key = limiterOf().keyOf(PLATFORM_LIMIT_SCOPE, c.ip);
    expect(key).toMatch(/^platform:login_fail:/);
    expect(await redis.zcard(key)).toBe(0);
  });

  it('never opens a session on the password alone: missing, wrong, stale or future codes fail', async () => {
    const a = await admin();
    for (const totpCode of ['', '12345', 'abcdef', a.code(STEP - 3), a.code(STEP + 3)]) {
      const out = await service().login(ctx(), { email: a.email, password: PASSWORD, totpCode });
      expect(out, totpCode).toEqual({ kind: 'invalid' });
    }
    expect(await sessionsOf(a.id)).toEqual([]);
    expect(await reasons(a.id)).toEqual([
      ['platform.auth.login_failed', 'totp_failed'],
      ['platform.auth.login_failed', 'totp_failed'],
      // The third invalid TOTP locked the account (threshold 3): the rest are refused as locked.
      ['platform.auth.login_failed', 'totp_failed'],
      ['platform.auth.login_failed', 'locked'],
      ['platform.auth.login_failed', 'locked'],
    ]);
    expect((await row(a.id)).lockedUntil).not.toBeNull();
  });

  it('refuses a replayed code, also one step either side of the consumed one', async () => {
    const a = await admin();
    const login = (code: string) =>
      service().login(ctx(), { email: a.email, password: PASSWORD, totpCode: code });
    expect((await login(a.code(STEP))).kind).toBe('success');
    expect(await login(a.code(STEP))).toEqual({ kind: 'invalid' });
    expect(await login(a.code(STEP - 1))).toEqual({ kind: 'invalid' });
    expect(await row(a.id)).toMatchObject({ failedCount: 0, lockedUntil: null }); // never counted
    expect((await login(a.code(STEP + 1))).kind).toBe('success'); // a later step is fresh
    expect(await sessionsOf(a.id)).toHaveLength(2);
    expect((await row(a.id)).lastTotpStep).toBe(STEP + 1);
    expect((await reasons(a.id)).map((r) => r[1])).toEqual([
      undefined,
      'totp_replayed',
      'totp_replayed',
      undefined,
    ]);
  });

  it('lets exactly one of concurrent logins with one code open a session, without locking', async () => {
    const a = await admin();
    const outs = await Promise.all(
      Array.from({ length: 8 }, () =>
        service().login(ctx(), { email: a.email, password: PASSWORD, totpCode: a.code() }),
      ),
    );
    expect(outs.filter((o) => o.kind === 'success')).toHaveLength(1);
    expect(outs.filter((o) => o.kind === 'invalid')).toHaveLength(7);
    expect(await sessionsOf(a.id)).toHaveLength(1);
    const rs = (await reasons(a.id)).map((r) => r[1]);
    // The losers of a double submit are refused and audited as replays, never counted (threshold
    // 3 < 7): the admin who just logged in is not locked out.
    expect(rs.filter((r) => r === undefined)).toHaveLength(1);
    expect(rs.filter((r) => r === 'totp_replayed')).toHaveLength(7);
    expect(await row(a.id)).toMatchObject({ failedCount: 0, lockedUntil: null, lockoutLevel: 0 });
  });

  it('refuses every other case alike, with exactly one argon2 verification and no TOTP oracle', async () => {
    const a = await admin();
    const disabled = await admin();
    await withPlatform((tx) =>
      tx
        .update(platformAdmins)
        .set({ status: 'disabled' })
        .where(eq(platformAdmins.id, disabled.id)),
    );
    const cases: [string, string, string, string, string | null][] = [
      [a.email, 'mật khẩu sai', a.code(), 'invalid_credentials', a.id],
      [`nobody-${uuidv7()}@example.vn`, PASSWORD, a.code(), 'unknown_admin', null],
      ['not an email', PASSWORD, a.code(), 'malformed_email', null],
      [disabled.email, PASSWORD, disabled.code(), 'disabled', disabled.id],
    ];
    for (const [email, password, totpCode, reason, adminId] of cases) {
      verifySpy.mockClear();
      decryptSpy.mockClear();
      const c = ctx();
      expect(await service().login(c, { email, password, totpCode }), reason).toEqual({
        kind: 'invalid',
      });
      expect(verifySpy, reason).toHaveBeenCalledTimes(1);
      if (reason !== 'invalid_credentials') expect(verifySpy.mock.calls[0]![0]).toBeUndefined();
      expect(decryptSpy, reason).not.toHaveBeenCalled(); // the code is judged after a right password only
      const [entry] = await auditsOf({ requestIds: [c.requestId] });
      expect(entry).toMatchObject({
        action: 'platform.auth.login_failed',
        after: { reason },
        adminId,
      });
    }
    expect(await sessionsOf(a.id)).toEqual([]);
    expect((await row(a.id)).failedCount).toBe(1);
    expect((await row(disabled.id)).failedCount).toBe(0);
  });

  it('commits counters before refusing, refuses the right factors while locked, then clears once', async () => {
    const a = await admin();
    for (let i = 0; i < 3; i++) {
      await service().login(ctx(), { email: a.email, password: 'sai', totpCode: a.code() });
    }
    const locked = await row(a.id);
    expect(locked).toMatchObject({ failedCount: 0, lockoutLevel: 1 });
    expect(locked.lockedUntil).not.toBeNull();
    verifySpy.mockClear();
    const out = await service().login(ctx(), {
      email: a.email,
      password: PASSWORD,
      totpCode: a.code(),
    });
    expect(out).toEqual({ kind: 'invalid' });
    expect(verifySpy.mock.calls[0]![0]).toBeUndefined(); // dummy hash while locked
    expect(decryptSpy).not.toHaveBeenCalled();
    expect(await row(a.id)).toMatchObject({ failedCount: 0, lastTotpStep: STEP - 5 });
    // The lock expires: the next attempt clears it (audited once) and succeeds.
    await withPlatform((tx) =>
      saveAdminLockoutState(tx, a.id, {
        failedCount: 0,
        lockedUntil: new Date(Date.now() - 1_000),
        lockoutLevel: 1,
      }),
    );
    const ok = await service().login(ctx(), {
      email: a.email,
      password: PASSWORD,
      totpCode: a.code(),
    });
    expect(ok.kind).toBe('success');
    expect(await reasons(a.id)).toEqual([
      ['platform.auth.login_failed', 'invalid_credentials'],
      ['platform.auth.login_failed', 'invalid_credentials'],
      ['platform.auth.login_failed', 'invalid_credentials'],
      ['platform.auth.login_failed', 'locked'],
      ['platform.auth.lockout_cleared', undefined],
      ['platform.auth.login_succeeded', undefined],
    ]);
  });

  it('refuses at the platform IP limit before any lookup or argon2 work, auditing once', async () => {
    const a = await admin();
    const c = ctx();
    const ipLimit = { maxFailures: 2, windowSeconds: 600 };
    const ids: string[] = [];
    for (let i = 0; i < 4; i++) {
      const requestId = uuidv7();
      ids.push(requestId);
      const out = await service(ipLimit).login(
        { ...c, requestId },
        { email: a.email, password: 'sai', totpCode: a.code() },
      );
      if (i < 2) expect(out).toEqual({ kind: 'invalid' });
      else
        expect(out).toMatchObject({ kind: 'rate_limited', retryAfterSeconds: expect.any(Number) });
    }
    expect(verifySpy).toHaveBeenCalledTimes(2);
    const rows = await auditsOf({ requestIds: ids });
    expect(rows.map((r) => [(r.after as { reason: string }).reason, r.adminId])).toEqual([
      ['invalid_credentials', a.id],
      ['invalid_credentials', a.id],
      ['rate_limited', null],
    ]);
    // A tenant limiter keyed the same way never shares this window.
    const tenantKey = new LoginLimiter(redis, auth).keyOf(PLATFORM_LIMIT_SCOPE, c.ip);
    expect(await redis.zcard(tenantKey)).toBe(0);
  });

  it('refuses a TOTP envelope moved from another admin, and a reset during verification', async () => {
    const a = await admin();
    const b = await admin();
    await withPlatform((tx) => replaceAdminTotp(tx, a.id, b.totpSecretEnc, STEP - 5));
    for (const totpCode of [a.code(), b.code()]) {
      const out = await service().login(ctx(), { email: a.email, password: PASSWORD, totpCode });
      expect(out).toEqual({ kind: 'invalid' });
    }
    const c = await admin();
    verifySpy.mockImplementationOnce(async (hash, password) => {
      await withPlatform((tx) =>
        replaceAdminPassword(tx, c.id, HASH.slice(0, -1) + (HASH.endsWith('A') ? 'B' : 'A')),
      );
      return passwords.verify(hash, password); // the hash verified is no longer the stored one
    });
    const out = await service().login(ctx(), {
      email: c.email,
      password: PASSWORD,
      totpCode: c.code(),
    });
    expect(out).toEqual({ kind: 'invalid' });
    expect([...(await sessionsOf(a.id)), ...(await sessionsOf(c.id))]).toEqual([]);
    expect((await reasons(a.id)).map((r) => r[1])).toEqual(['totp_failed', 'totp_failed']);
    // The step was not consumed, and the account just reset gained no failure.
    expect(await row(c.id)).toMatchObject({ lastTotpStep: STEP - 5, failedCount: 0 });
    expect((await reasons(c.id)).map((r) => r[1])).toEqual(['invalid_credentials']);
  });

  it('fails a right password with an unopenable TOTP key like a wrong code, reporting the configuration', async () => {
    const a = await admin();
    decryptSpy.mockRejectedValueOnce(new KeyProviderError('CRYPTO_MASTER_KEY_UNKNOWN'));
    onConfigError.mockClear();
    const out = await service().login(ctx(), {
      email: a.email,
      password: PASSWORD,
      totpCode: a.code(),
    });
    expect(out).toEqual({ kind: 'invalid' }); // never an error that tells the password was right
    expect(onConfigError.mock.calls).toEqual([['PLATFORM_TOTP_KEY_UNAVAILABLE']]);
    expect(await row(a.id)).toMatchObject({ failedCount: 1, lastTotpStep: STEP - 5 });
    expect((await reasons(a.id)).map((r) => r[1])).toEqual(['totp_failed']);
    expect(await sessionsOf(a.id)).toEqual([]);
  });

  it('rolls the session, step and counters back with a failing success audit', async () => {
    const a = await admin();
    await withPlatform((tx) =>
      saveAdminLockoutState(tx, a.id, { failedCount: 1, lockedUntil: null, lockoutLevel: 0 }),
    );
    const recordSpy = vi.spyOn(audit, 'record').mockRejectedValueOnce(new Error('audit down'));
    try {
      await expect(
        service().login(ctx(), { email: a.email, password: PASSWORD, totpCode: a.code() }),
      ).rejects.toThrow('audit down');
    } finally {
      recordSpy.mockRestore();
    }
    expect(await sessionsOf(a.id)).toEqual([]);
    expect(await row(a.id)).toMatchObject({
      lastTotpStep: STEP - 5,
      failedCount: 1,
      lastLoginAt: null,
    });
  });

  it('keeps the email, password, code and tokens out of every audit row', async () => {
    const a = await admin();
    const code = a.code();
    await service().login(ctx(), { email: a.email, password: 'sai mật khẩu', totpCode: code });
    const out = await service().login(ctx(), {
      email: a.email,
      password: PASSWORD,
      totpCode: code,
    });
    expect(out.kind).toBe('success');
    if (out.kind !== 'success') return;
    const text = JSON.stringify(await auditsOf({ adminId: a.id }));
    for (const secret of [a.email, 'root-', PASSWORD, 'sai mật khẩu', code, out.refreshToken]) {
      expect(text).not.toContain(secret);
    }
    expect(text).not.toContain(out.accessToken.split('.')[2]!);
  });
});
