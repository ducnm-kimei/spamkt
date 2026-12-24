// POST /api/branches and POST /api/branches/:id/archive (S1-12d): authorization, tenant isolation,
// quota exhaustion, races on the last quota slot and on the last two branches, lock order, atomic
// audit and the maintained used_branches counter against the live count.
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { branchSchema } from '@spamkt/shared';
import { branches, plans, services, userBranchRoles } from '../../src/db/schema/index.js';
import { AuditWriter } from '../../src/modules/audit/audit-writer.js';
import { BranchService } from '../../src/modules/branch/branch.service.js';
import type { PermissionCache } from '../../src/modules/rbac/permission-cache.js';
import { PermissionChanges } from '../../src/modules/rbac/permission-change.js';
import { seedSystemRoles } from '../../src/modules/rbac/seed-system-roles.js';
import { verifiedScope } from '../../src/modules/rbac/scope-sql.js';
import { closeDatabase, withPlatform, withTenant } from '../../src/platform/db/index.js';
import { send } from '../support/http.js';
import {
  bindHost,
  codeOf,
  json,
  type Server,
  signedIn,
  startServer,
} from '../support/session-http.js';
import { createBareTenant, insertSubscription } from '../support/bare-tenant-fixture.js';

let server: Server;
type User = Awaited<ReturnType<typeof signedIn>>;
interface Fx {
  tid: string;
  host: string;
  owner: User;
  manager: User;
  ids: string[];
}
let seq = 0;

/** A tenant with `n` active branches, quota `quota`, an owner (chain-wide) and a manager at branch 0. */
async function tenantWith(n: number, quota: number | null): Promise<Fx> {
  const tid = await createBareTenant(`Spa lifecycle ${++seq}`);
  const host = `lc-${seq}-${uuidv7().slice(-6)}.spa.localhost`;
  bindHost(host, tid);
  const owner = await signedIn(tid, 'Chu');
  const manager = await signedIn(tid, 'Quan ly');
  const ids = Array.from({ length: n }, () => uuidv7());
  if (quota !== null) {
    const planId = uuidv7();
    await withPlatform((tx) =>
      tx.insert(plans).values({
        id: planId,
        code: `lc_${planId.slice(-12)}`,
        name: 'P',
        maxBranches: 9,
        maxUsers: 9,
      }),
    );
    await insertSubscription(tid, { planId, branchQuota: quota, userQuota: 9 });
  }
  await withTenant(tid, async (tx) => {
    const roles = await seedSystemRoles(tx, tid);
    await tx.insert(branches).values(ids.map((id, i) => ({ id, tenantId: tid, name: `CS ${i}` })));
    await tx.insert(userBranchRoles).values([
      { tenantId: tid, userId: owner.userId, branchId: null, roleId: roles.owner },
      { tenantId: tid, userId: manager.userId, branchId: ids[0] ?? null, roleId: roles.manager },
    ]);
    if (quota !== null) await tx.execute(sql`UPDATE subscriptions SET used_branches = ${n}`);
  });
  return { tid, host, owner, manager, ids };
}

const call = (
  fx: Fx,
  method: 'GET' | 'POST',
  path: string,
  token?: string,
  body?: unknown,
  host = fx.host,
) =>
  send(server.port, method, `${host}:${server.port}`, path, {
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    lines: token === undefined ? [] : [['authorization', `Bearer ${token}`]],
  });
const create = (fx: Fx, name: string, token = fx.owner.token) =>
  call(fx, 'POST', '/branches', token, { name });
const archive = (fx: Fx, id: string, token = fx.owner.token) =>
  call(fx, 'POST', `/branches/${id}/archive`, token);

const counts = (tid: string) =>
  withTenant(tid, async (tx) => {
    const r = await tx.execute<{ used: number; live: number }>(
      sql`SELECT (SELECT used_branches FROM subscriptions) AS used,
                 (SELECT count(*)::int FROM branches WHERE status = 'active') AS live`,
    );
    return r.rows[0]!;
  });
const audits = (tid: string, action: string) =>
  withTenant(tid, async (tx) => {
    const r = await tx.execute<{ oid: string; j: string }>(
      sql`SELECT object_id::text AS oid, coalesce(after::text, '') || coalesce(before::text, '') AS j
            FROM audit_logs WHERE action = ${action} ORDER BY created_at, id`,
    );
    return r.rows;
  });

/** The booking frame of one branch (S16-02) plus the tenant's service count, read under RLS. */
const booking = (tid: string, branchId: string) =>
  withTenant(tid, async (tx) => {
    const q = async (s: string) => (await tx.execute(sql.raw(s))).rows;
    return {
      settings: await q(
        `SELECT min_lead_minutes, max_advance_days, slot_step_minutes, use_shifts, version FROM branch_booking_settings WHERE branch_id = '${branchId}'`,
      ),
      hours: await q(
        `SELECT weekday, opens_at::text AS o, closes_at::text AS c FROM branch_opening_hours WHERE branch_id = '${branchId}' ORDER BY weekday`,
      ),
      beds: await q(
        `SELECT name, kind, capacity, status FROM resources WHERE branch_id = '${branchId}' ORDER BY name`,
      ),
      enabled: await q(
        `SELECT s.sample_key, b.enabled FROM branch_services b JOIN services s ON s.id = b.service_id WHERE b.branch_id = '${branchId}' ORDER BY s.sample_key`,
      ),
      warehouses: await q(
        `SELECT name, is_default, status, version FROM warehouses WHERE branch_id = '${branchId}'`,
      ),
      services: Number((await q(`SELECT count(*)::int AS n FROM services`))[0]!.n),
    };
  });
const EMPTY_FRAME = { settings: [], hours: [], beds: [], enabled: [], warehouses: [], services: 0 };
/** Row counts of the five booking tables and the warehouses across the whole tenant (RLS). */
const bookingTotals = (tid: string) =>
  withTenant(tid, async (tx) => {
    const r = await tx.execute<Record<string, number>>(
      sql`SELECT (SELECT count(*)::int FROM branch_booking_settings) AS settings,
                 (SELECT count(*)::int FROM branch_opening_hours) AS hours,
                 (SELECT count(*)::int FROM resources) AS resources,
                 (SELECT count(*)::int FROM branch_services) AS branch_services,
                 (SELECT count(*)::int FROM services) AS services,
                 (SELECT count(*)::int FROM warehouses) AS warehouses`,
    );
    return r.rows[0]!;
  });
const NO_BOOKING = {
  settings: 0,
  hours: 0,
  resources: 0,
  branch_services: 0,
  services: 0,
  warehouses: 0,
};
const shiftTotals = (tid: string) =>
  withTenant(tid, async (tx) => {
    const r = await tx.execute<Record<string, number>>(
      sql`SELECT (SELECT count(*)::int FROM shift_templates) AS templates,
                 (SELECT count(*)::int FROM shift_template_segments) AS segments,
                 (SELECT count(*)::int FROM staff_weekly_schedules) AS weekly`,
    );
    return r.rows[0]!;
  });

beforeAll(async () => {
  server = await startServer();
});
afterAll(async () => {
  await server?.app.close();
  await closeDatabase();
});

describe('authorization and tenant isolation', () => {
  it('401 anonymous, 403 without tenant.settings, 400 invalid body, 404 foreign or missing branch', async () => {
    const a = await tenantWith(2, 5);
    const b = await tenantWith(2, 5);
    expect(codeOf(await create(a, 'X', ''))).toBe('401 AUTH_UNAUTHENTICATED');
    expect(codeOf(await call(a, 'POST', `/branches/${a.ids[1]}/archive`))).toBe(
      '401 AUTH_UNAUTHENTICATED',
    );
    expect(codeOf(await create(a, 'X', a.manager.token))).toBe('403 PERMISSION_DENIED');
    expect(codeOf(await archive(a, a.ids[1]!, a.manager.token))).toBe('403 PERMISSION_DENIED');
    for (const body of [
      {},
      { name: ' ' },
      { name: 'X', status: 'archived' },
      { name: 'X', tenantId: a.tid },
      { name: 'X', phone: '09' },
    ]) {
      expect((await call(a, 'POST', '/branches', a.owner.token, body)).status).toBe(400);
    }
    expect(codeOf(await archive(a, b.ids[0]!))).toBe('404 NOT_FOUND');
    expect(codeOf(await archive(a, uuidv7()))).toBe('404 NOT_FOUND');
    expect((await archive(a, 'nope')).status).toBe(400);
    expect((await create(a, 'X', b.owner.token)).status).toBe(401); // B's token on A's host
    expect(await counts(b.tid)).toEqual({ used: 2, live: 2 });
    expect((await counts(a.tid)).live).toBe(2);
  });

  it('a branch-scoped caller cannot archive outside its scope (service, explicit scope)', async () => {
    const a = await tenantWith(2, 5);
    const svc = new BranchService(new AuditWriter(), changesWith(new AuditWriter()));
    const access = {
      userId: a.owner.userId,
      scope: verifiedScope({ all: false, branchIds: [a.ids[0]!], assigned: false, own: false }),
    };
    await expect(
      svc.archive({ tenantId: a.tid, userId: a.owner.userId }, access, a.ids[1]!),
    ).rejects.toMatchObject({ status: 404 });
    expect((await counts(a.tid)).live).toBe(2);
  });
});

describe('create', () => {
  it('201, counter equals the live count, audit holds the id only, name rules', async () => {
    const fx = await tenantWith(1, 5);
    const reply = await call(fx, 'POST', '/branches', fx.owner.token, {
      name: ' Cơ sở Mới ',
      address: 'Q1',
      phone: '+842838123456',
    });
    expect(reply.status).toBe(201);
    const made = branchSchema.parse(json(reply.text));
    expect(made).toMatchObject({
      name: 'Cơ sở Mới',
      address: 'Q1',
      phone: '+842838123456',
      status: 'active',
    });
    expect(await counts(fx.tid)).toEqual({ used: 2, live: 2 });
    const rows = await audits(fx.tid, 'branch.created');
    expect(rows.map((r) => r.oid)).toEqual([made.id]);
    expect(rows[0]!.j).not.toContain('Mới');
    expect(rows[0]!.j).not.toContain('2838123456');
    expect(codeOf(await create(fx, 'cơ SỞ mới'))).toBe('409 BRANCH_NAME_TAKEN');
    expect(await counts(fx.tid)).toEqual({ used: 2, live: 2 });
    expect((await archive(fx, made.id)).status).toBe(200);
    expect((await create(fx, 'Cơ sở Mới')).status).toBe(201); // archived names are reusable
  });

  it('409 BRANCH_QUOTA_EXCEEDED at and above quota; existing branches stay usable; counter self-heals', async () => {
    const fx = await tenantWith(2, 2);
    expect(codeOf(await create(fx, 'Extra'))).toBe('409 BRANCH_QUOTA_EXCEEDED');
    await withTenant(fx.tid, (tx) => tx.execute(sql`UPDATE subscriptions SET used_branches = 0`)); // provisioning left 0
    expect(codeOf(await create(fx, 'Extra'))).toBe('409 BRANCH_QUOTA_EXCEEDED'); // live count wins
    await withTenant(fx.tid, (tx) => tx.execute(sql`UPDATE subscriptions SET used_branches = 9`)); // above quota
    expect(codeOf(await create(fx, 'Extra'))).toBe('409 BRANCH_QUOTA_EXCEEDED');
    expect((await archive(fx, fx.ids[1]!)).status).toBe(200);
    expect(await counts(fx.tid)).toEqual({ used: 1, live: 1 });
    expect((await audits(fx.tid, 'branch.created')).length).toBe(0);
  });

  it('a stale-high counter does not block creation: live count is the authority and the counter heals', async () => {
    const fx = await tenantWith(1, 3);
    await withTenant(fx.tid, (tx) => tx.execute(sql`UPDATE subscriptions SET used_branches = 5`));
    expect((await create(fx, 'Extra')).status).toBe(201);
    expect(await counts(fx.tid)).toEqual({ used: 2, live: 2 });
  });

  it('create and repeated archive by tenant.settings@all with membership on one other branch: 201/200, never 404', async () => {
    const fx = await tenantWith(2, 5);
    const svc = new BranchService(new AuditWriter(), changesWith(new AuditWriter()));
    const actor = { tenantId: fx.tid, userId: fx.manager.userId }; // assigned to ids[0] only
    const access = {
      userId: fx.manager.userId,
      scope: verifiedScope({ all: true, branchIds: [], assigned: false, own: false }),
    };
    const made = await svc.create(actor, { name: 'Moi' });
    expect(made).toMatchObject({ name: 'Moi', status: 'active' });
    expect((await svc.archive(actor, access, made.id)).status).toBe('archived');
    expect((await svc.archive(actor, access, made.id)).status).toBe('archived'); // idempotent
  });

  it('fails closed without a subscription', async () => {
    const fx = await tenantWith(1, null);
    expect(codeOf(await create(fx, 'Extra'))).toBe('409 BRANCH_SUBSCRIPTION_MISSING');
    expect((await counts(fx.tid)).live).toBe(1);
  });
});

describe('archive', () => {
  it('preserves assignments, is idempotent, refuses the last active branch, refreshes cached coverage', async () => {
    const fx = await tenantWith(2, 5);
    const target = fx.ids[0]!; // the manager's branch
    const meBranches = async () =>
      (
        (
          json((await call(fx, 'GET', '/me', fx.manager.token)).text) as {
            branches: { id: string }[];
          }
        ).branches ?? []
      ).map((b) => b.id);
    expect(await meBranches()).toEqual([target]); // warms the permission cache
    const first = await archive(fx, target);
    expect(first.status).toBe(200);
    expect(branchSchema.parse(json(first.text)).status).toBe('archived');
    const again = await archive(fx, target);
    expect(again.status).toBe(200);
    expect(await counts(fx.tid)).toEqual({ used: 1, live: 1 });
    expect((await audits(fx.tid, 'branch.archived')).map((r) => r.oid)).toEqual([target]);
    const kept = await withTenant(fx.tid, (tx) =>
      tx.execute<{ n: number }>(
        sql`SELECT count(*)::int AS n FROM user_branch_roles WHERE branch_id = ${target}::uuid`,
      ),
    );
    expect(kept.rows[0]!.n).toBe(1);
    expect(await meBranches()).toEqual([]); // revoked on the next request
    expect(codeOf(await archive(fx, fx.ids[1]!))).toBe('409 BRANCH_LAST_ACTIVE');
    expect(await counts(fx.tid)).toEqual({ used: 1, live: 1 });
  });
});

describe('races and lock order', () => {
  it('concurrent creates racing the last slot: exactly one wins, no deadlock, no drift', async () => {
    const fx = await tenantWith(2, 3);
    const out = await Promise.all(['A', 'B', 'C', 'D'].map((n) => create(fx, `Race ${n}`)));
    expect(out.filter((r) => r.status === 201)).toHaveLength(1);
    expect(out.filter((r) => r.status === 409).map(codeOf)).toEqual(
      Array(3).fill('409 BRANCH_QUOTA_EXCEEDED'),
    );
    expect(await counts(fx.tid)).toEqual({ used: 3, live: 3 });
    expect((await audits(fx.tid, 'branch.created')).length).toBe(1);
  });

  it('concurrent archives of the final two branches: exactly one archives', async () => {
    const fx = await tenantWith(2, 5);
    const out = await Promise.all(fx.ids.map((id) => archive(fx, id)));
    expect(out.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(codeOf(out.find((r) => r.status === 409)!)).toBe('409 BRANCH_LAST_ACTIVE');
    expect(out.filter((r) => r.status === 200)).toHaveLength(1);
    expect(await counts(fx.tid)).toEqual({ used: 1, live: 1 });
    expect((await audits(fx.tid, 'branch.archived')).length).toBe(1);
  });

  it('concurrent archive and create at full quota: consistent either way', async () => {
    const fx = await tenantWith(2, 2);
    const [a, c] = await Promise.all([archive(fx, fx.ids[1]!), create(fx, 'Moi')]);
    expect(a.status).toBe(200);
    expect([201, 409]).toContain(c.status);
    const { used, live } = await counts(fx.tid);
    expect(used).toBe(live);
    expect(live).toBe(c.status === 201 ? 2 : 1);
  });

  it('create waits for the subscription row lock taken first (rule 1), then applies', async () => {
    const fx = await tenantWith(1, 3);
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    let locked!: () => void;
    const hasLock = new Promise<void>((r) => (locked = r));
    const holder = withTenant(fx.tid, async (tx) => {
      await tx.execute(sql`SELECT 1 FROM subscriptions FOR UPDATE`);
      locked();
      await held;
    });
    await hasLock;
    let done = false;
    const pending = create(fx, 'Sau khoa').then((r) => ((done = true), r));
    await new Promise((r) => setTimeout(r, 400));
    expect(done).toBe(false);
    release();
    await holder;
    expect((await pending).status).toBe(201);
  });
});

function changesWith(audit: Pick<AuditWriter, 'record'>) {
  const cache = { invalidate: () => Promise.resolve(true) } as unknown as PermissionCache;
  return new PermissionChanges(cache, audit, { warn: () => undefined });
}

describe('atomicity', () => {
  it('a failing audit rolls back the branch and the counter (create and archive)', async () => {
    const fx = await tenantWith(2, 5);
    const failing = {
      record: () => Promise.reject(new Error('audit down')),
    } as unknown as AuditWriter;
    const svc = new BranchService(failing, changesWith(failing));
    const actor = { tenantId: fx.tid, userId: fx.owner.userId };
    const access = {
      userId: fx.owner.userId,
      scope: verifiedScope({ all: true, branchIds: [], assigned: false, own: false }),
    };
    await expect(svc.create(actor, { name: 'Rolled back' })).rejects.toThrow('audit down');
    await expect(svc.archive(actor, access, fx.ids[1]!)).rejects.toThrow('audit down');
    expect(await counts(fx.tid)).toEqual({ used: 2, live: 2 });
    expect(await bookingTotals(fx.tid)).toEqual(NO_BOOKING); // the booking frame rolled back too
    expect(await shiftTotals(fx.tid)).toEqual({ templates: 0, segments: 0, weekly: 0 });
    expect(await audits(fx.tid, 'branch.booking_defaults_applied')).toEqual([]);
  });
});

describe('booking defaults (S16-02)', () => {
  const madeId = (reply: { status: number; text: string }) => {
    expect(reply.status).toBe(201);
    return branchSchema.parse(json(reply.text)).id;
  };

  it('a new branch gets the three preset templates; the chain-wide owner gets the weekly schedule, the branch-0 manager none (S16-04)', async () => {
    const fx = await tenantWith(1, 5);
    const b = await tenantWith(1, 5);
    const id = madeId(await create(fx, 'Ca mac dinh'));
    const state = await withTenant(fx.tid, async (tx) => ({
      templates: (
        await tx.execute(sql`
          SELECT t.preset_key, t.name, t.status, s.position, s.starts_local::text AS s,
                 s.ends_local::text AS e
            FROM shift_templates t JOIN shift_template_segments s ON s.template_id = t.id
           WHERE t.branch_id = ${id}::uuid ORDER BY t.preset_key`)
      ).rows,
      weekly: (
        await tx.execute(sql`
          SELECT w.user_id, w.weekday, t.preset_key
            FROM staff_weekly_schedules w
            LEFT JOIN shift_templates t ON t.id = w.template_id
           WHERE w.branch_id = ${id}::uuid ORDER BY w.weekday`)
      ).rows,
      legacyTemplates: (
        await tx.execute<{ n: number }>(
          sql`SELECT count(*)::int AS n FROM shift_templates WHERE branch_id = ${fx.ids[0]!}::uuid`,
        )
      ).rows[0]!.n,
    }));
    expect(state.templates).toEqual([
      {
        preset_key: 'afternoon',
        name: 'Ca chiều',
        status: 'active',
        position: 1,
        s: '14:00:00',
        e: '20:00:00',
      },
      {
        preset_key: 'full_day',
        name: 'Cả ngày',
        status: 'active',
        position: 1,
        s: '08:00:00',
        e: '20:00:00',
      },
      {
        preset_key: 'morning',
        name: 'Ca sáng',
        status: 'active',
        position: 1,
        s: '08:00:00',
        e: '14:00:00',
      },
    ]);
    expect(state.weekly).toEqual(
      [1, 2, 3, 4, 5, 6, 7].map((weekday) => ({
        user_id: fx.owner.userId,
        weekday,
        preset_key: 'full_day',
      })),
    );
    expect(state.weekly.filter((r) => r.user_id === fx.manager.userId)).toEqual([]);
    expect(state.legacyTemplates).toBe(0);
    expect(await shiftTotals(fx.tid)).toEqual({ templates: 3, segments: 3, weekly: 7 });
    expect(await shiftTotals(b.tid)).toEqual({ templates: 0, segments: 0, weekly: 0 });
  });

  it('a new branch gets the B2 frame; no sample service is created; old branches and other tenants untouched', async () => {
    const fx = await tenantWith(1, 5);
    const b = await tenantWith(1, 5);
    const id = madeId(await create(fx, 'Khung mac dinh'));
    expect(await booking(fx.tid, id)).toEqual({
      settings: [
        {
          min_lead_minutes: 60,
          max_advance_days: 30,
          slot_step_minutes: 30,
          use_shifts: false,
          version: 1,
        },
      ],
      hours: [1, 2, 3, 4, 5, 6, 7].map((weekday) => ({ weekday, o: '08:00:00', c: '20:00:00' })),
      beds: ['Giường 1', 'Giường 2'].map((name) => ({
        name,
        kind: 'bed',
        capacity: 1,
        status: 'active',
      })),
      enabled: [],
      // S27-03: the default warehouse of the new branch only (never spa-wide, never a backfill).
      warehouses: [{ name: 'Kho chính', is_default: true, status: 'active', version: 1 }],
      services: 0,
    });
    expect(await booking(fx.tid, fx.ids[0]!)).toEqual(EMPTY_FRAME); // no backfill of old branches
    expect(await booking(b.tid, id)).toEqual(EMPTY_FRAME);
    expect(await bookingTotals(b.tid)).toEqual(NO_BOOKING);
  });

  it('enables only the active sample services and creates none', async () => {
    const fx = await tenantWith(1, 5);
    await withTenant(fx.tid, (tx) =>
      tx.insert(services).values([
        {
          tenantId: fx.tid,
          name: 'Mau da',
          durationMinutes: 60,
          sampleKey: 'facial_basic',
        },
        {
          tenantId: fx.tid,
          name: 'Mau goi',
          durationMinutes: 60,
          sampleKey: 'head_spa',
          status: 'archived',
          archivedAt: new Date(),
        },
        { tenantId: fx.tid, name: 'Dich vu rieng', durationMinutes: 60 },
      ]),
    );
    const id = madeId(await create(fx, 'Co mau'));
    const frame = await booking(fx.tid, id);
    expect(frame.enabled).toEqual([{ sample_key: 'facial_basic', enabled: true }]);
    expect(frame.services).toBe(3);
  });

  it('409 quota and 409 name taken add no booking rows', async () => {
    const full = await tenantWith(2, 2);
    const before = await bookingTotals(full.tid);
    expect(codeOf(await create(full, 'Extra'))).toBe('409 BRANCH_QUOTA_EXCEEDED');
    expect(await bookingTotals(full.tid)).toEqual(before);

    const fx = await tenantWith(1, 5);
    madeId(await create(fx, 'Trung ten'));
    const after = await bookingTotals(fx.tid);
    expect(codeOf(await create(fx, 'trung TEN'))).toBe('409 BRANCH_NAME_TAKEN');
    expect(await bookingTotals(fx.tid)).toEqual(after);
  });

  it('audits the frame copy once per new branch, as the creator, in the same transaction (S16-11b)', async () => {
    const fx = await tenantWith(1, 5);
    const b = await tenantWith(1, 5);
    const id = madeId(await create(fx, 'Co audit'));
    const state = await withTenant(fx.tid, async (tx) => ({
      audit: (
        await tx.execute(sql`
          SELECT actor_kind, actor_id::text AS actor_id, object_type, object_id::text AS object_id,
                 before, after, outbox_event_id::text AS outbox_event_id, id::text AS id
            FROM audit_logs WHERE action = 'branch.booking_defaults_applied'`)
      ).rows,
      outbox: (
        await tx.execute(sql`
          SELECT id::text AS id FROM outbox_events
           WHERE event_type = 'audit.branch.booking_defaults_applied'`)
      ).rows,
    }));
    expect(state.audit).toEqual([
      {
        actor_kind: 'user',
        actor_id: fx.owner.userId,
        object_type: 'branch',
        object_id: id,
        before: null,
        after: null,
        outbox_event_id: expect.any(String),
        id: expect.any(String),
      },
    ]);
    expect(state.outbox).toEqual([{ id: state.audit[0]!.outbox_event_id }]);
    expect(await audits(b.tid, 'branch.booking_defaults_applied')).toEqual([]);
  });

  it('403, 409 quota and 409 name taken write no frame audit (S16-11b)', async () => {
    const full = await tenantWith(2, 2);
    expect(codeOf(await create(full, 'Extra'))).toBe('409 BRANCH_QUOTA_EXCEEDED');
    expect(await audits(full.tid, 'branch.booking_defaults_applied')).toEqual([]);

    const fx = await tenantWith(1, 5);
    expect(codeOf(await create(fx, 'X', fx.manager.token))).toBe('403 PERMISSION_DENIED');
    expect(await audits(fx.tid, 'branch.booking_defaults_applied')).toEqual([]);
    const id = madeId(await create(fx, 'Trung ten'));
    expect(codeOf(await create(fx, 'trung TEN'))).toBe('409 BRANCH_NAME_TAKEN');
    expect(await audits(fx.tid, 'branch.booking_defaults_applied')).toEqual([{ oid: id, j: '' }]);
  });

  it('two branches created in turn each get exactly one frame', async () => {
    const fx = await tenantWith(1, 5);
    const first = madeId(await create(fx, 'Thu nhat'));
    const second = madeId(await create(fx, 'Thu hai'));
    for (const id of [first, second]) {
      const frame = await booking(fx.tid, id);
      expect(frame.settings).toHaveLength(1);
      expect(frame.hours).toHaveLength(7);
      expect(frame.beds).toHaveLength(2);
      expect(frame.warehouses).toEqual([
        { name: 'Kho chính', is_default: true, status: 'active', version: 1 },
      ]);
    }
    expect(await bookingTotals(fx.tid)).toEqual({
      settings: 2,
      hours: 14,
      resources: 4,
      branch_services: 0,
      services: 0,
      warehouses: 2,
    });
  });
});
