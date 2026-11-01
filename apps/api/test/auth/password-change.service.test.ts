// Self-service password change (S1-09d) as spa_app under RLS: other sessions revoked and the current
// one kept, atomic audit + outbox without secrets, wrong / weak / reused passwords, lockout counting,
// two concurrent changes (exactly one wins), a concurrent disable, a dead current session, tenant
// isolation.
import { eq, sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const noRow = vi.hoisted(() => ({ on: false }));
vi.mock('../../src/modules/auth/credentials.repository.js', async (importOriginal) => {
  const real =
    await importOriginal<typeof import('../../src/modules/auth/credentials.repository.js')>();
  return {
    ...real,
    savePasswordHash: (...a: Parameters<typeof real.savePasswordHash>) =>
      noRow.on ? Promise.resolve(false) : real.savePasswordHash(...a),
  };
});
import { userCredentials, users, userSessions } from '../../src/db/schema/index.js';
import { AuditWriter } from '../../src/modules/audit/audit-writer.js';
import { createOtpChallenge, readOtpChallenge } from '../../src/modules/auth/otp.repository.js';
import { PasswordChangeService } from '../../src/modules/auth/password-change.service.js';
import { PasswordService } from '../../src/modules/auth/password.service.js';
import { createSession } from '../../src/modules/auth/sessions.repository.js';
import { generateRefreshToken } from '../../src/modules/auth/token.service.js';
import { loadApiConfig } from '../../src/platform/config/config.module.js';
import { closeDatabase, withTenant } from '../../src/platform/db/index.js';
import { createProvisionedTenantId } from '../support/provisioned-tenant-fixture.js';

const auth = loadApiConfig({ ...process.env, NODE_ENV: 'test' }).auth!;
const passwords = new PasswordService();
const service = new PasswordChangeService({
  passwords,
  audit: new AuditWriter(),
  lockout: auth.lockout,
});
const LIFETIMES = { idleSeconds: 3600, absoluteSeconds: 86_400 };
const OLD = 'Mật khẩu cũ 12345';
const NEW = 'Mật khẩu mới 67890';
let HASH = '';
beforeAll(async () => {
  HASH = await passwords.hash(OLD);
});
afterAll(closeDatabase);

const outcome = (p: Promise<unknown>) =>
  p.then(
    () => 'ok',
    (e: { getStatus?: () => number; code?: string }) => `${e.getStatus?.()} ${e.code}`,
  );

async function fixture() {
  const tenantId = await createProvisionedTenantId('Spa password');
  const userId = uuidv7();
  const otherUser = uuidv7();
  const s = { cur: '', a: '', b: '', other: '' };
  await withTenant(tenantId, async (tx) => {
    await tx.insert(users).values([
      { id: userId, tenantId, fullName: 'Lan', email: 'lan@spa.vn', status: 'active' },
      { id: otherUser, tenantId, fullName: 'Mai', email: 'mai@spa.vn', status: 'active' },
    ]);
    await tx.insert(userCredentials).values({
      tenantId,
      userId,
      passwordHash: HASH,
      failedCount: 2,
      lockoutLevel: 1,
    });
    const make = async (uid: string) =>
      (
        await createSession(
          tx,
          { userId: uid, refreshTokenDigest: generateRefreshToken().digest },
          LIFETIMES,
        )
      ).sessionId;
    s.cur = await make(userId);
    s.a = await make(userId);
    s.b = await make(userId);
    s.other = await make(otherUser);
  });
  const req = (over: Partial<Parameters<PasswordChangeService['change']>[0]> = {}) => ({
    tenantId,
    userId,
    sessionId: s.cur,
    currentPassword: OLD,
    newPassword: NEW,
    ...over,
  });
  return { tenantId, userId, s, req };
}

const live = (tenantId: string) =>
  withTenant(tenantId, async (tx) => {
    const rows = await tx
      .select({ id: userSessions.id, at: userSessions.revokedAt, r: userSessions.revokeReason })
      .from(userSessions);
    return new Map(rows.map((r) => [r.id, r]));
  });
const storedHash = (tenantId: string, id: string) =>
  withTenant(tenantId, async (tx) => {
    const [r] = await tx
      .select({
        h: userCredentials.passwordHash,
        c: userCredentials.failedCount,
        l: userCredentials.lockoutLevel,
      })
      .from(userCredentials)
      .where(eq(userCredentials.userId, id));
    return r!;
  });
// Without provision_tenant's own audit row and outbox event (platform.tenant.created).
const dump = (tenantId: string) =>
  withTenant(tenantId, async (tx) => {
    const a = await tx.execute<{ action: string; j: string }>(
      sql`SELECT action, row_to_json(audit_logs)::text AS j FROM audit_logs
           WHERE action <> 'platform.tenant.created' ORDER BY action`,
    );
    const o = await tx.execute<{ event_type: string; j: string }>(
      sql`SELECT event_type, row_to_json(outbox_events)::text AS j FROM outbox_events
           WHERE event_type <> 'audit.platform.tenant.created'`,
    );
    return { audits: a.rows, events: o.rows };
  });

/** Waits until a backend of this database is blocked on a lock (the change behind the disable). */
async function blockedOnLock(tenantId: string) {
  for (let i = 0; i < 200; i++) {
    const { rows } = await withTenant(tenantId, (tx) =>
      tx.execute(sql`SELECT 1 FROM pg_stat_activity
                      WHERE datname = current_database() AND wait_event_type = 'Lock'`),
    );
    if (rows.length > 0) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error('no backend blocked on a lock');
}

describe('password change', () => {
  it('retires an outstanding OTP challenge in the same transaction', async () => {
    const f = await fixture();
    const id = uuidv7();
    await withTenant(f.tenantId, (tx) =>
      createOtpChallenge(tx, {
        tenantId: f.tenantId,
        userId: f.userId,
        id,
        sessionDraftId: uuidv7(),
        digest: Buffer.alloc(32, 1),
        channel: 'fake',
      }),
    );
    await service.change(f.req());
    const row = await withTenant(f.tenantId, (tx) => readOtpChallenge(tx, f.tenantId, id, false));
    expect(row?.live).toBe(false);
  });

  it('changes the password, keeps the current session, revokes the others, no secrets stored', async () => {
    const f = await fixture();
    const out = await service.change(f.req());
    expect(out.revokedSessionIds).toEqual([f.s.a, f.s.b].sort());
    const sessions = await live(f.tenantId);
    expect(sessions.get(f.s.cur)!.at).toBeNull();
    expect(sessions.get(f.s.other)!.at).toBeNull(); // another user's session untouched
    for (const id of [f.s.a, f.s.b])
      expect(sessions.get(id)).toMatchObject({ r: 'password_changed' });
    const stored = await storedHash(f.tenantId, f.userId);
    expect(await passwords.verify(stored.h, NEW)).toBe(true);
    expect(await passwords.verify(stored.h, OLD)).toBe(false);
    expect(stored).toMatchObject({ c: 0, l: 0 });
    const { audits, events } = await dump(f.tenantId);
    const names = audits.map((a) => a.action);
    expect(names.filter((n) => n === 'auth.session_revoked')).toHaveLength(2);
    expect(names).toContain('user.password_changed');
    const types = events.map((e) => e.event_type);
    expect(types).toContain('user.sessions_revoked');
    const everything = JSON.stringify([audits, events]);
    for (const secret of [OLD, NEW, HASH, stored.h, '$argon2'])
      expect(everything).not.toContain(secret);
  });

  it('refuses a wrong current password, counts the failure and writes nothing else', async () => {
    const f = await fixture();
    expect(await outcome(service.change(f.req({ currentPassword: 'sai mật khẩu 1' })))).toBe(
      '400 CURRENT_PASSWORD_INVALID',
    );
    const stored = await storedHash(f.tenantId, f.userId);
    expect(stored.h).toBe(HASH);
    expect(stored.c).toBe(3);
    expect([...(await live(f.tenantId)).values()].every((r) => r.at === null)).toBe(true);
  });

  it('refuses weak, identifier-like and reused new passwords before any write', async () => {
    const f = await fixture();
    expect(await outcome(service.change(f.req({ newPassword: 'ngắn' })))).toBe(
      '400 PASSWORD_POLICY',
    );
    expect(await outcome(service.change(f.req({ newPassword: 'lan@spa.vn' })))).toBe(
      '400 PASSWORD_POLICY',
    );
    expect(await outcome(service.change(f.req({ newPassword: OLD })))).toBe(
      '400 PASSWORD_UNCHANGED',
    );
    expect((await storedHash(f.tenantId, f.userId)).h).toBe(HASH);
    expect([...(await live(f.tenantId)).values()].every((r) => r.at === null)).toBe(true);
  });

  it('lets exactly one of two concurrent changes with the same old password win', async () => {
    const f = await fixture();
    const results = await Promise.all([
      outcome(service.change(f.req({ newPassword: 'Mật khẩu mới số một' }))),
      outcome(service.change(f.req({ newPassword: 'Mật khẩu mới số hai' }))),
    ]);
    expect(results.sort()).toEqual(['409 PASSWORD_CHANGED_CONCURRENTLY', 'ok']);
    const { audits } = await dump(f.tenantId);
    expect(audits.filter((a) => a.action === 'user.password_changed')).toHaveLength(1);
  });

  it('fails when the account is disabled concurrently', async () => {
    const f = await fixture();
    let entered!: () => void;
    let release!: () => void;
    const inside = new Promise<void>((r) => (entered = r));
    const open = new Promise<void>((r) => (release = r));
    const gate = withTenant(f.tenantId, async (tx) => {
      await tx
        .update(users)
        .set({ status: 'disabled', disabledAt: new Date() })
        .where(eq(users.id, f.userId));
      entered();
      await open;
    });
    await inside;
    const pending = outcome(service.change(f.req()));
    await blockedOnLock(f.tenantId);
    release();
    await gate;
    const result = await pending;
    expect(result).toBe('401 AUTH_UNAUTHENTICATED');
    expect((await storedHash(f.tenantId, f.userId)).h).toBe(HASH);
  });

  it('fails for a revoked or foreign current session', async () => {
    const f = await fixture();
    await withTenant(f.tenantId, (tx) =>
      tx
        .update(userSessions)
        .set({ revokedAt: new Date(), revokeReason: 'self' })
        .where(eq(userSessions.id, f.s.cur)),
    );
    expect(await outcome(service.change(f.req()))).toBe('401 AUTH_UNAUTHENTICATED');
    expect(await outcome(service.change(f.req({ sessionId: f.s.other })))).toBe(
      '401 AUTH_UNAUTHENTICATED',
    );
    expect(await outcome(service.change(f.req({ sessionId: uuidv7() })))).toBe(
      '401 AUTH_UNAUTHENTICATED',
    );
    expect((await storedHash(f.tenantId, f.userId)).h).toBe(HASH);
  });

  it('does not reach a user of another tenant', async () => {
    const f = await fixture();
    const g = await fixture();
    expect(await outcome(service.change(f.req({ tenantId: g.tenantId })))).toBe(
      '401 AUTH_UNAUTHENTICATED',
    );
    expect((await storedHash(f.tenantId, f.userId)).h).toBe(HASH);
    expect([...(await live(f.tenantId)).values()].every((r) => r.at === null)).toBe(true);
  });

  it('rolls everything back when the hash update touches no row', async () => {
    const f = await fixture();
    noRow.on = true;
    try {
      expect(await outcome(service.change(f.req()))).toBe('409 PASSWORD_CHANGED_CONCURRENTLY');
    } finally {
      noRow.on = false;
    }
    expect((await storedHash(f.tenantId, f.userId)).h).toBe(HASH);
    expect([...(await live(f.tenantId)).values()].every((r) => r.at === null)).toBe(true);
    const { audits, events } = await dump(f.tenantId);
    expect(audits).toHaveLength(0);
    expect(events).toHaveLength(0);
  });

  it('answers 503 when the argon2 wait is aborted, without touching anything', async () => {
    const f = await fixture();
    const abort = AbortSignal.abort();
    expect(await outcome(service.change(f.req({ signal: abort })))).toBe('503 SERVICE_UNAVAILABLE');
    expect((await storedHash(f.tenantId, f.userId)).h).toBe(HASH);
  });
});
