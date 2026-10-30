// OTP verification (S1-11c) on the Compose Postgres and Redis: only a right code issues a session,
// exactly once; wrong codes commit their counter; dead, foreign, stale and unknown challenges are
// all `invalid`; limits are checked first and fail closed; audits and rows hold no secret.
import { OTP_MAX_ATTEMPTS } from '@spamkt/shared';
import { eq, sql } from 'drizzle-orm';
import { Redis } from 'ioredis';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { tenants, userCredentials, users, userSessions } from '../../src/db/schema/index.js';
import { AuditWriter } from '../../src/modules/audit/audit-writer.js';
import {
  AUTH_REDIS_OPTIONS,
  LoginLimiter,
  LoginLimiterError,
} from '../../src/modules/auth/login-limiter.js';
import { digestOtpCode, otpDigestKey } from '../../src/modules/auth/otp-crypto.js';
import { createOtpChallenge, readOtpChallenge } from '../../src/modules/auth/otp.repository.js';
import { OtpService } from '../../src/modules/auth/otp.service.js';
import { verifyAccessToken } from '../../src/modules/auth/token.service.js';
import { loadApiConfig, redisOptions } from '../../src/platform/config/config.module.js';
import { closeDatabase, withPlatformTenant, withTenant } from '../../src/platform/db/index.js';
import { createTestTenant } from '../support/tenant-fixture.js';

const config = loadApiConfig({ ...process.env, NODE_ENV: 'test' });
const auth = config.auth!;
const redis = new Redis({
  ...redisOptions(config.redis),
  ...AUTH_REDIS_OPTIONS,
  lazyConnect: true,
});
const key = otpDigestKey(auth.jwtSecret);
const CODE = '012345';
const HASH = '$argon2id$v=19$m=19456,t=2,p=1$c2FsdHNhbHQ$aGFzaGhhc2hoYXNoaGFzaA';
let ipSeq = 1;
const freshIp = () => `198.51.100.${ipSeq++ % 250}`;
const service = (ipLimit = auth.ipLimit, audit = new AuditWriter()) =>
  new OtpService({ limiter: new LoginLimiter(redis, { ...auth, ipLimit }, 'otp'), audit, auth });

beforeAll(() => redis.connect());
afterAll(async () => {
  await redis.quit();
  await closeDatabase();
});

/** A tenant with an active user, a credential and an open challenge for CODE. */
async function setup(opts: { ttl?: string } = {}) {
  const tenantId = await createTestTenant('Spa otp service');
  const userId = uuidv7();
  await withTenant(tenantId, async (tx) => {
    await tx.insert(users).values({
      id: userId,
      tenantId,
      fullName: 'Lan',
      email: 'lan@spa.vn',
      status: 'active',
    });
    await tx.insert(userCredentials).values({ tenantId, userId, passwordHash: HASH });
  });
  const challengeId = uuidv7();
  const draft = uuidv7();
  const digest = digestOtpCode(
    key,
    { tenantId, userId, challengeId, sessionDraftId: draft, credentialHash: HASH, resendCount: 0 },
    CODE,
  );
  await withTenant(tenantId, async (tx) => {
    if (!opts.ttl) {
      await createOtpChallenge(tx, {
        tenantId,
        userId,
        id: challengeId,
        sessionDraftId: draft,
        digest,
        channel: 'fake',
      });
      return;
    }
    // Born one millisecond ahead is the shortest the CHECKs allow; the database then sleeps.
    await tx.execute(sql`INSERT INTO otp_challenges
      (id, tenant_id, user_id, session_draft_id, code_hash, channel, expires_at)
      VALUES (${challengeId}, ${tenantId}, ${userId}, ${draft}, ${digest}, 'fake',
        now() + ${opts.ttl}::interval)`);
    await tx.execute(sql`SELECT pg_sleep(0.01)`);
  });
  return { tenantId, userId, challengeId, ctx: { tenantId, ip: freshIp(), deviceLabel: 'iPhone' } };
}
const state = (tenantId: string, challengeId: string) =>
  withTenant(tenantId, (tx) => readOtpChallenge(tx, tenantId, challengeId, false));
const sessions = (tenantId: string) => withTenant(tenantId, (tx) => tx.select().from(userSessions));
const audits = (tenantId: string) =>
  withTenant(tenantId, async (tx) => {
    const { rows } = await tx.execute<{ action: string; object_id: string | null; after: unknown }>(
      sql`SELECT action, object_id, after FROM audit_logs ORDER BY created_at, id`,
    );
    return rows;
  });

describe('OtpService.verify', () => {
  it('a right code issues exactly one session, tokens and one success audit', async () => {
    const t = await setup();
    const out = await service().verify(t.ctx, { challengeId: t.challengeId, code: CODE });
    expect(out.kind).toBe('success');
    if (out.kind !== 'success') return;
    expect(out.userId).toBe(t.userId);
    expect((await verifyAccessToken(auth, out.accessToken)).sid).toBe(out.sessionId);
    expect(await sessions(t.tenantId)).toHaveLength(1);
    expect((await state(t.tenantId, t.challengeId))?.consumedAt).not.toBeNull();
    const log = await audits(t.tenantId);
    expect(log.map((r) => r.action)).toEqual(['auth.login_succeeded']);
    expect(log[0]!.after).toMatchObject({ method: 'password_otp' });
    const [user] = await withTenant(t.tenantId, (tx) =>
      tx.select().from(users).where(eq(users.id, t.userId)),
    );
    expect(user!.lastLoginAt).not.toBeNull();
    // replay: nothing more is issued
    expect(await service().verify(t.ctx, { challengeId: t.challengeId, code: CODE })).toEqual({
      kind: 'invalid',
    });
    expect(await sessions(t.tenantId)).toHaveLength(1);
  });

  it('concurrent verification of one challenge issues exactly one session', async () => {
    const t = await setup();
    const outs = await Promise.all(
      Array.from({ length: 6 }, () =>
        service().verify({ ...t.ctx, ip: freshIp() }, { challengeId: t.challengeId, code: CODE }),
      ),
    );
    expect(outs.filter((o) => o.kind === 'success')).toHaveLength(1);
    expect(outs.filter((o) => o.kind === 'invalid')).toHaveLength(5);
    expect(await sessions(t.tenantId)).toHaveLength(1);
  });

  it('a wrong code commits its counter, audits otp_failed without the code, then five end it', async () => {
    const t = await setup();
    const svc = service();
    const wrong = { challengeId: t.challengeId, code: '999999' };
    expect(await svc.verify(t.ctx, wrong)).toEqual({ kind: 'invalid' });
    expect((await state(t.tenantId, t.challengeId))?.attempts).toBe(1);
    for (let i = 1; i < OTP_MAX_ATTEMPTS; i++) await svc.verify(t.ctx, wrong);
    const dead = await state(t.tenantId, t.challengeId);
    expect(dead?.attempts).toBe(OTP_MAX_ATTEMPTS);
    expect(dead?.live).toBe(false);
    expect(await svc.verify(t.ctx, { challengeId: t.challengeId, code: CODE })).toEqual({
      kind: 'invalid',
    });
    expect(await sessions(t.tenantId)).toHaveLength(0);
    const log = await audits(t.tenantId);
    expect(log).toHaveLength(OTP_MAX_ATTEMPTS);
    expect(log[0]).toMatchObject({
      action: 'auth.login_failed',
      object_id: t.userId,
      after: { method: 'password_otp', reason: 'otp_failed' },
    });
    const text = JSON.stringify(log);
    for (const secret of ['999999', CODE, t.challengeId]) expect(text).not.toContain(secret);
  });

  it('answers alike for unknown, foreign, expired and stale challenges and never touches another tenant', async () => {
    const a = await setup();
    const b = await setup();
    const body = { challengeId: a.challengeId, code: CODE };
    expect(await service().verify(b.ctx, body)).toEqual({ kind: 'invalid' }); // a's id on b's host
    expect(await service().verify(a.ctx, { ...body, challengeId: uuidv7() })).toEqual({
      kind: 'invalid',
    });
    expect((await state(a.tenantId, a.challengeId))?.attempts).toBe(0);
    const old = await setup({ ttl: '1 millisecond' });
    expect(await service().verify(old.ctx, { challengeId: old.challengeId, code: CODE })).toEqual({
      kind: 'invalid',
    });
    // a new password hash (reset or change) invalidates the outstanding code
    await withTenant(a.tenantId, (tx) =>
      tx
        .update(userCredentials)
        .set({ passwordHash: `${HASH}x` })
        .where(eq(userCredentials.userId, a.userId)),
    );
    expect(await service().verify(a.ctx, body)).toEqual({ kind: 'invalid' });
    expect(await sessions(a.tenantId)).toHaveLength(0);
  });

  it('issues nothing for a suspended tenant, a disabled user or a locked account', async () => {
    const suspended = await setup();
    await withPlatformTenant(suspended.tenantId, (tx) =>
      tx.update(tenants).set({ status: 'suspended' }).where(eq(tenants.id, suspended.tenantId)),
    );
    const disabled = await setup();
    await withTenant(disabled.tenantId, (tx) =>
      tx
        .update(users)
        .set({ status: 'disabled', disabledAt: new Date() })
        .where(eq(users.id, disabled.userId)),
    );
    const locked = await setup();
    await withTenant(locked.tenantId, (tx) =>
      tx
        .update(userCredentials)
        .set({ lockedUntil: sql`now() + interval '1 hour'`, lockoutLevel: 1 })
        .where(eq(userCredentials.userId, locked.userId)),
    );
    const cases = [
      [suspended, 'tenant_suspended', undefined],
      [disabled, 'disabled', disabled.userId],
      [locked, 'locked', locked.userId],
    ] as const;
    for (const [t, reason, objectId] of cases) {
      // a wrong code too: the account state decides the audited reason, nothing is counted
      for (const code of [CODE, '999999']) {
        expect(await service().verify(t.ctx, { challengeId: t.challengeId, code })).toEqual({
          kind: 'invalid',
        });
      }
      expect(await sessions(t.tenantId)).toHaveLength(0);
      expect((await state(t.tenantId, t.challengeId))?.attempts).toBe(0);
      const log = await audits(t.tenantId);
      expect(log.length).toBeGreaterThan(0);
      for (const row of log) {
        expect(row).toMatchObject({
          action: 'auth.login_failed',
          object_id: objectId ?? null,
          after: { method: 'password_otp', reason },
        });
      }
    }
  });

  it('a right code resets the credential lockout state', async () => {
    const t = await setup();
    await withTenant(t.tenantId, (tx) =>
      tx
        .update(userCredentials)
        .set({ failedCount: 3, lockoutLevel: 1 })
        .where(eq(userCredentials.userId, t.userId)),
    );
    expect((await service().verify(t.ctx, { challengeId: t.challengeId, code: CODE })).kind).toBe(
      'success',
    );
    const [cred] = await withTenant(t.tenantId, (tx) =>
      tx.select().from(userCredentials).where(eq(userCredentials.userId, t.userId)),
    );
    expect(cred).toMatchObject({ failedCount: 0, lockoutLevel: 0, lockedUntil: null });
  });

  it('a malformed or dead challenge id spends no limiter capacity', async () => {
    const t = await setup();
    const spent: string[] = [];
    const spy = new OtpService({
      limiter: {
        admit: () => (spent.push('ip'), Promise.reject(new Error('spent'))),
        admitUser: () => (spent.push('user'), Promise.reject(new Error('spent'))),
        forgive: () => Promise.resolve(true),
      },
      audit: new AuditWriter(),
      auth,
    });
    expect(await spy.verify(t.ctx, { challengeId: 'not-a-uuid', code: CODE })).toEqual({
      kind: 'invalid',
    });
    expect(spent).toEqual([]);
    // consumed challenge: the IP window is read, the per-user window is not
    await service().verify(t.ctx, { challengeId: t.challengeId, code: CODE });
    await expect(spy.verify(t.ctx, { challengeId: t.challengeId, code: CODE })).rejects.toThrow(
      'spent',
    );
    expect(spent).toEqual(['ip']);
  });

  it('refuses at the per-user limit (429 type) and forgives both tickets on success', async () => {
    const t = await setup();
    const svc = service({ maxFailures: 2, windowSeconds: 600 });
    const wrong = { challengeId: t.challengeId, code: '999999' };
    // distinct IPs: only the user window can refuse
    expect((await svc.verify({ ...t.ctx, ip: freshIp() }, wrong)).kind).toBe('invalid');
    expect((await svc.verify({ ...t.ctx, ip: freshIp() }, wrong)).kind).toBe('invalid');
    const refused = await svc.verify({ ...t.ctx, ip: freshIp() }, wrong);
    expect(refused.kind).toBe('rate_limited');
    // forgiveness: with a fresh user, three successful cycles from one IP (limit 2) never block,
    // so both the IP and the user ticket were forgiven each time
    const u = await setup();
    for (let i = 0; i < 3; i++) {
      const id = i === 0 ? u.challengeId : uuidv7();
      if (i > 0) {
        const draft = uuidv7();
        const digest = digestOtpCode(
          key,
          {
            tenantId: u.tenantId,
            userId: u.userId,
            challengeId: id,
            sessionDraftId: draft,
            credentialHash: HASH,
            resendCount: 0,
          },
          CODE,
        );
        await withTenant(u.tenantId, (tx) =>
          createOtpChallenge(tx, {
            tenantId: u.tenantId,
            userId: u.userId,
            id,
            sessionDraftId: draft,
            digest,
            channel: 'fake',
          }),
        );
      }
      const out = await svc.verify(u.ctx, { challengeId: id, code: CODE });
      expect(out.kind).toBe('success');
    }
  });

  it('refuses at the limiter first (429, no database work) and fails closed when Redis fails', async () => {
    const t = await setup();
    const svc = service({ maxFailures: 1, windowSeconds: 600 });
    const wrong = { challengeId: t.challengeId, code: '999999' };
    expect((await svc.verify(t.ctx, wrong)).kind).toBe('invalid');
    const refused = await svc.verify(t.ctx, { challengeId: t.challengeId, code: CODE });
    expect(refused.kind).toBe('rate_limited');
    expect((await state(t.tenantId, t.challengeId))?.attempts).toBe(1); // the right code was not tried
    const down = new OtpService({
      limiter: {
        admit: () => Promise.reject(new LoginLimiterError()),
        admitUser: () => Promise.reject(new LoginLimiterError()),
        forgive: () => Promise.resolve(true),
      },
      audit: new AuditWriter(),
      auth,
    });
    await expect(down.verify(t.ctx, { challengeId: t.challengeId, code: CODE })).rejects.toThrow(
      LoginLimiterError,
    );
  });

  it('rolls consumption and session back when the success audit fails', async () => {
    const t = await setup();
    const broken = Object.assign(new AuditWriter(), {
      record: () => Promise.reject(new Error('audit down')),
    });
    await expect(
      service(auth.ipLimit, broken).verify(t.ctx, { challengeId: t.challengeId, code: CODE }),
    ).rejects.toThrow('audit down');
    expect((await state(t.tenantId, t.challengeId))?.live).toBe(true);
    expect(await sessions(t.tenantId)).toHaveLength(0);
    const again = await service().verify(t.ctx, { challengeId: t.challengeId, code: CODE });
    expect(again.kind).toBe('success');
  });
});
