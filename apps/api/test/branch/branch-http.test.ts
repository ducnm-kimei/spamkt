// GET /api/branches, GET /api/branches/:id and PATCH /api/branches/:id (S1-12c) over HTTP, plus
// BranchService with explicit scopes: membership coverage, narrowing filter, cursor pages, the four
// authorization cases, tenant isolation, scoped 404, redacted atomic audit, name conflict, lock order.
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { branchListSchema, branchSchema, type Scope } from '@spamkt/shared';
import { branches, userBranchRoles } from '../../src/db/schema/index.js';
import { BRANCH_MODELS } from '../../src/modules/branch/branch.controller.js';
import { BranchService } from '../../src/modules/branch/branch.service.js';
import { AuditWriter } from '../../src/modules/audit/audit-writer.js';
import type { PermissionChanges } from '../../src/modules/rbac/permission-change.js';
import { lockRbacRevision } from '../../src/modules/rbac/revision-lock.js';
import { seedSystemRoles } from '../../src/modules/rbac/seed-system-roles.js';
import { verifiedScope } from '../../src/modules/rbac/scope-sql.js';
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
import { createBareTenant } from '../support/bare-tenant-fixture.js';

const HOST_A = 'br-a.spa.localhost';
const HOST_B = 'br-b.spa.localhost';
let server: Server;
let tenantA = '';
let tenantB = '';
let owner: Awaited<ReturnType<typeof signedIn>>;
let manager: Awaited<ReturnType<typeof signedIn>>;
let archivedOnly: Awaited<ReturnType<typeof signedIn>>;
let ownerB: Awaited<ReturnType<typeof signedIn>>;
const A1 = uuidv7();
const A2 = uuidv7();
const A3 = uuidv7();
const B1 = uuidv7();

const call = (
  method: 'GET' | 'PATCH',
  path: string,
  token?: string,
  body?: unknown,
  host = HOST_A,
) =>
  send(server.port, method, `${host}:${server.port}`, path, {
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    lines: token === undefined ? [] : [['authorization', `Bearer ${token}`]],
  });
const rowOf = (tid: string, id: string) =>
  withTenant(tid, async (tx) => {
    const r = await tx.execute(
      sql`SELECT name, address, phone_e164 AS phone FROM branches WHERE id = ${id}::uuid`,
    );
    return r.rows[0] as { name: string; address: string | null; phone: string | null };
  });
const audits = (tid: string) =>
  withTenant(tid, async (tx) => {
    const r = await tx.execute(
      sql`SELECT object_id::text AS oid, after::text AS j FROM audit_logs WHERE action = 'branch.updated' ORDER BY created_at, id`,
    );
    return r.rows as { oid: string; j: string }[];
  });

beforeAll(async () => {
  tenantA = await createBareTenant('Spa branch A');
  tenantB = await createBareTenant('Spa branch B');
  bindHost(HOST_A, tenantA);
  bindHost(HOST_B, tenantB);
  owner = await signedIn(tenantA, 'Chu');
  manager = await signedIn(tenantA, 'Quan ly');
  ownerB = await signedIn(tenantB, 'Chu B');
  archivedOnly = await signedIn(tenantA, 'Chi co co so cu');
  for (const [tid, rows] of [
    [
      tenantA,
      [
        [owner, 'owner', null],
        [manager, 'manager', A1],
        [archivedOnly, 'manager', A3],
      ],
    ],
    [tenantB, [[ownerB, 'owner', null]]],
  ] as const) {
    await withTenant(tid, async (tx) => {
      const ids = await seedSystemRoles(tx, tid);
      if (tid === tenantA) {
        await tx.insert(branches).values([
          { id: A1, tenantId: tid, name: 'Cơ sở 1', address: 'Q1', phoneE164: '+842838123456' },
          { id: A2, tenantId: tid, name: 'Cơ sở 2' },
          { id: A3, tenantId: tid, name: 'Cơ sở cũ', status: 'archived', archivedAt: new Date() },
        ]);
      } else {
        await tx.insert(branches).values({ id: B1, tenantId: tid, name: 'Cơ sở B' });
      }
      for (const [u, r, b] of rows) {
        await tx
          .insert(userBranchRoles)
          .values({ tenantId: tid, userId: u.userId, branchId: b, roleId: ids[r] });
      }
    });
  }
  server = await startServer();
});
afterAll(async () => {
  await server?.app.close();
  await closeDatabase();
});

describe('GET /api/branches', () => {
  it('401 anonymous; a chain-wide member sees active branches only by default, no-store', async () => {
    expect(codeOf(await call('GET', '/branches'))).toBe('401 AUTH_UNAUTHENTICATED');
    const reply = await call('GET', '/branches', owner.token);
    expect([reply.status, reply.headers['cache-control']]).toEqual([200, 'no-store']);
    const list = branchListSchema.parse(json(reply.text));
    expect(list.items.map((b) => b.id).sort()).toEqual([A1, A2].sort());
    expect(list.items.find((b) => b.id === A1)).toMatchObject({ phone: '+842838123456' });
    expect(list.nextCursor).toBeNull();
    const archived = branchListSchema.parse(
      json((await call('GET', '/branches?status=archived', owner.token)).text),
    );
    expect(archived.items.map((b) => b.id)).toEqual([A3]);
  });

  it('a branch manager sees only the branch assigned to them; filters can only narrow', async () => {
    const list = branchListSchema.parse(json((await call('GET', '/branches', manager.token)).text));
    expect(list.items.map((b) => b.id)).toEqual([A1]);
    const widened = await call('GET', `/branches?branchIds=${A1},${A2}`, manager.token);
    expect(branchListSchema.parse(json(widened.text)).items.map((b) => b.id)).toEqual([A1]);
    const narrowed = await call('GET', `/branches?branchIds=${A2}`, owner.token);
    expect(branchListSchema.parse(json(narrowed.text)).items.map((b) => b.id)).toEqual([A2]);
    const outside = await call('GET', `/branches?branchIds=${A2}`, manager.token);
    expect(branchListSchema.parse(json(outside.text)).items).toEqual([]);
  });

  it('bounded cursor pagination is stable; malformed query is 400', async () => {
    const first = branchListSchema.parse(
      json((await call('GET', '/branches?limit=1', owner.token)).text),
    );
    expect(first.items).toHaveLength(1);
    expect(first.nextCursor).toBe(first.items[0]!.id);
    const second = branchListSchema.parse(
      json((await call('GET', `/branches?limit=1&cursor=${first.nextCursor}`, owner.token)).text),
    );
    expect(second.items.map((b) => b.id)).not.toContain(first.items[0]!.id);
    expect(second.nextCursor).toBeNull();
    for (const q of ['limit=0', 'limit=101', 'cursor=x', 'status=zzz', 'x=1', 'branchIds=nope']) {
      expect((await call('GET', `/branches?${q}`, owner.token)).status).toBe(400);
    }
  });

  it("tenant isolation: never another tenant's branches; its token on this host is rejected", async () => {
    const own = branchListSchema.parse(
      json((await call('GET', '/branches', ownerB.token, undefined, HOST_B)).text),
    );
    expect(own.items.map((b) => b.id)).toEqual([B1]);
    expect((await call('GET', '/branches', ownerB.token)).status).toBe(401);
  });
});

describe('GET /api/branches/:id', () => {
  it('covered: 200; outside coverage, another tenant and missing: the same 404; bad id 400', async () => {
    expect(
      branchSchema.parse(json((await call('GET', `/branches/${A1}`, manager.token)).text)).id,
    ).toBe(A1);
    for (const id of [A2, B1, uuidv7()]) {
      expect(codeOf(await call('GET', `/branches/${id}`, manager.token))).toBe('404 NOT_FOUND');
    }
    expect(codeOf(await call('GET', `/branches/${B1}`, owner.token))).toBe('404 NOT_FOUND');
    expect((await call('GET', '/branches/nope', owner.token)).status).toBe(400);
  });
});

describe('archived-only assignment', () => {
  it('sees no branches (even status=all), 404 on detail, and /api/me agrees', async () => {
    for (const q of ['', '?status=all', '?status=archived']) {
      const list = await call('GET', `/branches${q}`, archivedOnly.token);
      expect(branchListSchema.parse(json(list.text)).items).toEqual([]);
    }
    expect(codeOf(await call('GET', `/branches/${A3}`, archivedOnly.token))).toBe('404 NOT_FOUND');
    const me = await call('GET', '/me', archivedOnly.token);
    if (me.status === 200) {
      const body = json(me.text) as { memberships: unknown[]; branches: unknown[] };
      expect([body.memberships, body.branches]).toEqual([[], []]);
    } else expect(me.status).toBe(401);
  });
});

describe('PATCH /api/branches/:id', () => {
  it('409 BRANCH_ARCHIVED on an archived branch: nothing written, nothing audited', async () => {
    const before = (await audits(tenantA)).length;
    expect(codeOf(await call('PATCH', `/branches/${A3}`, owner.token, { address: 'Q7' }))).toBe(
      '409 BRANCH_ARCHIVED',
    );
    expect((await rowOf(tenantA, A3)).address).toBeNull();
    expect(await audits(tenantA)).toHaveLength(before);
  });

  it('401 anonymous, 403 without tenant.settings (manager), 400 invalid, 404 foreign tenant', async () => {
    expect(codeOf(await call('PATCH', `/branches/${A1}`, undefined, { name: 'x' }))).toBe(
      '401 AUTH_UNAUTHENTICATED',
    );
    expect(codeOf(await call('PATCH', `/branches/${A1}`, manager.token, { name: 'x' }))).toBe(
      '403 PERMISSION_DENIED',
    );
    for (const body of [
      {},
      { status: 'archived' },
      { tenantId: tenantA },
      { phone: '0912' },
      { name: ' ' },
      { address: '' },
    ]) {
      expect((await call('PATCH', `/branches/${A1}`, owner.token, body)).status).toBe(400);
    }
    expect(codeOf(await call('PATCH', `/branches/${B1}`, owner.token, { name: 'Hack' }))).toBe(
      '404 NOT_FOUND',
    );
    expect((await rowOf(tenantB, B1)).name).toBe('Cơ sở B');
  });

  it('the owner edits only the keys sent; audit holds field names only; a no-op audits nothing', async () => {
    const before = (await audits(tenantA)).length;
    const reply = await call('PATCH', `/branches/${A2}`, owner.token, {
      name: ' Cơ sở Hai ',
      phone: '+842838999888',
    });
    expect(reply.status).toBe(200);
    expect(branchSchema.parse(json(reply.text))).toMatchObject({
      id: A2,
      name: 'Cơ sở Hai',
      phone: '+842838999888',
      address: null,
      status: 'active',
    });
    const rows = await audits(tenantA);
    expect(rows).toHaveLength(before + 1);
    const last = rows[rows.length - 1]!;
    expect([last.oid, JSON.parse(last.j)]).toEqual([A2, { fields: ['name', 'phone'] }]);
    expect(last.j).not.toContain('Hai');
    expect(last.j).not.toContain('2838999888');
    await call('PATCH', `/branches/${A2}`, owner.token, { name: 'Cơ sở Hai' });
    expect(await audits(tenantA)).toHaveLength(before + 1);
    const cleared = await call('PATCH', `/branches/${A2}`, owner.token, { phone: null });
    expect(branchSchema.parse(json(cleared.text)).phone).toBeNull();
  });

  it('409 BRANCH_NAME_TAKEN for a case-insensitive active name; an archived name may be reused', async () => {
    expect(codeOf(await call('PATCH', `/branches/${A2}`, owner.token, { name: 'CƠ SỞ 1' }))).toBe(
      '409 BRANCH_NAME_TAKEN',
    );
    expect((await rowOf(tenantA, A2)).name).toBe('Cơ sở Hai');
    expect((await call('PATCH', `/branches/${A2}`, owner.token, { name: 'Cơ sở cũ' })).status).toBe(
      200,
    );
  });
});

describe('BranchService', () => {
  const svc = (audit = new AuditWriter()) => new BranchService(audit, {} as PermissionChanges);
  const actor = () => ({ tenantId: tenantA, userId: owner.userId });
  const access = (scope: Scope) => ({ userId: owner.userId, scope: verifiedScope(scope) });

  it('a branch-scoped editor cannot see or edit another branch: 404, nothing written', async () => {
    const scope = { all: false, branchIds: [A1], assigned: false, own: false };
    await expect(
      svc().update(actor(), access(scope), A1, { address: 'Q3' }),
    ).resolves.toMatchObject({ address: 'Q3' });
    await expect(svc().update(actor(), access(scope), A2, { address: 'Q9' })).rejects.toMatchObject(
      { status: 404 },
    );
    await expect(
      svc().update(actor(), { userId: owner.userId, scope: undefined }, A1, { address: 'Q9' }),
    ).rejects.toMatchObject({ status: 404 });
    expect((await rowOf(tenantA, A2)).address).toBeNull();
  });

  it('a failing audit rolls the edit back', async () => {
    const failing = {
      record: () => Promise.reject(new Error('audit down')),
    } as unknown as AuditWriter;
    const all = access({ all: true, branchIds: [], assigned: false, own: false });
    await expect(svc(failing).update(actor(), all, A1, { name: 'Rolled back' })).rejects.toThrow(
      'audit down',
    );
    expect((await rowOf(tenantA, A1)).name).toBe('Cơ sở 1');
  });

  it('a rename waits for the RBAC revision lock (lock order rule 2), then applies', async () => {
    const all = access({ all: true, branchIds: [], assigned: false, own: false });
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    let locked!: () => void;
    const hasLock = new Promise<void>((r) => (locked = r));
    const holder = withTenant(tenantA, async (tx) => {
      await lockRbacRevision(tx);
      locked();
      await held;
    });
    await hasLock;
    let done = false;
    const rename = svc()
      .update(actor(), all, A1, { name: 'Sau khoa' })
      .then((b) => ((done = true), b));
    await new Promise((r) => setTimeout(r, 400));
    expect(done).toBe(false);
    release();
    await holder;
    expect((await rename).name).toBe('Sau khoa');
  });

  it('two concurrent renames to one name: exactly one wins, the other is 409', async () => {
    const all = access({ all: true, branchIds: [], assigned: false, own: false });
    const out = await Promise.allSettled([
      svc().update(actor(), all, A1, { name: 'Trung ten' }),
      svc().update(actor(), all, A2, { name: 'trung TEN' }),
    ]);
    expect(out.map((o) => o.status).sort()).toEqual(['fulfilled', 'rejected']);
    const lost = out.find((o) => o.status === 'rejected') as PromiseRejectedResult;
    expect(lost.reason).toMatchObject({ status: 409 });
  });

  it('documents the same fields in Swagger as the zod contract', () => {
    const doc = (c: new () => object) =>
      Object.keys(Reflect.getMetadata('swagger/apiModelPropertiesArray', c.prototype) ?? {});
    expect(doc(BRANCH_MODELS.BranchDto).length).toBe(Object.keys(branchSchema.shape).length);
  });
});
