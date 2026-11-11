// S3-14a: evictBeyond against Compose Postgres as spa_app inside withTenant. Envelopes and blind
// indexes are fake bytes, never a real endpoint or key.
import { randomBytes } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, describe, expect, it } from 'vitest';
import { users, userSessions } from '../../src/db/schema/index.js';
import { closeDatabase, withTenant, type Tx } from '../../src/platform/db/index.js';
import { evictBeyond } from '../../src/modules/push/push-subscriptions.repository.js';
import { createTestTenant } from '../support/tenant-fixture.js';

const DAY = 86_400_000;
const envelope = Buffer.alloc(40, 0xab);

async function session(tx: Tx, tenantId: string, userId: string, live: boolean): Promise<string> {
  const id = uuidv7();
  const at = live ? Date.now() + DAY : Date.now() - DAY;
  await tx.insert(userSessions).values({
    id,
    tenantId,
    userId,
    idleExpiresAt: new Date(at),
    expiresAt: new Date(at),
  });
  return id;
}
async function user(tx: Tx, tenantId: string): Promise<string> {
  const id = uuidv7();
  await tx.insert(users).values({ id, tenantId, fullName: 'User', email: `${id}@spa.vn` });
  return id;
}
/** One row whose updated_at is now() minus `ageSeconds` (transaction clock). */
async function row(tx: Tx, userId: string, sessionId: string, ageSeconds: number) {
  const id = uuidv7();
  await tx.execute(sql`INSERT INTO push_subscriptions
    (id, tenant_id, user_id, session_id, platform, device_label, endpoint_enc, p256dh_enc, auth_enc,
     key_version, endpoint_bidx, updated_at)
    VALUES (${id}, current_setting('app.tenant_id')::uuid, ${userId}, ${sessionId}, 'android',
      'Android', ${envelope}, ${envelope}, ${envelope}, 1, ${randomBytes(32)},
      now() - make_interval(secs => ${ageSeconds}))`);
  return id;
}
const remaining = async (tx: Tx, userId: string) =>
  (
    (await tx.execute(sql`SELECT id FROM push_subscriptions WHERE user_id = ${userId}`)).rows as {
      id: string;
    }[]
  )
    .map((r) => r.id)
    .sort();

afterAll(closeDatabase);

describe('evictBeyond', () => {
  it('drops rows of dead sessions before counting the cap of live devices', async () => {
    const tenantId = await createTestTenant('Push evict dead');
    await withTenant(tenantId, async (tx) => {
      const userId = await user(tx, tenantId);
      const other = await user(tx, tenantId);
      const live = await session(tx, tenantId, userId, true);
      const dead = await session(tx, tenantId, userId, false);
      const otherDead = await session(tx, tenantId, other, false);
      const old: string[] = [];
      for (let i = 0; i < 9; i++) old.push(await row(tx, userId, live, 3600 + i));
      const deadRows = [await row(tx, userId, dead, 60), await row(tx, userId, dead, 61)];
      const otherRow = await row(tx, other, otherDead, 60);
      const fresh = await row(tx, userId, live, 0);

      const evicted = await evictBeyond(tx, userId, 10, fresh);

      expect(evicted.sort()).toEqual([...deadRows].sort());
      expect(await remaining(tx, userId)).toEqual([...old, fresh].sort());
      expect(await remaining(tx, other)).toEqual([otherRow]);
    });
  });
  it('always keeps the protected row even when ten other rows are newer', async () => {
    const tenantId = await createTestTenant('Push evict protected');
    await withTenant(tenantId, async (tx) => {
      const userId = await user(tx, tenantId);
      const live = await session(tx, tenantId, userId, true);
      const newer: string[] = [];
      for (let i = 1; i <= 10; i++) newer.push(await row(tx, userId, live, i));
      // Just written, but stamped earlier (now() is each transaction's start time).
      const written = await row(tx, userId, live, 3600);

      const evicted = await evictBeyond(tx, userId, 10, written);

      expect(evicted).toEqual([newer[9]]);
      expect(await remaining(tx, userId)).toEqual([...newer.slice(0, 9), written].sort());
    });
  });
});
