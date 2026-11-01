// Credential-link persistence (S1-10b; migration 0018): digest-only storage, database-clock expiry
// (72 h / 1 h), replacement that serialises on the user lock, and the guarded consumption that
// refuses consumed, expired, superseded and cross-tenant links.
import { createHash } from 'node:crypto';
import { CREDENTIAL_TOKEN_PATTERN } from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, describe, expect, it } from 'vitest';
import { users } from '../../src/db/schema/index.js';
import {
  consumeCredentialToken,
  credentialTokenDigest,
  findLiveCredentialToken,
  newCredentialToken,
  replaceCredentialToken,
} from '../../src/modules/auth/credential-token.repository.js';
import { closeDatabase, type Tx, withTenant } from '../../src/platform/db/index.js';
import { createProvisionedTenantId } from '../support/provisioned-tenant-fixture.js';

async function tenantWithUser() {
  const tenantId = await createProvisionedTenantId('Spa link');
  const userId = uuidv7();
  await withTenant(tenantId, (tx) =>
    tx.insert(users).values({ id: userId, tenantId, fullName: 'Mai', email: 'mai@spa.vn' }),
  );
  return { tenantId, userId };
}

const setStatus = (tenantId: string, userId: string, status: string) =>
  withTenant(tenantId, (tx) =>
    tx.execute(sql`UPDATE users SET status = ${status},
      disabled_at = ${status === 'disabled' ? sql`now()` : sql`NULL`} WHERE id = ${userId}`),
  );

/** Issues a link; unless `eligible` is false the user is first put in the status the purpose needs. */
const issue = async (
  tenantId: string,
  userId: string,
  purpose: 'activation' | 'password_reset' = 'activation',
  eligible = true,
) => {
  if (eligible) await setStatus(tenantId, userId, purpose === 'activation' ? 'invited' : 'active');
  const fresh = newCredentialToken();
  const out = await withTenant(tenantId, (tx) =>
    replaceCredentialToken(tx, {
      tenantId,
      userId,
      purpose,
      digest: fresh.digest,
      createdBy: null,
    }),
  );
  return { ...fresh, out };
};

// Without the activation token of the provisioned tenant's own invited owner (provision_tenant).
const rows = (tx: Tx) =>
  tx.execute<{ purpose: string; live: boolean; ttl: number; token_hash: Buffer }>(
    sql`SELECT purpose, consumed_at IS NULL AS live, token_hash,
        extract(epoch FROM expires_at - created_at)::int AS ttl FROM user_credential_tokens
        WHERE user_id NOT IN (SELECT id FROM users WHERE full_name = 'Chủ spa')`,
  );

const sqlState = (e: unknown) => (e as { cause?: { code?: string } }).cause?.code;

afterAll(async () => {
  await closeDatabase();
});

describe('newCredentialToken', () => {
  it('is 32 random bytes in canonical base64url; the digest is SHA-256 of the decoded bytes', () => {
    const a = newCredentialToken();
    expect(a.token).toMatch(CREDENTIAL_TOKEN_PATTERN);
    expect(Buffer.from(a.token, 'base64url')).toHaveLength(32);
    expect(a.digest).toEqual(
      createHash('sha256').update(Buffer.from(a.token, 'base64url')).digest(),
    );
    expect(credentialTokenDigest(a.token)).toEqual(a.digest);
    expect(newCredentialToken().token).not.toBe(a.token);
  });

  it('credentialTokenDigest refuses a malformed or non-canonical spelling', () => {
    const { token } = newCredentialToken();
    for (const bad of ['', 'short', `${token}A`, token.slice(1), `${token.slice(0, 42)}B`]) {
      expect(() => credentialTokenDigest(bad)).toThrow('malformed credential token');
    }
  });
});

describe('replaceCredentialToken', () => {
  it('stores the digest only, live, expiring after 72 h (activation) or 1 h (reset)', async () => {
    const { tenantId, userId } = await tenantWithUser();
    const a = await issue(tenantId, userId, 'activation');
    const r = await issue(tenantId, userId, 'password_reset');
    const { rows: stored } = await withTenant(tenantId, rows);
    expect(stored.map((s) => [s.purpose, s.live, s.ttl]).sort()).toEqual([
      ['activation', true, 72 * 3600],
      ['password_reset', true, 3600],
    ]);
    const hashes = stored.map((s) => s.token_hash.toString('hex'));
    expect(hashes.sort()).toEqual([a.digest, r.digest].map((d) => d.toString('hex')).sort());
    expect(JSON.stringify(stored)).not.toContain(a.token);
    expect(a.out).toMatchObject({ outcome: 'issued' });
    expect(r.out).toMatchObject({ outcome: 'issued' });
  });

  it('retires the predecessor of the same purpose only, even an expired one', async () => {
    const { tenantId, userId } = await tenantWithUser();
    const first = await issue(tenantId, userId, 'activation');
    const reset = await issue(tenantId, userId, 'password_reset');
    const second = await issue(tenantId, userId, 'activation');
    const consume = (digest: Buffer) =>
      withTenant(tenantId, (tx) => consumeCredentialToken(tx, tenantId, digest));
    expect(await consume(first.digest)).toBeUndefined();
    expect(await consume(reset.digest)).toEqual({ userId, purpose: 'password_reset' });
    expect(await consume(second.digest)).toEqual({ userId, purpose: 'activation' });
  });

  it('replaces a live link that has already expired without hitting the unique index', async () => {
    const { tenantId, userId } = await tenantWithUser();
    await withTenant(tenantId, (tx) =>
      tx.execute(sql`INSERT INTO user_credential_tokens
        (id, tenant_id, user_id, purpose, token_hash, expires_at)
        VALUES (${uuidv7()}, ${tenantId}, ${userId}, 'activation', ${Buffer.alloc(32, 7)},
          now() + interval '1 millisecond')`),
    );
    expect((await issue(tenantId, userId)).out).toMatchObject({ outcome: 'issued' });
    const { rows: stored } = await withTenant(tenantId, rows);
    expect(stored.filter((s) => s.live)).toHaveLength(1);
  });

  it('serialises concurrent issuances: one live link per purpose, no error', async () => {
    const { tenantId, userId } = await tenantWithUser();
    const issued = await Promise.all(Array.from({ length: 6 }, () => issue(tenantId, userId)));
    const { rows: stored } = await withTenant(tenantId, rows);
    expect(stored).toHaveLength(6);
    expect(stored.filter((s) => s.live)).toHaveLength(1);
    const live = await Promise.all(
      issued.map((i) =>
        withTenant(tenantId, (tx) => findLiveCredentialToken(tx, tenantId, i.digest)),
      ),
    );
    expect(live.filter(Boolean)).toHaveLength(1);
  });

  it('refuses to mint a link for an ineligible user and writes nothing', async () => {
    const { tenantId, userId } = await tenantWithUser(); // invited
    expect((await issue(tenantId, userId, 'password_reset', false)).out).toEqual({
      outcome: 'user_not_eligible',
      status: 'invited',
    });
    await setStatus(tenantId, userId, 'active');
    expect((await issue(tenantId, userId, 'activation', false)).out).toEqual({
      outcome: 'user_not_eligible',
      status: 'active',
    });
    expect((await issue(tenantId, userId, 'password_reset', false)).out).toMatchObject({
      outcome: 'issued',
    });
    await setStatus(tenantId, userId, 'disabled');
    for (const purpose of ['activation', 'password_reset'] as const) {
      expect((await issue(tenantId, userId, purpose, false)).out).toEqual({
        outcome: 'user_not_eligible',
        status: 'disabled',
      });
    }
    // only the one reset link from the active phase exists
    expect((await withTenant(tenantId, rows)).rows).toHaveLength(1);
  });

  it('serialises with a consume on the user lock: the old link dies once the replace commits', async () => {
    const { tenantId, userId } = await tenantWithUser();
    const old = await issue(tenantId, userId);
    const fresh = newCredentialToken();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let locked!: () => void;
    const hasLock = new Promise<void>((resolve) => (locked = resolve));
    const replacing = withTenant(tenantId, async (tx) => {
      const out = await replaceCredentialToken(tx, {
        tenantId,
        userId,
        purpose: 'activation',
        digest: fresh.digest,
        createdBy: null,
      });
      locked();
      await gate; // hold the user lock and the uncommitted replace
      return out;
    });
    await hasLock;
    // the consumer takes the user lock first, as the service does: it must wait for the replace
    let consumerDone = false;
    const consuming = withTenant(tenantId, async (tx) => {
      await tx.execute(sql`SELECT 1 FROM users WHERE id = ${userId} FOR NO KEY UPDATE`);
      consumerDone = true;
      return consumeCredentialToken(tx, tenantId, old.digest);
    });
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(consumerDone).toBe(false);
    release();
    expect((await replacing)?.outcome).toBe('issued');
    expect(await consuming).toBeUndefined();
    expect(
      await withTenant(tenantId, (tx) => consumeCredentialToken(tx, tenantId, fresh.digest)),
    ).toEqual({ userId, purpose: 'activation' });
  });

  it('keeps the new link live when a consume of the old one wins the user lock first', async () => {
    const { tenantId, userId } = await tenantWithUser();
    const old = await issue(tenantId, userId);
    const fresh = newCredentialToken();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let locked!: () => void;
    const hasLock = new Promise<void>((resolve) => (locked = resolve));
    const consuming = withTenant(tenantId, async (tx) => {
      await tx.execute(sql`SELECT 1 FROM users WHERE id = ${userId} FOR NO KEY UPDATE`);
      const used = await consumeCredentialToken(tx, tenantId, old.digest);
      locked();
      await gate;
      return used;
    });
    await hasLock;
    const replacing = withTenant(tenantId, (tx) =>
      replaceCredentialToken(tx, {
        tenantId,
        userId,
        purpose: 'activation',
        digest: fresh.digest,
        createdBy: null,
      }),
    );
    await new Promise((resolve) => setTimeout(resolve, 150));
    release();
    expect(await consuming).toEqual({ userId, purpose: 'activation' });
    expect((await replacing)?.outcome).toBe('issued');
    expect(
      await withTenant(tenantId, (tx) => findLiveCredentialToken(tx, tenantId, fresh.digest)),
    ).toBeDefined();
  });

  it('writes nothing for an unknown user or another tenant', async () => {
    const a = await tenantWithUser();
    const b = await tenantWithUser();
    expect((await issue(a.tenantId, uuidv7())).out).toBeUndefined();
    // tenant B's context naming tenant A's user: RLS hides it
    const fresh = newCredentialToken();
    const out = await withTenant(b.tenantId, (tx) =>
      replaceCredentialToken(tx, {
        tenantId: b.tenantId,
        userId: a.userId,
        purpose: 'activation',
        digest: fresh.digest,
        createdBy: null,
      }),
    );
    expect(out).toBeUndefined();
    for (const t of [a, b]) expect((await withTenant(t.tenantId, rows)).rows).toHaveLength(0);
  });

  it('keeps the INSERT column grant: consumed_at, created_at and updated_at cannot be named', async () => {
    const { tenantId, userId } = await tenantWithUser();
    for (const column of ['consumed_at', 'created_at', 'updated_at']) {
      const attempt = withTenant(tenantId, (tx) =>
        tx.execute(sql`INSERT INTO user_credential_tokens
          (id, tenant_id, user_id, purpose, token_hash, expires_at, ${sql.raw(column)})
          VALUES (${uuidv7()}, ${tenantId}, ${userId}, 'activation', ${Buffer.alloc(32, 1)},
            now() + interval '1 hour', now())`),
      );
      await expect(attempt.catch(sqlState)).resolves.toBe('42501');
    }
  });
});

describe('consumeCredentialToken', () => {
  it('accepts a link once; a second use, even concurrent, is refused', async () => {
    const { tenantId, userId } = await tenantWithUser();
    const { digest } = await issue(tenantId, userId, 'password_reset');
    const outcomes = await Promise.all(
      Array.from({ length: 4 }, () =>
        withTenant(tenantId, (tx) => consumeCredentialToken(tx, tenantId, digest)),
      ),
    );
    expect(outcomes.filter(Boolean)).toEqual([{ userId, purpose: 'password_reset' }]);
    expect(
      await withTenant(tenantId, (tx) => findLiveCredentialToken(tx, tenantId, digest)),
    ).toBeUndefined();
  });

  it('refuses an expired link, also in find, and an unknown digest', async () => {
    const { tenantId, userId } = await tenantWithUser();
    const digest = Buffer.alloc(32, 9);
    await withTenant(tenantId, (tx) =>
      tx.execute(sql`INSERT INTO user_credential_tokens
        (id, tenant_id, user_id, purpose, token_hash, expires_at)
        VALUES (${uuidv7()}, ${tenantId}, ${userId}, 'password_reset', ${digest},
          now() + interval '1 millisecond')`),
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    for (const d of [digest, Buffer.alloc(32, 3)]) {
      expect(
        await withTenant(tenantId, (tx) => consumeCredentialToken(tx, tenantId, d)),
      ).toBeUndefined();
      expect(
        await withTenant(tenantId, (tx) => findLiveCredentialToken(tx, tenantId, d)),
      ).toBeUndefined();
    }
  });

  it("does not consume another tenant's link, from either context", async () => {
    const a = await tenantWithUser();
    const b = await tenantWithUser();
    const { digest } = await issue(a.tenantId, a.userId);
    // right id, wrong context; and the right context named wrongly
    expect(
      await withTenant(b.tenantId, (tx) => consumeCredentialToken(tx, b.tenantId, digest)),
    ).toBeUndefined();
    expect(
      await withTenant(b.tenantId, (tx) => consumeCredentialToken(tx, a.tenantId, digest)),
    ).toBeUndefined();
    expect(
      await withTenant(a.tenantId, (tx) => consumeCredentialToken(tx, b.tenantId, digest)),
    ).toBeUndefined();
    expect(
      await withTenant(a.tenantId, (tx) => findLiveCredentialToken(tx, a.tenantId, digest)),
    ).toBeDefined();
  });
});
