// S12-01c: customer portal booking API over real HTTP + database (CLAUDE.md invariants 1, 2, 7, 8;
// US-KH-15, -16): hold, request (idempotent), list, detail and accept-proposal under the session
// cookie only. The owner is the customer of the session, re-read in the write transaction; another
// customer's or tenant's appointment is a 404. Races live in portal-booking-race.test.ts.
import { randomBytes } from 'node:crypto';
import {
  portalAcceptProposalResponseSchema,
  portalAppointmentListSchema,
  portalAppointmentSchema,
  portalHoldResponseSchema,
  pastDueCutoffMs,
} from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { v7 as uuid } from 'uuid';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { AuditWriter } from '../../src/modules/audit/audit-writer.js';
import {
  APPOINTMENT_PAST_DUE_HANDLERS,
  APPOINTMENT_PAST_DUE_JOB,
} from '../../src/modules/booking/appointment-past-due.job.js';
import { revokeSession } from '../../src/modules/portal/auth/customer-session.repository.js';
import { PortalBookingService } from '../../src/modules/portal/booking/portal-booking.service.js';
import { withTenant } from '../../src/platform/db/index.js';
import type { JobHandler } from '../../src/platform/queue/index.js';
import { asOwnerTenant } from '../support/bare-tenant-fixture.js';
import type { Reply } from '../support/http.js';
import { seedExpiredSession } from './portal-account.fixture.js';
import {
  type BookingWorld,
  bookingWorld,
  json,
  keyOf,
  type PortalUser,
} from './portal-booking.fixture.js';

let w: BookingWorld;
beforeAll(async () => {
  w = await bookingWorld();
});
afterAll(async () => {
  await w?.close();
});

const ID = uuid();
interface Route {
  method: string;
  path: string;
  body?: unknown;
  headers?: Record<string, string>;
}
const routes = (): Route[] => [
  {
    method: 'POST',
    path: '/portal/me/holds',
    body: { branchId: w.f.branchA, serviceId: w.f.svc, startsAt: '2030-01-01T02:00:00.000Z' },
  },
  {
    method: 'POST',
    path: '/portal/me/appointments',
    body: { holdId: ID, serviceId: w.f.svc },
    headers: { 'idempotency-key': 'key-00000001' },
  },
  { method: 'GET', path: '/portal/me/appointments' },
  { method: 'GET', path: `/portal/me/appointments/${ID}` },
  { method: 'POST', path: `/portal/me/appointments/${ID}/accept-proposal`, body: { version: 1 } },
];
const code = (reply: Reply) => json<{ code: string }>(reply).code;
const hasHold = (holdId: string) =>
  w.count(
    sql`SELECT count(*)::int AS n FROM appointment_holds WHERE id = ${holdId}::uuid AND released_at IS NULL`,
  );
const liveHolds = (customerId: string) =>
  w.count(
    sql`SELECT count(*)::int AS n FROM appointment_holds WHERE customer_id = ${customerId}::uuid AND released_at IS NULL`,
  );
const appointmentsOf = (customerId: string) =>
  w.count(sql`SELECT count(*)::int AS n FROM appointments WHERE customer_id = ${customerId}::uuid`);
const outboxCount = (id: string, where: ReturnType<typeof sql>) =>
  w.count(sql`SELECT count(*)::int AS n FROM outbox_events WHERE ${where}
    AND (payload->>'appointmentId' = ${id} OR payload->'data'->>'appointmentId' = ${id})`);
/** A customer_app pending appointment inserted directly (the cap counts these). */
const openRow = async (customerId: string, startsAt: string, status = 'pending') => {
  const id = uuid();
  await withTenant(w.f.ta, (tx) =>
    tx.execute(sql`INSERT INTO appointments (id,tenant_id,customer_id,branch_id,service_id,
      performer_user_id,starts_at,ends_at,blocked_until,status,source,idempotency_key)
      VALUES (${id},${w.f.ta},${customerId},${w.f.branchA},${w.f.svc},${w.f.actors.tech.userId},
      ${startsAt}::timestamptz,${startsAt}::timestamptz+interval '30 minutes',
      ${startsAt}::timestamptz+interval '30 minutes',${status},'customer_app',${keyOf()})`),
  );
  return id;
};
/** Ids of every page of `tab`, following the cursor. */
const walk = async (u: PortalUser, tab: string, limit: number) => {
  const ids: string[] = [];
  let cursor: string | null = null;
  for (let page = 0; page < 6; page++) {
    const reply = await w.list(
      u,
      `?tab=${tab}&limit=${limit}${cursor === null ? '' : `&cursor=${encodeURIComponent(cursor)}`}`,
    );
    expect(reply.status, reply.text).toBe(200);
    const body = portalAppointmentListSchema.parse(json(reply));
    expect(body.items.length).toBeLessThanOrEqual(limit);
    ids.push(...body.items.map((item) => item.id));
    cursor = body.nextCursor;
    if (cursor === null) break;
  }
  return ids;
};
const expireHold = (holdId: string) =>
  asOwnerTenant(w.f.ta, (c) =>
    c.query(
      `UPDATE appointment_holds SET created_at = now() - interval '2 minutes',
        expires_at = now() - interval '1 second' WHERE id = $1`,
      [holdId],
    ),
  );

describe('session and availability gate', () => {
  it('refuses every route without a live customer session: 401 PORTAL_SESSION_INVALID', async () => {
    const revoked = await w.newUser();
    await withTenant(w.f.ta, (tx) => revokeSession(tx, revoked.sessionId, 'logout'));
    const expired = await w.newUser();
    const expiredToken = await seedExpiredSession(w.f.ta, expired.accountId);
    const live = await w.newUser();
    const scenarios: [string, PortalUser['host'], string | undefined, Record<string, string>][] = [
      ['no cookie', 'a', undefined, {}],
      ['revoked', 'a', revoked.cookie, {}],
      ['expired', 'a', expiredToken, {}],
      ['staff bearer only', 'a', undefined, { authorization: `Bearer ${w.f.actors.owner.token}` }],
      ['cookie of tenant A on host B', 'b', live.cookie, {}],
    ];
    for (const [label, host, cookie, extra] of scenarios) {
      for (const route of routes()) {
        const reply = await w.call(host, route.method, route.path, {
          ...(cookie === undefined ? {} : { cookie }),
          body: route.body,
          headers: { ...route.headers, ...extra },
        });
        const at = `${label}: ${route.method} ${route.path}`;
        expect(reply.status, at).toBe(401);
        expect(code(reply), at).toBe('PORTAL_SESSION_INVALID');
      }
    }
  });

  it('answers 404 PORTAL_UNAVAILABLE when the plan lacks the app or the portal is disabled', async () => {
    const token = randomBytes(32).toString('base64url');
    for (const route of routes()) {
      const reply = await w.call('c', route.method, route.path, {
        cookie: token,
        body: route.body,
        headers: { ...route.headers },
      });
      expect(reply.status, `host c ${route.path}`).toBe(404);
      expect(code(reply)).toBe('PORTAL_UNAVAILABLE');
    }
    const u = await w.newUser();
    await w.setEnabled('owner', false);
    try {
      for (const route of routes()) {
        const reply = await w.call('a', route.method, route.path, {
          cookie: u.cookie,
          body: route.body,
          headers: { ...route.headers },
        });
        expect(reply.status, `disabled ${route.path}`).toBe(404);
        expect(code(reply)).toBe('PORTAL_UNAVAILABLE');
      }
    } finally {
      await w.setEnabled('owner', true);
    }
    expect((await w.list(u)).status).toBe(200);
  });

  it('re-checks the session inside the write transaction: a revoked one writes nothing', async () => {
    const service = w.f.app.get(PortalBookingService, { strict: false });
    const u = await w.newUser();
    const principal = {
      tenantId: w.f.ta,
      sessionId: u.sessionId,
      accountId: u.accountId,
      customerId: u.customerId,
    };
    const held = json<{ holdId: string }>(await w.hold(u));
    await withTenant(w.f.ta, (tx) => revokeSession(tx, u.sessionId, 'logout'));
    const refused = { status: 401, code: 'PORTAL_SESSION_INVALID' };
    await expect(service.hold(principal, w.holdBody(w.slot()))).rejects.toMatchObject(refused);
    await expect(
      service.request(principal, { holdId: held.holdId, serviceId: w.f.svc }, keyOf()),
    ).rejects.toMatchObject(refused);
    await expect(service.list(principal, {})).rejects.toMatchObject(refused);
    await expect(service.get(principal, ID)).rejects.toMatchObject(refused);
    await expect(service.accept(principal, ID, { version: 1 })).rejects.toMatchObject(refused);
    expect(await appointmentsOf(u.customerId)).toBe(0);
    expect(await hasHold(held.holdId)).toBe(1);
    expect(await liveHolds(u.customerId)).toBe(1);
  });
});

describe('holds', () => {
  it('creates a 15-minute portal hold for the session customer and replaces the earlier one', async () => {
    const u = await w.newUser();
    const at = w.slot();
    const reply = await w.hold(u, at);
    expect(reply.status, reply.text).toBe(200);
    expect(reply.headers['cache-control']).toBe('no-store');
    expect(reply.headers['referrer-policy']).toBe('no-referrer');
    const body = json<Record<string, string>>(reply);
    expect(Object.keys(body).sort()).toEqual(['endsAt', 'expiresAt', 'holdId', 'startsAt']);
    const parsed = portalHoldResponseSchema.parse(body);
    expect(parsed.startsAt).toBe(at);
    expect(Date.parse(parsed.endsAt) - Date.parse(parsed.startsAt)).toBe(30 * 60000);
    const left = Date.parse(parsed.expiresAt) - Date.now();
    expect(left).toBeGreaterThan(0);
    expect(left).toBeLessThanOrEqual(15 * 60000 + 1000);
    expect(
      await w.rows(sql`SELECT kind, customer_id::text AS "customerId", booking_link_id, appointment_id
        FROM appointment_holds WHERE id = ${parsed.holdId}::uuid`),
    ).toEqual([
      { kind: 'portal', customerId: u.customerId, booking_link_id: null, appointment_id: null },
    ]);
    const second = json<{ holdId: string }>(await w.hold(u));
    expect(await liveHolds(u.customerId)).toBe(1);
    expect(await hasHold(second.holdId)).toBe(1);
    expect(await hasHold(parsed.holdId)).toBe(0);
  });

  it('refuses a malformed body, an unpublished or foreign target, an off-step start and a taken slot', async () => {
    const u = await w.newUser();
    const other = await w.newUser();
    const at = w.slot();
    const body = w.holdBody(at);
    const offStep = new Date(Date.parse(at) + 7 * 60000).toISOString();
    const taken = w.slot();
    await w.staffAppointment(other.customerId, taken);
    const cases: [string, unknown, number, string][] = [
      [
        'performer in body',
        { ...body, performerUserId: w.f.actors.tech.userId },
        400,
        'BAD_REQUEST',
      ],
      ['empty body', {}, 400, 'BAD_REQUEST'],
      ['not a uuid', { ...body, branchId: 'x' }, 400, 'BAD_REQUEST'],
      ['not a datetime', { ...body, startsAt: 'tomorrow' }, 400, 'BAD_REQUEST'],
      ['unpublished branch', { ...body, branchId: w.f.branchB }, 404, 'NOT_FOUND'],
      ['branch of tenant B', { ...body, branchId: w.f.foreignBranch }, 404, 'NOT_FOUND'],
      ['unknown service', { ...body, serviceId: uuid() }, 404, 'NOT_FOUND'],
      ['service of tenant B', { ...body, serviceId: w.f.foreignService }, 404, 'NOT_FOUND'],
      ['off step', { ...body, startsAt: offStep }, 422, 'START_NOT_ON_STEP'],
      ['slot taken by staff', { ...body, startsAt: taken }, 409, 'SLOT_TAKEN'],
    ];
    for (const [label, payload, status, expected] of cases) {
      const reply = await w.hold(u, at, payload);
      expect(reply.status, `${label}: ${reply.text}`).toBe(status);
      expect(code(reply), label).toBe(expected);
    }
    expect(await liveHolds(u.customerId)).toBe(0);
  });
});

describe('requests', () => {
  it('turns the hold into a pending customer_app appointment with its audit, outbox and job', async () => {
    const u = await w.newUser();
    const at = w.slot();
    const held = json<{ holdId: string }>(await w.hold(u, at));
    const key = keyOf();
    const reply = await w.book(u, held.holdId, {
      key,
      body: { holdId: held.holdId, serviceId: w.f.svc, note: 'Please call me' },
    });
    expect(reply.status, reply.text).toBe(201);
    expect(reply.headers['cache-control']).toBe('no-store');
    const created = portalAppointmentSchema.parse(json(reply));
    expect(created).toEqual({
      id: created.id,
      status: 'pending',
      startsAt: at,
      endsAt: new Date(Date.parse(at) + 30 * 60000).toISOString(),
      serviceName: 'Portal service',
      branchName: 'Branch A',
      version: 1,
      proposal: null,
      closedReason: null,
    });
    expect(await w.appointment(created.id)).toMatchObject({
      status: 'pending',
      source: 'customer_app',
      customerId: u.customerId,
      created_by: null,
      booking_link_id: null,
      consent_text_version: null,
      consented_at: null,
      customer_note: 'Please call me',
      idempotency_key: key,
    });
    expect(
      await w.rows(sql`SELECT actor_kind, actor_id::text AS "actorId", "after" FROM audit_logs
        WHERE action = 'appointment.requested' AND object_id = ${created.id}::uuid`),
    ).toEqual([
      { actor_kind: 'customer', actorId: u.customerId, after: { source: 'customer_app' } },
    ]);
    expect(
      await w.rows(sql`SELECT actor_kind, actor_user_id FROM appointment_status_history
        WHERE appointment_id = ${created.id}::uuid`),
    ).toEqual([{ actor_kind: 'customer', actor_user_id: null }]);
    expect(await outboxCount(created.id, sql`event_type = 'appointment.pending'`)).toBe(1);
    expect(await outboxCount(created.id, sql`payload->>'type' = 'appointment.notify'`)).toBe(1);
    expect(await hasHold(held.holdId)).toBe(0);
    // No message to the customer: no conversation was opened for them.
    expect(
      await w.count(
        sql`SELECT count(*)::int AS n FROM conversations WHERE customer_id = ${u.customerId}::uuid`,
      ),
    ).toBe(0);
  });

  it('refuses a missing, short or long Idempotency-Key and a malformed body, keeping the hold', async () => {
    const u = await w.newUser();
    const held = json<{ holdId: string }>(await w.hold(u));
    const sent = [
      await w.book(u, held.holdId, { key: null }),
      await w.book(u, held.holdId, { key: 'x'.repeat(7) }),
      await w.book(u, held.holdId, { key: 'x'.repeat(65) }),
      await w.book(u, held.holdId, { body: { serviceId: w.f.svc } }),
      await w.book(u, held.holdId, { body: { holdId: held.holdId, serviceId: w.f.svc, extra: 1 } }),
      await w.book(u, held.holdId, {
        body: { holdId: held.holdId, serviceId: w.f.svc, note: 'x'.repeat(501) },
      }),
    ];
    for (const reply of sent) {
      expect(reply.status, reply.text).toBe(400);
      expect(code(reply)).toBe('BAD_REQUEST');
    }
    expect(await appointmentsOf(u.customerId)).toBe(0);
    expect(await hasHold(held.holdId)).toBe(1);
  });

  it('replays the same appointment for the same Idempotency-Key: one row, one audit', async () => {
    const u = await w.newUser();
    const held = json<{ holdId: string }>(await w.hold(u));
    const key = keyOf();
    const first = await w.book(u, held.holdId, { key });
    const again = await w.book(u, held.holdId, { key });
    expect([first.status, again.status]).toEqual([201, 201]);
    expect(json<{ id: string }>(again).id).toBe(json<{ id: string }>(first).id);
    expect(await appointmentsOf(u.customerId)).toBe(1);
    expect(
      await w.count(sql`SELECT count(*)::int AS n FROM audit_logs
        WHERE action = 'appointment.requested' AND object_id = ${json<{ id: string }>(first).id}::uuid`),
    ).toBe(1);
  });

  it('answers 409 HOLD_EXPIRED for another customer hold, an unknown or an expired hold; 404 once unpublished', async () => {
    const u = await w.newUser();
    const other = await w.newUser();
    const theirs = json<{ holdId: string }>(await w.hold(other));
    const stolen = await w.book(u, theirs.holdId);
    expect([stolen.status, code(stolen)]).toEqual([409, 'HOLD_EXPIRED']);
    expect(await hasHold(theirs.holdId)).toBe(1);
    const unknown = await w.book(u, uuid());
    expect([unknown.status, code(unknown)]).toEqual([409, 'HOLD_EXPIRED']);

    const own = json<{ holdId: string }>(await w.hold(u));
    await expireHold(own.holdId);
    const late = await w.book(u, own.holdId);
    expect([late.status, code(late)]).toEqual([409, 'HOLD_EXPIRED']);
    expect(await appointmentsOf(u.customerId)).toBe(0);

    const fresh = json<{ holdId: string }>(await w.hold(u));
    await asOwnerTenant(w.f.ta, (c) =>
      c.query('UPDATE portal_services SET published = false WHERE service_id = $1', [w.f.svc]),
    );
    try {
      const gone = await w.book(u, fresh.holdId);
      expect([gone.status, code(gone)]).toEqual([404, 'NOT_FOUND']);
      const elsewhere = await w.book(u, fresh.holdId, {
        body: { holdId: fresh.holdId, serviceId: uuid() },
      });
      expect([elsewhere.status, code(elsewhere)]).toEqual([404, 'NOT_FOUND']);
    } finally {
      await asOwnerTenant(w.f.ta, (c) =>
        c.query('UPDATE portal_services SET published = true WHERE service_id = $1', [w.f.svc]),
      );
    }
    expect(await appointmentsOf(u.customerId)).toBe(0);
    expect(await hasHold(fresh.holdId)).toBe(1);
  });

  it('caps waiting requests at three, counting pending and proposed only', async () => {
    const u = await w.newUser();
    await w.reserve(u);
    await w.reserve(u);
    const third = await w.reserve(u);
    const blocked = await w.hold(u);
    expect([blocked.status, code(blocked)]).toEqual([409, 'TOO_MANY_PENDING']);
    await asOwnerTenant(w.f.ta, (c) =>
      c.query(`UPDATE appointments SET status = 'confirmed' WHERE id = $1`, [third.id]),
    );
    const held = json<{ holdId: string }>(await w.hold(u));
    expect((await w.book(u, held.holdId)).status).toBe(201);
    const full = await w.hold(u);
    expect([full.status, code(full)]).toEqual([409, 'TOO_MANY_PENDING']);

    const v = await w.newUser();
    await w.reserve(v);
    await w.reserve(v);
    const pending = json<{ holdId: string }>(await w.hold(v));
    await openRow(v.customerId, w.slot());
    const refused = await w.book(v, pending.holdId);
    expect([refused.status, code(refused)]).toEqual([409, 'TOO_MANY_PENDING']);
    expect(await appointmentsOf(v.customerId)).toBe(3);
    expect(await hasHold(pending.holdId)).toBe(1);
  });

  it('rolls everything back when the audit write fails: 500, no appointment, hold still live', async () => {
    const u = await w.newUser();
    const held = json<{ holdId: string }>(await w.hold(u));
    const spy = vi.spyOn(AuditWriter.prototype, 'record').mockRejectedValueOnce(new Error('audit'));
    const reply = await w.book(u, held.holdId).finally(() => spy.mockRestore());
    expect(reply.status, reply.text).toBe(500);
    expect(await appointmentsOf(u.customerId)).toBe(0);
    expect(await hasHold(held.holdId)).toBe(1);
    expect(
      await w.count(sql`SELECT count(*)::int AS n FROM outbox_events
        WHERE event_type = 'appointment.pending' AND payload->>'appointmentId' IN
          (SELECT id::text FROM appointments WHERE customer_id = ${u.customerId}::uuid)`),
    ).toBe(0);
    expect((await w.book(u, held.holdId)).status).toBe(201);
  });
});

describe('list and detail', () => {
  it('pages upcoming ascending and history descending without a duplicate or a miss', async () => {
    const u = await w.newUser();
    const [s1, s2, s3] = [w.slot(), w.slot(), w.slot()] as [string, string, string];
    const late = await w.reserve(u, s3);
    const early = await w.reserve(u, s1);
    const middle = await w.reserve(u, s2);
    const history: string[] = [];
    for (const days of [1, 2, 3]) {
      const at = new Date(Date.now() - days * 86400000).toISOString();
      history.push(await w.staffAppointment(u.customerId, at, 'completed'));
    }
    expect(await walk(u, 'upcoming', 1)).toEqual([early.id, middle.id, late.id]);
    expect(await walk(u, 'upcoming', 2)).toEqual([early.id, middle.id, late.id]);
    expect(await walk(u, 'history', 1)).toEqual(history);
    expect(await walk(u, 'history', 50)).toEqual(history);
    const dflt = portalAppointmentListSchema.parse(json(await w.list(u)));
    expect(dflt.items.map((item) => item.id)).toEqual([early.id, middle.id, late.id]);
    expect(dflt.nextCursor).toBeNull();
    const firstPage = portalAppointmentListSchema.parse(json(await w.list(u, '?limit=2')));
    expect(firstPage.items).toHaveLength(2);
    expect(firstPage.nextCursor).not.toBeNull();
  });

  it('refuses a bad cursor, tab, limit or unknown query key with 422 BAD_REQUEST', async () => {
    const u = await w.newUser();
    for (const query of [
      '?cursor=not-a-cursor',
      `?cursor=${Buffer.from('x|y').toString('base64url')}`,
      `?cursor=${Buffer.from(`2030-01-01T00:00:00.000000Z|nope`).toString('base64url')}`,
      `?cursor=${Buffer.from(`2030-01-01|${uuid()}`).toString('base64url')}`,
      '?tab=other',
      '?limit=0',
      '?limit=51',
      '?foo=1',
    ]) {
      const reply = await w.list(u, query);
      expect([reply.status, code(reply)], query).toEqual([422, 'BAD_REQUEST']);
    }
  });

  it('shows only the own appointments: another customer or tenant gets 404 NOT_FOUND', async () => {
    const owner = await w.newUser();
    const other = await w.newUser();
    const foreign = await w.newUser('b');
    const mine = await w.reserve(owner);
    const p = await w.proposed(owner.customerId);
    const before = await w.appointment(p.appointmentId);
    for (const stranger of [other, foreign]) {
      for (const id of [mine.id, p.appointmentId, uuid(), 'not-a-uuid']) {
        const reply = await w.detail(stranger, id);
        expect([reply.status, code(reply)], id).toEqual([404, 'NOT_FOUND']);
      }
      const accepted = await w.accept(stranger, p.appointmentId, p.version);
      expect([accepted.status, code(accepted)]).toEqual([404, 'NOT_FOUND']);
      const listed = portalAppointmentListSchema.parse(json(await w.list(stranger)));
      expect(listed.items.map((item) => item.id)).not.toContain(mine.id);
      expect(listed.items.map((item) => item.id)).not.toContain(p.appointmentId);
    }
    const unknown = await w.accept(owner, uuid(), 1);
    expect([unknown.status, code(unknown)]).toEqual([404, 'NOT_FOUND']);
    const malformed = await w.accept(owner, 'not-a-uuid', 1);
    expect([malformed.status, code(malformed)]).toEqual([404, 'NOT_FOUND']);
    expect(await w.appointment(p.appointmentId)).toEqual(before);
  });

  it('lists the appointments of a profile merged into the customer; the merged session is refused', async () => {
    const kept = await w.newUser();
    const merged = await w.newUser();
    const theirs = await w.reserve(merged);
    await asOwnerTenant(w.f.ta, (c) =>
      c.query('UPDATE customers SET merged_into_id = $1, merged_at = now() WHERE id = $2', [
        kept.customerId,
        merged.customerId,
      ]),
    );
    const listed = portalAppointmentListSchema.parse(json(await w.list(kept)));
    expect(listed.items.map((item) => item.id)).toContain(theirs.id);
    expect((await w.detail(kept, theirs.id)).status).toBe(200);
    const refused = await w.list(merged);
    expect([refused.status, code(refused)]).toEqual([401, 'PORTAL_SESSION_INVALID']);
  });
});

// S28-06: a past-due row leaves "upcoming" before the job runs; the job's closures carry a reason.
describe('past-due appointments', () => {
  const HOUR = 3600_000;
  const DAY = 24 * HOUR;
  const at = (ms: number) => new Date(ms).toISOString();
  const cutoff = () => pastDueCutoffMs(Date.now());
  const proposedRow = async (customerId: string, startsAt: string, proposedStartsAt: string) => {
    const id = uuid();
    await withTenant(w.f.ta, (tx) =>
      tx.execute(sql`INSERT INTO appointments (id,tenant_id,customer_id,branch_id,service_id,
        performer_user_id,starts_at,ends_at,blocked_until,status,source,created_by,
        proposed_starts_at,proposed_ends_at,proposed_expires_at)
        VALUES (${id},${w.f.ta},${customerId},${w.f.branchA},${w.f.svc},${w.f.actors.tech.userId},
        ${startsAt}::timestamptz,${startsAt}::timestamptz+interval '30 minutes',
        ${startsAt}::timestamptz+interval '30 minutes','proposed','staff',${w.f.actors.owner.userId},
        ${proposedStartsAt}::timestamptz,${proposedStartsAt}::timestamptz+interval '30 minutes',
        now()+interval '24 hours')`),
    );
    return id;
  };
  const items = async (u: PortalUser, tab: 'upcoming' | 'history') =>
    portalAppointmentListSchema.parse(json(await w.list(u, `?tab=${tab}&limit=50`))).items;
  const idsOf = async (u: PortalUser, tab: 'upcoming' | 'history') =>
    (await items(u, tab)).map((item) => item.id);
  const reasons = async (u: PortalUser, tab: 'upcoming' | 'history') =>
    Object.fromEntries(
      (await items(u, tab)).map((item) => [item.id, [item.status, item.closedReason]]),
    );
  /** One open row per status that the job closes, all starting just before today. */
  const pastOpen = async (customerId: string) => {
    const past = at(cutoff() - 60_000);
    return {
      pending: await openRow(customerId, past),
      proposed: await proposedRow(customerId, past, past),
      confirmed: await w.staffAppointment(customerId, past),
    };
  };

  it('moves past pending, proposed and confirmed rows from upcoming to history', async () => {
    const u = await w.newUser();
    const rows = await pastOpen(u.customerId);
    expect(await idsOf(u, 'upcoming')).toEqual([]);
    expect(await reasons(u, 'history')).toEqual({
      [rows.pending]: ['pending', null],
      [rows.proposed]: ['proposed', null],
      [rows.confirmed]: ['confirmed', null],
    });
  });

  it('keeps today, checked-in and future-proposal rows in upcoming only', async () => {
    const u = await w.newUser();
    const past = at(cutoff() - 60_000);
    const kept = [
      await w.staffAppointment(u.customerId, at(cutoff() + 60_000)),
      await w.staffAppointment(u.customerId, past, 'checked_in'),
      await proposedRow(u.customerId, past, w.slot()),
    ];
    expect((await idsOf(u, 'upcoming')).sort()).toEqual(kept.sort());
    expect(await idsOf(u, 'history')).toEqual([]);
  });

  it('pages history mixing past-due and completed rows without a duplicate or a miss', async () => {
    const u = await w.newUser();
    const expected: string[] = [];
    for (const [days, status] of [
      [0, 'confirmed'],
      [1, 'completed'],
      [2, 'confirmed'],
      [3, 'completed'],
    ] as const)
      expected.push(
        await w.staffAppointment(u.customerId, at(cutoff() - 60_000 - days * DAY), status),
      );
    expect(await walk(u, 'history', 1)).toEqual(expected);
  });

  it('says past_due on the rows the job closed, except an expired proposal', async () => {
    const u = await w.newUser();
    const rows = await pastOpen(u.customerId);
    const handler = APPOINTMENT_PAST_DUE_HANDLERS[APPOINTMENT_PAST_DUE_JOB]![1] as JobHandler;
    await withTenant(w.f.ta, (tx) => handler.handle(tx, {}, { tenantId: w.f.ta, jobId: uuid() }));
    expect(await reasons(u, 'history')).toEqual({
      [rows.pending]: ['cancelled', 'past_due'],
      [rows.proposed]: ['cancelled', null],
      [rows.confirmed]: ['no_show', 'past_due'],
    });
    expect(await idsOf(u, 'upcoming')).toEqual([]);
    for (const [id, closedReason] of [
      [rows.pending, 'past_due'],
      [rows.proposed, null],
      [rows.confirmed, 'past_due'],
    ] as const)
      expect(portalAppointmentSchema.parse(json(await w.detail(u, id))).closedReason).toBe(
        closedReason,
      );
  });

  it("never shows another customer's past-due row", async () => {
    const owner = await w.newUser();
    const other = await w.newUser();
    const id = await w.staffAppointment(owner.customerId, at(cutoff() - HOUR));
    expect(await idsOf(other, 'upcoming')).toEqual([]);
    expect(await idsOf(other, 'history')).toEqual([]);
    const reply = await w.detail(other, id);
    expect([reply.status, code(reply)]).toEqual([404, 'NOT_FOUND']);
  });
});

describe('accept proposal', () => {
  it('shows the proposal, then confirms it for the owner with customer history and audit', async () => {
    const u = await w.newUser();
    const p = await w.proposed(u.customerId);
    const shown = portalAppointmentSchema.parse(json(await w.detail(u, p.appointmentId)));
    expect(shown).toMatchObject({ status: 'proposed', version: p.version });
    expect(shown.proposal).toMatchObject({
      startsAt: p.proposal,
      endsAt: new Date(Date.parse(p.proposal) + 30 * 60000).toISOString(),
    });
    const reply = await w.accept(u, p.appointmentId, p.version);
    expect(reply.status, reply.text).toBe(200);
    expect(portalAcceptProposalResponseSchema.parse(json(reply))).toEqual({
      status: 'confirmed',
      startsAt: p.proposal,
      version: p.version + 1,
    });
    expect(
      await w.rows(sql`SELECT from_status, to_status, actor_kind, actor_user_id
        FROM appointment_status_history WHERE appointment_id = ${p.appointmentId}::uuid
        AND to_status = 'confirmed'`),
    ).toEqual([
      {
        from_status: 'proposed',
        to_status: 'confirmed',
        actor_kind: 'customer',
        actor_user_id: null,
      },
    ]);
    expect(
      await w.rows(sql`SELECT actor_kind, actor_id::text AS "actorId" FROM audit_logs
        WHERE action = 'appointment.status_changed' AND object_id = ${p.appointmentId}::uuid`),
    ).toEqual([{ actor_kind: 'customer', actorId: u.customerId }]);
    expect(
      await w.count(sql`SELECT count(*)::int AS n FROM booking_links
        WHERE appointment_id = ${p.appointmentId}::uuid AND purpose = 'proposal' AND revoked_at IS NULL`),
    ).toBe(0);
    const after = portalAppointmentSchema.parse(json(await w.detail(u, p.appointmentId)));
    expect(after).toMatchObject({ status: 'confirmed', startsAt: p.proposal, proposal: null });
  });

  it('refuses a stale version, a non-proposed appointment, a bad body and an expired proposal', async () => {
    const u = await w.newUser();
    const p = await w.proposed(u.customerId);
    const stale = await w.accept(u, p.appointmentId, p.version + 1);
    expect([stale.status, code(stale)]).toEqual([409, 'VERSION_CONFLICT']);
    const pending = await w.reserve(u);
    const notProposed = await w.accept(u, pending.id, pending.version);
    expect([notProposed.status, code(notProposed)]).toEqual([409, 'VERSION_CONFLICT']);
    const zero = await w.accept(u, p.appointmentId, 0);
    expect([zero.status, code(zero)]).toEqual([400, 'BAD_REQUEST']);
    const noBody = await w.call(
      'a',
      'POST',
      `/portal/me/appointments/${p.appointmentId}/accept-proposal`,
      {
        cookie: u.cookie,
      },
    );
    expect([noBody.status, code(noBody)]).toEqual([400, 'BAD_REQUEST']);
    await asOwnerTenant(w.f.ta, (c) =>
      c.query(
        `UPDATE appointments SET proposed_expires_at = now() - interval '1 second' WHERE id = $1`,
        [p.appointmentId],
      ),
    );
    const expired = await w.accept(u, p.appointmentId, p.version);
    expect([expired.status, code(expired)]).toEqual([409, 'PROPOSAL_EXPIRED']);
    expect((await w.appointment(p.appointmentId))!.status).toBe('proposed');
  });

  it('answers 409 SLOT_TAKEN when the proposed frame is gone, keeping it proposed and telling staff', async () => {
    const u = await w.newUser();
    const other = await w.newUser();
    const p = await w.proposed(u.customerId);
    await w.staffAppointment(other.customerId, p.proposal);
    const reply = await w.accept(u, p.appointmentId, p.version);
    expect([reply.status, code(reply)]).toEqual([409, 'SLOT_TAKEN']);
    expect(await w.appointment(p.appointmentId)).toMatchObject({
      status: 'proposed',
      version: p.version,
    });
    expect(
      await outboxCount(
        p.appointmentId,
        sql`payload->>'type' = 'appointment.notify' AND payload->'data'->>'kind' = 'appointment_proposal_failed'`,
      ),
    ).toBe(1);
  });

  it('shares one proposal with the link token: the first confirmation wins', async () => {
    const u = await w.newUser();
    const portalFirst = await w.proposed(u.customerId);
    expect((await w.accept(u, portalFirst.appointmentId, portalFirst.version)).status).toBe(200);
    const late = await w.call('a', 'POST', `/public/booking/${portalFirst.token}/proposal/confirm`);
    expect(late.status, late.text).toBe(404);

    const tokenFirst = await w.proposed(u.customerId);
    const used = await w.call('a', 'POST', `/public/booking/${tokenFirst.token}/proposal/confirm`);
    expect(used.status, used.text).toBe(200);
    const after = await w.accept(u, tokenFirst.appointmentId, tokenFirst.version);
    expect([after.status, code(after)]).toEqual([409, 'VERSION_CONFLICT']);
  });
});

describe('surface', () => {
  it('has no cancel route and refuses a foreign Origin on every POST', async () => {
    const u = await w.newUser();
    const mine = await w.reserve(u);
    const held = json<{ holdId: string }>(await w.hold(u));
    const before = await w.appointment(mine.id);
    for (const [method, path] of [
      ['DELETE', `/portal/me/appointments/${mine.id}`],
      ['POST', `/portal/me/appointments/${mine.id}/cancel`],
      ['PATCH', `/portal/me/appointments/${mine.id}`],
    ] as const) {
      const reply = await w.call('a', method, path, { cookie: u.cookie, body: {} });
      expect(reply.status, `${method} ${path}`).toBe(404);
    }
    const foreign = { origin: 'http://evil.example', 'sec-fetch-site': 'cross-site' };
    for (const route of routes().filter((r) => r.method === 'POST')) {
      const reply = await w.call('a', 'POST', route.path, {
        cookie: u.cookie,
        body: route.body,
        headers: { ...route.headers, ...foreign },
      });
      expect(reply.status, route.path).toBe(403);
    }
    expect(await w.appointment(mine.id)).toEqual(before);
    expect(await hasHold(held.holdId)).toBe(1);
    expect(await appointmentsOf(u.customerId)).toBe(1);
  });

  it('never leaks staff fields, ids of others or unmasked phones in any response', async () => {
    const u = await w.newUser();
    const mine = await w.reserve(u);
    const p = await w.proposed(u.customerId);
    await asOwnerTenant(w.f.ta, async (c) => {
      await c.query(
        `UPDATE appointments SET internal_note = 'INTERNAL-NOTE-SENTINEL' WHERE id = ANY($1)`,
        [[mine.id, p.appointmentId]],
      );
      await c.query(`UPDATE branches SET name = 'Branch A 0909123456' WHERE id = $1`, [
        w.f.branchA,
      ]);
    });
    const replies = [];
    try {
      replies.push(await w.hold(u));
      replies.push(await w.detail(u, mine.id));
      replies.push(await w.detail(u, p.appointmentId));
      replies.push(await w.list(u));
      replies.push(await w.list(u, '?tab=history'));
      replies.push(await w.accept(u, p.appointmentId, p.version));
      replies.push(await w.detail(u, 'not-a-uuid'));
    } finally {
      await asOwnerTenant(w.f.ta, (c) =>
        c.query(`UPDATE branches SET name = 'Branch A' WHERE id = $1`, [w.f.branchA]),
      );
    }
    const secrets = [
      'INTERNAL-NOTE-SENTINEL',
      '0909123456',
      w.f.actors.tech.userId,
      w.f.actors.owner.userId,
      u.customerId,
      u.accountId,
      u.cookie,
    ];
    for (const reply of replies) {
      expect(reply.status, reply.text).toBeLessThan(500);
      expect(reply.text).not.toMatch(
        /internalNote|performer|contact|customerNote|"source"|customerId|idempotency|blockedUntil|resourceId|createdBy/i,
      );
      for (const secret of secrets) expect(reply.text).not.toContain(secret);
    }
  });
});
