// S5-16c: holds, creates, approvals and moves race shift edits and leave approvals (use_shifts on).
import { createHash, randomBytes } from 'node:crypto';
import { localDateTimeToUtcMs } from '@spamkt/shared';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { HoldService } from '../../src/modules/booking/hold.service.js';
import { finalInvariant, type Booked, type Window } from '../support/shift-invariants.js';
import { fixture, json, sql, uuid, withTenant } from './appointments-write.fixture.js';

const TZ = 'Asia/Ho_Chi_Minh';
const AFFECTED_STATUSES = new Set(['pending', 'confirmed', 'checked_in']);
const holds = new HoldService();
let f: Awaited<ReturnType<typeof fixture>>;
let day: string;
let performers: string[];
let serviceId: string;
let customers: string[];
let owners: string[];
let shortTemplate: string;
let pendingIds: string[];
let movableIds: string[];
let leaveIds: string[];
const versions = new Map<string, number>();
// Slot 0 is 08:00 local; every slot is 30 minutes, with no cleanup.
const at = (slot: number) => localDateTimeToUtcMs(day, 8 * 60 + slot * 30, TZ);
const iso = (slot: number) => new Date(at(slot)).toISOString();

type Outcome = { kind: string; status: number; code?: string };
const viaHttp = async (
  kind: string,
  request: Promise<{ status: number; text: string }>,
): Promise<Outcome> => {
  const r = await request;
  const code = r.status === 200 ? undefined : (json(r.text) as { code?: string }).code;
  return { kind, status: r.status, code };
};
const viaHold = async (i: number): Promise<Outcome> => {
  try {
    await holds.createHold(f.tenant, {
      ownerId: owners[i]!,
      branchId: f.branch,
      serviceId,
      startsAt: at(3 + ((i * 5) % 9)),
      performerUserId: performers[(i + 1) % 3]!,
    });
    return { kind: 'hold', status: 200 };
  } catch (error) {
    const e = error as { status?: number; code?: string };
    return { kind: 'hold', status: e.status ?? 500, code: e.code ?? String(error) };
  }
};
const create = (i: number, slot: number) =>
  viaHttp(
    'create',
    f.call('owner', 'POST', '/appointments', {
      customerId: customers[i % customers.length]!,
      branchId: f.branch,
      serviceId,
      startsAt: iso(slot),
      performerUserId: performers[i % 3]!,
      status: i % 2 ? 'confirmed' : 'pending',
    }),
  );
const move = (id: string, performer: string, slot: number) =>
  viaHttp(
    'move',
    f.call('owner', 'PATCH', `/appointments/${id}`, {
      version: versions.get(id) ?? 1,
      startsAt: iso(slot),
      performerUserId: performer,
    }),
  );

const readState = () =>
  withTenant(f.tenant, async (tx) => {
    type Raw = {
      id: string;
      performerId: string;
      startsAt: string;
      blockedUntil: string;
      status: string;
    };
    const toBooked = (r: Raw): Booked => ({
      ...r,
      startsAt: new Date(r.startsAt),
      blockedUntil: new Date(r.blockedUntil),
    });
    const appointments = (
      await tx.execute<
        Raw & { version: number }
      >(sql`SELECT id::text, performer_user_id::text AS "performerId",
        starts_at AS "startsAt", blocked_until AS "blockedUntil", status, version
        FROM appointments WHERE branch_id=${f.branch}`)
    ).rows;
    const liveHolds = (
      await tx.execute<Raw>(sql`SELECT id::text, performer_user_id::text AS "performerId",
        starts_at AS "startsAt", blocked_until AS "blockedUntil", 'hold' AS status
        FROM appointment_holds WHERE branch_id=${f.branch} AND released_at IS NULL
          AND expires_at > clock_timestamp()`)
    ).rows;
    const windows = (rows: { userId: string; startsAt: string; endsAt: string }[]): Window[] =>
      rows.map((r) => ({ ...r, startsAt: new Date(r.startsAt), endsAt: new Date(r.endsAt) }));
    const shifts = windows(
      (
        await tx.execute<{
          userId: string;
          startsAt: string;
          endsAt: string;
        }>(sql`SELECT user_id::text AS "userId",
          starts_at AS "startsAt", ends_at AS "endsAt" FROM shifts WHERE branch_id=${f.branch}`)
      ).rows,
    );
    const timeOff = windows(
      (
        await tx.execute<{
          userId: string;
          startsAt: string;
          endsAt: string;
        }>(sql`SELECT user_id::text AS "userId",
          starts_at AS "startsAt", ends_at AS "endsAt" FROM time_off_requests
          WHERE branch_id=${f.branch} AND status='approved'`)
      ).rows,
    );
    const rows = [...appointments.map(toBooked), ...liveHolds.map(toBooked)];
    return { appointments, rows, ...finalInvariant(rows, shifts, timeOff) };
  });

/** The product never auto-cancels: /affected must list exactly the live rows now off shift or on leave. */
async function expectAffectedMatchesOracle() {
  const state = await readState();
  const status = new Map(state.appointments.map((a) => [a.id, a.status]));
  const expected = state.outside.filter((id) => AFFECTED_STATUSES.has(status.get(id) ?? ''));
  const res = await f.call(
    'owner',
    'GET',
    `/appointments/affected?branchId=${f.branch}&from=${day}&to=${day}`,
    undefined,
  );
  expect(res.status, res.text).toBe(200);
  const body = json(res.text) as { items: { appointmentId: string }[]; truncated: boolean };
  expect(body.truncated).toBe(false);
  expect(body.items.map((i) => i.appointmentId).sort()).toEqual(expected);
  return state;
}

beforeAll(async () => {
  f = await fixture();
  day = f.body.startsAt.slice(0, 10);
  serviceId = uuid();
  const extra = [uuid(), uuid()];
  performers = [f.actors.staff.userId, ...extra];
  customers = Array.from({ length: 15 }, () => uuid());
  owners = Array.from({ length: 15 }, () => uuid());
  const account = uuid();
  await withTenant(f.tenant, async (tx) => {
    await tx.execute(sql`UPDATE branch_booking_settings SET use_shifts=true, slot_step_minutes=30
      WHERE branch_id=${f.branch}`);
    await tx.execute(sql`INSERT INTO services(id,tenant_id,name,duration_minutes,cleanup_minutes)
      VALUES (${serviceId},${f.tenant},'Race 30',30,0)`);
    await tx.execute(sql`INSERT INTO branch_services(tenant_id,branch_id,service_id)
      VALUES (${f.tenant},${f.branch},${serviceId})`);
    for (const user of extra) {
      await tx.execute(sql`INSERT INTO users(id,tenant_id,full_name,email,status)
        VALUES (${user},${f.tenant},'Performer',${user + '@test.vn'},'active')`);
      await tx.execute(sql`INSERT INTO user_branch_roles(id,tenant_id,branch_id,user_id,role_id)
        SELECT ${uuid()}::uuid, tenant_id, branch_id, ${user}::uuid, role_id FROM user_branch_roles
        WHERE user_id=${f.actors.staff.userId}::uuid AND branch_id=${f.branch}::uuid`);
      await tx.execute(sql`INSERT INTO branch_performers(tenant_id,branch_id,user_id)
        VALUES (${f.tenant},${f.branch},${user})`);
    }
    for (const user of performers) {
      await tx.execute(sql`INSERT INTO staff_skills(tenant_id,branch_id,user_id,service_id)
        VALUES (${f.tenant},${f.branch},${user},${serviceId}) ON CONFLICT DO NOTHING`);
      await tx.execute(sql`INSERT INTO shifts(id,tenant_id,branch_id,user_id,work_date,starts_at,ends_at,created_by,version)
        VALUES (${uuid()},${f.tenant},${f.branch},${user},${day}::date,${new Date(at(0))},
          ${new Date(at(18))},${f.actors.owner.userId},1)`);
    }
    await tx.execute(sql`INSERT INTO channel_accounts(id,tenant_id,branch_id,kind,created_by)
      VALUES (${account},${f.tenant},${f.branch},'zalo_personal',${f.actors.owner.userId})`);
    for (const [i, customer] of customers.entries()) {
      const conversation = uuid();
      await tx.execute(sql`INSERT INTO customers(id,tenant_id,primary_branch_id,source)
        VALUES (${customer},${f.tenant},${f.branch},'manual')`);
      await tx.execute(sql`INSERT INTO conversations(id,tenant_id,channel_account_id,branch_id,thread_type,thread_id,customer_id,status,status_at,last_message_at)
        VALUES (${conversation},${f.tenant},${account},${f.branch},'user',${customer},${customer},'new',now(),now())`);
      await tx.execute(sql`INSERT INTO booking_links(id,tenant_id,customer_id,branch_id,conversation_id,purpose,token_digest,expires_at,created_by)
        VALUES (${owners[i]!},${f.tenant},${customer},${f.branch},${conversation},'booking',
          ${createHash('sha256').update(randomBytes(32)).digest()},now()+interval '1 day',${f.actors.owner.userId})`);
    }
    const seed = async (status: string, performer: string, slot: number) => {
      const id = uuid();
      await tx.execute(sql`INSERT INTO appointments(id,tenant_id,customer_id,branch_id,service_id,performer_user_id,status,source,created_by,starts_at,ends_at,blocked_until)
        VALUES (${id},${f.tenant},${f.customer},${f.branch},${serviceId},${performer},${status},'staff',${f.actors.owner.userId},
          ${new Date(at(slot))},${new Date(at(slot + 1))},${new Date(at(slot + 1))})`);
      return id;
    };
    pendingIds = [];
    for (let i = 0; i < 8; i += 1)
      pendingIds.push(await seed('pending', performers[i % 3]!, Math.floor(i / 3)));
    movableIds = [];
    for (let j = 0; j < 6; j += 1)
      movableIds.push(await seed('confirmed', performers[j % 3]!, 3 + Math.floor(j / 3)));
    leaveIds = [];
    for (const [user, from, to] of [
      [performers[0]!, 4, 6],
      [performers[2]!, 10, 12],
    ] as const) {
      const id = uuid();
      await tx.execute(sql`INSERT INTO time_off_requests(id,tenant_id,branch_id,user_id,starts_at,ends_at,status,requested_by)
        VALUES (${id},${f.tenant},${f.branch},${user},${new Date(at(from))},${new Date(at(to))},'pending',${user})`);
      leaveIds.push(id);
    }
  });
  const template = await f.call('owner', 'POST', `/branches/${f.branch}/shift-templates`, {
    name: 'Morning',
    segments: [{ startsLocal: '08:00', endsLocal: '12:00' }],
  });
  expect(template.status, template.text).toBe(201);
  shortTemplate = json(template.text).id as string;
  for (const a of (await readState()).appointments) versions.set(a.id, a.version);
}, 60_000);
afterAll(async () => {
  await f?.close();
});

it('keeps 50 racing holds, creates, approvals, moves, shift edits and leave approvals consistent', async () => {
  const shiftEdit = (performer: string, templateId: string | null) =>
    f.call('owner', 'PUT', `/branches/${f.branch}/shifts/${performer}/${day}`, {
      version: 1,
      templateIds: templateId === null ? [] : [templateId],
    });
  const outcomes = await Promise.all([
    ...Array.from({ length: 15 }, (_, i) => viaHold(i)),
    ...Array.from({ length: 15 }, (_, i) => create(i, 2 + ((i * 7) % 10))),
    ...pendingIds.map((id) =>
      viaHttp(
        'confirm',
        f.call('owner', 'POST', `/appointments/${id}/confirm`, { version: versions.get(id) }),
      ),
    ),
    ...movableIds.map((id, j) => move(id, performers[j % 3]!, 5 + ((j * 4) % 7))),
    ...[
      [performers[0]!, shortTemplate],
      [performers[1]!, null],
      [performers[2]!, shortTemplate],
      [performers[0]!, null],
    ].map(([performer, template]) =>
      viaHttp('shift', shiftEdit(performer as string, template as string | null)),
    ),
    ...leaveIds.map((id) =>
      viaHttp(
        'leave',
        f.call('owner', 'POST', `/branches/${f.branch}/time-off/${id}/approve`, { version: 1 }),
      ),
    ),
  ]);
  expect(outcomes).toHaveLength(50);
  for (const o of outcomes) expect([200, 404, 409, 422], JSON.stringify(o)).toContain(o.status);
  const writes = outcomes.filter((o) => ['hold', 'create', 'confirm', 'move'].includes(o.kind));
  const ok = writes.filter((o) => o.status === 200).length;
  const refused = writes.length - ok;
  console.info(
    `shift race: writes ok=${ok} refused=${refused}`,
    JSON.stringify(
      outcomes.reduce<Record<string, number>>((acc, o) => {
        const key = `${o.kind}:${o.status}${o.code ? `:${o.code}` : ''}`;
        acc[key] = (acc[key] ?? 0) + 1;
        return acc;
      }, {}),
    ),
  );
  expect(ok).toBeGreaterThanOrEqual(5);
  expect(refused).toBeGreaterThanOrEqual(5);
  // Shift edits and leave approvals are not refused by the product, only version races may lose.
  expect(outcomes.filter((o) => o.kind === 'leave' && o.status !== 200)).toEqual([]);

  const state = await expectAffectedMatchesOracle();
  expect(state.overlaps).toEqual([]);
}, 60_000);

it('holds the strict invariant for 20 creates and moves once the shift edits settled', async () => {
  const before = await readState();
  const outside = new Set(before.outside);
  const movable = before.appointments
    .filter((a) => ['pending', 'confirmed'].includes(a.status) && !outside.has(a.id))
    .sort((a, b) => a.id.localeCompare(b.id))
    .slice(0, 10);
  for (const a of movable) versions.set(a.id, a.version);
  const outcomes = await Promise.all([
    ...Array.from({ length: 10 }, (_, i) => create(i, i % 4)),
    ...movable.map((a, j) => move(a.id, a.performerId, (j * 3) % 4)),
  ]);
  for (const o of outcomes) expect([200, 404, 409, 422], JSON.stringify(o)).toContain(o.status);
  expect(outcomes.some((o) => o.status === 200)).toBe(true);
  const after = await expectAffectedMatchesOracle();
  expect(after.overlaps).toEqual([]);
  // Rows touched now were accepted after the edits: none of them may be off shift or on leave.
  const touched = new Set(
    after.appointments
      .filter((a) => !before.appointments.some((b) => b.id === a.id && b.version === a.version))
      .map((a) => a.id),
  );
  expect(after.outside.filter((id) => touched.has(id))).toEqual([]);
}, 60_000);
