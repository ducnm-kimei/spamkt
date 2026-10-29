// Safe session queries (S1-09a): live sessions only, DTO without secrets, id-ordered cursor pages
// with bounded limits, detail bound to (user, session), tenant isolation.
import {
  SESSION_DEVICE_LABEL_MAX as SHARED_LABEL_MAX,
  sessionListSchema,
  sessionSummarySchema,
} from '@spamkt/shared';
import { eq, sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, describe, expect, it } from 'vitest';
import { SESSION_DEVICE_LABEL_MAX, users, userSessions } from '../../src/db/schema/index.js';
import {
  getLiveSession,
  listLiveSessions,
} from '../../src/modules/auth/session-management.repository.js';
import { createSession, revokeSession } from '../../src/modules/auth/sessions.repository.js';
import { generateRefreshToken } from '../../src/modules/auth/token.service.js';
import { closeDatabase, withTenant } from '../../src/platform/db/index.js';
import { createTestTenant } from '../support/tenant-fixture.js';

afterAll(closeDatabase);

const LIFETIMES = { idleSeconds: 3600, absoluteSeconds: 86_400 };

async function setup(count: number) {
  const tenantId = await createTestTenant('Spa sessions list');
  const userId = uuidv7();
  const sessionIds: string[] = [];
  await withTenant(tenantId, async (tx) => {
    await tx
      .insert(users)
      .values({ id: userId, tenantId, fullName: 'Lan', email: 'lan@spa.vn', status: 'active' });
    for (let i = 0; i < count; i++) {
      const s = await createSession(
        tx,
        {
          userId,
          refreshTokenDigest: generateRefreshToken().digest,
          deviceLabel: 'iPhone · Safari',
          ip: '203.0.113.7',
        },
        LIFETIMES,
      );
      sessionIds.push(s.sessionId);
    }
  });
  return { tenantId, userId, sessionIds: sessionIds.sort() };
}
const list = (t: { tenantId: string; userId: string }, q = {}, current?: string) =>
  withTenant(t.tenantId, (tx) => listLiveSessions(tx, t.userId, q, current));
const code = (p: Promise<unknown>) =>
  p.then(
    () => 'ok',
    (e: { code?: string }) => e.code,
  );

it('has one device label limit: the shared DTO equals the database constant', () => {
  expect(SHARED_LABEL_MAX).toBe(SESSION_DEVICE_LABEL_MAX);
  expect(sessionSummarySchema.shape.deviceLabel.safeParse('a'.repeat(81)).success).toBe(false);
});

describe('listLiveSessions', () => {
  it('returns the safe DTO only and marks the current session', async () => {
    const t = await setup(2);
    const page = await list(t, {}, t.sessionIds[1]);
    expect(sessionListSchema.safeParse(page).success).toBe(true);
    expect(page.items.map((s) => s.id)).toEqual([...t.sessionIds].reverse());
    expect(page.items.map((s) => s.isCurrent)).toEqual([true, false]);
    const text = JSON.stringify(page);
    expect(text).not.toMatch(/token|hash|203\.0\.113/i);
    expect(Object.keys(page.items[0]!).sort()).toEqual(
      Object.keys(sessionSummarySchema.shape).sort(),
    );
  });

  it('lists live sessions only: revoked and expired ones are omitted', async () => {
    const t = await setup(3);
    await withTenant(t.tenantId, async (tx) => {
      await revokeSession(tx, t.sessionIds[0]!, 'self');
      await tx
        .update(userSessions)
        .set({ idleExpiresAt: sql`now() - interval '1 second'` })
        .where(eq(userSessions.id, t.sessionIds[1]!));
    });
    const page = await list(t);
    expect(page.items.map((s) => s.id)).toEqual([t.sessionIds[2]]);
    await withTenant(t.tenantId, async (tx) => {
      expect(await getLiveSession(tx, t.userId, t.sessionIds[0]!)).toBeUndefined();
      expect(await getLiveSession(tx, t.userId, t.sessionIds[1]!)).toBeUndefined();
    });
  });

  it('pages by id with an opaque cursor; the default limit is 30, the maximum 100', async () => {
    const t = await setup(31);
    const first = await list(t);
    expect(first.items).toHaveLength(30);
    expect(first.items[0]!.id).toBe(t.sessionIds[30]);
    expect(first.nextCursor).toBe(t.sessionIds[1]);
    const second = await list(t, { cursor: first.nextCursor! });
    expect(second.items.map((s) => s.id)).toEqual([t.sessionIds[0]]);
    expect(second.nextCursor).toBeNull();
    const small = await list(t, { limit: '2' });
    expect(small.items).toHaveLength(2);
    expect((await list(t, { limit: '100' })).items).toHaveLength(31);
  });

  it('refuses a bad cursor or an out-of-range limit with 400', async () => {
    const t = await setup(1);
    const bad = [
      { cursor: 'x' },
      { extra: 1 },
      ...['', '0', '0x10', '1e1', '1.5', '101', '-1'].map((limit) => ({ limit })),
    ];
    for (const q of [...bad, { limit: ['1'] }, { limit: 5 }]) {
      expect(await code(list(t, q as never))).toBe('BAD_REQUEST');
    }
  });

  it('is isolated by tenant and by user', async () => {
    const t = await setup(1);
    const other = await setup(1);
    expect((await list({ tenantId: other.tenantId, userId: t.userId })).items).toEqual([]);
    await withTenant(other.tenantId, async (tx) => {
      expect(await getLiveSession(tx, other.userId, t.sessionIds[0]!)).toBeUndefined();
      expect(await getLiveSession(tx, t.userId, other.sessionIds[0]!)).toBeUndefined();
      expect(await getLiveSession(tx, other.userId, 'nope')).toBeUndefined();
      expect(await getLiveSession(tx, other.userId, other.sessionIds[0]!)).toMatchObject({
        id: other.sessionIds[0],
        isCurrent: false,
      });
    });
  });
});
