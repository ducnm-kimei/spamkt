// OTP verification (S1-11c) on the Compose Postgres and Redis: only a right code issues a session,
// exactly once; wrong codes commit their counter; dead, foreign, stale and unknown challenges are
// all `invalid`; limits are checked first and fail closed; audits and rows hold no secret.
import { OTP_MAX_ATTEMPTS, OTP_MAX_RESENDS } from '@spamkt/shared';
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
import { LoginAbortedError } from '../../src/modules/auth/login.service.js';
import { OtpChannelError, OtpChannelUnavailableError } from '../../src/modules/auth/otp-channel.js';
import { digestOtpCode, otpDigestKey } from '../../src/modules/auth/otp-crypto.js';
import {
  lockLoginCredential,
  savePasswordHash,
} from '../../src/modules/auth/credentials.repository.js';
import {
  createOtpChallenge,
  readOtpChallenge,
  retireUserOtpChallenges,
} from '../../src/modules/auth/otp.repository.js';
import { OtpService } from '../../src/modules/auth/otp.service.js';
import { verifyAccessToken } from '../../src/modules/auth/token.service.js';
import { loadApiConfig, redisOptions } from '../../src/platform/config/config.module.js';
import { closeDatabase, withPlatformTenant, withTenant } from '../../src/platform/db/index.js';
import { FakeOtpChannel } from '../support/fake-otp-channel.js';
import { createProvisionedTenantId } from '../support/provisioned-tenant-fixture.js';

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
const resendLimit = { maxFailures: OTP_MAX_RESENDS, windowSeconds: 900 };
const resendLimiter = (limit = resendLimit) =>
  new LoginLimiter(redis, { ...auth, ipLimit: limit }, 'otp_resend');
const service = (
  ipLimit = auth.ipLimit,
  audit = new AuditWriter(),
  channel = new FakeOtpChannel(),
  resend = resendLimit,
) =>
  new OtpService({
    limiter: new LoginLimiter(redis, { ...auth, ipLimit }, 'otp'),
    resendLimiter: resendLimiter(resend),
    channel,
    audit,
    auth,
  });

beforeAll(() => redis.connect());
afterAll(async () => {
  await redis.quit();
  await closeDatabase();
});

/** A tenant with an active user, a credential and an open challenge for CODE. */
async function setup(opts: { ttl?: string } = {}) {
  const tenantId = await createProvisionedTenantId('Spa otp service');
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
// Without provision_tenant's own audit row (platform.tenant.created) of the provisioned tenant.
const audits = (tenantId: string) =>
  withTenant(tenantId, async (tx) => {
    const { rows } = await tx.execute<{ action: string; object_id: string | null; after: unknown }>(
      sql`SELECT action, object_id, after FROM audit_logs
         WHERE action <> 'platform.tenant.created' ORDER BY created_at, id`,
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

  it('an abort before the commit rolls the consumption and session back', async () => {
    const t = await setup();
    const gone = new AbortController();
    gone.abort();
    await expect(
      service().verify(
        { ...t.ctx, signal: gone.signal },
        { challengeId: t.challengeId, code: CODE },
      ),
    ).rejects.toBeInstanceOf(LoginAbortedError);
    expect((await state(t.tenantId, t.challengeId))?.consumedAt).toBeNull();
    expect(await sessions(t.tenantId)).toHaveLength(0);
    expect(await audits(t.tenantId)).toHaveLength(0);
    // the same code still works for a client that stays
    const out = await service().verify(t.ctx, { challengeId: t.challengeId, code: CODE });
    expect(out.kind).toBe('success');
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
      resendLimiter: resendLimiter(),
      channel: new FakeOtpChannel(),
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
      resendLimiter: resendLimiter(),
      channel: new FakeOtpChannel(),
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

/** Code the fake delivered last, plus the service that delivered it. */
const issued = async (t: Awaited<ReturnType<typeof setup>>, channel: FakeOtpChannel) => {
  return withTenant(t.tenantId, (tx) =>
    service(auth.ipLimit, new AuditWriter(), channel).issue(tx, {
      tenantId: t.tenantId,
      userId: t.userId,
    }),
  );
};

describe('OtpService.issue', () => {
  it('stores only a digest, delivers the code through the channel and returns id and expiry', async () => {
    const t = await setup();
    const ch = new FakeOtpChannel();
    const out = await issued(t, ch);
    expect(Object.keys(out).sort()).toEqual(['challengeId', 'expiresAt']);
    expect(ch.deliveries).toHaveLength(1);
    expect(ch.last).toMatchObject({ tenantId: t.tenantId, userId: t.userId });
    expect(ch.last?.code).toMatch(/^[0-9]{6}$/);
    const row = await state(t.tenantId, out.challengeId);
    expect(row).toMatchObject({ live: true, resendCount: 0, channel: 'fake' });
    expect(row?.codeHash.toString('hex')).not.toContain(ch.last!.code);
    expect(await state(t.tenantId, t.challengeId)).toBeUndefined(); // earlier step superseded
    // the issued code completes the login
    const ok = await service().verify(t.ctx, { challengeId: out.challengeId, code: ch.last!.code });
    expect(ok.kind).toBe('success');
    expect(JSON.stringify(await audits(t.tenantId))).not.toContain(ch.last!.code);
  });

  it('issue() binds the hash of the locked credential row, whatever the caller thinks', async () => {
    const t = await setup();
    const ch = new FakeOtpChannel();
    await withTenant(t.tenantId, (tx) =>
      tx
        .update(userCredentials)
        .set({ passwordHash: `${HASH}z` })
        .where(eq(userCredentials.userId, t.userId)),
    );
    const out = await issued(t, ch);
    const row = await state(t.tenantId, out.challengeId);
    const expected = digestOtpCode(
      key,
      {
        tenantId: t.tenantId,
        userId: t.userId,
        challengeId: out.challengeId,
        sessionDraftId: row!.sessionDraftId,
        credentialHash: `${HASH}z`,
        resendCount: 0,
      },
      ch.last!.code,
    );
    expect(row!.codeHash.equals(expected)).toBe(true);
  });

  it('a channel failure rolls the whole transaction back and surfaces the typed error', async () => {
    const t = await setup();
    const ch = new FakeOtpChannel();
    ch.failWith = new OtpChannelError('secret-destination 0900000000');
    const err = await issued(t, ch).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(OtpChannelError);
    expect((err as Error).message).not.toContain('0900000000');
    expect((await state(t.tenantId, t.challengeId))?.live).toBe(true); // nothing superseded
    const count = await withTenant(
      t.tenantId,
      async (tx) =>
        (await tx.execute<{ n: number }>(sql`SELECT count(*)::int AS n FROM otp_challenges`))
          .rows[0]!.n,
    );
    expect(count).toBe(1);
  });
});

describe('OtpService.resend', () => {
  /** A fresh challenge issued through the fake, so the delivered code is known. */
  async function open() {
    const t = await setup();
    const ch = new FakeOtpChannel();
    const out = await issued(t, ch);
    return {
      ...t,
      ch,
      challengeId: out.challengeId,
      svc: service(auth.ipLimit, new AuditWriter(), ch, { maxFailures: 100, windowSeconds: 900 }),
    };
  }

  it('rotates the code: the old one dies, the new one logs in, attempts are kept', async () => {
    const t = await open();
    const first = t.ch.last!.code;
    await t.svc.verify(t.ctx, { challengeId: t.challengeId, code: '999999' });
    const out = await t.svc.resend(t.ctx, { challengeId: t.challengeId });
    expect(out.kind).toBe('sent');
    expect(t.ch.deliveries).toHaveLength(2);
    const row = await state(t.tenantId, t.challengeId);
    expect(row).toMatchObject({ resendCount: 1, attempts: 1 });
    const second = t.ch.last!.code;
    if (first !== second) {
      expect(await t.svc.verify(t.ctx, { challengeId: t.challengeId, code: first })).toEqual({
        kind: 'invalid',
      });
    }
    expect((await t.svc.verify(t.ctx, { challengeId: t.challengeId, code: second })).kind).toBe(
      'success',
    );
    const text = JSON.stringify(await audits(t.tenantId));
    for (const c of [first, second]) expect(text).not.toContain(c);
  });

  it('allows three resends per challenge, then OTP_RESEND_LIMIT (no delivery)', async () => {
    const t = await open();
    for (let i = 0; i < OTP_MAX_RESENDS; i++) {
      expect((await t.svc.resend({ ...t.ctx, ip: freshIp() }, t)).kind).toBe('sent');
    }
    const n = t.ch.deliveries.length;
    expect(await t.svc.resend({ ...t.ctx, ip: freshIp() }, t)).toEqual({ kind: 'resend_limit' });
    expect(t.ch.deliveries).toHaveLength(n);
  });

  it('parallel resends rotate exactly once per slot and never exceed the cap', async () => {
    const t = await open();
    const outs = await Promise.all(
      Array.from({ length: 6 }, () => t.svc.resend({ ...t.ctx, ip: freshIp() }, t)),
    );
    const kinds = outs.map((o) => o.kind);
    expect(kinds.filter((k) => k === 'sent').length).toBe(OTP_MAX_RESENDS);
    expect(kinds.filter((k) => k === 'resend_limit').length).toBe(6 - OTP_MAX_RESENDS);
    expect((await state(t.tenantId, t.challengeId))?.resendCount).toBe(OTP_MAX_RESENDS);
    expect(t.ch.deliveries).toHaveLength(1 + OTP_MAX_RESENDS);
    // the last delivered code is the live one
    const last = t.ch.last!.code;
    expect((await t.svc.verify(t.ctx, { challengeId: t.challengeId, code: last })).kind).toBe(
      'success',
    );
  });

  it('the per-user window holds across fresh challenges and refuses before database work', async () => {
    const t = await open();
    const strict = service(auth.ipLimit, new AuditWriter(), t.ch);
    for (let i = 0; i < OTP_MAX_RESENDS; i++) await strict.resend({ ...t.ctx, ip: freshIp() }, t);
    const fresh = await issued(t, t.ch); // a new password step does not reset the budget
    const refused = await strict.resend(
      { ...t.ctx, ip: freshIp() },
      { challengeId: fresh.challengeId },
    );
    expect(refused.kind).toBe('rate_limited');
    expect((await state(t.tenantId, fresh.challengeId))?.resendCount).toBe(0);
    const down = new OtpService({
      limiter: new LoginLimiter(redis, auth, 'otp'),
      resendLimiter: {
        admitUser: () => Promise.reject(new LoginLimiterError()),
        forgive: () => Promise.resolve(true),
      },
      channel: t.ch,
      audit: new AuditWriter(),
      auth,
    });
    await expect(down.resend(t.ctx, { challengeId: fresh.challengeId })).rejects.toThrow(
      LoginLimiterError,
    );
  });

  it('a delivery failure rolls the rotation back', async () => {
    const t = await open();
    const before = await state(t.tenantId, t.challengeId);
    t.ch.failWith = new OtpChannelError('down');
    await expect(t.svc.resend(t.ctx, t)).rejects.toBeInstanceOf(OtpChannelError);
    const after = await state(t.tenantId, t.challengeId);
    expect(after?.resendCount).toBe(0);
    expect(after?.codeHash.equals(before!.codeHash)).toBe(true);
  });

  it('answers alike for unknown, foreign, dead and stale challenges and touches no other tenant', async () => {
    const a = await open();
    const b = await open();
    expect(await a.svc.resend(b.ctx, a)).toEqual({ kind: 'invalid' }); // a's id on b's host
    expect(await a.svc.resend(a.ctx, { challengeId: uuidv7() })).toEqual({ kind: 'invalid' });
    expect((await state(a.tenantId, a.challengeId))?.resendCount).toBe(0);
    await withTenant(a.tenantId, async (tx) => {
      await lockLoginCredential(tx, a.userId);
      await savePasswordHash(tx, a.userId, `${HASH}x`);
      await retireUserOtpChallenges(tx, a.tenantId, a.userId);
    });
    expect(await a.svc.resend(a.ctx, a)).toEqual({ kind: 'invalid' });
    expect((await state(a.tenantId, a.challengeId))?.resendCount).toBe(0);
    for (let i = 0; i < OTP_MAX_ATTEMPTS; i++) {
      await b.svc.verify(b.ctx, { challengeId: b.challengeId, code: '999999' });
    }
    expect(await b.svc.resend(b.ctx, b)).toEqual({ kind: 'invalid' }); // exhausted
  });

  it('delivers nothing for a suspended tenant, a disabled user or a locked account', async () => {
    const s = await open();
    await withPlatformTenant(s.tenantId, (tx) =>
      tx.update(tenants).set({ status: 'suspended' }).where(eq(tenants.id, s.tenantId)),
    );
    const d = await open();
    await withTenant(d.tenantId, (tx) =>
      tx
        .update(users)
        .set({ status: 'disabled', disabledAt: new Date() })
        .where(eq(users.id, d.userId)),
    );
    const l = await open();
    await withTenant(l.tenantId, (tx) =>
      tx
        .update(userCredentials)
        .set({ lockedUntil: sql`now() + interval '1 hour'`, lockoutLevel: 1 })
        .where(eq(userCredentials.userId, l.userId)),
    );
    for (const [t, reason] of [
      [s, 'tenant_suspended'],
      [d, 'disabled'],
      [l, 'locked'],
    ] as const) {
      expect(await t.svc.resend(t.ctx, t)).toEqual({ kind: 'invalid' });
      expect(t.ch.deliveries).toHaveLength(1);
      expect((await audits(t.tenantId)).at(-1)).toMatchObject({
        action: 'auth.login_failed',
        after: { method: 'password_otp', reason },
      });
    }
  });

  it('an unavailable channel refuses before the user budget is spent', async () => {
    const t = await open();
    const off = new FakeOtpChannel();
    Object.defineProperty(off, 'available', { value: false });
    // One-slot IP window: the refusal must give the IP reservation back, or the retry is a 429.
    const svc = service({ maxFailures: 1, windowSeconds: 900 }, new AuditWriter(), off);
    for (let i = 0; i < 3; i++) {
      await expect(svc.resend(t.ctx, t)).rejects.toBeInstanceOf(OtpChannelUnavailableError);
    }
    expect((await state(t.tenantId, t.challengeId))?.resendCount).toBe(0);
  });
  it('a hung channel is cut at the timeout: typed error, rollback, locks released', async () => {
    const t = await open();
    const hung = new FakeOtpChannel();
    hung.deliver = () => new Promise<void>(() => {});
    const svc = new OtpService({
      limiter: new LoginLimiter(redis, auth, 'otp'),
      resendLimiter: resendLimiter({ maxFailures: 100, windowSeconds: 900 }),
      channel: hung,
      audit: new AuditWriter(),
      auth,
      deliveryTimeoutMs: 50,
    });
    await expect(svc.resend(t.ctx, t)).rejects.toBeInstanceOf(OtpChannelUnavailableError);
    expect((await state(t.tenantId, t.challengeId))?.resendCount).toBe(0);
    // the locks are free again
    expect((await t.svc.resend({ ...t.ctx, ip: freshIp() }, t)).kind).toBe('sent');
  });

  it('refunds both reservations unless a code was sent', async () => {
    const t = await open();
    const user = new LoginLimiter(redis, { ...auth, ipLimit: resendLimit }, 'otp_resend');
    const ipLim = new LoginLimiter(
      redis,
      { ...auth, ipLimit: { maxFailures: 1, windowSeconds: 900 } },
      'otp',
    );
    const mk = (ch = t.ch) =>
      new OtpService({
        limiter: ipLim,
        resendLimiter: user,
        channel: ch,
        audit: new AuditWriter(),
        auth,
      });
    const svc = mk();
    // failure: nothing consumed, so the single-slot IP window admits the same address again
    t.ch.failWith = new OtpChannelError('down');
    const ctx = { ...t.ctx, ip: freshIp() };
    await expect(svc.resend(ctx, t)).rejects.toBeInstanceOf(OtpChannelUnavailableError);
    t.ch.failWith = undefined;
    expect((await svc.resend(ctx, t)).kind).toBe('sent'); // IP + user budget were refunded
    // the success keeps the user slot (OTP_MAX_RESENDS - 1 left after the failed one was refunded)
    for (let i = 1; i < OTP_MAX_RESENDS; i++) {
      expect((await svc.resend({ ...t.ctx, ip: freshIp() }, t)).kind).toBe('sent');
    }
    // capped challenge: refused, and both tickets are given back (the user window is full of sent ones)
    const before = t.ch.deliveries.length;
    expect((await svc.resend({ ...t.ctx, ip: freshIp() }, t)).kind).toBe('rate_limited');
    expect(t.ch.deliveries).toHaveLength(before);
  });

  it('a password change retires the challenge: resend and verify both answer invalid', async () => {
    const t = await open();
    const code = t.ch.last!.code;
    // a writer whose transaction started BEFORE the challenge existed and commits after it
    let started!: () => void;
    let proceed!: () => void;
    const hasStarted = new Promise<void>((r) => (started = r));
    const mayProceed = new Promise<void>((r) => (proceed = r));
    const writer = withTenant(t.tenantId, async (tx) => {
      await tx.execute(sql`SELECT now()`); // transaction clock fixed here
      started();
      await mayProceed;
      await lockLoginCredential(tx, t.userId);
      await savePasswordHash(tx, t.userId, `${HASH}y`);
      await retireUserOtpChallenges(tx, t.tenantId, t.userId);
    });
    await hasStarted;
    const fresh = await issued(t, t.ch); // committed after the writer's start
    proceed();
    await writer;
    expect((await state(t.tenantId, fresh.challengeId))?.live).toBe(false);
    const fcode = t.ch.last!.code;
    expect(await t.svc.resend({ ...t.ctx, ip: freshIp() }, fresh)).toEqual({ kind: 'invalid' });
    expect(
      await t.svc.verify(
        { ...t.ctx, ip: freshIp() },
        { challengeId: fresh.challengeId, code: fcode },
      ),
    ).toEqual({ kind: 'invalid' });
    expect(await t.svc.resend({ ...t.ctx, ip: freshIp() }, t)).toEqual({ kind: 'invalid' });
    expect(
      await t.svc.verify({ ...t.ctx, ip: freshIp() }, { challengeId: t.challengeId, code }),
    ).toEqual({
      kind: 'invalid',
    });
    expect(await sessions(t.tenantId)).toHaveLength(0);
  });
});
