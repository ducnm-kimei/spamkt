// S5-16d (permissions.md §7.5, CLAUDE.md invariants 7 and 8): every S5 write route is driven with
// canary values (leave / swap / rejection reasons, staff and customer names, a reminder template
// text, a full customer phone). The canaries must appear in no audit_logs row, no outbox_events
// payload, no notifications row and no logger line of the sweep tee (test/setup/log-tee.ts; the
// whole tee dir is scanned again by support/log-scan.mjs at the end of `make test`). Real HTTP over
// the Compose DB. Failure messages never print a canary or the phone: assertions are on counts.
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { JOB_CATALOGUE, localDateTimeToUtcMs, maskPhone, utcMsToLocal } from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { v5 as uuidv5, v7 as uuid } from 'uuid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { branches, rolePermissions, roles, userBranchRoles } from '../../src/db/schema/index.js';
import { seedSystemRoles } from '../../src/modules/rbac/seed-system-roles.js';
import { closeDatabase, withTenant } from '../../src/platform/db/index.js';
import { WORKER_REGISTRATIONS } from '../../src/platform/queue/worker.module.js';
import { send } from '../support/http.js';
import {
  bindHost,
  json,
  type Server,
  type SignedIn,
  signedIn,
  startServer,
} from '../support/session-http.js';
import { createTestTenant } from '../support/tenant-fixture.js';

type Key = 'owner' | 'manager' | 'register' | 'tech';
interface World {
  tenant: string;
  host: string;
  branch: string;
  service: string;
  customer: string;
  templateId: string;
  templateVersion: number;
  actors: Record<Key, SignedIn>;
}

// The tail of a UUID v7 is random (its head is a timestamp).
const RAND = uuid().replaceAll('-', '').slice(-8).toUpperCase();
const REASON = `private-note-shift-sweep ${RAND}`;
const REJECT_REASON = `${REASON} reject`;
const TEMPLATE_TEXT = `private-note-shift-sweep template ${RAND}`;
const staffName = (key: Key) => `SHIFTSWEEP-NAME-${key.toUpperCase()}${RAND}`;
const CUSTOMER_NAME = `SHIFTSWEEP-NAME-C${RAND}`;
const PHONE = '+84912345678';
const PHONE_DIGITS = '912345678';
const CANARIES = [
  REASON,
  REJECT_REASON,
  TEMPLATE_TEXT,
  'private-note-shift-sweep',
  CUSTOMER_NAME,
  ...(['owner', 'manager', 'register', 'tech'] as const).map(staffName),
  'SHIFTSWEEP-NAME-',
  PHONE_DIGITS,
];
/** How many canaries `text` holds (a number, so a failure never prints the text). */
const leaks = (text: string) => CANARIES.filter((c) => text.includes(c)).length;

let server: Server;
let A: World;
let B: World;
const doneJobs = new Set<string>();

const dayOf = (offset: number) =>
  new Date(Date.parse(utcMsToLocal(Date.now()).date) + offset * 86_400_000)
    .toISOString()
    .slice(0, 10);
const mondayAfter = (offset: number) => {
  const d = new Date(Date.parse(dayOf(offset)));
  d.setUTCDate(d.getUTCDate() + ((8 - d.getUTCDay()) % 7 || 7));
  return d.toISOString().slice(0, 10);
};

const call = (w: World, key: Key, method: string, url: string, body?: unknown) =>
  send(server.port, method, `${w.host}:${server.port}`, url, {
    lines: [['authorization', `Bearer ${w.actors[key].token}`]],
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
/** Status only in the message: a response body may hold a reason, so it is never printed. */
const ok = (r: { status: number }, status: number, what: string) => {
  if (r.status !== status) throw new Error(`${what}: status ${r.status}, expected ${status}`);
};

async function world(tag: string): Promise<World> {
  const tenant = await createTestTenant();
  const keys: Key[] = ['owner', 'manager', 'register', 'tech'];
  const actors = Object.fromEntries(
    await Promise.all(keys.map(async (k) => [k, await signedIn(tenant, staffName(k))] as const)),
  ) as Record<Key, SignedIn>;
  const w: World = {
    tenant,
    host: `${tag}-${RAND.toLowerCase()}.spa.localhost`,
    branch: uuid(),
    service: uuid(),
    customer: uuid(),
    templateId: '',
    templateVersion: 0,
    actors,
  };
  bindHost(w.host, tenant);
  await withTenant(tenant, async (tx) => {
    await tx.insert(branches).values({ id: w.branch, tenantId: tenant, name: 'A' });
    const ids = await seedSystemRoles(tx, tenant);
    await tx.insert(userBranchRoles).values({
      tenantId: tenant,
      userId: actors.owner.userId,
      roleId: ids.owner,
      branchId: null,
    });
    // manager: decides requests; register: asks; tech: works the appointment, no customer.view.
    const grants: Record<string, [string, string][]> = {
      manager: [
        ['shift.manage', 'branch'],
        ['shift.view', 'branch'],
      ],
      register: [
        ['shift.register', 'own'],
        ['shift.view', 'own'],
      ],
      tech: [
        ['appointment.view', 'own'],
        ['shift.view', 'own'],
      ],
    };
    for (const [key, list] of Object.entries(grants)) {
      const roleId = uuid();
      await tx
        .insert(roles)
        .values({ id: roleId, tenantId: tenant, name: `Sweep ${key} ${roleId}` });
      await tx.insert(rolePermissions).values(
        list.map(([permissionKey, scope]) => ({
          tenantId: tenant,
          roleId,
          permissionKey: permissionKey as never,
          scope: scope as never,
        })),
      );
      await tx.insert(userBranchRoles).values({
        tenantId: tenant,
        userId: actors[key as Key].userId,
        roleId,
        branchId: w.branch,
      });
    }
    for (const key of ['manager', 'register', 'tech'] as const)
      await tx.execute(sql`INSERT INTO branch_performers (tenant_id, branch_id, user_id)
        VALUES (${tenant}::uuid, ${w.branch}::uuid, ${actors[key].userId}::uuid)`);
    await tx.execute(sql`INSERT INTO services (id, tenant_id, name, duration_minutes)
      VALUES (${w.service}::uuid, ${tenant}::uuid, 'Treatment', 30)`);
    await tx.execute(sql`INSERT INTO branch_services (tenant_id, branch_id, service_id)
      VALUES (${tenant}::uuid, ${w.branch}::uuid, ${w.service}::uuid)`);
    await tx.execute(sql`INSERT INTO customers (id, tenant_id, primary_branch_id, source, full_name)
      VALUES (${w.customer}::uuid, ${tenant}::uuid, ${w.branch}::uuid, 'manual', ${CUSTOMER_NAME})`);
  });
  const created = await call(w, 'owner', 'POST', `/branches/${w.branch}/shift-templates`, {
    name: `Afternoon ${uuid()}`,
    segments: [{ startsLocal: '14:00', endsLocal: '17:00' }],
  });
  ok(created, 201, 'create template');
  w.templateId = String(json(created.text).id);
  w.templateVersion = Number(json(created.text).version);
  return w;
}

const seedShift = (w: World, key: Key, date: string) =>
  withTenant(w.tenant, (tx) =>
    tx.execute(sql`INSERT INTO shifts
      (id, tenant_id, branch_id, user_id, work_date, starts_at, ends_at, created_by, version)
      VALUES (${uuid()}::uuid, ${w.tenant}::uuid, ${w.branch}::uuid, ${w.actors[key].userId}::uuid,
        ${date}::date, ${new Date(localDateTimeToUtcMs(date, 480)).toISOString()}::timestamptz,
        ${new Date(localDateTimeToUtcMs(date, 720)).toISOString()}::timestamptz,
        ${w.actors.owner.userId}::uuid, 3)`),
  );

async function appointment(w: World, minutes: number): Promise<string> {
  const id = uuid();
  const start = new Date(localDateTimeToUtcMs(utcMsToLocal(Date.now()).date, minutes));
  await withTenant(w.tenant, (tx) =>
    tx.execute(sql`INSERT INTO appointments
      (id, tenant_id, customer_id, branch_id, service_id, performer_user_id, starts_at, ends_at,
       blocked_until, status, source, created_by, contact_phone_e164)
      VALUES (${id}::uuid, ${w.tenant}::uuid, ${w.customer}::uuid, ${w.branch}::uuid,
        ${w.service}::uuid, ${w.actors.tech.userId}::uuid, ${start.toISOString()}::timestamptz,
        ${new Date(start.getTime() + 30 * 60_000).toISOString()}::timestamptz,
        ${new Date(start.getTime() + 35 * 60_000).toISOString()}::timestamptz, 'confirmed',
        'staff', ${w.actors.owner.userId}::uuid, ${PHONE})`),
  );
  return id;
}

/** Runs every queued shift.notify job of the tenant, as the worker would. */
async function runJobs(w: World) {
  const rows = await withTenant(w.tenant, async (tx) =>
    (
      await tx.execute<{ id: string; payload: { data: Record<string, unknown> } }>(sql`
        SELECT id::text AS id, payload FROM outbox_events
        WHERE event_type = 'queue.job' AND payload->>'type' = 'shift.notify' ORDER BY id`)
    ).rows.filter((r) => !doneJobs.has(r.id)),
  );
  const runner = WORKER_REGISTRATIONS.find((r) => r.queue === 'reminder')?.handlers[
    'shift.notify'
  ]?.[1];
  if (!runner || !('run' in runner)) throw new Error('SHIFT_NOTIFY_RUNNER_MISSING');
  for (const row of rows) {
    doneJobs.add(row.id);
    const data = JOB_CATALOGUE['shift.notify'].data[1].parse(row.payload.data);
    await runner.run(data, {
      tenantId: w.tenant,
      jobId: uuidv5(`${data.opId}/${data.kind}`, uuidv5.URL),
      inTenant: (fn) => withTenant(w.tenant, fn),
      delay: async () => {
        throw new Error('UNEXPECTED_DELAY');
      },
      rateLimit: async () => {
        throw new Error('UNEXPECTED_RATE_LIMIT');
      },
    });
  }
}

/** Drives every S5 write route of a world with the canaries; returns the technician's /me/today. */
async function drive(w: World): Promise<string> {
  const { branch } = w;
  const base = `/branches/${branch}`;
  // Settings and the reminder template text (a tenant-wide setting).
  const settings = await call(w, 'owner', 'PUT', `${base}/booking-settings`, {
    version: 0,
    minLeadMinutes: 30,
    maxAdvanceDays: 90,
    slotStepMinutes: 30,
    useShifts: true,
    openingHours: [],
    closures: [],
  });
  ok(settings, 200, 'booking-settings');
  const tpl = await call(w, 'owner', 'PATCH', '/tenant/booking', {
    messageTemplates: { reminder_24h: TEMPLATE_TEXT },
  });
  ok(tpl, 200, 'reminder template');

  // Shift templates: edit the existing one, then ask for suggestions (the branch has templates,
  // so nothing is created: 200).
  ok(
    await call(w, 'manager', 'PUT', `${base}/shift-templates/${w.templateId}`, {
      version: w.templateVersion,
      name: `Afternoon edited ${uuid()}`,
      segments: [{ startsLocal: '13:00', endsLocal: '17:00' }],
      status: 'active',
    }),
    200,
    'PUT template',
  );
  ok(await call(w, 'manager', 'POST', `${base}/shift-templates/suggested`), 200, 'suggested');

  // Shifts: one PUT, then copy-week of a Monday that holds one.
  const date = dayOf(40);
  const put = await call(w, 'owner', 'PUT', `${base}/shifts/${w.actors.register.userId}/${date}`, {
    version: 0,
    templateIds: [w.templateId],
  });
  ok(put, 200, 'PUT shift');
  const monday = mondayAfter(70);
  const monShift = await call(
    w,
    'owner',
    'PUT',
    `${base}/shifts/${w.actors.register.userId}/${monday}`,
    { version: 0, templateIds: [w.templateId] },
  );
  ok(monShift, 200, 'PUT monday shift');
  const copy = await call(w, 'owner', 'POST', `${base}/shifts/copy-week`, {
    sourceWeekStart: monday,
    repeatWeeks: 1,
  });
  ok(copy, 200, 'copy-week');

  // Time off: cancel one, approve one, reject one with a reason; all with a reason.
  const created: string[] = [];
  for (const offset of [100, 101, 102]) {
    const d = dayOf(offset);
    const res = await call(w, 'register', 'POST', `${base}/time-off`, {
      allDay: true,
      fromDate: d,
      toDate: d,
      reason: REASON,
    });
    ok(res, 201, 'create time-off');
    created.push(String(json(res.text).id));
  }
  ok(
    await call(w, 'register', 'POST', `${base}/time-off/${created[0]}/cancel`, { version: 1 }),
    200,
    'cancel time-off',
  );
  ok(
    await call(w, 'manager', 'POST', `${base}/time-off/${created[1]}/approve`, { version: 1 }),
    200,
    'approve time-off',
  );
  ok(
    await call(w, 'manager', 'POST', `${base}/time-off/${created[2]}/reject`, {
      version: 1,
      reason: REJECT_REASON,
    }),
    200,
    'reject time-off',
  );
  ok(
    await call(w, 'manager', 'GET', `${base}/time-off?from=${dayOf(99)}&to=${dayOf(103)}`),
    200,
    'list',
  );

  // Shift swaps with a reason, one per source day: approve one, reject one, cancel one.
  const swaps: string[] = [];
  for (const offset of [50, 51, 52]) {
    const source = dayOf(offset);
    await seedShift(w, 'register', source);
    const swap = await call(w, 'register', 'POST', `${base}/shift-swaps`, {
      sourceWorkDate: source,
      targetWorkDate: dayOf(offset + 10),
      targetTemplateId: w.templateId,
      reason: REASON,
    });
    ok(swap, 201, 'create swap');
    swaps.push(String(json(swap.text).id));
  }
  ok(
    await call(w, 'manager', 'POST', `${base}/shift-swaps/${swaps[0]}/approve`, { version: 1 }),
    200,
    'approve swap',
  );
  ok(
    await call(w, 'manager', 'POST', `${base}/shift-swaps/${swaps[1]}/reject`, {
      version: 1,
      reason: REJECT_REASON,
    }),
    200,
    'reject swap',
  );
  ok(
    await call(w, 'register', 'POST', `${base}/shift-swaps/${swaps[2]}/cancel`, { version: 1 }),
    200,
    'cancel swap',
  );

  // The technician's appointment of the canary customer, its ack and today view.
  const id = await appointment(w, 600);
  ok(await call(w, 'tech', 'POST', `/appointments/${id}/ack`, {}), 200, 'ack');
  const today = await call(w, 'tech', 'GET', '/me/today');
  ok(today, 200, 'me/today');
  ok(await call(w, 'owner', 'GET', '/dashboard'), 200, 'dashboard');
  ok(await call(w, 'owner', 'GET', '/reports/appointments'), 200, 'report');
  await runJobs(w);
  return today.text;
}

/** Whole-row text of the tenant's audit, outbox and notification stores. */
const stores = (w: World) =>
  withTenant(w.tenant, async (tx) => {
    const text = async (query: ReturnType<typeof sql>) =>
      (await tx.execute<{ t: string }>(query)).rows.map((r) => r.t);
    return {
      audit: await text(sql`SELECT to_jsonb(a)::text AS t FROM audit_logs a`),
      outbox: await text(sql`SELECT to_jsonb(o)::text AS t FROM outbox_events o`),
      notifications: await text(sql`SELECT to_jsonb(n)::text AS t FROM notifications n`),
    };
  });

let todayText = '';
beforeAll(async () => {
  server = await startServer();
  [A, B] = [await world('a'), await world('b')];
  // Tenant B holds the very same canary strings; both tenants are read with withTenant.
  [todayText] = await Promise.all([drive(A), drive(B)]);
}, 120_000);
afterAll(async () => {
  await server?.app.close();
  await closeDatabase();
});

describe('S5 privacy sweep', () => {
  it('writes ids and codes only: no canary in audit, outbox or notifications of either tenant', async () => {
    for (const w of [A, B]) {
      const s = await stores(w);
      // The sweep really produced rows to scan.
      expect(s.audit.length).toBeGreaterThan(5);
      expect(s.outbox.length).toBeGreaterThan(5);
      expect(s.notifications.length).toBeGreaterThan(0);
      for (const [name, rows] of Object.entries(s)) {
        expect([name, rows.filter((t) => leaks(t) > 0).length]).toEqual([name, 0]);
      }
    }
  });

  it('keeps the reason of a rejected request out of every store', async () => {
    const counts = await withTenant(
      A.tenant,
      async (tx) =>
        (
          await tx.execute<{ timeOff: number; swaps: number }>(sql`SELECT
          (SELECT count(*)::int FROM time_off_requests WHERE status = 'rejected'
            AND reason = ${REASON} AND decision_reason = ${REJECT_REASON}) AS "timeOff",
          (SELECT count(*)::int FROM shift_swap_requests WHERE status = 'rejected'
            AND reason = ${REASON} AND decision_reason = ${REJECT_REASON}) AS swaps`)
        ).rows[0],
    );
    // The sweep rejected one time-off and one swap request; both stored the reject reason.
    expect(counts).toEqual({ timeOff: 1, swaps: 1 });
    const s = await stores(A);
    expect(
      [...s.audit, ...s.outbox, ...s.notifications].filter((t) => t.includes(RAND)).length,
    ).toBe(0);
  });

  it('masks the customer phone in /me/today and leaves out the health keys', () => {
    const today = json(todayText) as { appointments?: Record<string, unknown>[] };
    expect(today.appointments?.length).toBeGreaterThan(0);
    expect(today.appointments!.every((a) => a.contactPhoneE164 === maskPhone(PHONE))).toBe(true);
    expect(todayText.includes(PHONE_DIGITS)).toBe(false);
    expect(/"(?:skinCondition|allergies|contraindications|notes|photos)"\s*:/.test(todayText)).toBe(
      false,
    );
  });

  it('keeps the canaries and the phone out of the sweep log tee', ({ skip }) => {
    const dir = process.env.TEST_LOG_DIR;
    if (!dir) return skip(true, 'TEST_LOG_DIR is unset; run with the API log tee enabled');
    const hash = createHash('sha1').update(expect.getState().testPath!).digest('hex').slice(0, 12);
    const file = join(dir, `${process.pid}-${hash}.ndjson`);
    if (!existsSync(file)) return skip(true, 'the tee wrote no line for this file');
    const lines = readFileSync(file, 'utf8').split('\n').filter(Boolean);
    expect(lines.filter((l) => leaks(l) > 0).length).toBe(0);
  });
});
