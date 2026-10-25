// cleanupExpiredTokens (S1-06d) against the Compose Postgres as spa_app inside withTenant. Only rows
// expired for more than the retention go: tokens of a session past its absolute expiry, then that
// session once it has no token left, expired links and challenges. A live session keeps every one
// of its tokens (reuse evidence), however long expired; revoked sessions wait for their absolute
// expiry. Work per call is bounded by `batch` (a session with many tokens takes several calls),
// a second pass finds nothing, another tenant is never touched, and the statements can use the
// (tenant_id, expires_at) indexes. Sessions and refresh tokens are aged with past timestamps on
// INSERT (spa_app may); links and challenges cannot be (their INSERT never names created_at), so
// they are given a 1 ms lifetime and cleaned with retentionDays 0. Fresh tenants per test.
import { createHash } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { sql, type SQL } from 'drizzle-orm';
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
/** now() shifted by `days` (negative: in the past). */
const at = (days: number) => sql.raw(`now() + interval '${days} days'`);

/** Inserts a session (absolute expiry `expires` days from now, revoked `revoked` days ago). */
async function session(
  tx: Tx,
  tenantId: string,
  userId: string,
  expires: number,
  revoked?: number,
) {
  const id = uuidv7();
  const idle = Math.min(expires, 1);
  await tx.execute(sql`
    INSERT INTO user_sessions (id, tenant_id, user_id, idle_expires_at, expires_at, revoked_at,
                               revoke_reason)
    VALUES (${id}, ${tenantId}, ${userId}, ${at(idle)}, ${at(expires)},
            ${revoked === undefined ? null : at(-revoked)}, ${revoked === undefined ? null : 'self'})`);
  return id;
}
/** Inserts a refresh token of `sessionId` expiring `expires` days from now. */
const token = (tx: Tx, tenantId: string, sessionId: string, name: string, expires: number) =>
  tx.execute(sql`
    INSERT INTO refresh_tokens (id, tenant_id, session_id, token_hash, issued_at, expires_at)
    VALUES (${uuidv7()}, ${tenantId}, ${sessionId}, ${digest(name)}, ${at(expires - 30)},
            ${at(expires)})`);
/** A password-reset link (lifetime: 30 minutes, or 1 ms when `short`), consumed or not. */
async function link(
  tx: Tx,
  tenantId: string,
  userId: string,
  name: string,
  short: boolean,
  consumed = false,
) {
  const lifetime = short ? sql`interval '1 millisecond'` : sql`interval '30 minutes'`;
  await tx.execute(sql`
    INSERT INTO user_credential_tokens (id, tenant_id, user_id, purpose, token_hash, expires_at)
    VALUES (${uuidv7()}, ${tenantId}, ${userId}, 'password_reset', ${digest(name)}, now() + ${lifetime})`);
  if (consumed) {
    await tx.execute(
      sql`UPDATE user_credential_tokens SET consumed_at = now() WHERE token_hash = ${digest(name)}`,
    );
  }
}
async function otp(tx: Tx, tenantId: string, userId: string, name: string, short: boolean) {
  const lifetime = short ? sql`interval '1 millisecond'` : sql`interval '5 minutes'`;
  await tx.execute(sql`
    INSERT INTO otp_challenges (id, tenant_id, user_id, session_draft_id, code_hash, channel, expires_at)
    VALUES (${uuidv7()}, ${tenantId}, ${userId}, ${uuidv7()}, ${digest(name)}, 'fake', now() + ${lifetime})`);
}

/** A tenant with every kind of session and token; `dead` marks what retention 7 days removes. */
async function agedTenant() {
  const tenantId = await createTestTenant('Spa cleanup');
  const userId = uuidv7();
  await withTenant(tenantId, async (tx) => {
    await tx.insert(users).values({ id: userId, tenantId, fullName: 'Sale', email: 's@spa.vn' });
    const live = await session(tx, tenantId, userId, 90);
    await token(tx, tenantId, live, 'live', 29);
    await token(tx, tenantId, live, 'live-expired-20d', -20); // reuse evidence: kept
    const revoked = await session(tx, tenantId, userId, 1, 30); // revoked long ago, not expired
    await token(tx, tenantId, revoked, 'of-revoked', -10);
    await session(tx, tenantId, userId, -6); // expired 6 days ago: kept
    await session(tx, tenantId, userId, -8); // dead, no token
    const deadWithTokens = await session(tx, tenantId, userId, -10); // dead, three tokens
    for (const n of ['dead-1', 'dead-2', 'dead-3'])
      await token(tx, tenantId, deadWithTokens, n, -12);
  });
  return tenantId;
}

/** What tenantId holds: session count, token names (hex), link and challenge counts. */
const holdings = (tenantId: string) =>
  withTenant(tenantId, async (tx) => ({
    sessions: (await tx.select().from(userSessions)).length,
    tokens: (await tx.select().from(refreshTokens)).map((t) => t.tokenHash.toString('hex')).sort(),
    links: (await tx.select().from(userCredentialTokens))
      .map((l) => l.tokenHash.toString('hex'))
      .sort(),
    otps: (await tx.select().from(otpChallenges)).map((o) => o.codeHash.toString('hex')).sort(),
  }));
const hex = (...names: string[]) => names.map((n) => digest(n).toString('hex')).sort();
const clean = (tenantId: string, batch = 100, retentionDays?: number) =>
  withTenant(tenantId, (tx) => cleanupExpiredTokens(tx, { batch, retentionDays }));
const NOTHING = {
  sessions: 0,
  refreshTokens: 0,
  credentialTokens: 0,
  otpChallenges: 0,
  more: false,
};

afterAll(async () => {
  await closeDatabase();
});

describe('cleanupExpiredTokens', () => {
  it('removes dead sessions with their tokens only; live sessions keep every token', async () => {
    const tenantId = await agedTenant();
    expect(await clean(tenantId)).toEqual({
      sessions: 2,
      refreshTokens: 3,
      credentialTokens: 0,
      otpChallenges: 0,
      more: false,
    });
    expect(await holdings(tenantId)).toEqual({
      sessions: 3, // live, revoked (not yet expired), expired 6 days ago
      tokens: hex('live', 'live-expired-20d', 'of-revoked'),
      links: [],
      otps: [],
    });
  });

  it('is idempotent: a second pass removes nothing', async () => {
    const tenantId = await agedTenant();
    await clean(tenantId);
    const after = await holdings(tenantId);
    expect(await clean(tenantId)).toEqual(NOTHING);
    expect(await holdings(tenantId)).toEqual(after);
  });

  it('stays bounded by batch even for a session with many tokens; `more` until done', async () => {
    const [bounded, whole] = [await agedTenant(), await agedTenant()];
    const first = await clean(bounded, 2);
    // Two of the dead session's three tokens; that session keeps one, the token-less one goes.
    expect(first).toEqual({ ...NOTHING, refreshTokens: 2, sessions: 1, more: true });
    const second = await clean(bounded, 2);
    expect(second).toEqual({ ...NOTHING, refreshTokens: 1, sessions: 1, more: false });
    await clean(whole);
    expect(await holdings(bounded)).toEqual(await holdings(whole));
  });

  it('removes expired links and challenges (consumed or not) past the retention only', async () => {
    const tenantId = await createTestTenant();
    const userId = uuidv7();
    await withTenant(tenantId, async (tx) => {
      await tx.insert(users).values({ id: userId, tenantId, fullName: 'S', email: 's@spa.vn' });
      await link(tx, tenantId, userId, 'link-expired-consumed', true, true);
      await link(tx, tenantId, userId, 'link-live', false);
      await otp(tx, tenantId, userId, 'otp-expired', true);
      await otp(tx, tenantId, userId, 'otp-live', false);
    });
    await sleep(20);
    // The default retention keeps a row expired moments ago...
    expect(await clean(tenantId)).toEqual(NOTHING);
    // ...a zero retention removes it, never the live ones.
    expect(await clean(tenantId, 100, 0)).toEqual({
      ...NOTHING,
      credentialTokens: 1,
      otpChallenges: 1,
    });
    expect(await holdings(tenantId)).toMatchObject({
      links: hex('link-live'),
      otps: hex('otp-live'),
    });
  });

  it("cleans the transaction's tenant only", async () => {
    const [a, b] = [await agedTenant(), await agedTenant()];
    const beforeB = await holdings(b);
    await clean(a);
    expect(await holdings(b)).toEqual(beforeB);
  });

  it('never scans a table; every pick is tenant-bounded, links and challenges have an expiry index', async () => {
    const tenantId = await agedTenant();
    const spy = spyClientQueries();
    try {
      await clean(tenantId, 7);
    } finally {
      spy.restore();
    }
    const deletes = spy.calls.filter((c) => /^\s*WITH picked/.test(c.text));
    expect(deletes).toHaveLength(4);
    const plans = await withTenant(tenantId, async (tx) => {
      await tx.execute(sql`SET LOCAL enable_seqscan = off`);
      const out: string[] = [];
      for (const { text } of deletes) {
        const explained: SQL = sql.raw(`EXPLAIN ${text.replace(/\$\d+/g, '7')}`);
        const { rows } = await tx.execute<{ 'QUERY PLAN': string }>(explained);
        out.push(rows.map((r) => r['QUERY PLAN']).join('\n'));
      }
      return out;
    });
    // Which tenant-leading index the planner picks depends on the table statistics, which the
    // other suites and autovacuum change on a reused test database (#211): with a fresh tenant
    // estimated at one row, (tenant_id, created_by) and (tenant_id, expires_at) cost the same.
    // spa_app cannot ANALYZE to pin them. So the plan check pins what holds whatever the
    // statistics: no sequential scan anywhere, and the pick of every table (alias x, or r for the
    // refresh tokens) is an index scan whose index condition starts with the tenant. The catalog
    // check below pins the expiry indexes the picks use at scale.
    for (const plan of plans) {
      expect(plan).not.toMatch(/Seq Scan/);
      expect(plan).toMatch(
        /Index (Only )?Scan (using|on) \w+ on \w+ (x|r)\b.*\n\s+(Index Cond|Recheck Cond): \(\(?tenant_id = /,
      );
    }
    const indexes = await withTenant(tenantId, async (tx) => {
      const { rows } = await tx.execute<{ name: string; columns: string }>(sql`
        SELECT i.relname AS name,
               string_agg(a.attname, ',' ORDER BY k.ord) AS columns
          FROM pg_index x
          JOIN pg_class i ON i.oid = x.indexrelid
          CROSS JOIN LATERAL unnest(x.indkey) WITH ORDINALITY AS k(attnum, ord)
          JOIN pg_attribute a ON a.attrelid = x.indrelid AND a.attnum = k.attnum
         WHERE i.relname IN ('user_credential_tokens_expires_idx', 'otp_challenges_expires_idx')
         GROUP BY i.relname ORDER BY i.relname`);
      return rows;
    });
    expect(indexes).toEqual([
      { name: 'otp_challenges_expires_idx', columns: 'tenant_id,expires_at' },
      { name: 'user_credential_tokens_expires_idx', columns: 'tenant_id,expires_at' },
    ]);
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
