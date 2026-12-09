// S16-03a: branch booking setup checklist over HTTP, including scope and current configuration.
import type { AddressInfo } from 'node:net';
import { createLogger } from '@spamkt/logger';
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app.module.js';
import { branches, rolePermissions, roles, userBranchRoles } from '../../src/db/schema/index.js';
import { lockRbacRevision } from '../../src/modules/rbac/revision-lock.js';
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

type Key = 'owner' | 'mgrA' | 'saleA' | 'settingsA' | 'ownerT2';
let server: Server;
let ta: string;
let tb: string;
let A: string;
let B: string;
let actors: Record<Key, SignedIn>;
const hostOf: Record<string, string> = {};
const HOST = { a: `setup-${uuidv7()}.spa.localhost`, b: `setup-b-${uuidv7()}.spa.localhost` };
const call = (key: Key, path: string) =>
  send(server.port, 'GET', `${key === 'ownerT2' ? HOST.b : HOST.a}:${server.port}`, path, {
    lines: [['authorization', `Bearer ${actors[key].token}`]],
  });
const checklistPath = (branchId: string) => `/branches/${branchId}/booking-settings/checklist`;
const problemOf = (text: string) => {
  const body = json(text);
  delete body.requestId;
  return body;
};
const newBranch = async () => {
  const id = uuidv7();
  await withTenant(ta, (tx) =>
    tx.insert(branches).values({ id, tenantId: ta, name: `Setup ${id.slice(-8)}` }),
  );
  return id;
};
const configureBranch = (branchId: string, useShifts: boolean) =>
  withTenant(ta, async (tx) => {
    await tx.execute(sql`INSERT INTO branch_booking_settings (tenant_id, branch_id, use_shifts)
      VALUES (${ta}, ${branchId}, ${useShifts})`);
    await tx.execute(sql`INSERT INTO branch_opening_hours (tenant_id, branch_id, weekday,
      opens_at, closes_at) VALUES (${ta}, ${branchId}, 1, '08:00', '18:00')`);
  });
const addService = (
  branchId: string,
  opts: { resourceKind?: string | null; enabled?: boolean; status?: 'active' | 'archived' } = {},
) =>
  withTenant(ta, async (tx) => {
    const id = uuidv7();
    const status = opts.status ?? 'active';
    await tx.execute(sql`INSERT INTO services (id, tenant_id, name, duration_minutes, resource_kind,
      status, archived_at) VALUES (${id}, ${ta}, ${`Treatment ${id.slice(-8)}`}, 30,
      ${opts.resourceKind ?? null}, ${status}, ${status === 'archived' ? sql`now()` : null})`);
    await tx.execute(sql`INSERT INTO branch_services (tenant_id, branch_id, service_id, enabled)
      VALUES (${ta}, ${branchId}, ${id}, ${opts.enabled ?? true})`);
    return id;
  });
const addPerformer = async (
  branchId: string,
  serviceId: string,
  opts: { performerStatus?: 'active' | 'inactive'; userDisabled?: boolean } = {},
) =>
  withTenant(ta, async (tx) => {
    const userId = uuidv7();
    await lockRbacRevision(tx);
    await tx.execute(sql`INSERT INTO users (id, tenant_id, full_name, email, status, disabled_at)
      VALUES (${userId}, ${ta}, 'Checklist performer', ${`${userId}@test.vn`},
        ${opts.userDisabled ? 'disabled' : 'active'}, ${opts.userDisabled ? sql`now()` : null})`);
    await tx.execute(sql`INSERT INTO branch_performers (tenant_id, branch_id, user_id, status)
      VALUES (${ta}, ${branchId}, ${userId}, ${opts.performerStatus ?? 'active'})`);
    const roleIds = await seedSystemRoles(tx, ta);
    await tx.insert(userBranchRoles).values({
      tenantId: ta,
      userId,
      roleId: roleIds.technician,
      branchId: null,
    });
    await tx.execute(sql`INSERT INTO staff_skills (tenant_id, branch_id, user_id, service_id)
      VALUES (${ta}, ${branchId}, ${userId}, ${serviceId})`);
    return userId;
  });
const addResource = (branchId: string, status: 'active' | 'archived' = 'active') =>
  withTenant(ta, async (tx) => {
    const id = uuidv7();
    await tx.execute(sql`INSERT INTO resources (id, tenant_id, branch_id, name, kind, status, archived_at)
      VALUES (${id}, ${ta}, ${branchId}, ${`Bed ${id.slice(-8)}`}, 'bed', ${status},
        ${status === 'archived' ? sql`now()` : null})`);
    return id;
  });
const addShift = (branchId: string, userId: string, timing: 'future' | 'past') =>
  withTenant(ta, (tx) =>
    timing === 'future'
      ? tx.execute(sql`INSERT INTO shifts (id, tenant_id, branch_id, user_id, work_date,
          starts_at, ends_at, created_by) VALUES (${uuidv7()}, ${ta}, ${branchId}, ${userId},
          ((now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date + 1),
          (((now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date + 1 + time '08:00')
            AT TIME ZONE 'Asia/Ho_Chi_Minh'),
          (((now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date + 1 + time '09:00')
            AT TIME ZONE 'Asia/Ho_Chi_Minh'), ${userId})`)
      : tx.execute(sql`INSERT INTO shifts (id, tenant_id, branch_id, user_id, work_date,
          starts_at, ends_at, created_by) VALUES (${uuidv7()}, ${ta}, ${branchId}, ${userId},
          ((now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date - 2),
          (((now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date - 2 + time '08:00')
            AT TIME ZONE 'Asia/Ho_Chi_Minh'),
          (((now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date - 2 + time '09:00')
            AT TIME ZONE 'Asia/Ho_Chi_Minh'), ${userId})`),
  );
const addWeeklySchedule = (branchId: string, userId: string, working: boolean) =>
  withTenant(ta, async (tx) => {
    const templateId = working ? uuidv7() : null;
    if (templateId) {
      await tx.execute(sql`INSERT INTO shift_templates (id, tenant_id, branch_id, name)
        VALUES (${templateId}, ${ta}, ${branchId}, 'Weekly full day')`);
      await tx.execute(sql`INSERT INTO shift_template_segments
        (id, tenant_id, template_id, branch_id, position, starts_local, ends_local)
        VALUES (${uuidv7()}, ${ta}, ${templateId}, ${branchId}, 1, '08:00', '20:00')`);
    }
    await tx.execute(sql`INSERT INTO staff_weekly_schedules
      (id, tenant_id, branch_id, user_id, weekday, template_id)
      SELECT gen_random_uuid(), ${ta}, ${branchId}, ${userId}, n, ${templateId}::uuid
      FROM generate_series(1, 7) AS days(n)`);
  });

beforeAll(async () => {
  [ta, tb] = [await createTestTenant(), await createTestTenant()];
  Object.assign(hostOf, { [HOST.a]: ta, [HOST.b]: tb });
  const keys: Key[] = ['owner', 'mgrA', 'saleA', 'settingsA', 'ownerT2'];
  const entries: [Key, SignedIn][] = [];
  for (const key of keys)
    entries.push([key, await signedIn(key === 'ownerT2' ? tb : ta, `Staff ${key}`)]);
  actors = Object.fromEntries(entries) as Record<Key, SignedIn>;
  [A, B] = [uuidv7(), uuidv7()];
  await withTenant(ta, async (tx) => {
    await tx.insert(branches).values([
      { id: A, tenantId: ta, name: 'Branch A' },
      { id: B, tenantId: ta, name: 'Branch B' },
    ]);
    await lockRbacRevision(tx);
    const settingsRole = uuidv7();
    await tx
      .insert(roles)
      .values({ id: settingsRole, tenantId: ta, name: `Settings ${settingsRole}` });
    await tx.insert(rolePermissions).values({
      tenantId: ta,
      roleId: settingsRole,
      permissionKey: 'booking.settings',
      scope: 'branch',
    });
    const system = await seedSystemRoles(tx, ta);
    for (const [key, roleId, branchId] of [
      ['owner', system.owner, null],
      ['mgrA', system.manager, A],
      ['saleA', system.sale, A],
      ['settingsA', settingsRole, A],
    ] as const)
      await tx.insert(userBranchRoles).values({
        tenantId: ta,
        userId: actors[key].userId,
        roleId,
        branchId,
      });
  });
  await withTenant(tb, async (tx) => {
    const system = await seedSystemRoles(tx, tb);
    await tx.insert(userBranchRoles).values({
      tenantId: tb,
      userId: actors.ownerT2.userId,
      roleId: system.owner,
      branchId: null,
    });
  });
  const app = await createApp(config, createLogger('debug'), [], {
    tenantResolver: {
      resolve: async (req) => hostOf[(req.headers.host ?? '').split(':')[0]!] ?? ta,
    },
  });
  await app.listen(0, '127.0.0.1');
  server = { app, port: (app.getHttpServer().address() as AddressInfo).port };
}, 60_000);

afterAll(async () => {
  await server?.app.close();
  await closeDatabase();
});

describe('GET /branches/:branchId/booking-settings/checklist', () => {
  it('allows owner, branch manager and a booking.settings-only role with no-store', async () => {
    for (const key of ['owner', 'mgrA', 'settingsA'] as const) {
      const reply = await call(key, checklistPath(A));
      expect(reply.status, reply.text).toBe(200);
      expect(reply.headers['cache-control']).toBe('no-store');
      expect(json(reply.text).branchId).toBe(A);
    }
    expect(codeOf(await call('saleA', checklistPath(A)))).toBe('403 PERMISSION_DENIED');
  });

  it('returns the same 404 for out-of-scope, foreign, malformed and unknown branches', async () => {
    const misses = await Promise.all([
      call('mgrA', checklistPath(B)),
      call('ownerT2', checklistPath(A)),
      call('owner', checklistPath('not-a-uuid')),
      call('owner', checklistPath(uuidv7())),
    ]);
    for (const reply of misses) expect(codeOf(reply)).toBe('404 NOT_FOUND');
    for (const reply of misses) expect(problemOf(reply.text)).toEqual(problemOf(misses[0]!.text));
  });

  it('sees permission revocation on the same session', async () => {
    await withTenant(ta, async (tx) => {
      await lockRbacRevision(tx);
      await tx.execute(sql`DELETE FROM user_branch_roles
        WHERE user_id = ${actors.settingsA.userId}::uuid AND branch_id = ${A}::uuid`);
    });
    expect(codeOf(await call('settingsA', checklistPath(A)))).toBe('403 PERMISSION_DENIED');
  });

  it('reports all gaps, ignores past and other-branch shifts, then clears them for a future shift', async () => {
    const branch = await newBranch();
    const other = await newBranch();
    await configureBranch(branch, true);
    const serviceId = await addService(branch, { resourceKind: 'bed' });
    const performerId = await addPerformer(branch, serviceId);
    await withTenant(ta, (tx) =>
      tx.execute(sql`INSERT INTO branch_performers
      (tenant_id, branch_id, user_id) VALUES (${ta}, ${other}, ${performerId})`),
    );
    await addShift(branch, performerId, 'past');
    await addShift(other, performerId, 'future');

    const gaps = await call('owner', checklistPath(branch));
    expect(gaps.status, gaps.text).toBe(200);
    expect(json(gaps.text).items).toEqual([
      {
        code: 'no_resource',
        resourceKind: 'bed',
        services: [{ id: serviceId, name: expect.any(String) }],
      },
      {
        code: 'no_shift',
        resourceKind: null,
        services: [{ id: serviceId, name: expect.any(String) }],
      },
    ]);
    expect(gaps.text).not.toContain(performerId);

    await addResource(branch);
    await addShift(branch, performerId, 'future');
    const clear = await call('owner', checklistPath(branch));
    expect(clear.status, clear.text).toBe(200);
    expect(json(clear.text).items).toEqual([]);
  });

  it('does not list no_shift when an eligible performer has a weekly schedule', async () => {
    const branch = await newBranch();
    await configureBranch(branch, true);
    const serviceId = await addService(branch);
    const performerId = await addPerformer(branch, serviceId);
    await addWeeklySchedule(branch, performerId, true);
    const reply = await call('owner', checklistPath(branch));
    expect(reply.status, reply.text).toBe(200);
    expect(json(reply.text).items).toEqual([]);
  });

  it('still lists no_shift when all weekly schedule days are empty', async () => {
    const branch = await newBranch();
    await configureBranch(branch, true);
    const serviceId = await addService(branch);
    const performerId = await addPerformer(branch, serviceId);
    await addWeeklySchedule(branch, performerId, false);
    const reply = await call('owner', checklistPath(branch));
    expect(reply.status, reply.text).toBe(200);
    expect(json(reply.text).items).toEqual([
      {
        code: 'no_shift',
        resourceKind: null,
        services: [{ id: serviceId, name: expect.any(String) }],
      },
    ]);
  });

  it('reports an empty branch and excludes disabled, archived and inactive configuration', async () => {
    const empty = await newBranch();
    const emptyReply = await call('owner', checklistPath(empty));
    expect(json(emptyReply.text).items).toEqual([
      { code: 'no_opening_hours', resourceKind: null, services: [] },
      { code: 'no_service', resourceKind: null, services: [] },
    ]);

    const hiddenServices = await newBranch();
    await configureBranch(hiddenServices, false);
    await addService(hiddenServices, { enabled: false });
    await addService(hiddenServices, { status: 'archived' });
    const noServices = await call('owner', checklistPath(hiddenServices));
    expect(json(noServices.text).items).toEqual([
      { code: 'no_service', resourceKind: null, services: [] },
    ]);

    const inactive = await newBranch();
    await configureBranch(inactive, false);
    const serviceId = await addService(inactive, { resourceKind: 'bed' });
    const inactivePerformer = await addPerformer(inactive, serviceId, {
      performerStatus: 'inactive',
    });
    const disabledUser = await addPerformer(inactive, serviceId, { userDisabled: true });
    await addResource(inactive, 'archived');
    const ignored = await call('owner', checklistPath(inactive));
    expect(json(ignored.text).items).toEqual([
      {
        code: 'no_resource',
        resourceKind: 'bed',
        services: [{ id: serviceId, name: expect.any(String) }],
      },
      {
        code: 'no_performer',
        resourceKind: null,
        services: [{ id: serviceId, name: expect.any(String) }],
      },
    ]);
    expect(ignored.text).not.toContain(inactivePerformer);
    expect(ignored.text).not.toContain(disabledUser);
  });
});
