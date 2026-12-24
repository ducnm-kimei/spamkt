// S12-03b; CLAUDE.md invariants 1, 7, 8: a customer's push devices die with their session. Real
// database as spa_app (RLS, column grants). Synthetic ciphertext and digests only.
import { randomBytes } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, describe, expect, it } from 'vitest';
import {
  insertSession,
  revokeSession,
  revokeSessions,
} from '../../src/modules/portal/auth/customer-session.repository.js';
import { closeDatabase, withTenant } from '../../src/platform/db/index.js';
import { createTestTenant } from '../support/tenant-fixture.js';

afterAll(closeDatabase);

async function newAccount(tenantId: string, customerId?: string) {
  const customer = customerId ?? uuidv7();
  const id = uuidv7();
  await withTenant(tenantId, async (tx) => {
    if (customerId === undefined)
      await tx.execute(sql`INSERT INTO customers (id, tenant_id, source)
        VALUES (${customer}::uuid, ${tenantId}::uuid, 'manual')`);
    await tx.execute(sql`INSERT INTO customer_accounts (id, tenant_id, phone_enc, phone_bidx,
      key_version, phone_verified_at, customer_id, terms_accepted_at, terms_version)
      VALUES (${id}::uuid, ${tenantId}::uuid, ${randomBytes(33)}, ${randomBytes(32)}, 1, now(),
        ${customer}::uuid, now(), 'v1')`);
  });
  return { accountId: id, customerId: customer };
}
const openSession = (tenantId: string, accountId: string) =>
  withTenant(tenantId, (tx) => insertSession(tx, { accountId, tokenDigest: randomBytes(32) }));
/** A subscription row of a session (synthetic ciphertext; insert grants are column-wise). */
async function subscribe(tenantId: string, accountId: string, sessionId: string) {
  const id = uuidv7();
  await withTenant(tenantId, (tx) =>
    tx.execute(sql`INSERT INTO customer_push_subscriptions
      (id, tenant_id, customer_account_id, customer_session_id, endpoint_enc, p256dh_enc,
       auth_enc, key_version, endpoint_bidx)
      VALUES (${id}::uuid, ${tenantId}::uuid, ${accountId}::uuid, ${sessionId}::uuid,
        ${randomBytes(40)}, ${randomBytes(40)}, ${randomBytes(40)}, 1, ${randomBytes(32)})`),
  );
  return id;
}
const surviving = (tenantId: string) =>
  withTenant(tenantId, async (tx) => {
    const { rows } = await tx.execute<{ id: string }>(
      sql`SELECT id FROM customer_push_subscriptions ORDER BY id`,
    );
    return rows.map((row) => row.id);
  });

/** Tenant with: account X (sessions x1, x2), account Y of the same customer (y1), account Z of
 * another customer (z1); every session holds one device. A second tenant holds its own. */
async function world() {
  const tenantId = await createTestTenant(`Push revoke ${uuidv7()}`);
  const x = await newAccount(tenantId);
  const y = await newAccount(tenantId, x.customerId);
  const z = await newAccount(tenantId);
  const sessions = {
    x1: await openSession(tenantId, x.accountId),
    x2: await openSession(tenantId, x.accountId),
    y1: await openSession(tenantId, y.accountId),
    z1: await openSession(tenantId, z.accountId),
  };
  const subs = {
    x1: await subscribe(tenantId, x.accountId, sessions.x1),
    x2: await subscribe(tenantId, x.accountId, sessions.x2),
    y1: await subscribe(tenantId, y.accountId, sessions.y1),
    z1: await subscribe(tenantId, z.accountId, sessions.z1),
  };
  const otherTenant = await createTestTenant(`Push revoke other ${uuidv7()}`);
  const other = await newAccount(otherTenant);
  const otherSession = await openSession(otherTenant, other.accountId);
  const otherSub = await subscribe(otherTenant, other.accountId, otherSession);
  return { tenantId, x, y, z, sessions, subs, otherTenant, otherSub };
}
const staff = { kind: 'system' } as const;

describe('push devices die with the revoked session (S12-03b)', () => {
  it('revokeSession deletes only the devices of that session', async () => {
    const w = await world();
    expect(await withTenant(w.tenantId, (tx) => revokeSession(tx, w.sessions.x1, 'logout'))).toBe(
      true,
    );
    expect(await surviving(w.tenantId)).toEqual([w.subs.x2, w.subs.y1, w.subs.z1].sort());
    expect(await surviving(w.otherTenant)).toEqual([w.otherSub]);
  });

  it('revokeSession of an unknown or already revoked session changes nothing else', async () => {
    const w = await world();
    await withTenant(w.tenantId, (tx) => revokeSession(tx, w.sessions.x1, 'logout'));
    const before = await surviving(w.tenantId);
    expect(await withTenant(w.tenantId, (tx) => revokeSession(tx, w.sessions.x1, 'logout'))).toBe(
      false,
    );
    expect(await withTenant(w.tenantId, (tx) => revokeSession(tx, uuidv7(), 'logout'))).toBe(false);
    expect(await surviving(w.tenantId)).toEqual(before);
  });

  it('revokeSessions by accountId deletes the devices of every session of that account only', async () => {
    const w = await world();
    const count = await withTenant(w.tenantId, (tx) =>
      revokeSessions(tx, { where: { accountId: w.x.accountId }, reason: 'staff', actor: staff }),
    );
    expect(count).toBe(2);
    expect(await surviving(w.tenantId)).toEqual([w.subs.y1, w.subs.z1].sort());
    expect(await surviving(w.otherTenant)).toEqual([w.otherSub]);
  });

  it('revokeSessions by customerId deletes the devices of all accounts of that customer', async () => {
    const w = await world();
    const count = await withTenant(w.tenantId, (tx) =>
      revokeSessions(tx, {
        where: { customerId: w.x.customerId },
        reason: 'merged',
        actor: staff,
      }),
    );
    expect(count).toBe(3);
    expect(await surviving(w.tenantId)).toEqual([w.subs.z1]);
    expect(await surviving(w.otherTenant)).toEqual([w.otherSub]);
  });

  it('revokeSessions by sessionIds deletes exactly those, ignoring a foreign tenant id', async () => {
    const w = await world();
    const foreign = await withTenant(w.otherTenant, async (tx) => {
      const { rows } = await tx.execute<{ id: string }>(sql`SELECT id FROM customer_sessions`);
      return rows[0]!.id;
    });
    const count = await withTenant(w.tenantId, (tx) =>
      revokeSessions(tx, {
        where: { sessionIds: [w.sessions.x2, w.sessions.z1, foreign] },
        reason: 'staff',
        actor: staff,
      }),
    );
    expect(count).toBe(2);
    expect(await surviving(w.tenantId)).toEqual([w.subs.x1, w.subs.y1].sort());
    expect(await surviving(w.otherTenant)).toEqual([w.otherSub]);
  });

  it('a rerun is a no-op and an empty id list deletes nothing', async () => {
    const w = await world();
    const run = () =>
      withTenant(w.tenantId, (tx) =>
        revokeSessions(tx, { where: { accountId: w.x.accountId }, reason: 'staff', actor: staff }),
      );
    expect(await run()).toBe(2);
    const after = await surviving(w.tenantId);
    expect(await run()).toBe(0);
    expect(
      await withTenant(w.tenantId, (tx) =>
        revokeSessions(tx, { where: { sessionIds: [] }, reason: 'staff', actor: staff }),
      ),
    ).toBe(0);
    expect(await surviving(w.tenantId)).toEqual(after);
  });

  it('a rolled back revocation keeps the devices', async () => {
    const w = await world();
    const before = await surviving(w.tenantId);
    await expect(
      withTenant(w.tenantId, async (tx) => {
        await revokeSession(tx, w.sessions.x1, 'logout');
        await revokeSessions(tx, {
          where: { accountId: w.z.accountId },
          reason: 'staff',
          actor: staff,
        });
        throw new Error('rollback');
      }),
    ).rejects.toThrow('rollback');
    expect(await surviving(w.tenantId)).toEqual(before);
  });
});
