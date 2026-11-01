// Password login orchestration (S1-07f) on the Compose Postgres and Redis: IP limit first, one
// argon2 verification for every attempt, the same `invalid` for every refusal, lockout after
// verification, counters committed before the failure audit, success atomic with its audit.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { eq, sql } from 'drizzle-orm';
import { Redis } from 'ioredis';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { tenants, userCredentials, users, userSessions } from '../../src/db/schema/index.js';
import { AuditWriter } from '../../src/modules/audit/audit-writer.js';
import { AUTH_REDIS_OPTIONS, LoginLimiter } from '../../src/modules/auth/login-limiter.js';
import {
  ARGON2_CONCURRENCY,
  ARGON2_QUEUE_MAX,
  LoginAbortedError,
  LoginBusyError,
  LoginService,
  otpRequiredBy,
  Semaphore,
} from '../../src/modules/auth/login.service.js';
import { OtpChannelUnavailableError } from '../../src/modules/auth/otp-channel.js';
import { OtpService } from '../../src/modules/auth/otp.service.js';
import { PasswordService } from '../../src/modules/auth/password.service.js';
import { verifyAccessToken } from '../../src/modules/auth/token.service.js';
import { loadApiConfig, redisOptions } from '../../src/platform/config/config.module.js';
import { closeDatabase, withPlatformTenant, withTenant } from '../../src/platform/db/index.js';
import { FakeOtpChannel } from '../support/fake-otp-channel.js';
import { spyClientQueries } from '../support/db.js';
import { createProvisionedTenantId } from '../support/provisioned-tenant-fixture.js';

const config = loadApiConfig({ ...process.env, NODE_ENV: 'test' });
const auth = config.auth!;
const redis = new Redis({
  ...redisOptions(config.redis),
  ...AUTH_REDIS_OPTIONS,
  lazyConnect: true,
});
const passwords = new PasswordService();
const PASSWORD = 'Mật khẩu đúng 123';
let HASH = '';
const verifySpy = vi.spyOn(passwords, 'verify');
const service = (ipLimit = auth.ipLimit) =>
  new LoginService({
    passwords,
    limiter: new LoginLimiter(redis, { ...auth, ipLimit }),
    audit: new AuditWriter(),
    auth,
  });
let ipSeq = 1;
const freshIp = () => `198.51.100.${ipSeq++ % 250}`;

beforeAll(async () => {
  await redis.connect();
  HASH = await passwords.hash(PASSWORD);
});
afterAll(async () => {
  await redis.quit();
  await closeDatabase();
});

/** A tenant whose staff covers every state; `lan` (active) has the password. */
async function spa() {
  const tenantId = await createProvisionedTenantId('Spa login');
  const ids = { lan: uuidv7(), mai: uuidv7(), cuc: uuidv7(), hoa: uuidv7() };
  await withTenant(tenantId, async (tx) => {
    await tx.insert(users).values([
      {
        id: ids.lan,
        tenantId,
        fullName: 'Lan',
        phoneE164: '+84912345678',
        email: 'lan@spa.vn',
        status: 'active',
      },
      { id: ids.mai, tenantId, fullName: 'Mai', email: 'mai@spa.vn' }, // invited
      {
        id: ids.cuc,
        tenantId,
        fullName: 'Cúc',
        email: 'cuc@spa.vn',
        status: 'disabled',
        disabledAt: new Date(),
      },
      { id: ids.hoa, tenantId, fullName: 'Hoa', email: 'hoa@spa.vn', status: 'active' }, // no credential
    ]);
    await tx
      .insert(userCredentials)
      .values([ids.lan, ids.cuc].map((userId) => ({ tenantId, userId, passwordHash: HASH })));
  });
  return { tenantId, ids, ctx: { tenantId, ip: freshIp(), deviceLabel: 'iPhone · Safari' } };
}
// Without provision_tenant's own audit row (platform.tenant.created) of the provisioned tenant.
const audits = (tenantId: string) =>
  withTenant(tenantId, async (tx) => {
    const { rows } = await tx.execute<{
      action: string;
      object_id: string | null;
      after: Record<string, unknown>;
    }>(sql`SELECT action, object_id, after FROM audit_logs
         WHERE action <> 'platform.tenant.created' ORDER BY created_at, id`);
    return rows;
  });
const credentialOf = (tenantId: string, userId: string) =>
  withTenant(tenantId, async (tx) => {
    const [row] = await tx.select().from(userCredentials).where(eq(userCredentials.userId, userId));
    return row!;
  });

describe('LoginService.login', () => {
  it('logs in by any phone form or email: tokens after commit, session, audit, reset counters', async () => {
    const { tenantId, ids, ctx } = await spa();
    for (const identifier of ['0912 345 678', '+84912345678', 'LAN@spa.vn']) {
      verifySpy.mockClear();
      const out = await service().login(ctx, { identifier, password: PASSWORD });
      expect(out.kind, identifier).toBe('success');
      if (out.kind !== 'success') return;
      expect(verifySpy).toHaveBeenCalledTimes(1);
      const claims = await verifyAccessToken(auth, out.accessToken);
      expect(claims).toMatchObject({ tid: tenantId, sub: ids.lan, sid: out.sessionId });
      expect(out.refreshToken).toMatch(/^[\w-]{43}$/);
      expect(out.expiresIn).toBe(900);
    }
    const rows = await audits(tenantId);
    expect(rows.map((r) => [r.action, r.after.identifierKind])).toEqual([
      ['auth.login_succeeded', 'phone'],
      ['auth.login_succeeded', 'phone'],
      ['auth.login_succeeded', 'email'],
    ]);
    expect(JSON.stringify(rows)).not.toMatch(/0912|\+849|lan@spa/i);
    const lan = await withTenant(tenantId, (tx) =>
      tx.select().from(users).where(eq(users.id, ids.lan)),
    );
    expect(lan[0]!.lastLoginAt).not.toBeNull();
    // The successful attempts were forgiven: the IP window is empty.
    const limiter = new LoginLimiter(redis, auth);
    expect(await redis.zcard(limiter.keyOf(tenantId, ctx.ip))).toBe(0);
  });

  it('refuses every other case alike, after exactly one argon2 verification each', async () => {
    const { tenantId, ids, ctx } = await spa();
    const cases: [string, string, string, string | null][] = [
      ['lan@spa.vn', 'wrong password', 'invalid_credentials', ids.lan],
      ['0987 654 321', PASSWORD, 'unknown_user', null],
      ['mai@spa.vn', PASSWORD, 'invited', ids.mai],
      ['cuc@spa.vn', PASSWORD, 'disabled', ids.cuc],
      ['hoa@spa.vn', PASSWORD, 'invalid_credentials', ids.hoa],
      ['nguyenvana', PASSWORD, 'malformed_identifier', null],
    ];
    for (const [identifier, password] of cases) {
      verifySpy.mockClear();
      expect(await service().login(ctx, { identifier, password })).toEqual({ kind: 'invalid' });
      expect(verifySpy, identifier).toHaveBeenCalledTimes(1);
    }
    const rows = await audits(tenantId);
    expect(rows.map((r) => [r.action, r.after.reason, r.object_id])).toEqual(
      cases.map(([, , reason, id]) => ['auth.login_failed', reason, id]),
    );
    expect(rows.at(-1)!.after).not.toHaveProperty('identifierKind');
    expect(JSON.stringify(rows)).not.toMatch(/0987|nguyenvana|@spa/);
  });

  it('treats a suspended tenant as a failed login (same work, same answer)', async () => {
    const { tenantId, ctx } = await spa();
    await withPlatformTenant(tenantId, (tx) =>
      tx.update(tenants).set({ status: 'suspended' }).where(eq(tenants.id, tenantId)),
    );
    verifySpy.mockClear();
    expect(await service().login(ctx, { identifier: 'lan@spa.vn', password: PASSWORD })).toEqual({
      kind: 'invalid',
    });
    expect(verifySpy).toHaveBeenCalledTimes(1);
    expect((await audits(tenantId)).map((r) => [r.after.reason, r.object_id])).toEqual([
      ['tenant_suspended', null],
    ]);
  });

  it('locks after 5 failures (counters committed), refuses the right password while locked, then clears once', async () => {
    const { tenantId, ids, ctx } = await spa();
    const login = (password: string) =>
      service().login(ctx, { identifier: 'lan@spa.vn', password });
    for (let i = 0; i < 5; i++) expect((await login('nope')).kind).toBe('invalid');
    const locked = await credentialOf(tenantId, ids.lan);
    expect(locked).toMatchObject({ failedCount: 0, lockoutLevel: 1 });
    expect(locked.lockedUntil!.getTime()).toBeGreaterThan(Date.now() + 14 * 60_000);
    verifySpy.mockClear();
    expect((await login(PASSWORD)).kind).toBe('invalid'); // locked: still one (dummy) verification
    expect(verifySpy).toHaveBeenCalledTimes(1);
    expect(verifySpy.mock.calls[0]![0]).toBeUndefined();
    // The lock expires: the next attempt clears it (audited once) and the right password works.
    await withTenant(tenantId, (tx) =>
      tx
        .update(userCredentials)
        .set({ lockedUntil: sql`now() - interval '1 second'` })
        .where(eq(userCredentials.userId, ids.lan)),
    );
    expect((await login(PASSWORD)).kind).toBe('success');
    expect(await credentialOf(tenantId, ids.lan)).toMatchObject({
      failedCount: 0,
      lockedUntil: null,
      lockoutLevel: 0,
    });
    const actions = (await audits(tenantId)).map(
      (r) => `${r.action}:${String(r.after.reason ?? '')}`,
    );
    expect(actions).toEqual([
      ...Array<string>(5).fill('auth.login_failed:invalid_credentials'),
      'auth.login_failed:locked',
      'auth.lockout_cleared:',
      'auth.login_succeeded:',
    ]);
  });

  it('counts concurrent failures exactly (row locks), and bounds concurrent argon2 calls', async () => {
    const { tenantId, ids, ctx } = await spa();
    const svc = service({ maxFailures: 100, windowSeconds: 600 });
    await Promise.all(
      Array.from({ length: 4 }, () =>
        svc.login(ctx, { identifier: 'lan@spa.vn', password: 'nope' }),
      ),
    );
    expect((await credentialOf(tenantId, ids.lan)).failedCount).toBe(4);

    const slots = new Semaphore(2);
    let running = 0;
    let peak = 0;
    await Promise.all(
      Array.from({ length: 8 }, () =>
        slots.acquire().then(async (release) => {
          peak = Math.max(peak, ++running);
          await new Promise((r) => setTimeout(r, 10));
          running--;
          release();
        }),
      ),
    );
    expect(peak).toBe(2);
  });

  it('refuses at the IP limit before any lookup or argon2 work', async () => {
    const { tenantId, ctx } = await spa();
    const svc = service({ maxFailures: 3, windowSeconds: 600 });
    for (let i = 0; i < 3; i++)
      await svc.login(ctx, { identifier: 'nobody@spa.vn', password: 'x' });
    verifySpy.mockClear();
    const out = await svc.login(ctx, { identifier: 'lan@spa.vn', password: PASSWORD });
    expect(out).toMatchObject({ kind: 'rate_limited' });
    expect(out.kind === 'rate_limited' && out.retryAfterSeconds).toBeGreaterThan(0);
    expect(verifySpy).not.toHaveBeenCalled();
    // Only the window's FIRST refusal is audited (anonymous, no identifier kind).
    expect(await svc.login(ctx, { identifier: 'lan@spa.vn', password: PASSWORD })).toMatchObject({
      kind: 'rate_limited',
    });
    const rows = await audits(tenantId);
    expect(rows.map((r) => r.after.reason)).toEqual([
      ...Array<string>(3).fill('unknown_user'),
      'rate_limited',
    ]);
    expect(rows.at(-1)).toMatchObject({ object_id: null, after: { method: 'password' } });
    expect(rows.at(-1)!.after).not.toHaveProperty('identifierKind');
  });
});

describe('LoginService: equal work and bounded resources (review round 1)', () => {
  it('runs the same number of database statements on every failure path', async () => {
    const { tenantId, ids, ctx } = await spa();
    await withTenant(tenantId, (tx) =>
      tx
        .update(userCredentials)
        .set({ lockedUntil: sql`now() + interval '1 hour'`, lockoutLevel: 1 })
        .where(eq(userCredentials.userId, ids.cuc)),
    );
    const suspended = await spa();
    await withPlatformTenant(suspended.tenantId, (tx) =>
      tx.update(tenants).set({ status: 'suspended' }).where(eq(tenants.id, suspended.tenantId)),
    );
    const svc = service({ maxFailures: 1_000, windowSeconds: 600 });
    await svc.login(ctx, { identifier: 'lan@spa.vn', password: 'warm-up' }); // pool warm
    const paths: [typeof ctx, string, string][] = [
      [ctx, 'lan@spa.vn', 'wrong'],
      [ctx, '0987 654 321', PASSWORD],
      [ctx, 'mai@spa.vn', PASSWORD],
      [ctx, 'cuc@spa.vn', PASSWORD],
      [ctx, 'hoa@spa.vn', PASSWORD],
      [ctx, 'nguyenvana', PASSWORD],
      [suspended.ctx, 'lan@spa.vn', PASSWORD],
    ];
    // Lock lan for the 'locked' path once its wrong-password count is measured.
    const counts: number[] = [];
    for (const [c, identifier, password] of paths) {
      const spy = spyClientQueries();
      try {
        expect(await svc.login(c, { identifier, password })).toEqual({ kind: 'invalid' });
      } finally {
        spy.restore();
      }
      counts.push(spy.calls.length);
    }
    await withTenant(tenantId, (tx) =>
      tx
        .update(userCredentials)
        .set({ lockedUntil: sql`now() + interval '1 hour'` })
        .where(eq(userCredentials.userId, ids.lan)),
    );
    const spy = spyClientQueries();
    try {
      expect(await svc.login(ctx, { identifier: 'lan@spa.vn', password: PASSWORD })).toEqual({
        kind: 'invalid',
      });
    } finally {
      spy.restore();
    }
    counts.push(spy.calls.length);
    expect(new Set(counts).size, JSON.stringify(counts)).toBe(1);
    // Two wrong passwords counted (warm-up, then the measured one); the locked attempt was not.
    expect((await credentialOf(tenantId, ids.lan)).failedCount).toBe(2);
  });

  it('a tenant suspended during verification refuses without counting a failure', async () => {
    const { tenantId, ids, ctx } = await spa();
    verifySpy.mockImplementationOnce(async (hash, password) => {
      await withPlatformTenant(tenantId, (tx) =>
        tx.update(tenants).set({ status: 'suspended' }).where(eq(tenants.id, tenantId)),
      );
      return PasswordService.prototype.verify.call(passwords, hash, password);
    });
    expect(await service().login(ctx, { identifier: 'lan@spa.vn', password: PASSWORD })).toEqual({
      kind: 'invalid',
    });
    expect((await credentialOf(tenantId, ids.lan)).failedCount).toBe(0);
    expect((await audits(tenantId)).map((r) => [r.after.reason, r.object_id])).toEqual([
      ['tenant_suspended', null],
    ]);
  });

  it('stores the device label trimmed and cut to 80 characters, or none', async () => {
    const { tenantId, ctx } = await spa();
    const labels: [string, string | null][] = [
      [`  ${'đ'.repeat(200)}  `, 'đ'.repeat(80)],
      ['   ', null],
      [' iPhone · Safari ', 'iPhone · Safari'],
    ];
    for (const [deviceLabel, stored] of labels) {
      const out = await service().login(
        { ...ctx, deviceLabel },
        { identifier: 'lan@spa.vn', password: PASSWORD },
      );
      if (out.kind !== 'success') throw new Error('login failed');
      const [row] = await withTenant(tenantId, (tx) =>
        tx.select().from(userSessions).where(eq(userSessions.id, out.sessionId)),
      );
      expect(row!.deviceLabel).toBe(stored);
    }
  });

  it('bounds the argon2 queue and drops a waiter whose request was aborted', async () => {
    const slots = new Semaphore(1, 1);
    const first = await slots.acquire();
    const controller = new AbortController();
    const waiting = slots.acquire(controller.signal);
    await expect(slots.acquire()).rejects.toThrow(LoginBusyError); // queue full
    controller.abort();
    await expect(waiting).rejects.toThrow(LoginAbortedError);
    const next = slots.acquire(); // the aborted waiter left the queue: this one is next
    first();
    (await next)();
    await expect(slots.acquire(AbortSignal.abort())).rejects.toThrow(LoginAbortedError);

    const { tenantId, ctx } = await spa();
    verifySpy.mockClear();
    const aborted = service().login(
      { ...ctx, signal: AbortSignal.abort() },
      { identifier: 'lan@spa.vn', password: PASSWORD },
    );
    await expect(aborted).rejects.toThrow(LoginAbortedError);
    expect(verifySpy).not.toHaveBeenCalled();
    expect(await audits(tenantId)).toEqual([]);
    const key = new LoginLimiter(redis, auth).keyOf(tenantId, ctx.ip);
    expect(await redis.zcard(key)).toBe(0); // the reservation was forgiven
  });

  it('the image gives libuv more threads than argon2 may hold', () => {
    const dockerfile = readFileSync(
      fileURLToPath(new URL('../../../../deploy/docker/api.Dockerfile', import.meta.url)),
      'utf8',
    );
    const size = Number(/^ENV UV_THREADPOOL_SIZE=(\d+)$/m.exec(dockerfile)?.[1]);
    expect(size).toBeGreaterThan(ARGON2_CONCURRENCY);
    expect(ARGON2_QUEUE_MAX).toBe(64);
  });
});

describe('LoginService.login with the tenant login OTP (S1-11d)', () => {
  const resendLimit = { maxFailures: 3, windowSeconds: 900 };
  const withOtp = (channel: FakeOtpChannel, ipLimit = auth.ipLimit) => {
    const otp = new OtpService({
      limiter: new LoginLimiter(redis, { ...auth, ipLimit }, 'otp'),
      resendLimiter: new LoginLimiter(
        redis,
        { ...auth, ipLimit: { maxFailures: 3, windowSeconds: 900 } },
        'otp_resend',
      ),
      channel,
      audit: new AuditWriter(),
      auth,
    });
    return new LoginService({
      passwords,
      limiter: new LoginLimiter(redis, { ...auth, ipLimit }),
      audit: new AuditWriter(),
      auth,
      otp,
      otpUserLimiter: new LoginLimiter(redis, { ...auth, ipLimit: resendLimit }, 'otp_resend'),
    });
  };
  const setSettings = (tenantId: string, settings: unknown) =>
    withTenant(tenantId, (tx) =>
      tx.execute(sql`UPDATE tenants SET settings = ${JSON.stringify(settings)}::jsonb`),
    );
  const setMode = (tenantId: string, mode: unknown) =>
    withTenant(tenantId, (tx) =>
      tx
        .update(tenants)
        .set({
          settings: sql`jsonb_build_object('keep', 1, 'loginOtp', ${JSON.stringify(mode)}::jsonb)`,
        })
        .where(eq(tenants.id, tenantId)),
    );
  const counts = (tenantId: string) =>
    withTenant(tenantId, async (tx) => {
      const { rows } = await tx.execute<{ s: number; r: number; c: number }>(sql`SELECT
        (SELECT count(*) FROM user_sessions)::int AS s,
        (SELECT count(*) FROM refresh_tokens)::int AS r,
        (SELECT count(*) FROM otp_challenges)::int AS c`);
      return rows[0]!;
    });
  const lanLogin = { identifier: 'lan@spa.vn', password: PASSWORD };

  it.each([undefined, 'off'])(
    'behaves as before when loginOtp is %s: no channel call',
    async (mode) => {
      const { tenantId, ctx } = await spa();
      if (mode) await setMode(tenantId, mode);
      const channel = new FakeOtpChannel();
      const out = await withOtp(channel).login(ctx, lanLogin);
      expect(out.kind).toBe('success');
      expect(channel.deliveries).toHaveLength(0);
      expect(await counts(tenantId)).toMatchObject({ s: 1, c: 0 });
    },
  );

  it('on: right password gives otp_required, no session, audit or lockout reset; code only in the fake', async () => {
    const { tenantId, ids, ctx } = await spa();
    await setMode(tenantId, 'on');
    await withTenant(tenantId, (tx) =>
      tx.update(userCredentials).set({ failedCount: 2 }).where(eq(userCredentials.userId, ids.lan)),
    );
    const channel = new FakeOtpChannel();
    const out = await withOtp(channel).login(ctx, lanLogin);
    expect(out.kind).toBe('otp_required');
    if (out.kind !== 'otp_required') return;
    expect(await counts(tenantId)).toEqual({ s: 0, r: 0, c: 1 });
    expect(channel.deliveries).toHaveLength(1);
    expect(channel.last).toMatchObject({ challengeId: out.challengeId, userId: ids.lan });
    expect(await audits(tenantId)).toEqual([]);
    expect((await credentialOf(tenantId, ids.lan)).failedCount).toBe(2);
    expect(JSON.stringify(out)).not.toContain(channel.last!.code);
    expect(
      JSON.stringify(
        await withTenant(tenantId, (tx) => tx.execute(sql`SELECT * FROM otp_challenges`)),
      ),
    ).not.toContain(channel.last!.code);
  });

  it('on: wrong password keeps the lockout and limiter behaviour and sends nothing', async () => {
    const { tenantId, ids, ctx } = await spa();
    await setMode(tenantId, 'on');
    const channel = new FakeOtpChannel();
    const out = await withOtp(channel).login(ctx, { identifier: 'lan@spa.vn', password: 'wrong' });
    expect(out).toEqual({ kind: 'invalid' });
    expect((await credentialOf(tenantId, ids.lan)).failedCount).toBe(1);
    expect(channel.deliveries).toHaveLength(0);
    expect(await counts(tenantId)).toEqual({ s: 0, r: 0, c: 0 });
    expect((await audits(tenantId)).map((r) => r.action)).toEqual(['auth.login_failed']);
  });

  it.each([
    [
      'channel failure',
      () => withOtp(Object.assign(new FakeOtpChannel(), { failWith: new Error('down') })),
    ],
    ['no OTP service', () => service()],
  ])('on, %s: OtpChannelUnavailableError, no rows, no fallback', async (_name, build) => {
    const { tenantId, ctx } = await spa();
    await setMode(tenantId, 'on');
    await expect(build().login(ctx, lanLogin)).rejects.toBeInstanceOf(OtpChannelUnavailableError);
    expect(await counts(tenantId)).toEqual({ s: 0, r: 0, c: 0 });
    expect(await audits(tenantId)).toEqual([]);
  });

  it('the IP reservation is forgiven after a delivered code, kept when the channel is down', async () => {
    const { tenantId, ctx } = await spa();
    await setMode(tenantId, 'on');
    const key = new LoginLimiter(redis, auth).keyOf(tenantId, ctx.ip);
    expect((await withOtp(new FakeOtpChannel()).login(ctx, lanLogin)).kind).toBe('otp_required');
    expect(await redis.zcard(key)).toBe(0);
    const down = Object.assign(new FakeOtpChannel(), { failWith: new Error('down') });
    await expect(withOtp(down).login(ctx, lanLogin)).rejects.toBeInstanceOf(
      OtpChannelUnavailableError,
    );
    expect(await redis.zcard(key)).toBe(1);
  });

  it('the per-user send limiter answers rate_limited once exhausted; a failed send refunds it', async () => {
    const { tenantId, ctx } = await spa();
    await setMode(tenantId, 'on');
    const channel = new FakeOtpChannel();
    const login = withOtp(channel);
    for (let i = 0; i < resendLimit.maxFailures; i++) {
      expect((await login.login(ctx, lanLogin)).kind).toBe('otp_required');
    }
    const limited = await login.login(ctx, lanLogin);
    expect(limited.kind).toBe('rate_limited');
    expect(channel.deliveries).toHaveLength(resendLimit.maxFailures);
    const other = await spa();
    await setMode(other.tenantId, 'on');
    const down = Object.assign(new FakeOtpChannel(), { failWith: new Error('down') });
    // Refunded each time: never rate_limited, always the channel error.
    for (let i = 0; i < resendLimit.maxFailures + 1; i++) {
      await expect(withOtp(down).login(other.ctx, lanLogin)).rejects.toBeInstanceOf(
        OtpChannelUnavailableError,
      );
    }
  });

  it.each([
    ['empty object', {}, false],
    ['loginOtp null', { loginOtp: null }, false],
    ['loginOtp off', { loginOtp: 'off' }, false],
    ['loginOtp on', { loginOtp: 'on' }, true],
    ['loginOtp invalid string', { loginOtp: 'maybe' }, true],
    ['loginOtp number', { loginOtp: 0 }, true],
    ['loginOtp false', { loginOtp: false }, true],
  ])('tenant settings %s: OTP required is %s', async (_name, settings, required) => {
    const { tenantId, ctx } = await spa();
    await setSettings(tenantId, settings);
    const channel = new FakeOtpChannel();
    const out = await withOtp(channel).login(ctx, lanLogin);
    expect(out.kind).toBe(required ? 'otp_required' : 'success');
    expect(channel.deliveries).toHaveLength(required ? 1 : 0);
  });

  // The column's check forces an object, so the other shapes are only reachable here.
  it.each([
    [undefined, false],
    [null, false],
    ['off', true],
    ['', true],
    [[], true],
    [['off'], true],
    [0, true],
    [{ loginOtp: 'off', x: 1 }, false],
    [{ loginOtp: 'on' }, true],
  ])('otpRequiredBy(%j) is %s', (settings, required) => {
    expect(otpRequiredBy(settings)).toBe(required);
  });

  it('an invalid explicit setting is treated as on (never a bypass)', async () => {
    const { tenantId, ctx } = await spa();
    await setMode(tenantId, 'maybe');
    const channel = new FakeOtpChannel();
    expect((await withOtp(channel).login(ctx, lanLogin)).kind).toBe('otp_required');
  });

  it('verify completes the login; the setting is per tenant (A on, B off)', async () => {
    const a = await spa();
    const b = await spa();
    await setMode(a.tenantId, 'on');
    const channel = new FakeOtpChannel();
    const login = withOtp(channel);
    const outA = await login.login(a.ctx, lanLogin);
    expect(outA.kind).toBe('otp_required');
    expect((await login.login(b.ctx, lanLogin)).kind).toBe('success');
    expect(channel.deliveries).toHaveLength(1);
    expect(await counts(b.tenantId)).toEqual({ s: 1, r: 1, c: 0 });
    if (outA.kind !== 'otp_required') return;
    const verified = await new OtpService({
      limiter: new LoginLimiter(redis, auth, 'otp'),
      resendLimiter: new LoginLimiter(redis, auth, 'otp_resend'),
      channel,
      audit: new AuditWriter(),
      auth,
    }).verify(a.ctx, { challengeId: outA.challengeId, code: channel.last!.code });
    expect(verified.kind).toBe('success');
    expect(await counts(a.tenantId)).toMatchObject({ s: 1, r: 1 });
    expect((await audits(a.tenantId)).map((r) => [r.action, r.after.method])).toEqual([
      ['auth.login_succeeded', 'password_otp'],
    ]);
  });
});
