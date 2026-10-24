// user_credential_tokens and otp_challenges as the runtime roles see them (S1-06b, migration 0018;
// CLAUDE.md invariants 1, 3 and 7). Tenant-isolated under FORCE RLS: tenant A never reads, changes
// or deletes tenant B's links or challenges, and cannot write rows for B or point at B's users.
// spa_app issues links, supersedes and consumes them, deletes consumed or expired ones; OTP storage
// is dormant (Q-05 (d)) but its privileges and guards hold. spa_platform has nothing. Owner-side
// catalog and constraint checks: test/db/credential-token-storage.test.sql.
import { createHash } from 'node:crypto';
import { and, asc, eq, isNull, sql, type SQL } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, describe, expect, it } from 'vitest';
import { otpChallenges, userCredentialTokens, users } from '../../src/db/schema/index.js';
import { closeDatabase, withPlatformTenant, withTenant } from '../../src/platform/db/index.js';
import { errorSqlState, failureOf, onFreshConnection, sqlState } from '../support/db.js';
import { createTestTenant } from '../support/tenant-fixture.js';

const DENIED = '42501';
const HOUR = 3_600_000;
const digest = (value: string) => createHash('sha256').update(value).digest();
const inHours = (hours: number) => new Date(Date.now() + hours * HOUR);
type Tx = Parameters<Parameters<typeof withTenant>[1]>[0];
// spa_app INSERTs these tables by column (migration 0018: never consumed_at, created_at or
// updated_at), and Drizzle's insert names every column (DEFAULT for the omitted ones), so writes
// go through explicit column lists, as for outbox_events.
interface Link {
  tenantId: string;
  userId: string;
  purpose: 'activation' | 'password_reset';
  tokenHash: Buffer;
  expiresAt: Date;
  createdBy?: string | null;
}
const insertLink = (tx: Tx, l: Link) =>
  tx.execute(sql`INSERT INTO user_credential_tokens
      (id, tenant_id, user_id, purpose, token_hash, expires_at, created_by)
    VALUES (${uuidv7()}, ${l.tenantId}, ${l.userId}, ${l.purpose}, ${l.tokenHash},
      ${l.expiresAt.toISOString()}, ${l.createdBy ?? null})`);
interface Otp {
  tenantId: string;
  userId: string;
  sessionDraftId: string;
  codeHash: Buffer;
  channel: string;
  expiresAt: Date;
}
const insertOtp = (tx: Tx, o: Otp) =>
  tx.execute(sql`INSERT INTO otp_challenges
      (id, tenant_id, user_id, session_draft_id, code_hash, channel, expires_at)
    VALUES (${uuidv7()}, ${o.tenantId}, ${o.userId}, ${o.sessionDraftId}, ${o.codeHash},
      ${o.channel}, ${o.expiresAt.toISOString()})`);

/** A tenant with an owner, a staff member holding a live activation link, and one OTP challenge. */
async function linkedTenant(name = 'Spa links') {
  const tenantId = await createTestTenant(name);
  const [ownerId, userId] = [uuidv7(), uuidv7()];
  await withTenant(tenantId, async (tx) => {
    await tx.insert(users).values([
      { id: ownerId, tenantId, fullName: 'Chủ', email: 'owner@spa.vn', status: 'active' },
      { id: userId, tenantId, fullName: 'Sale', phoneE164: '+84901234567' },
    ]);
    await insertLink(tx, {
      tenantId,
      userId,
      purpose: 'activation',
      tokenHash: digest('link'),
      expiresAt: inHours(71),
      createdBy: ownerId,
    });
    await insertOtp(tx, {
      tenantId,
      userId: ownerId,
      sessionDraftId: uuidv7(),
      codeHash: digest('otp'),
      channel: 'fake',
      expiresAt: inHours(0.1),
    });
  });
  return { tenantId, ownerId, userId };
}
const snapshot = (id: string) =>
  withTenant(id, async (tx) => ({
    links: await tx.select().from(userCredentialTokens).orderBy(asc(userCredentialTokens.id)),
    otps: await tx.select().from(otpChallenges).orderBy(asc(otpChallenges.id)),
  }));
const asApp = (id: string, statement: SQL) => withTenant(id, (tx) => tx.execute(statement));
/** Issues an activation link for (tenantId, userId) inside tenant `context` (default: tenantId). */
const issue = (tenantId: string, userId: string, token: string, context = tenantId) =>
  withTenant(context, (tx) =>
    insertLink(tx, {
      tenantId,
      userId,
      purpose: 'activation',
      tokenHash: digest(token),
      expiresAt: inHours(71),
    }),
  );

afterAll(async () => {
  await closeDatabase();
});

describe('user_credential_tokens / otp_challenges: tenant isolation', () => {
  it("A sees only its own rows; updates and deletes aimed at B's rows reach nothing", async () => {
    const [a, b] = [await linkedTenant('Spa A'), await linkedTenant('Spa B')];
    const beforeB = await snapshot(b.tenantId);
    const seen = await snapshot(a.tenantId);
    expect(seen.links.map((l) => l.userId)).toEqual([a.userId]);
    expect(seen.otps.map((o) => o.userId)).toEqual([a.ownerId]);
    for (const statement of [
      sql`UPDATE user_credential_tokens SET consumed_at = now() WHERE tenant_id = ${b.tenantId}`,
      sql`UPDATE otp_challenges SET attempts = 5 WHERE tenant_id = ${b.tenantId}`,
      sql`DELETE FROM user_credential_tokens WHERE tenant_id = ${b.tenantId}`,
      sql`DELETE FROM otp_challenges WHERE tenant_id = ${b.tenantId}`,
    ]) {
      expect((await asApp(a.tenantId, statement)).rowCount).toBe(0);
    }
    expect(await snapshot(b.tenantId)).toEqual(beforeB);
  });

  it("A cannot write rows for B (42501) nor reference B's users (23503)", async () => {
    const [a, b] = [await linkedTenant('Spa A'), await linkedTenant('Spa B')];
    const beforeB = await snapshot(b.tenantId);
    expect(await sqlState(issue(b.tenantId, b.ownerId, 'x', a.tenantId))).toBe(DENIED);
    expect(await sqlState(issue(a.tenantId, b.ownerId, 'x'))).toBe('23503');
    const creator = withTenant(a.tenantId, (tx) =>
      insertLink(tx, {
        tenantId: a.tenantId,
        userId: a.ownerId,
        purpose: 'password_reset',
        tokenHash: digest('y'),
        expiresAt: inHours(0.5),
        createdBy: b.ownerId,
      }),
    );
    expect(await sqlState(creator)).toBe('23503');
    const otp = (tenantId: string, userId: string) =>
      withTenant(a.tenantId, (tx) =>
        insertOtp(tx, {
          tenantId,
          userId,
          sessionDraftId: uuidv7(),
          codeHash: digest('z'),
          channel: 'fake',
          expiresAt: inHours(0.1),
        }),
      );
    expect(await sqlState(otp(b.tenantId, b.ownerId))).toBe(DENIED);
    expect(await sqlState(otp(a.tenantId, b.ownerId))).toBe('23503');
    expect(await snapshot(b.tenantId)).toEqual(beforeB);
  });

  it('a digest is unique within a tenant (23505) and reusable in another', async () => {
    const [a, b] = [await linkedTenant('Spa A'), await linkedTenant('Spa B')];
    const hashes = async (id: string) =>
      (await snapshot(id)).links.map((l) => l.tokenHash.toString('hex'));
    expect(await hashes(a.tenantId)).toEqual(await hashes(b.tenantId));
    expect(await sqlState(issue(a.tenantId, a.ownerId, 'link'))).toBe('23505');
  });

  it.each(['user_credential_tokens', 'otp_challenges'])(
    '%s: fails closed on a fresh connection without app.tenant_id',
    async (table) => {
      await linkedTenant();
      const error = await failureOf(() => onFreshConnection((q) => q(`SELECT * FROM ${table}`)));
      expect(errorSqlState(error)).toBe('42704');
    },
  );
});

describe('user_credential_tokens / otp_challenges as spa_app: exact privileges', () => {
  it('a new link supersedes the old one: one live link per user and purpose', async () => {
    const a = await linkedTenant();
    expect(await sqlState(issue(a.tenantId, a.userId, 'second'))).toBe('23505');
    await withTenant(a.tenantId, async (tx) => {
      await tx
        .update(userCredentialTokens)
        .set({ consumedAt: new Date() })
        .where(
          and(
            eq(userCredentialTokens.userId, a.userId),
            eq(userCredentialTokens.purpose, 'activation'),
            isNull(userCredentialTokens.consumedAt),
          ),
        );
    });
    await issue(a.tenantId, a.userId, 'second');
    const links = (await snapshot(a.tenantId)).links;
    expect(links.filter((l) => l.consumedAt === null).map((l) => l.tokenHash)).toEqual([
      digest('second'),
    ]);
    // The superseded link never comes back: clearing consumed_at is ignored.
    await withTenant(a.tenantId, (tx) => tx.update(userCredentialTokens).set({ consumedAt: null }));
    const live = (await snapshot(a.tenantId)).links.filter((l) => l.consumedAt === null);
    expect(live.map((l) => l.tokenHash)).toEqual([digest('second')]);
  });

  it('deletes consumed rows only; live links and challenges stay (42501)', async () => {
    const a = await linkedTenant();
    const before = await snapshot(a.tenantId);
    expect(await sqlState(asApp(a.tenantId, sql`DELETE FROM user_credential_tokens`))).toBe(DENIED);
    expect(await sqlState(asApp(a.tenantId, sql`DELETE FROM otp_challenges`))).toBe(DENIED);
    expect(await snapshot(a.tenantId)).toEqual(before);
    await withTenant(a.tenantId, async (tx) => {
      await tx.update(userCredentialTokens).set({ consumedAt: new Date() });
      await tx.update(otpChallenges).set({ consumedAt: new Date() });
      await tx.delete(userCredentialTokens);
      await tx.delete(otpChallenges);
    });
    expect(await snapshot(a.tenantId)).toEqual({ links: [], otps: [] });
  });

  it('INSERT cannot name consumed_at, created_at or updated_at (42501); lifetimes are capped', async () => {
    const a = await linkedTenant();
    const before = await snapshot(a.tenantId);
    for (const statement of [
      sql`INSERT INTO user_credential_tokens (id, tenant_id, user_id, purpose, token_hash, expires_at, created_at)
            VALUES (gen_random_uuid(), current_setting('app.tenant_id')::uuid, ${a.ownerId}, 'password_reset',
                    sha256('backdated'), now() - interval '30 minutes', now() - interval '1 hour')`,
      sql`INSERT INTO user_credential_tokens (id, tenant_id, user_id, purpose, token_hash, expires_at, consumed_at)
            VALUES (gen_random_uuid(), current_setting('app.tenant_id')::uuid, ${a.ownerId}, 'password_reset',
                    sha256('consumed'), now() + interval '30 minutes', now())`,
      sql`INSERT INTO otp_challenges (id, tenant_id, user_id, session_draft_id, code_hash, channel, expires_at, created_at)
            VALUES (gen_random_uuid(), current_setting('app.tenant_id')::uuid, ${a.ownerId}, gen_random_uuid(),
                    sha256('otp'), 'fake', now() + interval '5 minutes', now() - interval '1 hour')`,
    ]) {
      expect(await sqlState(asApp(a.tenantId, statement))).toBe(DENIED);
    }
    const tooLong = withTenant(a.tenantId, (tx) =>
      insertLink(tx, {
        tenantId: a.tenantId,
        userId: a.ownerId,
        purpose: 'password_reset',
        tokenHash: digest('long'),
        expiresAt: inHours(2),
      }),
    );
    expect(await sqlState(tooLong)).toBe('23514');
    expect(await snapshot(a.tenantId)).toEqual(before);
  });

  it('OTP: counts and resends up to the caps; counters and expiry never go down (42501)', async () => {
    const a = await linkedTenant();
    await withTenant(a.tenantId, (tx) =>
      tx.update(otpChallenges).set({
        attempts: 2,
        resendCount: 1,
        codeHash: digest('otp-2'),
        expiresAt: inHours(0.1),
      }),
    );
    for (const statement of [
      sql`UPDATE otp_challenges SET attempts = 0`,
      sql`UPDATE otp_challenges SET resend_count = 0`,
      sql`UPDATE otp_challenges SET expires_at = now()`,
    ]) {
      expect(await sqlState(asApp(a.tenantId, statement))).toBe(DENIED);
    }
    expect((await snapshot(a.tenantId)).otps[0]).toMatchObject({ attempts: 2, resendCount: 1 });
  });

  it.each([
    ['user_credential_tokens.user_id', sql`UPDATE user_credential_tokens SET user_id = user_id`],
    [
      'user_credential_tokens.tenant_id',
      sql`UPDATE user_credential_tokens SET tenant_id = tenant_id`,
    ],
    ['user_credential_tokens.purpose', sql`UPDATE user_credential_tokens SET purpose = purpose`],
    [
      'user_credential_tokens.token_hash',
      sql`UPDATE user_credential_tokens SET token_hash = token_hash`,
    ],
    [
      'user_credential_tokens.expires_at',
      sql`UPDATE user_credential_tokens SET expires_at = now()`,
    ],
    ['user_credential_tokens.created_by', sql`UPDATE user_credential_tokens SET created_by = NULL`],
    ['otp_challenges.user_id', sql`UPDATE otp_challenges SET user_id = user_id`],
    [
      'otp_challenges.session_draft_id',
      sql`UPDATE otp_challenges SET session_draft_id = session_draft_id`,
    ],
    ['otp_challenges.channel', sql`UPDATE otp_challenges SET channel = 'zalo'`],
    ['otp_challenges.created_at', sql`UPDATE otp_challenges SET created_at = now()`],
    ['TRUNCATE', sql`TRUNCATE user_credential_tokens, otp_challenges`],
  ])('cannot change %s (42501); rows unchanged', async (_what, statement) => {
    const a = await linkedTenant();
    const before = await snapshot(a.tenantId);
    expect(await sqlState(asApp(a.tenantId, statement))).toBe(DENIED);
    expect(await snapshot(a.tenantId)).toEqual(before);
  });
});

describe('user_credential_tokens / otp_challenges as spa_platform: no privilege', () => {
  it.each([
    sql`SELECT 1 FROM user_credential_tokens`,
    sql`SELECT 1 FROM otp_challenges`,
    sql`UPDATE user_credential_tokens SET consumed_at = now()`,
    sql`UPDATE otp_challenges SET attempts = 5`,
    sql`DELETE FROM user_credential_tokens`,
    sql`DELETE FROM otp_challenges`,
  ])('is denied %# (42501)', async (statement) => {
    const a = await linkedTenant();
    const before = await snapshot(a.tenantId);
    expect(await sqlState(withPlatformTenant(a.tenantId, (tx) => tx.execute(statement)))).toBe(
      DENIED,
    );
    expect(await snapshot(a.tenantId)).toEqual(before);
  });
});
