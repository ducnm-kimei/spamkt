// S11-03a; CLAUDE.md invariants 1, 7, 8: customer portal sessions on the real database as spa_app,
// RLS and column grants. Synthetic ciphertext, blind indexes and digests only.
import { randomBytes } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, describe, expect, it } from 'vitest';
import {
  insertSession,
  resolveSession,
  resolveSessionById,
  revokeSession,
  revokeSessions,
  touchSession,
} from '../../src/modules/portal/auth/customer-session.repository.js';
import { closeDatabase, type Tx, withTenant } from '../../src/platform/db/index.js';
import { asOwnerTenant, setTenantStatus } from '../support/bare-tenant-fixture.js';
import { createTestTenant } from '../support/tenant-fixture.js';

afterAll(closeDatabase);

const digest = () => randomBytes(32);

async function newCustomer(tenantId: string) {
  const id = uuidv7();
  await withTenant(tenantId, (tx) =>
    tx.execute(sql`INSERT INTO customers (id, tenant_id, source)
      VALUES (${id}, ${tenantId}, 'manual')`),
  );
  return id;
}
async function newAccount(tenantId: string, customerId: string) {
  const id = uuidv7();
  await withTenant(tenantId, (tx) =>
    tx.execute(sql`INSERT INTO customer_accounts (id, tenant_id, phone_enc, phone_bidx, key_version,
      phone_verified_at, customer_id, terms_accepted_at, terms_version)
      VALUES (${id}, ${tenantId}, ${randomBytes(33)}, ${randomBytes(32)}, 1, now(),
        ${customerId}, now(), 'v1')`),
  );
  return id;
}
/** A tenant with one customer and one account. */
async function world() {
  const tenantId = await createTestTenant(`Portal sessions ${uuidv7()}`);
  const customerId = await newCustomer(tenantId);
  const accountId = await newAccount(tenantId, customerId);
  return { tenantId, customerId, accountId };
}
const open = (tenantId: string, accountId: string) => {
  const tokenDigest = digest();
  return withTenant(tenantId, async (tx) => ({
    tokenDigest,
    sessionId: await insertSession(tx, { accountId, tokenDigest }),
  }));
};
const resolve = (tenantId: string, tokenDigest: Buffer) =>
  withTenant(tenantId, (tx) => resolveSession(tx, tokenDigest));
const rowOf = (tenantId: string, id: string) =>
  withTenant(tenantId, async (tx) => {
    const { rows } = await tx.execute<{
      revoked_at: Date | null;
      revoke_reason: string | null;
      last_seen_at: Date | null;
    }>(
      sql`SELECT revoked_at, revoke_reason, last_seen_at FROM customer_sessions WHERE id = ${id}::uuid`,
    );
    return rows[0]!;
  });
const audits = (tenantId: string, accountId: string) =>
  withTenant(tenantId, async (tx) => {
    const { rows } = await tx.execute<{
      actor_kind: string;
      after: { reason: string; count: number };
    }>(sql`SELECT actor_kind, after FROM audit_logs
        WHERE action = 'portal.sessions_revoked' AND object_id = ${accountId}::uuid`);
    return rows;
  });

describe('customer session repository', () => {
  it('resolves a live session to its account and customer', async () => {
    const w = await world();
    const s = await open(w.tenantId, w.accountId);
    expect(await resolve(w.tenantId, s.tokenDigest)).toEqual({
      sessionId: s.sessionId,
      accountId: w.accountId,
      customerId: w.customerId,
    });
  });

  it('does not resolve an unknown, revoked, expired or merged-customer session', async () => {
    const w = await world();
    expect(await resolve(w.tenantId, digest())).toBeUndefined();

    const revoked = await open(w.tenantId, w.accountId);
    expect(
      await withTenant(w.tenantId, (tx) => revokeSession(tx, revoked.sessionId, 'logout')),
    ).toBe(true);
    expect(
      await withTenant(w.tenantId, (tx) => revokeSession(tx, revoked.sessionId, 'logout')),
    ).toBe(false);
    expect(await resolve(w.tenantId, revoked.tokenDigest)).toBeUndefined();
    expect((await rowOf(w.tenantId, revoked.sessionId)).revoke_reason).toBe('logout');

    const expired = digest();
    await asOwnerTenant(w.tenantId, (c) =>
      c.query(
        `INSERT INTO customer_sessions (id, tenant_id, customer_account_id, token_digest, created_at, expires_at)
         VALUES ($1, $2, $3, $4, now() - interval '91 days', now() - interval '1 day')`,
        [uuidv7(), w.tenantId, w.accountId, expired],
      ),
    );
    expect(await resolve(w.tenantId, expired)).toBeUndefined();

    const m = await world();
    const live = await open(m.tenantId, m.accountId);
    const kept = await newCustomer(m.tenantId);
    await withTenant(m.tenantId, (tx) =>
      tx.execute(sql`UPDATE customers SET merged_into_id = ${kept}::uuid, merged_at = now()
        WHERE id = ${m.customerId}::uuid`),
    );
    expect(await resolve(m.tenantId, live.tokenDigest)).toBeUndefined();
  });

  it('is voided by the tenant session cutoff for good, not by a later session', async () => {
    const w = await world();
    const old = await open(w.tenantId, w.accountId);
    await sleep(5);
    await setTenantStatus(w.tenantId, 'suspended');
    expect(await resolve(w.tenantId, old.tokenDigest)).toBeUndefined();
    await setTenantStatus(w.tenantId, 'active');
    expect(await resolve(w.tenantId, old.tokenDigest)).toBeUndefined();
    const fresh = await open(w.tenantId, w.accountId);
    expect((await resolve(w.tenantId, fresh.tokenDigest))?.sessionId).toBe(fresh.sessionId);
  });

  it("tenant B cannot resolve, touch or revoke tenant A's session", async () => {
    const a = await world();
    const b = await world();
    const s = await open(a.tenantId, a.accountId);
    expect(await resolve(b.tenantId, s.tokenDigest)).toBeUndefined();
    expect(await withTenant(b.tenantId, (tx) => revokeSession(tx, s.sessionId, 'staff'))).toBe(
      false,
    );
    expect(
      await withTenant(b.tenantId, (tx) =>
        revokeSessions(tx, {
          where: { sessionIds: [s.sessionId] },
          reason: 'staff',
          actor: { kind: 'system' },
        }),
      ),
    ).toBe(0);
    expect((await resolve(a.tenantId, s.tokenDigest))?.sessionId).toBe(s.sessionId);
  });

  it('resolveSessionById applies the same conditions as the cookie digest', async () => {
    const byId = (tenantId: string, id: string) =>
      withTenant(tenantId, (tx) => resolveSessionById(tx, id));
    const w = await world();
    const live = await open(w.tenantId, w.accountId);
    expect(await byId(w.tenantId, live.sessionId)).toEqual({
      sessionId: live.sessionId,
      accountId: w.accountId,
      customerId: w.customerId,
    });
    expect(await byId(w.tenantId, uuidv7())).toBeUndefined();
    expect(await byId((await world()).tenantId, live.sessionId)).toBeUndefined();

    const revoked = await open(w.tenantId, w.accountId);
    await withTenant(w.tenantId, (tx) => revokeSession(tx, revoked.sessionId, 'logout'));
    expect(await byId(w.tenantId, revoked.sessionId)).toBeUndefined();

    const expiredId = uuidv7();
    await asOwnerTenant(w.tenantId, (c) =>
      c.query(
        `INSERT INTO customer_sessions (id, tenant_id, customer_account_id, token_digest, created_at, expires_at)
         VALUES ($1, $2, $3, $4, now() - interval '91 days', now() - interval '1 day')`,
        [expiredId, w.tenantId, w.accountId, digest()],
      ),
    );
    expect(await byId(w.tenantId, expiredId)).toBeUndefined();

    await sleep(5);
    await setTenantStatus(w.tenantId, 'suspended');
    expect(await byId(w.tenantId, live.sessionId)).toBeUndefined();
    await setTenantStatus(w.tenantId, 'active');
    expect(await byId(w.tenantId, live.sessionId)).toBeUndefined();

    const m = await world();
    const merged = await open(m.tenantId, m.accountId);
    const kept = await newCustomer(m.tenantId);
    await withTenant(m.tenantId, (tx) =>
      tx.execute(sql`UPDATE customers SET merged_into_id = ${kept}::uuid, merged_at = now()
        WHERE id = ${m.customerId}::uuid`),
    );
    expect(await byId(m.tenantId, merged.sessionId)).toBeUndefined();
  });

  it('touches last_seen_at at most every five minutes', async () => {
    const w = await world();
    const s = await open(w.tenantId, w.accountId);
    expect((await rowOf(w.tenantId, s.sessionId)).last_seen_at).toBeNull();
    await withTenant(w.tenantId, (tx) => touchSession(tx, s.sessionId));
    const first = (await rowOf(w.tenantId, s.sessionId)).last_seen_at;
    expect(first).not.toBeNull();
    await sleep(20);
    await withTenant(w.tenantId, (tx) => touchSession(tx, s.sessionId));
    expect((await rowOf(w.tenantId, s.sessionId)).last_seen_at).toEqual(first);
  });

  it('revokes every session of a customer over two accounts: one audit row each, rerun is 0', async () => {
    const w = await world();
    const second = await newAccount(w.tenantId, w.customerId);
    const other = await newAccount(w.tenantId, await newCustomer(w.tenantId));
    const a1 = await open(w.tenantId, w.accountId);
    const a2 = await open(w.tenantId, w.accountId);
    const b1 = await open(w.tenantId, second);
    const bystander = await open(w.tenantId, other);
    const run = () =>
      withTenant(w.tenantId, (tx: Tx) =>
        revokeSessions(tx, {
          where: { customerId: w.customerId },
          reason: 'merged',
          actor: { kind: 'system' },
        }),
      );
    expect(await run()).toBe(3);
    for (const s of [a1, a2, b1]) {
      expect(await resolve(w.tenantId, s.tokenDigest)).toBeUndefined();
      expect((await rowOf(w.tenantId, s.sessionId)).revoke_reason).toBe('merged');
    }
    expect((await resolve(w.tenantId, bystander.tokenDigest))?.sessionId).toBe(bystander.sessionId);
    const first = await audits(w.tenantId, w.accountId);
    expect(first).toHaveLength(1);
    expect(first[0]).toMatchObject({
      actor_kind: 'system',
      after: { reason: 'merged', count: 2 },
    });
    const secondAudit = await audits(w.tenantId, second);
    expect(secondAudit).toHaveLength(1);
    expect(secondAudit[0]!.after).toMatchObject({ reason: 'merged', count: 1 });
    expect(await audits(w.tenantId, other)).toHaveLength(0);
    expect(await run()).toBe(0);
    expect(await audits(w.tenantId, w.accountId)).toHaveLength(1);
  });

  it('revokes by account and by session ids, with a customer or staff actor', async () => {
    const w = await world();
    const s1 = await open(w.tenantId, w.accountId);
    const s2 = await open(w.tenantId, w.accountId);
    expect(
      await withTenant(w.tenantId, (tx) =>
        revokeSessions(tx, {
          where: { sessionIds: [s1.sessionId] },
          reason: 'password_reset',
          actor: { kind: 'customer', id: w.customerId },
        }),
      ),
    ).toBe(1);
    expect(await resolve(w.tenantId, s1.tokenDigest)).toBeUndefined();
    expect((await resolve(w.tenantId, s2.tokenDigest))?.sessionId).toBe(s2.sessionId);
    expect(
      await withTenant(w.tenantId, (tx) =>
        revokeSessions(tx, {
          where: { accountId: w.accountId },
          reason: 'staff',
          actor: { kind: 'user', id: uuidv7() },
        }),
      ),
    ).toBe(1);
    expect(await audits(w.tenantId, w.accountId)).toHaveLength(2);
    expect(
      await withTenant(w.tenantId, (tx) =>
        revokeSessions(tx, {
          where: { sessionIds: [] },
          reason: 'staff',
          actor: { kind: 'system' },
        }),
      ),
    ).toBe(0);
  });

  it('exceptSessionId keeps that session live and revokes the others of the account (S13-07a)', async () => {
    const w = await world();
    const other = await newAccount(w.tenantId, w.customerId);
    const keep = await open(w.tenantId, w.accountId);
    const gone1 = await open(w.tenantId, w.accountId);
    const gone2 = await open(w.tenantId, w.accountId);
    const untouched = await open(w.tenantId, other);
    const push = (sessionId: string, accountId: string) =>
      withTenant(w.tenantId, async (tx) => {
        const id = uuidv7();
        await tx.execute(sql`INSERT INTO customer_push_subscriptions
          (id, tenant_id, customer_account_id, customer_session_id, endpoint_enc, p256dh_enc,
           auth_enc, key_version, endpoint_bidx)
          VALUES (${id}::uuid, ${w.tenantId}::uuid, ${accountId}::uuid, ${sessionId}::uuid,
            ${randomBytes(40)}, ${randomBytes(40)}, ${randomBytes(40)}, 1, ${randomBytes(32)})`);
        return id;
      });
    const keptPush = await push(keep.sessionId, w.accountId);
    const gonePush = await push(gone1.sessionId, w.accountId);
    const otherPush = await push(untouched.sessionId, other);
    const revoke = (tenantId: string) =>
      withTenant(tenantId, (tx) =>
        revokeSessions(tx, {
          where: { accountId: w.accountId, exceptSessionId: keep.sessionId },
          reason: 'password_reset',
          actor: { kind: 'customer', id: w.customerId },
        }),
      );
    const other2 = await world();
    expect(await revoke(other2.tenantId)).toBe(0);
    expect(await revoke(w.tenantId)).toBe(2);
    expect(await resolve(w.tenantId, keep.tokenDigest)).toBeDefined();
    expect(await resolve(w.tenantId, gone1.tokenDigest)).toBeUndefined();
    expect(await resolve(w.tenantId, gone2.tokenDigest)).toBeUndefined();
    expect(await resolve(w.tenantId, untouched.tokenDigest)).toBeDefined();
    const left = await withTenant(w.tenantId, async (tx) => {
      const { rows } = await tx.execute<{ id: string }>(
        sql`SELECT id FROM customer_push_subscriptions`,
      );
      return rows.map((r) => r.id);
    });
    expect(left).toContain(keptPush);
    expect(left).toContain(otherPush);
    expect(left).not.toContain(gonePush);
    expect(await revoke(w.tenantId)).toBe(0);
  });
});
