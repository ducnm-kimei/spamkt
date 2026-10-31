// LAST_OWNER and its serialization for PUT /api/users/:id/branch-roles (S1-13h): the tenant's
// revision row orders the checks, so exactly one of two competing owner removals succeeds, a
// removal racing a disable keeps an active owner, and nothing deadlocks.
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { userBranchRoles, users } from '../../src/db/schema/index.js';
import { seedSystemRoles } from '../../src/modules/rbac/seed-system-roles.js';
import { closeDatabase, withTenant } from '../../src/platform/db/index.js';
import { send } from '../support/http.js';
import { bindHost, codeOf, type Server, signedIn, startServer } from '../support/session-http.js';
import { createTestTenant } from '../support/tenant-fixture.js';

const HOST = 'sp-own.spa.localhost';
type Who = Awaited<ReturnType<typeof signedIn>>;
let server: Server;
let tid: string;
let ownerRole: string;

const owners = async (n = 2): Promise<Who[]> => {
  const list = await Promise.all(
    Array.from({ length: n }, (_, i) => signedIn(tid, `Chu ${i + 1}`)),
  );
  await withTenant(tid, (tx) =>
    tx
      .insert(userBranchRoles)
      .values(
        list.map((o) => ({ tenantId: tid, userId: o.userId, branchId: null, roleId: ownerRole })),
      ),
  );
  return list;
};
const clearOwners = () =>
  withTenant(tid, async (tx) => {
    await tx.execute(sql`UPDATE users SET status = 'disabled', disabled_at = now() WHERE true`);
  });
const request = (verb: 'PUT' | 'POST', path: string, token: string, body = '{}') =>
  send(server.port, verb, `${HOST}:${server.port}`, path, {
    body,
    lines: [['authorization', `Bearer ${token}`]],
  });
const empty = (id: string, token: string) =>
  request('PUT', `/users/${id}/branch-roles`, token, JSON.stringify({ assignments: [] }));
const activeOwners = () =>
  withTenant(tid, async (tx) =>
    Number(
      (
        await tx.execute(sql`SELECT count(DISTINCT u.id) AS n FROM user_branch_roles ubr
          JOIN users u ON u.id = ubr.user_id WHERE ubr.role_id = ${ownerRole}
           AND ubr.branch_id IS NULL AND u.status = 'active'`)
      ).rows[0]!.n,
    ),
  );

beforeAll(async () => {
  tid = await createTestTenant('Spa owners');
  bindHost(HOST, tid);
  ownerRole = (await withTenant(tid, (tx) => seedSystemRoles(tx, tid))).owner;
  server = await startServer();
});
afterAll(async () => {
  await server?.app.close();
  await closeDatabase();
});

describe('LAST_OWNER on role replacement', () => {
  it('the only active owner cannot remove their own owner role', async () => {
    await clearOwners();
    const [o] = await owners(1);
    expect(codeOf(await empty(o!.userId, o!.token))).toBe('409 LAST_OWNER');
    expect(await activeOwners()).toBeGreaterThanOrEqual(1);
  });

  it('an invited or disabled owner does not count as the remaining one', async () => {
    for (const status of ['invited', 'disabled'] as const) {
      await clearOwners();
      const [o] = await owners(1);
      const other = uuidv7();
      await withTenant(tid, async (tx) => {
        await tx.insert(users).values({
          id: other,
          tenantId: tid,
          fullName: 'Chu khac',
          email: `own-${status}-${other.slice(-8)}@spa.vn`,
          status,
          ...(status === 'disabled' ? { disabledAt: new Date() } : {}),
        });
        await tx
          .insert(userBranchRoles)
          .values({ tenantId: tid, userId: other, branchId: null, roleId: ownerRole });
      });
      // Cleaning up the disabled/invited owner's assignment is allowed (an active owner remains,
      // and the active count does not change). A tenant with NO active owner cannot be reached
      // over HTTP: only an owner may remove an owner assignment, and the actor is then active.
      expect((await empty(other, o!.token)).status).toBe(200);
      // ... but the active owner cannot leave while no other active owner exists.
      expect(codeOf(await empty(o!.userId, o!.token))).toBe('409 LAST_OWNER');
    }
  });

  it('with another active owner, one can step down and a second owner then cannot', async () => {
    await clearOwners();
    const [a, b] = (await owners()) as [Who, Who];
    expect((await empty(a.userId, a.token)).status).toBe(200);
    expect(codeOf(await empty(b.userId, b.token))).toBe('409 LAST_OWNER');
    expect(await activeOwners()).toBe(1);
  });

  it('two owners stepping down concurrently: exactly one succeeds, one LAST_OWNER', async () => {
    for (let round = 0; round < 3; round++) {
      await clearOwners();
      const [a, b] = (await owners()) as [Who, Who];
      const out = await Promise.all([empty(a.userId, a.token), empty(b.userId, b.token)]);
      expect(out.map((r) => r.status).sort()).toEqual([200, 409]);
      expect(out.map(codeOf)).toContain('409 LAST_OWNER');
      expect(await activeOwners()).toBe(1);
    }
  });

  it('an owner removal racing the disable of the other owner never leaves zero active owners', async () => {
    for (let round = 0; round < 4; round++) {
      await clearOwners();
      const [a, b] = (await owners()) as [Who, Who];
      // a removes b's owner assignment while b disables a: both succeeding would leave nobody.
      const out = await Promise.all([
        empty(b.userId, a.token),
        request('POST', `/users/${a.userId}/disable`, b.token),
      ]);
      const ok = out.filter((r) => r.status < 300);
      expect(ok).toHaveLength(1);
      const failed = out.find((r) => r.status >= 300)!;
      // 409 LAST_OWNER, or the loser lost its permission/session to the winner (revoked: 401/403).
      expect([401, 403, 409]).toContain(failed.status);
      for (const r of out) expect(r.status).toBeLessThan(500);
      expect(await activeOwners()).toBeGreaterThanOrEqual(1);
    }
  });
});
