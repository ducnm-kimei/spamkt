// GET /api/users and GET /api/users/:id over HTTP (S1-13c): the four authorization cases, tenant
// isolation, scoped 404, hidden-membership boolean, filters/cursor pages, the branch selector only
// narrowing, strict query parsing, and the neighbouring S1-09 routes still answering.
import { staffListResponseSchema, staffSchema } from '@spamkt/shared';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { branches, userBranchRoles } from '../../src/db/schema/index.js';
import { seedSystemRoles } from '../../src/modules/rbac/seed-system-roles.js';
import { closeDatabase, withTenant } from '../../src/platform/db/index.js';
import { send } from '../support/http.js';
import {
  bindHost,
  codeOf,
  json,
  type Server,
  signedIn,
  startServer,
} from '../support/session-http.js';
import { createTestTenant } from '../support/tenant-fixture.js';

const TOKEN = `zq${uuidv7().slice(-12)}`;
const HOST_A = 'su-a.spa.localhost';
const HOST_B = 'su-b.spa.localhost';
type Who = Awaited<ReturnType<typeof signedIn>>;
let server: Server;
let tenantA = '';
let tenantB = '';
let owner: Who, manager: Who, sale: Who, both: Who, bOnly: Who, ownerB: Who;
let b1 = '';
let b2 = '';

const get = (path: string, token?: string, host = HOST_A) =>
  send(server.port, 'GET', `${host}:${server.port}`, path, {
    lines: token === undefined ? [] : [['authorization', `Bearer ${token}`]],
  });
const page = async (path: string, who: Who, host = HOST_A) =>
  staffListResponseSchema.parse(json((await get(path, who.token, host)).text));
const ids = (p: { items: { id: string }[] }) => p.items.map((i) => i.id).sort();

beforeAll(async () => {
  tenantA = await createTestTenant('Spa staff http A');
  tenantB = await createTestTenant('Spa staff http B');
  bindHost(HOST_A, tenantA);
  bindHost(HOST_B, tenantB);
  [owner, manager, sale, both, bOnly, ownerB] = await Promise.all([
    signedIn(tenantA, 'Chu'),
    signedIn(tenantA, 'Quan ly'),
    signedIn(tenantA, 'Le tan'),
    signedIn(tenantA, `Hai ${TOKEN}`),
    signedIn(tenantA, 'Chi B'),
    signedIn(tenantB, 'Chu B'),
  ]);
  [b1, b2] = [uuidv7(), uuidv7()].sort() as [string, string];
  await withTenant(tenantA, async (tx) => {
    const s = await seedSystemRoles(tx, tenantA);
    await tx.insert(branches).values([
      { id: b1, tenantId: tenantA, name: 'CS1' },
      { id: b2, tenantId: tenantA, name: 'CS2' },
    ]);
    await tx.insert(userBranchRoles).values(
      (
        [
          [owner, null, s.owner],
          [manager, b1, s.manager],
          [sale, b1, s.sale],
          [both, b1, s.sale],
          [both, b2, s.manager],
          [bOnly, b2, s.sale],
        ] as const
      ).map(([u, branchId, roleId]) => ({ tenantId: tenantA, userId: u.userId, branchId, roleId })),
    );
  });
  await withTenant(tenantB, async (tx) => {
    const s = await seedSystemRoles(tx, tenantB);
    await tx
      .insert(userBranchRoles)
      .values({ tenantId: tenantB, userId: ownerB.userId, branchId: null, roleId: s.owner });
  });
  server = await startServer();
});
afterAll(async () => {
  await server?.app.close();
  await closeDatabase();
});

describe('GET /api/users', () => {
  it('four cases: 401 anonymous, 403 without user.manage, 200 scoped, 200 all', async () => {
    expect(codeOf(await get('/users'))).toBe('401 AUTH_UNAUTHENTICATED');
    expect(codeOf(await get('/users', sale.token))).toBe('403 PERMISSION_DENIED');
    const reply = await get('/users', manager.token);
    expect([reply.status, reply.headers['cache-control']]).toEqual([200, 'no-store']);
    const scoped = staffListResponseSchema.parse(json(reply.text));
    expect(ids(scoped)).toEqual([manager, sale, both].map((u) => u.userId).sort());
    expect(scoped.total).toBe(3);
    const all = await page('/users', owner);
    expect(all.total).toBe(5);
    expect(ids(all)).toEqual([owner, manager, sale, both, bOnly].map((u) => u.userId).sort());
  });

  it('hides out-of-scope memberships behind a boolean and shows the full staff phone', async () => {
    const list = await page('/users', manager);
    const row = list.items.find((i) => i.id === both.userId)!;
    expect(row.memberships.map((m) => m.branch?.id)).toEqual([b1]);
    expect(row.hasHiddenMemberships).toBe(true);
    expect(row.phone).toMatch(/^\+849\d{8}$/);
    expect(JSON.stringify(list)).not.toContain(b2);
    // Exactly the projected keys: no credential, session or token field exists.
    expect(Object.keys(row).sort()).toEqual(Object.keys(staffSchema.shape).sort());
  });

  it('filters and cursor pages agree with the total; the selector only narrows', async () => {
    const first = await page('/users?limit=2', owner);
    expect(first.items).toHaveLength(2);
    expect(first.total).toBe(5);
    const second = await page(`/users?limit=2&cursor=${first.nextCursor}`, owner);
    expect(second.items.every((i) => i.id < first.items[1]!.id)).toBe(true);
    expect(ids(await page(`/users?branchId=${b2}`, owner))).toEqual(
      [both, bOnly].map((u) => u.userId).sort(),
    );
    expect((await page('/users?status=disabled', owner)).total).toBe(0);
    const hit = await page(`/users?q=${TOKEN}`, owner);
    expect(ids(hit)).toEqual([both.userId]);
    expect((await page(`/users?q=${uuidv7()}`, owner)).total).toBe(0);
    // A branch manager asking for B (or B+A) gets nothing from B.
    expect((await page(`/users?branchId=${b2}`, manager)).total).toBe(0);
    expect(ids(await page(`/users?branchIds=${b1},${b2}`, manager))).toEqual(
      ids(await page('/users', manager)),
    );
    expect((await page(`/users?branchIds=${b2}`, manager)).total).toBe(0);
    expect((await page(`/users?branchIds=${b2}`, owner)).total).toBe(2);
  });

  it('rejects unknown, malformed and tenant-style query parameters with 400', async () => {
    for (const q of [
      'tenantId=x',
      'limit=0',
      'limit=101',
      'status=gone',
      'branchId=nope',
      'branchIds=nope',
    ]) {
      expect((await get(`/users?${q}`, owner.token)).status, q).toBe(400);
    }
    expect(codeOf(await get('/users?cursor=zzz', owner.token))).toBe('400 BAD_REQUEST');
  });

  it('lists a user with more than 50 memberships instead of failing the page (response is not stricter than the DB)', async () => {
    const many = await signedIn(tenantA, 'Nhieu co so');
    const extra = Array.from({ length: 51 }, () => uuidv7());
    await withTenant(tenantA, async (tx) => {
      const s = await seedSystemRoles(tx, tenantA);
      await tx.insert(branches).values(extra.map((id) => ({ id, tenantId: tenantA, name: id })));
      await tx.insert(userBranchRoles).values(
        extra.map((branchId) => ({
          tenantId: tenantA,
          userId: many.userId,
          branchId,
          roleId: s.sale,
        })),
      );
    });
    const reply = await get(`/users/${many.userId}`, owner.token);
    expect(reply.status).toBe(200);
    expect(staffSchema.parse(json(reply.text)).memberships).toHaveLength(51);
    expect((await get('/users', owner.token)).status).toBe(200);
  });

  it('never lists another tenant', async () => {
    expect(ids(await page('/users', ownerB, HOST_B))).toEqual([ownerB.userId]);
  });
});

describe('GET /api/users/:id', () => {
  it('returns a visible user (strict projection) and one 404 for hidden, missing and foreign', async () => {
    const reply = await get(`/users/${both.userId}`, manager.token);
    expect([reply.status, reply.headers['cache-control']]).toEqual([200, 'no-store']);
    const row = staffSchema.parse(json(reply.text));
    expect(row.hasHiddenMemberships).toBe(true);
    expect(JSON.stringify(row)).not.toContain(b2);
    expect(
      staffSchema.parse(json((await get(`/users/${both.userId}`, owner.token)).text))
        .hasHiddenMemberships,
    ).toBe(false);
    for (const id of [bOnly.userId, owner.userId, uuidv7(), ownerB.userId]) {
      expect(codeOf(await get(`/users/${id}`, manager.token)), id).toBe('404 NOT_FOUND');
    }
    // A token of another tenant is no session here at all.
    expect(codeOf(await get(`/users/${manager.userId}`, ownerB.token))).toBe(
      '401 AUTH_UNAUTHENTICATED',
    );
    expect(codeOf(await get(`/users/${manager.userId}`, ownerB.token, HOST_B))).toBe(
      '404 NOT_FOUND',
    );
    expect(codeOf(await get('/users/not-a-uuid', owner.token))).toBe('400 BAD_REQUEST');
    expect(codeOf(await get(`/users/${manager.userId}`))).toBe('401 AUTH_UNAUTHENTICATED');
    expect(codeOf(await get(`/users/${manager.userId}`, sale.token))).toBe('403 PERMISSION_DENIED');
  });

  it('leaves /me and the S1-09 session routes in place', async () => {
    expect((await get('/me', sale.token)).status).toBe(200);
    expect((await get(`/users/${sale.userId}/sessions`, owner.token)).status).toBe(200);
    expect(codeOf(await get(`/users/${sale.userId}/sessions`, sale.token))).toBe(
      '403 PERMISSION_DENIED',
    );
  });
});
