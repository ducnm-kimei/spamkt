// S12-01c: concurrent portal booking calls over real HTTP + database (CLAUDE.md invariants 1, 2).
// The frame locks, the per-customer lock and the idempotency-key lock make each race end in one
// winner with every loser refused cleanly (no duplicate row, no half-written audit or history).
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, expect, it } from 'vitest';
import type { Reply } from '../support/http.js';
import { type BookingWorld, bookingWorld, json, keyOf } from './portal-booking.fixture.js';

let w: BookingWorld;
beforeAll(async () => {
  w = await bookingWorld();
});
afterAll(async () => {
  await w?.close();
});

const code = (reply: Reply) => json<{ code: string }>(reply).code;
const appointmentsOf = (customerId: string) =>
  w.count(sql`SELECT count(*)::int AS n FROM appointments WHERE customer_id = ${customerId}::uuid`);

it('gives the last slot to one of two customers holding it at once', async () => {
  for (let round = 0; round < 3; round++) {
    const at = w.slot();
    const [one, two] = await Promise.all([w.newUser(), w.newUser()]);
    const replies = await Promise.all([w.hold(one, at), w.hold(two, at)]);
    expect(replies.map((r) => r.status).sort(), replies.map((r) => r.text).join(' ')).toEqual([
      200, 409,
    ]);
    const lost = replies.find((r) => r.status === 409)!;
    expect(code(lost)).toBe('SLOT_TAKEN');
    expect(
      await w.count(sql`SELECT count(*)::int AS n FROM appointment_holds
        WHERE kind = 'portal' AND released_at IS NULL AND starts_at = ${at}::timestamptz`),
    ).toBe(1);
  }
});

it('creates one appointment for two simultaneous requests with the same Idempotency-Key', async () => {
  const u = await w.newUser();
  const held = json<{ holdId: string }>(await w.hold(u));
  const key = keyOf();
  const replies = await Promise.all([
    w.book(u, held.holdId, { key }),
    w.book(u, held.holdId, { key }),
  ]);
  expect(replies.map((r) => r.status)).toEqual([201, 201]);
  const [first, second] = replies.map((r) => json<{ id: string }>(r).id);
  expect(first).toBe(second);
  expect(await appointmentsOf(u.customerId)).toBe(1);
  expect(
    await w.count(sql`SELECT count(*)::int AS n FROM audit_logs
      WHERE action = 'appointment.requested' AND object_id = ${first!}::uuid`),
  ).toBe(1);
  expect(
    await w.count(sql`SELECT count(*)::int AS n FROM appointment_status_history
      WHERE appointment_id = ${first!}::uuid`),
  ).toBe(1);
});

it('lets one of two requests with different keys consume the hold; the other is HOLD_EXPIRED', async () => {
  const u = await w.newUser();
  const held = json<{ holdId: string }>(await w.hold(u));
  const replies = await Promise.all([w.book(u, held.holdId), w.book(u, held.holdId)]);
  expect(replies.map((r) => r.status).sort(), replies.map((r) => r.text).join(' ')).toEqual([
    201, 409,
  ]);
  expect(code(replies.find((r) => r.status === 409)!)).toBe('HOLD_EXPIRED');
  expect(await appointmentsOf(u.customerId)).toBe(1);
});

it('confirms a proposal once when the customer accepts twice at once', async () => {
  const u = await w.newUser();
  const p = await w.proposed(u.customerId);
  const replies = await Promise.all([
    w.accept(u, p.appointmentId, p.version),
    w.accept(u, p.appointmentId, p.version),
  ]);
  expect(replies.map((r) => r.status).sort(), replies.map((r) => r.text).join(' ')).toEqual([
    200, 409,
  ]);
  expect(code(replies.find((r) => r.status === 409)!)).toBe('VERSION_CONFLICT');
  expect(await w.appointment(p.appointmentId)).toMatchObject({
    status: 'confirmed',
    version: p.version + 1,
  });
  expect(
    await w.count(sql`SELECT count(*)::int AS n FROM appointment_status_history
      WHERE appointment_id = ${p.appointmentId}::uuid AND to_status = 'confirmed'`),
  ).toBe(1);
  expect(
    await w.count(sql`SELECT count(*)::int AS n FROM audit_logs
      WHERE action = 'appointment.status_changed' AND object_id = ${p.appointmentId}::uuid`),
  ).toBe(1);
});

it('lets the portal and the link token race for one proposal: one confirmation, one refusal', async () => {
  const u = await w.newUser();
  const p = await w.proposed(u.customerId);
  const [portal, token] = await Promise.all([
    w.accept(u, p.appointmentId, p.version),
    w.call('a', 'POST', `/public/booking/${p.token}/proposal/confirm`),
  ]);
  expect([portal.status, token.status].filter((status) => status === 200)).toHaveLength(1);
  expect(
    [portal.status, token.status].filter((status) => status >= 400 && status < 500),
  ).toHaveLength(1);
  expect(await w.appointment(p.appointmentId)).toMatchObject({
    status: 'confirmed',
    version: p.version + 1,
  });
});
