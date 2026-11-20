import { createHash, randomBytes } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { afterAll, expect, it } from 'vitest';
import {
  findOverlaps,
  OCCUPYING,
  planOperations,
  readAppointmentRows,
  type OverlapRow,
} from '../support/appointment-overlap.js';
import { asOwnerTenant } from '../support/bare-tenant-fixture.js';
import { send, type Reply } from '../support/http.js';
import { fixture, json, sql, uuid, withTenant } from './appointments-write.fixture.js';

const SEED = 20261120;
const OPERATIONS = 200;
const SLOT_COUNT = 8;
const MINUTE = 60_000;
const CONFLICTS = ['SLOT_TAKEN', 'VERSION_CONFLICT', 'INVALID_TRANSITION', 'INVALID_STATE'];
type Fixture = Awaited<ReturnType<typeof fixture>>;
type Appointment = { id: string; version: number; status: string; startsAt: string };

// Closing any fixture shuts down the shared pool, which later fixtures need even before app init.
const fixtures: Fixture[] = [];
afterAll(async () => {
  await Promise.all(fixtures.map((f) => f.close()));
});

async function withFixture<T>(run: (f: Fixture) => Promise<T>): Promise<T> {
  const f = await fixture();
  fixtures.push(f);
  return run(f);
}

const startOf = (f: Fixture, slot: number) =>
  new Date(Date.parse(f.body.startsAt) + slot * 30 * MINUTE).toISOString();
const appointments = (f: Fixture) => withTenant(f.tenant, readAppointmentRows);

async function enablePublicBooking(f: Fixture) {
  const account = uuid();
  const conversation = uuid();
  await withTenant(f.tenant, async (tx) => {
    await tx.execute(sql`UPDATE tenants SET settings=jsonb_set(settings, '{booking}',
      '{"publicEnabled":true,"consentTextVersion":"v1"}'::jsonb)`);
    await tx.execute(sql`INSERT INTO channel_accounts (id,tenant_id,branch_id,kind,created_by)
      VALUES (${account},${f.tenant},${f.branch},'zalo_personal',${f.actors.owner.userId})`);
    await tx.execute(sql`INSERT INTO conversations
      (id,tenant_id,channel_account_id,branch_id,thread_type,thread_id,customer_id,status,status_at,last_message_at)
      VALUES (${conversation},${f.tenant},${account},${f.branch},'user',${f.customer},${f.customer},'new',now(),now())`);
  });
  return conversation;
}

async function bookingLink(f: Fixture, conversation: string) {
  const id = uuid();
  const bytes = randomBytes(32);
  const digest = createHash('sha256').update(bytes).digest();
  await withTenant(f.tenant, (tx) =>
    tx.execute(sql`INSERT INTO booking_links
      (id,tenant_id,customer_id,branch_id,conversation_id,purpose,token_digest,expires_at,created_by)
      VALUES (${id},${f.tenant},${f.customer},${f.branch},${conversation},'booking',${digest},
        now()+interval '1 day',${f.actors.owner.userId})`),
  );
  return { id, token: bytes.toString('base64url') };
}

function publicPost(f: Fixture, token: string, route: string, body: unknown) {
  const { port } = f.app.getHttpServer().address() as AddressInfo;
  return send(port, 'POST', 'write.spa.localhost', `/public/booking/${token}/${route}`, {
    body: JSON.stringify(body),
    headers: { 'idempotency-key': uuid() },
  });
}

function hold(f: Fixture, token: string, startsAt: string) {
  return publicPost(f, token, 'hold', {
    serviceId: f.service,
    performerUserId: f.body.performerUserId,
    startsAt,
  });
}

function outcome(reply: Reply, label: string, successStatus = 200, conflicts = CONFLICTS) {
  if (reply.status === successStatus) return String(successStatus);
  expect(reply.status, `${label}: unexpected HTTP status`).toBe(409);
  const code = json(reply.text).code as string;
  expect(conflicts, `${label}: unexpected 409 code`).toContain(code);
  return code;
}

async function runProperty(f: Fixture) {
  const conversation = await enablePublicBooking(f);
  const active = new Map<string, Appointment>();
  const plan = planOperations(SEED, OPERATIONS, SLOT_COUNT);
  const traces: string[][] = [];
  let creates = 0;
  let slotTaken = 0;

  for (const [index, op] of plan.entries()) {
    const label = `seed ${SEED}, op ${index} (${op.kind}, slot ${op.slot})`;
    const results: string[] = [];
    traces.push(results);
    const record = (stage: string, reply: Reply, successStatus = 200) => {
      const result = outcome(reply, `${label}: ${stage}`, successStatus);
      results.push(`${stage}:${result}`);
      if (result === 'SLOT_TAKEN') slotTaken += 1;
      return reply.status === successStatus;
    };
    const save = (row: Appointment) => {
      if (OCCUPYING.has(row.status)) active.set(row.id, row);
      else active.delete(row.id);
    };
    const startsAt = startOf(f, op.slot);

    if (op.kind === 'hold') {
      const { id, token } = await bookingLink(f, conversation);
      if (!record('hold', await hold(f, token, startsAt))) continue;
      const converted = await publicPost(f, token, 'requests', {
        serviceId: f.service,
        consent: true,
        consentTextVersion: 'v1',
      });
      // The public conversion route returns 201 and deliberately hides id and version.
      if (!record('convert', converted, 201)) continue;
      const row = await withTenant(
        f.tenant,
        async (tx) =>
          (
            await tx.execute<Appointment>(sql`
          SELECT id, version, status, starts_at AS "startsAt" FROM appointments
          WHERE booking_link_id=${id}`)
          ).rows[0],
      );
      expect(row, `${label}: missing converted appointment`).toBeDefined();
      save({ ...row!, startsAt: new Date(row!.startsAt).toISOString() });
      continue;
    }

    if (op.kind === 'create' || !active.size) {
      const reply = await f.call('owner', 'POST', '/appointments', {
        ...f.body,
        startsAt,
        status: op.createStatus,
      });
      if (record('create', reply)) {
        creates += 1;
        save(json(reply.text) as Appointment);
        // Catch a create-path regression even if a later cancel would erase the overlap.
        expect(findOverlaps(await appointments(f)), `${label}: overlap after create`).toEqual([]);
      }
      continue;
    }

    const rows = [...active.values()];
    // Pending appointments can be approved or proposed, but can't be patched in time or cancelled.
    const preferredStatus = op.kind === 'patch' || op.kind === 'cancel' ? 'confirmed' : 'pending';
    const preferred = rows.filter((r) => r.status === preferredStatus);
    const targets = preferred.length ? preferred : rows;
    const current = targets[op.target % targets.length]!;
    const path = `/appointments/${current.id}`;
    const version = { version: current.version };
    // Exercise actual time moves; the proposal route also rejects an unchanged start.
    const newStart =
      startsAt === current.startsAt ? startOf(f, (op.slot + 1) % SLOT_COUNT) : startsAt;
    const reply =
      op.kind === 'patch'
        ? await f.call('owner', 'PATCH', path, { ...version, startsAt: newStart })
        : await f.call('owner', 'POST', `${path}/${op.kind}`, {
            ...version,
            ...(op.kind === 'cancel' ? { reasonCode: 'customer_request' } : {}),
            ...(op.kind === 'propose' ? { startsAt: newStart } : {}),
          });
    if (!record(op.kind, reply)) continue;
    const saved = json(reply.text) as Appointment & { proposalLink?: string };
    save(saved);
    if (op.kind === 'propose') {
      expect(typeof saved.proposalLink, `${label}: missing proposal token`).toBe('string');
      const confirmed = await publicPost(f, saved.proposalLink!, 'proposal/confirm', {});
      if (record('proposal-confirm', confirmed)) {
        const updated = await withTenant(
          f.tenant,
          async (tx) =>
            (
              await tx.execute<{ version: number }>(
                sql`SELECT version FROM appointments WHERE id=${saved.id}`,
              )
            ).rows[0]!,
        );
        save({ ...saved, version: updated.version, status: 'confirmed', startsAt: newStart });
      }
    }
  }

  expect(findOverlaps(await appointments(f)), `seed ${SEED}: final overlaps`).toEqual([]);
  expect(creates, `seed ${SEED}: successful staff creates`).toBeGreaterThanOrEqual(20);
  expect(slotTaken, `seed ${SEED}: SLOT_TAKEN conflicts`).toBeGreaterThanOrEqual(20);
  const results = traces.flat();
  for (const stage of ['confirm', 'patch', 'cancel', 'proposal-confirm', 'convert']) {
    expect(results, `seed ${SEED}: missing successful ${stage}`).toContain(
      `${stage}:${stage === 'convert' ? 201 : 200}`,
    );
  }
  return traces;
}

it('replays 200 seeded booking operations twice without overlap or outcome drift', async () => {
  const first = await withFixture(runProperty);
  const second = await withFixture(runProperty);
  for (const [index, results] of first.entries()) {
    expect(second[index], `seed ${SEED}, op ${index}: replay drift`).toEqual(results);
  }
}, 120_000);

it('serializes 20 holds and 10 approvals competing for the same performer and room', async () => {
  await withFixture(async (f) => {
    const startsAt = new Date(startOf(f, SLOT_COUNT - 1));
    const endsAt = new Date(+startsAt + 30 * MINUTE);
    const blockedUntil = new Date(+endsAt + 5 * MINUTE);
    const conversation = await enablePublicBooking(f);
    const links = [];
    for (let i = 0; i < 20; i += 1) links.push(await bookingLink(f, conversation));
    const pending = await withTenant(f.tenant, async (tx) => {
      const ids: string[] = [];
      // Pending appointments already occupy their allocations. Stage them with distinct
      // performers and no room; their approvals all request the same target allocation.
      for (let i = 0; i < 10; i += 1) {
        const performer = uuid();
        const id = uuid();
        await tx.execute(sql`INSERT INTO users (id,tenant_id,full_name,email,status)
          VALUES (${performer},${f.tenant},'Race performer',${performer + '@test.vn'},'active')`);
        await tx.execute(sql`INSERT INTO branch_performers (tenant_id,branch_id,user_id)
          VALUES (${f.tenant},${f.branch},${performer})`);
        await tx.execute(sql`INSERT INTO appointments
          (id,tenant_id,customer_id,branch_id,service_id,performer_user_id,starts_at,ends_at,blocked_until,status,source,created_by)
          VALUES (${id},${f.tenant},${f.customer},${f.branch},${f.service},${performer},
            ${startsAt},${endsAt},${blockedUntil},'pending','staff',${f.actors.owner.userId})`);
        ids.push(id);
      }
      return ids;
    });

    const replies = await Promise.all([
      ...links.map(({ token }) => hold(f, token, startsAt.toISOString())),
      ...pending.map((id) =>
        f.call('owner', 'POST', `/appointments/${id}/confirm`, {
          version: 1,
          performerUserId: f.body.performerUserId,
          resourceId: f.resource,
        }),
      ),
    ]);
    const results = replies.map((reply, i) =>
      outcome(reply, `race request ${i}`, 200, ['SLOT_TAKEN']),
    );
    expect(results.filter((result) => result === '200')).toHaveLength(1);

    const { rows, activeHolds } = await withTenant(f.tenant, async (tx) => ({
      rows: await readAppointmentRows(tx),
      activeHolds: (
        await tx.execute<{ count: number }>(sql`
        SELECT count(*)::int AS count FROM appointment_holds
        WHERE released_at IS NULL AND expires_at > now() AND starts_at=${startsAt}
          AND (performer_user_id=${f.body.performerUserId} OR resource_id=${f.resource})`)
      ).rows[0]!.count,
    }));
    expect(findOverlaps(rows)).toEqual([]);
    const allocated = rows.filter(
      (row) =>
        OCCUPYING.has(row.status) &&
        (row.performerId === f.body.performerUserId || row.resourceId === f.resource),
    );
    const holdWon = results.indexOf('200') < links.length;
    expect(activeHolds).toBe(holdWon ? 1 : 0);
    expect(allocated).toHaveLength(holdWon ? 0 : 1);
    if (!holdWon)
      expect(allocated[0]).toMatchObject({
        status: 'confirmed',
        resourceId: f.resource,
        performerId: f.body.performerUserId,
      });
  });
});

it('detects overlapping rows inserted directly as the schema owner', async () => {
  await withFixture(async (f) => {
    const ids = [uuid(), uuid()];
    const rollback = new Error('roll back the deliberately overlapping fixture');
    await expect(
      asOwnerTenant(f.tenant, async (client) => {
        const rows: OverlapRow[] = [];
        for (const [i, id] of ids.entries()) {
          const start = Date.parse(f.body.startsAt) + i * 15 * MINUTE;
          const result = await client.query<OverlapRow>(
            `INSERT INTO appointments
            (id,tenant_id,customer_id,branch_id,service_id,performer_user_id,resource_id,
             starts_at,ends_at,blocked_until,status,source,created_by)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'confirmed','staff',$11)
           RETURNING id, performer_user_id AS "performerId", resource_id AS "resourceId",
             starts_at AS "startsAt", blocked_until AS "blockedUntil", status`,
            [
              id,
              f.tenant,
              f.customer,
              f.branch,
              f.service,
              f.body.performerUserId,
              f.resource,
              new Date(start),
              new Date(start + 30 * MINUTE),
              new Date(start + 35 * MINUTE),
              f.actors.owner.userId,
            ],
          );
          rows.push(result.rows[0]!);
        }
        // 0055 deliberately leaves cross-row overlap enforcement to application writers.
        expect(findOverlaps(rows)).toEqual([ids]);
        throw rollback;
      }),
    ).rejects.toBe(rollback);
  });
});
