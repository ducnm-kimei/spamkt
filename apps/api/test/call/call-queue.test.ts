// S36-05b: the call queue of a branch (docs/plan/in-app-calling-spec.md §1; erd.md decision 114): who
// is rung, in which order, and what becomes of a call nobody takes, on real tenants and the database.
// mgrA covers branch A, mgrB branch B, owner both.
import { CALL_QUEUE_MAX, CALL_RING_SECONDS, startedCallSchema } from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import { CallMedia } from '../../src/modules/call/call-media.js';
import { CallService, type StaffActor } from '../../src/modules/call/call.service.js';
import type { ApiConfig } from '../../src/platform/config/config.module.js';
import { AppException } from '../../src/platform/errors/problem.filter.js';
import {
  bookingWorld,
  type BookingWorld,
  type PortalUser,
} from '../portal/portal-booking.fixture.js';
import type { PortalActor } from '../portal/portal.fixture.js';
import { asOwnerTenant } from '../support/bare-tenant-fixture.js';
import { ageCall, clearCalls, onDuty, runRingTimeout } from './call.fixture.js';

const calls = { apiKey: 'key1', apiSecret: () => 'livekit-test-secret-0123456789ab' };
const service = new CallService(new CallMedia({ calls } as unknown as ApiConfig));

let w: BookingWorld;
let f: BookingWorld['f'];
beforeAll(async () => {
  w = await bookingWorld();
  f = w.f;
}, 120_000);
afterAll(async () => {
  await w?.close();
});
beforeEach(() => clearCalls(w));

const actor = (key: PortalActor): StaffActor => ({
  tenantId: f.ta,
  userId: f.actors[key].userId,
});
async function start(branchId = f.branchA, by?: PortalUser) {
  const customer = by ?? (await w.newUser());
  const started = startedCallSchema.parse(await service.start(customer, { branchId }));
  return { customer, id: started.call.id, started };
}
/** `n` customers calling one after the other. */
async function startMany(n: number, branchId = f.branchA) {
  const all: Awaited<ReturnType<typeof start>>[] = [];
  for (let i = 0; i < n; i++) all.push(await start(branchId));
  return all;
}

type Row = { status: string; ended: boolean; staff: string | null; createdAt: string };
const stored = async (id: string, tenantId = f.ta): Promise<Row> =>
  (
    await w.rows<Row>(
      sql`SELECT status, ended_at IS NOT NULL AS ended, staff_user_id::text AS staff,
        created_at::text AS "createdAt" FROM calls WHERE id = ${id}::uuid`,
      tenantId,
    )
  )[0]!;
const statuses = (items: readonly { id: string }[]) =>
  Promise.all(items.map(async ({ id }) => (await stored(id)).status));
const pendingCallbacks = async (...customers: PortalUser[]) =>
  (
    await w.rows<{ id: string }>(sql`SELECT id::text FROM calls
      WHERE status = 'callback' AND ended_at IS NULL
        AND customer_id::text IN (${sql.join(
          customers.map((c) => sql`${c.customerId}`),
          sql`, `,
        )})
      ORDER BY created_at, id`)
  ).map((row) => row.id);
const eventCount = () =>
  w.count(sql`SELECT count(*)::int AS n FROM outbox_events WHERE event_type = 'call.changed'`);

async function refusal(run: Promise<unknown>): Promise<[number, string]> {
  const error = await run.then(
    () => new Error('expected a refusal'),
    (caught: unknown) => caught,
  );
  if (!(error instanceof AppException)) throw error;
  return [error.getStatus(), error.code];
}

it('two customers at once: one rings, one waits', async () => {
  await onDuty(w, ['mgrA']);
  const customers = [await w.newUser(), await w.newUser()];
  const both = await Promise.all(customers.map((customer) => start(f.branchA, customer)));
  expect((await statuses(both)).sort()).toEqual(['ringing', 'waiting']);
  for (const { started } of both) expect(started.join?.token).toBeTruthy();
});

it('rings the waiting customers in the order they called', async () => {
  await onDuty(w, ['mgrA']);
  const queue = await startMany(3);
  const [c1, c2, c3] = queue as [(typeof queue)[0], (typeof queue)[0], (typeof queue)[0]];
  expect(await statuses(queue)).toEqual(['ringing', 'waiting', 'waiting']);
  await service.accept(actor('mgrA'), c1.id);
  expect(await statuses(queue)).toEqual(['active', 'waiting', 'waiting']);
  await service.end(actor('mgrA'), c1.id);
  expect(await statuses(queue)).toEqual(['ended', 'ringing', 'waiting']);
  await service.accept(actor('mgrA'), c2.id);
  await service.end(actor('mgrA'), c2.id);
  expect(await statuses(queue)).toEqual(['ended', 'ended', 'ringing']);
  await service.accept(actor('mgrA'), c3.id);
  expect((await stored(c3.id)).staff).toBe(f.actors.mgrA.userId);
});

it('a busy staff member is not rung and cannot answer', async () => {
  await onDuty(w, ['mgrA']);
  const first = await start();
  await service.accept(actor('mgrA'), first.id);
  const next = await start();
  expect((await stored(next.id)).status).toBe('waiting');
  // A waiting call cannot be picked, whoever asks.
  for (const key of ['mgrA', 'owner'] as const) {
    expect(await refusal(service.accept(actor(key), next.id))).toEqual([409, 'CALL_NOT_RINGING']);
  }
  await asOwnerTenant(f.ta, (client) =>
    client.query("UPDATE calls SET status = 'ringing', ringing_at = now() WHERE id = $1", [
      next.id,
    ]),
  );
  expect(await refusal(service.accept(actor('mgrA'), next.id))).toEqual([409, 'CALL_STAFF_BUSY']);
  expect(await stored(next.id)).toMatchObject({ status: 'ringing', staff: null });
});

it('off duty staff are not rung', async () => {
  const nobody = await start();
  expect((await stored(nobody.id)).status).toBe('waiting');
  await onDuty(w, ['mgrA'], -1);
  expect((await service.current(nobody.customer)).call?.status).toBe('waiting');

  const role = await f.setPermissions('sale', [{ permission: 'call.answer', scope: 'all' }]);
  await onDuty(w, ['sale']);
  expect((await service.current(nobody.customer)).call?.status).toBe('ringing');
  await role.revoke();
  // Still on duty, no longer allowed to answer: the ring stops too.
  expect((await service.current(nobody.customer)).call?.status).toBe('waiting');
});

it('30 seconds unanswered: missed, and the next one rings', async () => {
  await onDuty(w, ['mgrA']);
  const both = await startMany(2);
  await ageCall(f.ta, both[0]!.id, CALL_RING_SECONDS + 1);
  expect(await runRingTimeout(f.ta, both[0]!.id)).toBeNull();
  expect(await statuses(both)).toEqual(['missed', 'ringing']);
  expect((await stored(both[0]!.id)).ended).toBe(true);
});

it('5 minutes waiting becomes a callback', async () => {
  const [byJob, byPoll] = await startMany(2);
  await ageCall(f.ta, byJob!.id, 301);
  expect(await runRingTimeout(f.ta, byJob!.id)).toBeNull();
  expect(await stored(byJob!.id)).toMatchObject({ status: 'callback', ended: false, staff: null });
  expect((await stored(byPoll!.id)).status).toBe('waiting');

  await ageCall(f.ta, byPoll!.id, 301);
  expect((await service.current(byPoll!.customer)).call).toBeNull();
  expect(await stored(byPoll!.id)).toMatchObject({ status: 'callback', ended: false });
  expect((await service.get(byPoll!.customer, byPoll!.id)).status).toBe('callback');
});

it('the eleventh customer gets a callback and no token', async () => {
  const queue = await startMany(CALL_QUEUE_MAX);
  expect(await statuses(queue)).toEqual(Array<string>(CALL_QUEUE_MAX).fill('waiting'));
  const eleventh = await start();
  expect(eleventh.started).toMatchObject({ call: { status: 'callback' }, join: null });
  expect(await stored(eleventh.id)).toMatchObject({ status: 'callback', ended: false });
  const jobs = (id: string) =>
    w.count(sql`SELECT count(*)::int AS n FROM outbox_events
      WHERE event_type = 'queue.job' AND payload->'data'->>'callId' = ${id}`);
  expect(await jobs(queue[0]!.id)).toBe(1);
  expect(await jobs(eleventh.id)).toBe(0);
});

it('a second callback replaces the first', async () => {
  const first = await start();
  await ageCall(f.ta, first.id, 301);
  await service.current(first.customer);
  expect(await pendingCallbacks(first.customer)).toEqual([first.id]);
  const second = await start(f.branchA, first.customer);
  await ageCall(f.ta, second.id, 301);
  await service.current(first.customer);
  expect(await pendingCallbacks(first.customer)).toEqual([second.id]);
  expect(await stored(first.id)).toMatchObject({ status: 'callback', ended: true, staff: null });
});

it('each branch has its own queue', async () => {
  await onDuty(w, ['mgrA', 'mgrB']);
  const ringing = [await start(f.branchA), await start(f.branchB)];
  expect(await statuses(ringing)).toEqual(['ringing', 'ringing']);
  await clearCalls(w);
  await startMany(CALL_QUEUE_MAX, f.branchA);
  expect((await start(f.branchA)).started.call.status).toBe('callback');
  expect((await start(f.branchB)).started.call.status).toBe('waiting');
});

it('one person covering two branches answers only one', async () => {
  await onDuty(w, ['owner']);
  const a = await start(f.branchA);
  const b = await start(f.branchB);
  expect(await statuses([a, b])).toEqual(['ringing', 'ringing']);
  const { createdAt } = await stored(b.id);
  await service.accept(actor('owner'), a.id);
  expect(await stored(b.id)).toMatchObject({ status: 'waiting', createdAt });
  await service.end(actor('owner'), a.id);
  expect(await stored(b.id)).toMatchObject({ status: 'ringing', createdAt });
});

it('a poll moves the queue when the job is lost', async () => {
  await onDuty(w, ['mgrA']);
  const both = await startMany(2);
  await ageCall(f.ta, both[0]!.id, CALL_RING_SECONDS + 1);
  expect((await service.current(both[1]!.customer)).call).toMatchObject({
    id: both[1]!.id,
    status: 'ringing',
  });
  expect(await statuses(both)).toEqual(['missed', 'ringing']);
});

it('running the job twice changes nothing', async () => {
  await onDuty(w, ['mgrA']);
  const both = await startMany(2);
  const before = await eventCount();
  for (const { id } of [...both, ...both]) {
    const delay = await runRingTimeout(f.ta, id);
    expect(delay).toBeGreaterThan(0);
    expect(delay).toBeLessThanOrEqual(CALL_RING_SECONDS * 1000);
  }
  expect(await eventCount()).toBe(before);
  expect(await statuses(both)).toEqual(['ringing', 'waiting']);
});

it('cancelling a waiting call keeps the others in order', async () => {
  await onDuty(w, ['mgrA']);
  const queue = await startMany(4);
  await service.customerEnd(queue[1]!.customer, queue[1]!.id);
  expect(await statuses(queue)).toEqual(['ringing', 'cancelled', 'waiting', 'waiting']);
  await service.customerEnd(queue[0]!.customer, queue[0]!.id);
  expect(await statuses(queue)).toEqual(['cancelled', 'cancelled', 'ringing', 'waiting']);
});

it('an abandoned active call blocks for 60 minutes only', async () => {
  await onDuty(w, ['mgrA']);
  const abandoned = await start();
  await service.accept(actor('mgrA'), abandoned.id);
  const next = await start();
  const answeredAgo = (minutes: number) =>
    asOwnerTenant(f.ta, (client) =>
      client.query(
        'UPDATE calls SET answered_at = now() - make_interval(mins => $2::int) WHERE id = $1',
        [abandoned.id, minutes],
      ),
    );
  await answeredAgo(59);
  expect((await service.current(next.customer)).call?.status).toBe('waiting');
  await answeredAgo(61);
  expect((await service.current(next.customer)).call?.status).toBe('ringing');
});

it('answering settles the pending callback', async () => {
  const atA = await start(f.branchA);
  const { customer } = atA;
  await ageCall(f.ta, atA.id, 301);
  await service.current(customer);
  const atB = await start(f.branchB, customer);
  await ageCall(f.ta, atB.id, 301);
  await service.current(customer);
  expect(await pendingCallbacks(customer)).toHaveLength(2);

  await onDuty(w, ['mgrA']);
  const again = await start(f.branchA, customer);
  expect(await pendingCallbacks(customer)).toHaveLength(2);
  await service.accept(actor('mgrA'), again.id);
  expect(await stored(atA.id)).toMatchObject({
    status: 'callback',
    ended: true,
    staff: f.actors.mgrA.userId,
  });
  // The other branch still owes its call.
  expect(await pendingCallbacks(customer)).toEqual([atB.id]);
});

it("tenant B's queue is untouched", async () => {
  const foreign = await w.newUser('b');
  const { call } = await service.start(foreign, { branchId: f.foreignBranch });
  await ageCall(f.tb, call.id, 301);
  const before = await stored(call.id, f.tb);
  expect(before.status).toBe('waiting');
  await onDuty(w, ['owner', 'mgrA']);
  const own = await start();
  await runRingTimeout(f.ta, own.id);
  await runRingTimeout(f.ta, call.id);
  await service.accept(actor('mgrA'), own.id);
  await service.end(actor('mgrA'), own.id);
  expect(await stored(call.id, f.tb)).toEqual(before);
});

it('two waiting calls of a merged customer leave one pending callback', async () => {
  const [older, newer] = await startMany(2);
  await asOwnerTenant(f.ta, (client) =>
    client.query('UPDATE customers SET merged_into_id = $1, merged_at = now() WHERE id = $2', [
      newer!.customer.customerId,
      older!.customer.customerId,
    ]),
  );
  await ageCall(f.ta, older!.id, 302);
  await ageCall(f.ta, newer!.id, 301);
  await runRingTimeout(f.ta, older!.id);
  expect(await statuses([older!, newer!])).toEqual(['callback', 'callback']);
  expect(await pendingCallbacks(older!.customer, newer!.customer)).toEqual([newer!.id]);
});
