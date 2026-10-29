// Login OTP challenge persistence (S1-11b; migration 0018): keyed-digest-only storage, database
// clock expiry capped at 15 minutes, exact counters under concurrency, guarded consumption,
// supersession per user and tenant isolation.
import { createSecretKey, randomBytes } from 'node:crypto';
import { OTP_MAX_ATTEMPTS, OTP_MAX_RESENDS } from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, describe, expect, it } from 'vitest';
import { users } from '../../src/db/schema/index.js';
import { digestOtpCode, otpDigestKey } from '../../src/modules/auth/otp-crypto.js';
import {
  consumeOtpChallenge,
  createOtpChallenge,
  readOtpChallenge,
  recordWrongOtp,
  rotateOtpChallenge,
} from '../../src/modules/auth/otp.repository.js';
import { closeDatabase, type Tx, withTenant } from '../../src/platform/db/index.js';
import { createTestTenant } from '../support/tenant-fixture.js';

const key = otpDigestKey(createSecretKey(randomBytes(48)));
const CODE = '012345';

async function tenantWithUser() {
  const tenantId = await createTestTenant('Spa otp');
  const userId = uuidv7();
  await withTenant(tenantId, (tx) =>
    tx.insert(users).values({ id: userId, tenantId, fullName: 'Mai', email: 'mai@spa.vn' }),
  );
  return { tenantId, userId };
}

const digestFor = (
  t: { tenantId: string; userId: string },
  id: string,
  draft: string,
  resendCount: number,
  code = CODE,
) =>
  digestOtpCode(
    key,
    { ...t, challengeId: id, sessionDraftId: draft, credentialHash: 'hash', resendCount },
    code,
  );

async function open(t: { tenantId: string; userId: string }) {
  const id = uuidv7();
  const draft = uuidv7();
  const out = await withTenant(t.tenantId, (tx) =>
    createOtpChallenge(tx, {
      ...t,
      id,
      sessionDraftId: draft,
      digest: digestFor(t, id, draft, 0),
      channel: 'fake',
    }),
  );
  return { id, draft, out };
}

const read = (tenantId: string, id: string) =>
  withTenant(tenantId, (tx) => readOtpChallenge(tx, tenantId, id, false));
const exec = <T extends Record<string, unknown>>(tenantId: string, q: ReturnType<typeof sql>) =>
  withTenant(tenantId, async (tx: Tx) => (await tx.execute<T>(q)).rows);
const sqlState = (e: unknown) => (e as { cause?: { code?: string } }).cause?.code;

/** A challenge inserted with an explicit expiry offset (the grant allows naming expires_at). */
async function insertRaw(t: { tenantId: string; userId: string }, offset: string) {
  const id = uuidv7();
  await exec(
    t.tenantId,
    sql`INSERT INTO otp_challenges (id, tenant_id, user_id, session_draft_id, code_hash, channel, expires_at)
      VALUES (${id}, ${t.tenantId}, ${t.userId}, ${uuidv7()}, ${Buffer.alloc(32, 1)}, 'fake',
        now() + ${offset}::interval)`,
  );
  return id;
}

/** A challenge that is certainly expired: born one millisecond ahead (the CHECKs forbid a past
 * expiry), then the database itself sleeps ten times that, so no wall-clock race with the test. */
async function insertExpired(t: { tenantId: string; userId: string }) {
  const id = await insertRaw(t, '1 millisecond');
  await exec(t.tenantId, sql`SELECT pg_sleep(0.01)`);
  return id;
}

afterAll(async () => {
  await closeDatabase();
});

describe('createOtpChallenge', () => {
  it('stores the keyed digest only, expiring five minutes from the database clock', async () => {
    const t = await tenantWithUser();
    const { id, draft, out } = await open(t);
    expect(out).toBeDefined();
    const [row] = await exec<{ code_hash: Buffer; ttl: number; attempts: number; resend: number }>(
      t.tenantId,
      sql`SELECT code_hash, attempts, resend_count AS resend,
        extract(epoch FROM expires_at - created_at)::int AS ttl FROM otp_challenges WHERE id = ${id}`,
    );
    expect(row).toMatchObject({ ttl: 300, attempts: 0, resend: 0 });
    expect(row!.code_hash).toEqual(digestFor(t, id, draft, 0));
    expect(row!.code_hash.toString('hex')).not.toContain(CODE);
    expect(row!.code_hash).toHaveLength(32);
    expect(await read(t.tenantId, id)).toMatchObject({ live: true, sessionDraftId: draft });
  });

  it('returns undefined for a user that does not exist in the tenant, writing nothing', async () => {
    const t = await tenantWithUser();
    const other = await tenantWithUser();
    const out = await withTenant(t.tenantId, (tx) =>
      createOtpChallenge(tx, {
        tenantId: t.tenantId,
        userId: other.userId,
        id: uuidv7(),
        sessionDraftId: uuidv7(),
        digest: Buffer.alloc(32),
        channel: 'fake',
      }),
    );
    expect(out).toBeUndefined();
    expect(await exec(t.tenantId, sql`SELECT 1 FROM otp_challenges`)).toHaveLength(0);
  });

  it('supersedes the live challenge of the same user and clears dead ones, others untouched', async () => {
    const t = await tenantWithUser();
    const mate = await tenantWithUser();
    const first = await open(t);
    const bystander = await open(mate);
    const second = await open(t);
    expect(await read(t.tenantId, first.id)).toBeUndefined();
    expect(await read(t.tenantId, second.id)).toMatchObject({ live: true });
    expect(await read(mate.tenantId, bystander.id)).toMatchObject({ live: true });
    const third = await open(t);
    expect(await read(t.tenantId, second.id)).toBeUndefined();
    expect(await exec(t.tenantId, sql`SELECT 1 FROM otp_challenges`)).toHaveLength(1);
    expect(await read(t.tenantId, third.id)).toBeDefined();
  });

  it('keeps one live challenge under concurrent creation', async () => {
    const t = await tenantWithUser();
    await Promise.all(Array.from({ length: 6 }, () => open(t)));
    const rows = await exec<{ live: boolean }>(
      t.tenantId,
      sql`SELECT consumed_at IS NULL AS live FROM otp_challenges`,
    );
    expect(rows.filter((r) => r.live)).toHaveLength(1);
  });
});

describe('recordWrongOtp', () => {
  it('counts committed attempts and cancels on the fifth', async () => {
    const t = await tenantWithUser();
    const { id } = await open(t);
    for (let n = 1; n < OTP_MAX_ATTEMPTS; n++) {
      const r = await withTenant(t.tenantId, (tx) => recordWrongOtp(tx, t.tenantId, id));
      expect(r).toEqual({ attempts: n, cancelled: false });
    }
    const last = await withTenant(t.tenantId, (tx) => recordWrongOtp(tx, t.tenantId, id));
    expect(last).toEqual({ attempts: OTP_MAX_ATTEMPTS, cancelled: true });
    expect(
      await withTenant(t.tenantId, (tx) => recordWrongOtp(tx, t.tenantId, id)),
    ).toBeUndefined();
    expect(await read(t.tenantId, id)).toMatchObject({ live: false, attempts: 5 });
    expect(await withTenant(t.tenantId, (tx) => consumeOtpChallenge(tx, t.tenantId, id))).toBe(
      false,
    );
    expect(
      await withTenant(t.tenantId, (tx) =>
        rotateOtpChallenge(tx, {
          tenantId: t.tenantId,
          challengeId: id,
          expectedResendCount: 0,
          digest: Buffer.alloc(32, 2),
        }),
      ),
    ).toBeUndefined();
  });

  it('counts exactly under parallel wrong codes', async () => {
    const t = await tenantWithUser();
    const { id } = await open(t);
    const results = await Promise.all(
      Array.from({ length: 12 }, () =>
        withTenant(t.tenantId, (tx) => recordWrongOtp(tx, t.tenantId, id)),
      ),
    );
    expect(results.filter((r) => r !== undefined)).toHaveLength(OTP_MAX_ATTEMPTS);
    expect(results.filter((r) => r?.cancelled)).toHaveLength(1);
    expect(await read(t.tenantId, id)).toMatchObject({ attempts: 5, live: false });
  });

  it('does not touch an expired challenge', async () => {
    const t = await tenantWithUser();
    const id = await insertExpired(t);
    expect(
      await withTenant(t.tenantId, (tx) => recordWrongOtp(tx, t.tenantId, id)),
    ).toBeUndefined();
    expect(await read(t.tenantId, id)).toMatchObject({ attempts: 0, live: false });
  });
});

describe('rotateOtpChallenge', () => {
  const rotate = (t: { tenantId: string }, id: string, expected: number, digest: Buffer) =>
    withTenant(t.tenantId, (tx) =>
      rotateOtpChallenge(tx, {
        tenantId: t.tenantId,
        challengeId: id,
        expectedResendCount: expected,
        digest,
      }),
    );

  it('replaces the digest, bumps the count, keeps attempts and never lowers expiry', async () => {
    const t = await tenantWithUser();
    const { id, draft } = await open(t);
    await withTenant(t.tenantId, (tx) => recordWrongOtp(tx, t.tenantId, id));
    const before = (await read(t.tenantId, id))!;
    const next = digestFor(t, id, draft, 1);
    const out = await rotate(t, id, 0, next);
    expect(out).toMatchObject({ resendCount: 1 });
    expect(out!.expiresAt.getTime()).toBeGreaterThanOrEqual(before.expiresAt.getTime());
    const after = (await read(t.tenantId, id))!;
    expect(after.codeHash).toEqual(next);
    expect(after.codeHash).not.toEqual(before.codeHash);
    expect(after).toMatchObject({ attempts: 1, resendCount: 1, live: true });
  });

  it('stops at the resend cap and refuses a stale expected count', async () => {
    const t = await tenantWithUser();
    const { id } = await open(t);
    expect(await rotate(t, id, 1, Buffer.alloc(32, 3))).toBeUndefined();
    for (let n = 0; n < OTP_MAX_RESENDS; n++) {
      expect(await rotate(t, id, n, Buffer.alloc(32, 4 + n))).toMatchObject({ resendCount: n + 1 });
    }
    expect(await rotate(t, id, OTP_MAX_RESENDS, Buffer.alloc(32, 9))).toBeUndefined();
    expect(await read(t.tenantId, id)).toMatchObject({ resendCount: OTP_MAX_RESENDS });
  });

  it('lets exactly one of parallel resends with the same expected count win', async () => {
    const t = await tenantWithUser();
    const { id } = await open(t);
    const outs = await Promise.all(
      Array.from({ length: 8 }, (_, i) => rotate(t, id, 0, Buffer.alloc(32, 10 + i))),
    );
    expect(outs.filter((o) => o !== undefined)).toHaveLength(1);
    expect(await read(t.tenantId, id)).toMatchObject({ resendCount: 1 });
  });

  it('never extends past created_at + 15 minutes and never shortens an expiry', async () => {
    const t = await tenantWithUser();
    const capped = await insertRaw(t, '15 minutes');
    const near = await insertRaw(t, '14 minutes');
    const [a, b] = await Promise.all([read(t.tenantId, capped), read(t.tenantId, near)]);
    await rotate(t, capped, 0, Buffer.alloc(32, 5));
    await rotate(t, near, 0, Buffer.alloc(32, 5));
    const [ra, rb] = await Promise.all([read(t.tenantId, capped), read(t.tenantId, near)]);
    expect(ra!.expiresAt).toEqual(a!.expiresAt);
    expect(rb!.expiresAt).toEqual(b!.expiresAt);
    const over = await exec<{ over: boolean }>(
      t.tenantId,
      sql`SELECT bool_or(expires_at > created_at + interval '15 minutes') AS over FROM otp_challenges`,
    );
    expect(over[0]!.over).toBe(false);
  });

  it('refuses an expired challenge', async () => {
    const t = await tenantWithUser();
    const id = await insertExpired(t);
    expect(await rotate(t, id, 0, Buffer.alloc(32, 6))).toBeUndefined();
  });
});

describe('consumeOtpChallenge', () => {
  it('consumes once; concurrent consumers get exactly one winner; replay is refused', async () => {
    const t = await tenantWithUser();
    const { id } = await open(t);
    const wins = await Promise.all(
      Array.from({ length: 6 }, () =>
        withTenant(t.tenantId, (tx) => consumeOtpChallenge(tx, t.tenantId, id)),
      ),
    );
    expect(wins.filter(Boolean)).toHaveLength(1);
    expect(await withTenant(t.tenantId, (tx) => consumeOtpChallenge(tx, t.tenantId, id))).toBe(
      false,
    );
    expect(await read(t.tenantId, id)).toMatchObject({ live: false });
  });

  it("refuses an expired challenge and another tenant's id", async () => {
    const t = await tenantWithUser();
    const other = await tenantWithUser();
    const expired = await insertExpired(t);
    const { id } = await open(other);
    expect(await withTenant(t.tenantId, (tx) => consumeOtpChallenge(tx, t.tenantId, expired))).toBe(
      false,
    );
    expect(await withTenant(t.tenantId, (tx) => consumeOtpChallenge(tx, t.tenantId, id))).toBe(
      false,
    );
    expect(
      await withTenant(t.tenantId, (tx) => recordWrongOtp(tx, t.tenantId, id)),
    ).toBeUndefined();
    expect(await read(other.tenantId, id)).toMatchObject({ live: true, attempts: 0 });
  });

  it('fifth wrong code racing a correct consume leaves one terminal outcome', async () => {
    const t = await tenantWithUser();
    const { id } = await open(t);
    for (let n = 1; n < OTP_MAX_ATTEMPTS; n++)
      await withTenant(t.tenantId, (tx) => recordWrongOtp(tx, t.tenantId, id));
    const [wrong, ok] = await Promise.all([
      withTenant(t.tenantId, (tx) => recordWrongOtp(tx, t.tenantId, id)),
      withTenant(t.tenantId, (tx) => consumeOtpChallenge(tx, t.tenantId, id)),
    ]);
    // Whichever statement ran first decided; the second finds the row dead.
    expect([wrong !== undefined, ok].filter(Boolean)).toHaveLength(1);
  });
});

describe('monotonic counters', () => {
  it('refuses lowering attempts or resend_count once they have been raised', async () => {
    const t = await tenantWithUser();
    const { id, draft } = await open(t);
    await withTenant(t.tenantId, (tx) => recordWrongOtp(tx, t.tenantId, id));
    await withTenant(t.tenantId, (tx) =>
      rotateOtpChallenge(tx, {
        tenantId: t.tenantId,
        challengeId: id,
        expectedResendCount: 0,
        digest: digestFor(t, id, draft, 1),
      }),
    );
    expect(await read(t.tenantId, id)).toMatchObject({ attempts: 1, resendCount: 1 });
    for (const set of [sql`attempts = 0`, sql`resend_count = 0`]) {
      expect(
        await exec(t.tenantId, sql`UPDATE otp_challenges SET ${set} WHERE id = ${id}`).catch(
          sqlState,
        ),
      ).toBe('42501');
    }
    expect(await read(t.tenantId, id)).toMatchObject({ attempts: 1, resendCount: 1 });
  });
});

describe('isolation and grants', () => {
  it('reads nothing across tenants', async () => {
    const t = await tenantWithUser();
    const other = await tenantWithUser();
    const { id } = await open(t);
    expect(await read(other.tenantId, id)).toBeUndefined();
    expect(await exec(other.tenantId, sql`SELECT 1 FROM otp_challenges`)).toHaveLength(0);
  });

  it('refuses writes to the bound columns and deleting a live challenge', async () => {
    const t = await tenantWithUser();
    const { id } = await open(t);
    const attempt = (q: ReturnType<typeof sql>) => exec(t.tenantId, q).catch(sqlState);
    expect(
      await attempt(sql`UPDATE otp_challenges SET session_draft_id = ${uuidv7()} WHERE id = ${id}`),
    ).toBe('42501');
    expect(await attempt(sql`DELETE FROM otp_challenges WHERE id = ${id}`)).toBe('42501');
  });
});
