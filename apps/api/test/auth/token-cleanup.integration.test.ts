// cleanupExpiredTokens (S1-06d) against the Compose Postgres as spa_app inside withTenant: rows dead
// for more than the 7-day retention go (sessions with their refresh tokens by cascade, expired
// refresh tokens, consumed links and challenges), everything live or recently dead stays; a second
// pass finds nothing; batches are bounded and report `more`; another tenant is never touched.
// Rows are aged with what spa_app may write: past timestamps on INSERT (sessions, refresh tokens)
// and a backdated first consumed_at (links, challenges: their INSERT cannot name created_at, and
// keep_once_set freezes consumed_at only once set). Fresh tenants per test (never deleted).
import { createHash } from 'node:crypto';
import { asc, sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, describe, expect, it } from 'vitest';
import { ZodError } from 'zod';
import {
  otpChallenges,
  refreshTokens,
  userCredentialTokens,
  users,
  userSessions,
} from '../../src/db/schema/index.js';
import {
  cleanupExpiredTokens,
  TOKEN_CLEANUP_BATCH_MAX,
} from '../../src/modules/auth/token-cleanup.repository.js';
import { closeDatabase, type Tx, withTenant } from '../../src/platform/db/index.js';
import { spyClientQueries } from '../support/db.js';
import { createTestTenant } from '../support/tenant-fixture.js';

const digest = (value: string) => createHash('sha256').update(value).digest();
const ago = (days: number) => sql.raw(`now() - interval '${days} days'`);
const ahead = (days: number) => sql.raw(`now() + interval '${days} days'`);

/** Inserts a session; returns its id. */
async function session(tx: Tx, tenantId: string, userId: string, columns: SessionAge) {
  const id = uuidv7();
  await tx.execute(sql`
    INSERT INTO user_sessions (id, tenant_id, user_id, idle_expires_at, expires_at, revoked_at,
                               revoke_reason)
    VALUES (${id}, ${tenantId}, ${userId}, ${columns.idle}, ${columns.expires},
            ${columns.revoked ?? null}, ${columns.revoked ? 'self' : null})`);
  return id;
}
interface SessionAge {
  idle: ReturnType<typeof ago>;
  expires: ReturnType<typeof ago>;
  revoked?: ReturnType<typeof ago>;
}
const token = (
  tx: Tx,
  tenantId: string,
  sessionId: string,
  name: string,
  issued: number,
  expires: number,
) =>
  tx.execute(sql`
    INSERT INTO refresh_tokens (id, tenant_id, session_id, token_hash, issued_at, expires_at)
    VALUES (${uuidv7()}, ${tenantId}, ${sessionId}, ${digest(name)}, ${ago(issued)},
            ${expires >= 0 ? ahead(expires) : ago(-expires)})`);
/** A link of `userId`, consumed `consumedDaysAgo` days ago (undefined: live). */
async function link(
  tx: Tx,
  tenantId: string,
  userId: string,
  name: string,
  consumedDaysAgo?: number,
) {
  await tx.execute(sql`
    INSERT INTO user_credential_tokens (id, tenant_id, user_id, purpose, token_hash, expires_at)
    VALUES (${uuidv7()}, ${tenantId}, ${userId}, 'password_reset', ${digest(name)},
            now() + interval '30 minutes')`);
  if (consumedDaysAgo !== undefined) {
    await tx.execute(sql`UPDATE user_credential_tokens SET consumed_at = ${ago(consumedDaysAgo)}
                          WHERE token_hash = ${digest(name)}`);
  }
}
async function otp(
  tx: Tx,
  tenantId: string,
  userId: string,
  name: string,
  consumedDaysAgo?: number,
) {
  await tx.execute(sql`
    INSERT INTO otp_challenges (id, tenant_id, user_id, session_draft_id, code_hash, channel, expires_at)
    VALUES (${uuidv7()}, ${tenantId}, ${userId}, ${uuidv7()}, ${digest(name)}, 'fake',
            now() + interval '5 minutes')`);
  if (consumedDaysAgo !== undefined) {
    await tx.execute(sql`UPDATE otp_challenges SET consumed_at = ${ago(consumedDaysAgo)}
                          WHERE code_hash = ${digest(name)}`);
  }
}

/** A tenant holding every kind of row, dead beyond the retention or not; names the survivors. */
async function agedTenant() {
  const tenantId = await createTestTenant('Spa cleanup');
  const userId = uuidv7();
  await withTenant(tenantId, async (tx) => {
    await tx.insert(users).values({ id: userId, tenantId, fullName: 'Sale', email: 's@spa.vn' });
    const live = await session(tx, tenantId, userId, { idle: ahead(30), expires: ahead(90) });
    await token(tx, tenantId, live, 'live', 1, 29);
    await token(tx, tenantId, live, 'expired-6d', 36, -6);
    await token(tx, tenantId, live, 'expired-8d', 38, -8);
    const revokedOld = await session(tx, tenantId, userId, {
      idle: ahead(1),
      expires: ahead(1),
      revoked: ago(8),
    });
    await token(tx, tenantId, revokedOld, 'of-revoked-8d', 9, 21); // goes with its session
    await session(tx, tenantId, userId, { idle: ahead(1), expires: ahead(1), revoked: ago(6) });
    await session(tx, tenantId, userId, { idle: ago(9), expires: ago(8) });
    await session(tx, tenantId, userId, { idle: ago(7), expires: ago(6) });
    // Idle-expired long ago, absolute expiry ahead: kept until the absolute expiry passes.
    await session(tx, tenantId, userId, { idle: ago(20), expires: ahead(60) });
    await link(tx, tenantId, userId, 'link-consumed-8d', 8);
    await link(tx, tenantId, userId, 'link-consumed-6d', 6);
    await link(tx, tenantId, userId, 'link-live');
    await otp(tx, tenantId, userId, 'otp-consumed-8d', 8);
    await otp(tx, tenantId, userId, 'otp-consumed-6d', 6);
    await otp(tx, tenantId, userId, 'otp-live');
  });
  return tenantId;
}

/** What tenantId holds, by kind (session counts, token names). */
const holdings = (tenantId: string) =>
  withTenant(tenantId, async (tx) => ({
    sessions: (await tx.select().from(userSessions).orderBy(asc(userSessions.id))).length,
    tokens: (await tx.select().from(refreshTokens)).map((t) => t.tokenHash.toString('hex')).sort(),
    links: (await tx.select().from(userCredentialTokens))
      .map((l) => l.tokenHash.toString('hex'))
      .sort(),
    otps: (await tx.select().from(otpChallenges)).map((o) => o.codeHash.toString('hex')).sort(),
  }));
const hex = (...names: string[]) => names.map((n) => digest(n).toString('hex')).sort();
const clean = (tenantId: string, batch = 100) =>
  withTenant(tenantId, (tx) => cleanupExpiredTokens(tx, { batch }));

afterAll(async () => {
  await closeDatabase();
});

describe('cleanupExpiredTokens', () => {
  it('removes rows dead beyond the retention only; live and recently dead rows stay', async () => {
    const tenantId = await agedTenant();
    expect(await clean(tenantId)).toEqual({
      sessions: 2, // revoked 8 days ago, absolutely expired 8 days ago
      refreshTokens: 1, // expired 8 days ago (its own; the revoked session's left by cascade)
      credentialTokens: 1,
      otpChallenges: 1,
      more: false,
    });
    expect(await holdings(tenantId)).toEqual({
      sessions: 4, // live, revoked 6 days ago, expired 6 days ago, idle-expired only
      tokens: hex('live', 'expired-6d'),
      links: hex('link-consumed-6d', 'link-live'),
      otps: hex('otp-consumed-6d', 'otp-live'),
    });
  });

  it('is idempotent: a second pass removes nothing', async () => {
    const tenantId = await agedTenant();
    await clean(tenantId);
    const after = await holdings(tenantId);
    expect(await clean(tenantId)).toEqual({
      sessions: 0,
      refreshTokens: 0,
      credentialTokens: 0,
      otpChallenges: 0,
      more: false,
    });
    expect(await holdings(tenantId)).toEqual(after);
  });

  it('works in bounded batches: `more` until done, same end state', async () => {
    const [bounded, whole] = [await agedTenant(), await agedTenant()];
    const first = await clean(bounded, 1);
    expect(first).toMatchObject({ sessions: 1, more: true });
    let passes = 1;
    while ((await clean(bounded, 1)).more) passes += 1;
    expect(passes).toBeGreaterThan(1);
    await clean(whole);
    const [a, b] = [await holdings(bounded), await holdings(whole)];
    expect(a.sessions).toBe(b.sessions);
    expect([a.tokens, a.links, a.otps]).toEqual([b.tokens, b.links, b.otps]);
  });

  it("cleans the transaction's tenant only", async () => {
    const [a, b] = [await agedTenant(), await agedTenant()];
    const beforeB = await holdings(b);
    await clean(a);
    expect(await holdings(b)).toEqual(beforeB);
  });

  it.each([0, TOKEN_CLEANUP_BATCH_MAX + 1, 1.5])(
    'rejects batch %s before any SQL',
    async (batch) => {
      const tenantId = await createTestTenant();
      const spy = spyClientQueries();
      try {
        const run = withTenant(tenantId, (tx) => cleanupExpiredTokens(tx, { batch }));
        await expect(run).rejects.toBeInstanceOf(ZodError);
        expect(spy.calls.some((c) => /DELETE/i.test(c.text))).toBe(false);
      } finally {
        spy.restore();
      }
    },
  );
});
