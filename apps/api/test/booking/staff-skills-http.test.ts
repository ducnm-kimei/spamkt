// S4-05e (US-BKG-03; permissions.md §7.2 item 3, §7.3, §8; CLAUDE.md invariants 1, 2, 3, 8):
// /branches/:branchId/staff-skills over real HTTP. booking.settings over the branch (manager of
// A on B, another tenant's, malformed ids: the same 404; Sale: 403; no user.manage needed). PUT
// replaces flag, status and skills; the doctor-only rule (422), races with PATCH /services, and
// one `staff_skill.changed` audit row per change with ids and codes only.
import type { AddressInfo } from 'node:net';
import { createLogger } from '@spamkt/logger';
import type { Permission, StaffSkillsEntry } from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app.module.js';
import { branches, rolePermissions, roles, userBranchRoles } from '../../src/db/schema/index.js';
import { seedSystemRoles } from '../../src/modules/rbac/seed-system-roles.js';
import { closeDatabase, withTenant } from '../../src/platform/db/index.js';
import { send } from '../support/http.js';
import {
  codeOf,
  config,
  json,
  type Server,
  type SignedIn,
  signedIn,
} from '../support/session-http.js';
import { createTestTenant } from '../support/tenant-fixture.js';

type Key = 'owner' | 'mgrA' | 'saleA' | 'techA' | 'settingsA' | 'ownerT2';
type Staff = 'a1' | 'a2' | 'chain' | 'offB' | 'none' | 'gone';
const MARKER = `Dich vu ${uuidv7().slice(-8)}`;
const logs: string[] = [];
let server: Server;
let ta: string;
let tb: string;
let A: string;
let B: string;
let actors: Record<Key, SignedIn>;
let staff: Record<Staff, SignedIn>;
const hostOf: Record<string, string> = {};
const HOST = { a: `sk-${uuidv7()}.spa.localhost`, b: `sk-b-${uuidv7()}.spa.localhost` };

const call = (key: Key, method: string, path: string, body?: unknown) =>
  send(server.port, method, `${key === 'ownerT2' ? HOST.b : HOST.a}:${server.port}`, path, {
    lines: [['authorization', `Bearer ${actors[key].token}`]],
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
const listPath = (branch: string) => `/branches/${branch}/staff-skills`;
const putPath = (branch: string, user: string) => `${listPath(branch)}/${user}`;
const body = (extra: Record<string, unknown> = {}) => ({
  isDoctor: false,
  status: 'active',
  serviceIds: [] as string[],
  ...extra,
});
const put = (key: Key, branch: string, who: Staff, b: Record<string, unknown>) =>
  call(key, 'PUT', putPath(branch, staff[who].userId), b);
const problemOf = (text: string) => {
  const b = json(text);
  delete b.requestId;
  return b;
};
const makeService = async (requiresDoctor: boolean) => {
  const reply = await call('owner', 'POST', '/services', {
    name: `${MARKER} ${uuidv7().slice(-6)}`,
    durationMinutes: 30,
    requiresDoctor,
  });
  expect(reply.status, reply.text).toBe(201);
  const s = json(reply.text);
  return { id: s.id as string, version: s.version as number };
};
const audits = (userId: string) =>
  withTenant(ta, async (tx) => {
    const { rows } = await tx.execute<{ after: Record<string, unknown> }>(
      sql`SELECT after FROM audit_logs WHERE action = 'staff_skill.changed'
        AND object_id = ${userId}::uuid ORDER BY created_at, id`,
    );
    return rows;
  });
const entries = async (key: Key, branch: string) => {
  const reply = await call(key, 'GET', listPath(branch));
  expect(reply.status, reply.text).toBe(200);
  // GET includes a display name and a nullable status for staff without a performer row;
  // the shared entry schema describes the persisted flags, so it cannot parse this list.
  const items = json(reply.text).items as (Omit<StaffSkillsEntry, 'status'> & {
    displayName: string;
    status: StaffSkillsEntry['status'] | null;
  })[];
  expect(items).toBeInstanceOf(Array);
  for (const item of items) {
    expect(Object.keys(item).sort()).toEqual(
      ['displayName', 'isDoctor', 'serviceIds', 'status', 'userId'].sort(),
    );
    expect(item).toMatchObject({
      userId: expect.any(String),
      displayName: expect.any(String),
      isDoctor: expect.any(Boolean),
      serviceIds: expect.any(Array),
    });
    expect([null, 'active', 'inactive']).toContain(item.status);
    for (const id of item.serviceIds) expect(id).toEqual(expect.any(String));
  }
  return items;
};

beforeAll(async () => {
  [ta, tb] = [await createTestTenant(), await createTestTenant()];
  Object.assign(hostOf, { [HOST.a]: ta, [HOST.b]: tb });
  const keys: Key[] = ['owner', 'mgrA', 'saleA', 'techA', 'settingsA', 'ownerT2'];
  const made: [Key, SignedIn][] = [];
  for (const key of keys)
    made.push([key, await signedIn(key === 'ownerT2' ? tb : ta, `Staff ${key}`)]);
  actors = Object.fromEntries(made) as Record<Key, SignedIn>;
  const staffKeys: Staff[] = ['a1', 'a2', 'chain', 'offB', 'none', 'gone'];
  const people: [Staff, SignedIn][] = [];
  for (const key of staffKeys) people.push([key, await signedIn(ta, `Nhan vien ${key}`)]);
  staff = Object.fromEntries(people) as Record<Staff, SignedIn>;
  [A, B] = [uuidv7(), uuidv7()];
  await withTenant(ta, (tx) =>
    tx.insert(branches).values([
      { id: A, tenantId: ta, name: 'Branch A' },
      { id: B, tenantId: ta, name: 'Branch B' },
    ]),
  );
  const roleId = uuidv7();
  await withTenant(ta, async (tx) => {
    await tx.insert(roles).values({ id: roleId, tenantId: ta, name: `Vai ${roleId}` });
    await tx.insert(rolePermissions).values({
      tenantId: ta,
      roleId,
      permissionKey: 'booking.settings' satisfies Permission,
      scope: 'branch',
    });
    const ids = await seedSystemRoles(tx, ta);
    const plan: [string, string, string | null][] = [
      [actors.owner.userId, ids.owner, null],
      [actors.mgrA.userId, ids.manager, A],
      [actors.saleA.userId, ids.sale, A],
      [actors.techA.userId, ids.technician, A],
      [actors.settingsA.userId, roleId, A],
      [staff.a1.userId, ids.sale, A],
      [staff.a2.userId, ids.sale, A],
      [staff.chain.userId, ids.sale, null],
      [staff.offB.userId, ids.sale, B],
      [staff.gone.userId, ids.sale, A],
    ];
    for (const [userId, role, branchId] of plan)
      await tx.insert(userBranchRoles).values({ tenantId: ta, userId, roleId: role, branchId });
    await tx.execute(
      sql`UPDATE users SET status = 'disabled', disabled_at = now() WHERE id = ${staff.gone.userId}::uuid`,
    );
  });
  await withTenant(tb, async (tx) => {
    const ids = await seedSystemRoles(tx, tb);
    await tx
      .insert(userBranchRoles)
      .values({ tenantId: tb, userId: actors.ownerT2.userId, roleId: ids.owner, branchId: null });
  });
  const app = await createApp(
    config,
    createLogger('debug', { write: (line: string) => void logs.push(line) }),
    [],
    {
      tenantResolver: {
        resolve: async (req) => hostOf[(req.headers.host ?? '').split(':')[0]!] ?? ta,
      },
    },
  );
  await app.listen(0, '127.0.0.1');
  server = { app, port: (app.getHttpServer().address() as AddressInfo).port };
}, 60_000);
afterAll(async () => {
  await server?.app.close();
  await closeDatabase();
});

describe('/branches/:branchId/staff-skills', () => {
  it('four cases: allowed, 403 without the permission, 404 outside the scope, 404 other tenant', async () => {
    for (const key of ['owner', 'mgrA', 'settingsA'] as const)
      expect(await entries(key, A), key).toBeInstanceOf(Array);
    // The custom role has booking.settings `branch` only (no user.manage): still 200.
    expect((await put('settingsA', A, 'a1', body())).status).toBe(200);
    expect((await put('mgrA', A, 'a1', body())).status).toBe(200);
    for (const key of ['saleA', 'techA'] as const) {
      expect(codeOf(await call(key, 'GET', listPath(A)))).toBe('403 PERMISSION_DENIED');
      expect(codeOf(await put(key, A, 'a1', body()))).toBe('403 PERMISSION_DENIED');
    }
    const listMisses = [
      await call('mgrA', 'GET', listPath(B)),
      await call('settingsA', 'GET', listPath(B)),
      await call('ownerT2', 'GET', listPath(A)),
      await call('owner', 'GET', listPath('not-a-uuid')),
      await call('owner', 'GET', listPath(uuidv7())),
    ];
    const putMisses = [
      await put('mgrA', B, 'offB', body()),
      await put('settingsA', B, 'offB', body()),
      await put('ownerT2', A, 'a1', body()),
      await put('owner', 'not-a-uuid', 'a1', body()),
      await put('owner', uuidv7(), 'a1', body()),
    ];
    // RFC 9457 instance identifies the route: compare indistinguishable failures within
    // each endpoint, preserving instance rather than stripping it from the assertion.
    for (const misses of [listMisses, putMisses]) {
      for (const reply of misses) {
        expect(codeOf(reply), reply.text).toBe('404 NOT_FOUND');
        expect(problemOf(reply.text)).toEqual(problemOf(misses[0]!.text));
      }
    }
  });

  it('lists active staff with a role at the branch or chain-wide; no phone or email', async () => {
    const list = await entries('owner', A);
    const ids = list.map((x) => x.userId);
    expect(ids).toEqual(expect.arrayContaining([staff.a1.userId, staff.chain.userId]));
    for (const out of [staff.offB, staff.none, staff.gone]) expect(ids).not.toContain(out.userId);
    const names = list.map((x) => x.displayName);
    expect(names).toEqual([...names].sort());
    for (const entry of json(JSON.stringify({ list })).list as Record<string, unknown>[])
      expect(Object.keys(entry).sort()).toEqual(
        ['displayName', 'isDoctor', 'serviceIds', 'status', 'userId'].sort(),
      );
    const fresh = list.find((x) => x.userId === staff.a2.userId)!;
    expect(fresh).toMatchObject({ status: null, isDoctor: false, serviceIds: [] });
  });

  it('PUT replaces skills; a repeat is not audited; eligibility rules', async () => {
    const [s1, s2] = [await makeService(false), await makeService(false)];
    const first = await put('settingsA', A, 'a2', body({ serviceIds: [s1.id, s2.id] }));
    expect(first.status, first.text).toBe(200);
    expect(json(first.text)).toMatchObject({ userId: staff.a2.userId, status: 'active' });
    expect((await audits(staff.a2.userId)).length).toBe(1);
    expect((await put('settingsA', A, 'a2', body({ serviceIds: [s2.id, s1.id] }))).status).toBe(
      200,
    );
    expect((await audits(staff.a2.userId)).length).toBe(1);
    const next = await put('mgrA', A, 'a2', body({ status: 'inactive', serviceIds: [s1.id] }));
    expect(next.status, next.text).toBe(200);
    const after = (await audits(staff.a2.userId))[1]!.after;
    expect(after).toEqual({
      branchId: A,
      fieldCodes: ['status', 'services'],
      isDoctor: false,
      status: 'inactive',
      addedServiceIds: [],
      removedServiceIds: [s2.id],
    });
    expect(JSON.stringify(after)).not.toContain(MARKER);
    expect((await entries('owner', A)).find((x) => x.userId === staff.a2.userId)).toMatchObject({
      status: 'inactive',
      serviceIds: [s1.id],
    });
    expect((await put('owner', A, 'chain', body())).status).toBe(200);
    for (const who of ['offB', 'none', 'gone'] as const)
      expect(codeOf(await put('owner', A, who, body())), who).toBe('422 PERFORMER_NOT_ELIGIBLE');
    const random = await call('owner', 'PUT', putPath(A, uuidv7()), body());
    expect(codeOf(random)).toBe('422 PERFORMER_NOT_ELIGIBLE');
    const other = await put('owner', A, 'none', body());
    expect(problemOf(random.text)).toEqual(problemOf(other.text));
    const foreign = await call('owner', 'PUT', putPath(A, actors.ownerT2.userId), body());
    expect(codeOf(foreign)).toBe('422 PERFORMER_NOT_ELIGIBLE');
    expect(problemOf(foreign.text)).toEqual(problemOf(other.text));
  });

  it('doctor-only services, archived services, duplicate ids; failures leave no audit', async () => {
    const [plain, doc, old] = [
      await makeService(false),
      await makeService(true),
      await makeService(false),
    ];
    const before = (await audits(staff.a1.userId)).length;
    expect(codeOf(await put('owner', A, 'a1', body({ serviceIds: [doc.id] })))).toBe(
      '422 PERFORMER_NOT_QUALIFIED',
    );
    const ok = await put(
      'owner',
      A,
      'a1',
      body({ isDoctor: true, serviceIds: [doc.id, plain.id] }),
    );
    expect(ok.status, ok.text).toBe(200);
    // Lowering the flag while keeping the doctor-only skill is refused; the row is untouched.
    expect(
      codeOf(await put('owner', A, 'a1', body({ isDoctor: false, serviceIds: [doc.id] }))),
    ).toBe('422 PERFORMER_NOT_QUALIFIED');
    expect((await entries('owner', A)).find((x) => x.userId === staff.a1.userId)).toMatchObject({
      isDoctor: true,
    });
    // One PUT drops the flag and the doctor-only skill together.
    const drop = await put('owner', A, 'a1', body({ isDoctor: false, serviceIds: [plain.id] }));
    expect(drop.status, drop.text).toBe(200);
    expect((await audits(staff.a1.userId)).length).toBe(before + 2);
    const archive = await call('owner', 'PATCH', `/services/${old.id}`, {
      version: old.version,
      status: 'archived',
    });
    expect(archive.status, archive.text).toBe(200);
    expect(codeOf(await put('owner', A, 'a1', body({ serviceIds: [old.id] })))).toBe(
      '422 SERVICE_NOT_FOUND',
    );
    expect(codeOf(await put('owner', A, 'a1', body({ serviceIds: [uuidv7()] })))).toBe(
      '422 SERVICE_NOT_FOUND',
    );
    expect(codeOf(await put('owner', A, 'a1', body({ serviceIds: [plain.id, plain.id] })))).toBe(
      '400 BAD_REQUEST',
    );
    expect((await audits(staff.a1.userId)).length).toBe(before + 2);
  });

  it('checks branch scope before parsing a malformed PUT body', async () => {
    const path = putPath(B, staff.offB.userId);
    const missing = await call('mgrA', 'PUT', path, body());
    for (const key of ['mgrA', 'ownerT2'] as const) {
      const reply = await call(key, 'PUT', path, { isDoctor: 'yes' });
      expect(codeOf(reply)).toBe('404 NOT_FOUND');
      expect(problemOf(reply.text)).toEqual(problemOf(missing.text));
    }
    expect(codeOf(await put('saleA', B, 'offB', { isDoctor: 'yes' }))).toBe(
      '403 PERMISSION_DENIED',
    );
    expect(codeOf(await put('mgrA', A, 'a1', { isDoctor: 'yes' }))).toBe('400 BAD_REQUEST');
  });

  it('keeps an archived held skill while changing flags, but rejects a new archived skill', async () => {
    const held = await makeService(false);
    expect((await put('owner', A, 'chain', body({ serviceIds: [held.id] }))).status).toBe(200);
    const archived = await call('owner', 'PATCH', `/services/${held.id}`, {
      version: held.version,
      status: 'archived',
    });
    expect(archived.status, archived.text).toBe(200);
    const kept = await put('owner', A, 'chain', body({ isDoctor: true, serviceIds: [held.id] }));
    expect(kept.status, kept.text).toBe(200);
    expect((await entries('owner', A)).find((x) => x.userId === staff.chain.userId)).toMatchObject({
      isDoctor: true,
      serviceIds: [held.id],
    });
    expect(codeOf(await put('owner', A, 'a1', body({ serviceIds: [held.id] })))).toBe(
      '422 SERVICE_NOT_FOUND',
    );
  });

  it('removes more than 300 historical skills with one complete audit entry', async () => {
    const ids = Array.from({ length: 301 }, () => uuidv7());
    await withTenant(ta, async (tx) => {
      await tx.execute(sql`INSERT INTO services (tenant_id, id, name, duration_minutes, status, archived_at)
        SELECT current_setting('app.tenant_id')::uuid, id, id::text, 30, 'archived', now()
        FROM unnest(${sql.param(ids)}::uuid[]) AS id`);
      await tx.execute(sql`INSERT INTO branch_performers (tenant_id, branch_id, user_id)
        VALUES (${ta}::uuid, ${A}::uuid, ${staff.a2.userId}::uuid) ON CONFLICT DO NOTHING`);
      await tx.execute(sql`INSERT INTO staff_skills (tenant_id, branch_id, user_id, service_id)
        SELECT ${ta}::uuid, ${A}::uuid, ${staff.a2.userId}::uuid, id
        FROM unnest(${sql.param(ids)}::uuid[]) AS id`);
    });
    const before = await audits(staff.a2.userId);
    const reply = await put('owner', A, 'a2', body());
    expect(reply.status, reply.text).toBe(200);
    expect(json(reply.text).serviceIds).toEqual([]);
    const after = await audits(staff.a2.userId);
    expect(after).toHaveLength(before.length + 1);
    expect(after.at(-1)!.after.removedServiceIds).toEqual(expect.arrayContaining(ids));
    expect(
      (await entries('owner', A)).find((x) => x.userId === staff.a2.userId)?.serviceIds,
    ).toEqual([]);
  });

  it('races PUT skills against PATCH requiresDoctor: no 500, no deadlock, consistent end state', async () => {
    for (let round = 0; round < 10; round += 1) {
      const svc = await makeService(false);
      const [skill, patch] = await Promise.all([
        put('owner', A, 'a2', body({ serviceIds: [svc.id] })),
        call('owner', 'PATCH', `/services/${svc.id}`, {
          version: svc.version,
          requiresDoctor: true,
        }),
      ]);
      expect(skill.status, skill.text).toBeLessThan(500);
      expect(patch.status, patch.text).toBeLessThan(500);
      await withTenant(ta, async (tx) => {
        const { rows } = await tx.execute(
          sql`SELECT 1 FROM staff_skills k JOIN services s ON s.id = k.service_id
            JOIN branch_performers p ON p.user_id = k.user_id AND p.branch_id = k.branch_id
            WHERE s.requires_doctor AND NOT p.is_doctor`,
        );
        expect(rows).toEqual([]);
      });
      await put('owner', A, 'a2', body());
    }
    expect(logs.filter((l) => l.includes('40P01'))).toEqual([]);
  });

  it('a failed write leaves no audit row and the list unchanged', async () => {
    const before = await entries('owner', A);
    const auditBefore = await audits(staff.a2.userId);
    const bad = await put('owner', A, 'a2', { isDoctor: 'yes' });
    expect(codeOf(bad)).toBe('400 BAD_REQUEST');
    expect(await audits(staff.a2.userId)).toEqual(auditBefore);
    expect(await entries('owner', A)).toEqual(before);
  });
});
