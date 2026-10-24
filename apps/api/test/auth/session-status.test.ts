// Session status (S1-07e) on the Compose Redis and Postgres: a marker refuses at once; without one
// (or without Redis) the database decides; a database failure never authenticates.
import { eq } from 'drizzle-orm';
import { Redis } from 'ioredis';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { tenants, users, userSessions } from '../../src/db/schema/index.js';
import { createSession, revokeSession } from '../../src/modules/auth/sessions.repository.js';
import {
  AUTH_REDIS_OPTIONS,
  REVOCATION_MARKER_TTL_SECONDS,
  revocationKey,
  SessionStatusService,
  SessionStatusUnavailableError,
} from '../../src/modules/auth/session-status.service.js';
import { generateRefreshToken } from '../../src/modules/auth/token.service.js';
import { loadApiConfig, redisOptions } from '../../src/platform/config/config.module.js';
import { closeDatabase, withPlatformTenant, withTenant } from '../../src/platform/db/index.js';
import { createTestTenant } from '../support/tenant-fixture.js';

const config = loadApiConfig({ ...process.env, NODE_ENV: 'test' });
const redis = new Redis({
  ...redisOptions(config.redis),
  ...AUTH_REDIS_OPTIONS,
  lazyConnect: true,
});
const down = new Redis({ host: '127.0.0.1', port: 1, ...AUTH_REDIS_OPTIONS, lazyConnect: true });
down.on('error', () => undefined);
const LIFETIMES = { idleSeconds: 30 * 86_400, absoluteSeconds: 90 * 86_400 };

beforeAll(async () => {
  await redis.connect();
});
afterAll(async () => {
  await redis.quit();
  down.disconnect();
  await closeDatabase();
});

/** A tenant, an active user and one live session: the principal of its access token. */
async function signedIn() {
  const tid = await createTestTenant('Spa status');
  const sub = uuidv7();
  await withTenant(tid, (tx) =>
    tx
      .insert(users)
      .values({ id: sub, tenantId: tid, fullName: 'Lan', email: 'lan@spa.vn', status: 'active' }),
  );
  const { sessionId: sid } = await withTenant(tid, (tx) =>
    createSession(
      tx,
      { userId: sub, refreshTokenDigest: generateRefreshToken().digest },
      LIFETIMES,
    ),
  );
  return { tid, sub, sid };
}

describe('SessionStatusService', () => {
  it('a live session of an active user and tenant is active, with or without Redis', async () => {
    const p = await signedIn();
    expect(await new SessionStatusService(redis).check(p)).toBe('active');
    expect(await new SessionStatusService(down).check(p)).toBe('active'); // the database decides
  });

  it('a marker refuses at once, without asking the database', async () => {
    const p = await signedIn();
    const isActive = vi.fn(async () => true);
    const service = new SessionStatusService(redis, isActive);
    expect(await service.markRevoked(p.tid, [p.sid])).toBe(true);
    const ttl = await redis.ttl(revocationKey(p.tid, p.sid));
    expect(ttl).toBeGreaterThan(REVOCATION_MARKER_TTL_SECONDS - 5);
    expect(ttl).toBeLessThanOrEqual(REVOCATION_MARKER_TTL_SECONDS);
    expect(REVOCATION_MARKER_TTL_SECONDS).toBe(905); // 15-minute access token + 5 s skew
    expect(await service.check(p)).toBe('revoked');
    expect(isActive).not.toHaveBeenCalled();
  });

  it('no marker proves nothing: a revoked session is refused by the database, Redis up or down', async () => {
    const p = await signedIn();
    await withTenant(p.tid, (tx) => revokeSession(tx, p.sid, 'self')); // the marker write "failed"
    expect(await redis.exists(revocationKey(p.tid, p.sid))).toBe(0);
    for (const client of [redis, down])
      expect(await new SessionStatusService(client).check(p)).toBe('revoked');
  });

  it('refuses expired sessions, disabled users, suspended tenants, another user or session', async () => {
    const service = new SessionStatusService(redis);
    const expired = await signedIn();
    await withTenant(expired.tid, (tx) =>
      tx
        .update(userSessions)
        .set({ idleExpiresAt: new Date(Date.now() - 1_000) })
        .where(eq(userSessions.id, expired.sid)),
    );
    const disabled = await signedIn();
    await withTenant(disabled.tid, (tx) =>
      tx
        .update(users)
        .set({ status: 'disabled', disabledAt: new Date() })
        .where(eq(users.id, disabled.sub)),
    );
    const suspended = await signedIn();
    await withPlatformTenant(suspended.tid, (tx) =>
      tx.update(tenants).set({ status: 'suspended' }).where(eq(tenants.id, suspended.tid)),
    );
    const other = await signedIn();
    for (const p of [
      expired,
      disabled,
      suspended,
      { ...other, sub: uuidv7() },
      { ...other, sid: uuidv7() },
      { ...other, tid: expired.tid }, // another tenant's session id: RLS hides it
      { ...other, sid: 'not-a-uuid' },
    ])
      expect(await service.check(p)).toBe('revoked');
    expect(await service.check(other)).toBe('active');
  });

  it('fails closed when the database cannot answer, and keeps the driver error out', async () => {
    const p = await signedIn();
    const failing = new SessionStatusService(down, async () => {
      throw new Error(`connection refused: SELECT ... ${p.sid}`);
    });
    const error = await failing.check(p).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(SessionStatusUnavailableError);
    expect(String(error)).not.toContain(p.sid);
    expect((error as Error).cause).toBeUndefined();
  });

  it('a marker write to an unavailable Redis reports false and never throws', async () => {
    const p = await signedIn();
    expect(await new SessionStatusService(down).markRevoked(p.tid, [p.sid])).toBe(false);
    expect(() => revocationKey('demo', p.sid)).toThrow(TypeError);
  });
});
