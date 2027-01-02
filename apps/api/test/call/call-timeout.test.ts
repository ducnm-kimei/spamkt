// S36-02b: call.ring_timeout as registered on the production worker: an unanswered call becomes
// missed once, in its own tenant, and nothing else changes. The queue itself: call-queue.test.ts.
import { CALL_RING_SECONDS } from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import { withTenant } from '../../src/platform/db/index.js';
import { bookingWorld, type BookingWorld } from '../portal/portal-booking.fixture.js';
import { ageCall, clearCalls, onDuty, runRingTimeout } from './call.fixture.js';

let w: BookingWorld;
beforeAll(async () => {
  w = await bookingWorld();
}, 120_000);
afterAll(async () => {
  await w?.close();
});
// With nobody on duty a ringing call would go back to waiting.
beforeEach(async () => {
  await clearCalls(w);
  await onDuty(w, ['mgrA']);
});

const run = (callId: string, tenantId = w.f.ta) => runRingTimeout(tenantId, callId);

async function inserted(status: 'waiting' | 'ringing'): Promise<string> {
  const { customerId } = await w.newUser();
  const id = uuidv7();
  await withTenant(w.f.ta, (tx) =>
    tx.execute(sql`INSERT INTO calls (id, tenant_id, branch_id, customer_id, direction, status)
      VALUES (${id}, ${w.f.ta}, ${w.f.branchA}, ${customerId}, 'inbound', ${status})`),
  );
  return id;
}
async function ringing(ageSeconds = 0): Promise<string> {
  const id = await inserted('ringing');
  if (ageSeconds > 0) await ageCall(w.f.ta, id, ageSeconds);
  return id;
}
const state = async (id: string) => ({
  call: (
    await w.rows(
      sql`SELECT status, ended_at IS NOT NULL AS ended FROM calls WHERE id = ${id}::uuid`,
    )
  )[0],
  events: (
    await w.rows<{ payload: unknown }>(sql`SELECT payload FROM outbox_events
      WHERE event_type = 'call.changed' AND payload->>'callId' = ${id}`)
  ).map((row) => row.payload),
});

it('waits for the rest of the ring time of a fresh call', async () => {
  const id = await ringing();
  const delay = await run(id);
  expect(delay).toBeGreaterThan(0);
  expect(delay).toBeLessThanOrEqual(CALL_RING_SECONDS * 1000);
  expect(await state(id)).toEqual({ call: { status: 'ringing', ended: false }, events: [] });
});

it('looks at a waiting call again after one ring at most', async () => {
  await ringing(); // it waits behind this one
  const id = await inserted('waiting');
  const delay = await run(id);
  expect(delay).toBeGreaterThan(0);
  expect(delay).toBeLessThanOrEqual(CALL_RING_SECONDS * 1000);
  expect(await state(id)).toEqual({ call: { status: 'waiting', ended: false }, events: [] });
});

it('marks a call that rang out missed, with one event even when it runs twice', async () => {
  const id = await ringing(31);
  const missed = {
    call: { status: 'missed', ended: true },
    events: [{ callId: id, status: 'missed' }],
  };
  expect(await run(id)).toBeNull();
  expect(await state(id)).toEqual(missed);
  expect(await run(id)).toBeNull();
  expect(await state(id)).toEqual(missed);
});

it('leaves an answered call alone', async () => {
  const id = await ringing(31);
  await withTenant(w.f.ta, (tx) =>
    tx.execute(sql`UPDATE calls SET status = 'active', answered_at = now(),
      staff_user_id = ${w.f.actors.mgrA.userId}::uuid WHERE id = ${id}::uuid`),
  );
  expect(await run(id)).toBeNull();
  expect(await state(id)).toEqual({ call: { status: 'active', ended: false }, events: [] });
});

it('ignores an unknown call and a call of another tenant', async () => {
  expect(await run(uuidv7())).toBeNull();
  const id = await ringing(31);
  expect(await run(id, w.f.tb)).toBeNull();
  expect(await state(id)).toEqual({ call: { status: 'ringing', ended: false }, events: [] });
});
