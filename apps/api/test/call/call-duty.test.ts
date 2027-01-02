// S36-05c: what staff do with the queue of their branches (permissions.md §7.15; CLAUDE.md invariants
// 1, 2, 3, 7): their own duty, who a call rings for, the counts, calling back and settling a callback,
// on real tenants and the database. mgrA covers branch A, mgrB branch B, owner both; sale has no
// call.answer; ownerB is another tenant.
import {
  CALL_DUTY_HOURS,
  maskPhonesInText,
  staffCallListSchema,
  staffCallSessionSchema,
} from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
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
import { ageCall, clearCalls, onDuty } from './call.fixture.js';

const livekit = { apiKey: 'key1', apiSecret: () => 'livekit-test-secret-0123456789ab' };
const serviceWith = (calls?: object) =>
  new CallService(new CallMedia({ calls } as unknown as ApiConfig));
const service = serviceWith(livekit);
const unconfigured = serviceWith();

let w: BookingWorld;
let f: BookingWorld['f'];
beforeAll(async () => {
  w = await bookingWorld();
  f = w.f;
}, 120_000);
afterAll(async () => {
  await w?.close();
});
// Every test starts with an empty queue and nobody on duty.
beforeEach(() => clearCalls(w));

const actor = (key: PortalActor): StaffActor => ({
  tenantId: key === 'ownerB' ? f.tb : f.ta,
  userId: f.actors[key].userId,
});
const ON = { onDuty: true };
const OFF = { onDuty: false };
const NOT_FOUND = [404, 'NOT_FOUND'];
const DENIED = [403, 'PERMISSION_DENIED'];

/** Status and code of the refusal; anything but an AppException fails the test. */
async function refusal(run: Promise<unknown>): Promise<[number, string]> {
  const error = await run.then(
    () => new Error('expected a refusal'),
    (caught: unknown) => caught,
  );
  if (!(error instanceof AppException)) throw error;
  return [error.getStatus(), error.code];
}

async function start(branchId = f.branchA, by?: PortalUser) {
  const customer = by ?? (await w.newUser());
  return { customer, id: (await service.start(customer, { branchId })).call.id };
}
/** A customer whose wait ended in a pending callback; only while nobody there is on duty. */
async function callback(branchId = f.branchA) {
  const { customer, id } = await start(branchId);
  await ageCall(f.ta, id, 301);
  await service.current(customer);
  expect(await stored(id)).toMatchObject({ status: 'callback', ended: false });
  return { customer, id };
}

type Row = { status: string; ended: boolean; staff: string | null; createdAt: string };
const stored = async (id: string): Promise<Row> =>
  (
    await w.rows<Row>(sql`SELECT status, ended_at IS NOT NULL AS ended,
      staff_user_id::text AS staff, created_at::text AS "createdAt"
      FROM calls WHERE id = ${id}::uuid`)
  )[0]!;
const dutyRows = (key: PortalActor) =>
  w.count(
    sql`SELECT count(*)::int AS n FROM call_duty WHERE user_id = ${f.actors[key].userId}::uuid`,
  );
const events = (id: string) =>
  w.count(sql`SELECT count(*)::int AS n FROM outbox_events
    WHERE event_type = 'call.changed' AND payload->>'callId' = ${id}`);
const list = async (key: PortalActor) => staffCallListSchema.parse(await service.list(actor(key)));
const ids = (calls: readonly { id: string }[]) => calls.map(({ id }) => id);

describe('duty', () => {
  it('lasts 12 hours from the last time it was switched on, and ends when switched off', async () => {
    const hoursLeft = (until: string | null) => (Date.parse(until ?? '') - Date.now()) / 3_600_000;
    const first = await service.setDuty(actor('mgrA'), ON);
    expect(hoursLeft(first.onDutyUntil)).toBeCloseTo(CALL_DUTY_HOURS, 1);
    await onDuty(w, ['mgrA'], 1); // almost over
    const again = await service.setDuty(actor('mgrA'), ON);
    expect(hoursLeft(again.onDutyUntil)).toBeCloseTo(CALL_DUTY_HOURS, 1);
    expect((await list('mgrA')).onDutyUntil).toBe(again.onDutyUntil);
    expect((await list('owner')).onDutyUntil).toBeNull();
    expect(await dutyRows('mgrA')).toBe(1);

    expect(await service.setDuty(actor('mgrA'), OFF)).toEqual({ onDutyUntil: null });
    expect(await service.setDuty(actor('mgrA'), OFF)).toEqual({ onDutyUntil: null });
    expect((await list('mgrA')).onDutyUntil).toBeNull();
    expect(await dutyRows('mgrA')).toBe(1);
  });

  it('switching on rings a waiting customer at once', async () => {
    const { id } = await start();
    expect((await stored(id)).status).toBe('waiting');
    await service.setDuty(actor('mgrB'), ON); // the other branch
    expect((await stored(id)).status).toBe('waiting');
    await service.setDuty(actor('mgrA'), ON);
    expect((await stored(id)).status).toBe('ringing');
  });

  it('switching off while the only free person is rung puts the customer back in place', async () => {
    await service.setDuty(actor('mgrA'), ON);
    const { id } = await start();
    const { status, createdAt } = await stored(id);
    expect(status).toBe('ringing');
    await service.setDuty(actor('mgrA'), OFF);
    expect(await stored(id)).toMatchObject({ status: 'waiting', createdAt, ended: false });
  });

  it('without call configuration only switching off works', async () => {
    expect(await refusal(unconfigured.setDuty(actor('mgrA'), ON))).toEqual([
      503,
      'CALL_UNAVAILABLE',
    ]);
    expect(await dutyRows('mgrA')).toBe(0);
    await onDuty(w, ['mgrA']);
    expect(await unconfigured.setDuty(actor('mgrA'), OFF)).toEqual({ onDutyUntil: null });
    expect(await unconfigured.list(actor('mgrA'))).toMatchObject({ enabled: false, calls: [] });
    expect((await list('mgrA')).enabled).toBe(true);
  });

  it('refuses a malformed body, also one that names somebody else', async () => {
    for (const body of [{}, { onDuty: 'x' }, { onDuty: true, userId: f.actors.mgrB.userId }]) {
      expect(await refusal(service.setDuty(actor('mgrA'), body)), JSON.stringify(body)).toEqual([
        400,
        'BAD_REQUEST',
      ]);
    }
    expect((await dutyRows('mgrA')) + (await dutyRows('mgrB'))).toBe(0);
  });
});

it('staff without call.answer are refused every action', async () => {
  const { id } = await callback();
  const sale = actor('sale');
  for (const run of [
    () => service.list(sale),
    () => service.setDuty(sale, ON),
    () => service.setDuty(sale, OFF),
    () => service.callBack(sale, id),
    () => service.settle(sale, id),
  ]) {
    expect(await refusal(run())).toEqual(DENIED);
  }
  expect(await dutyRows('sale')).toBe(0);
  expect(await stored(id)).toMatchObject({ status: 'callback', ended: false });
});

describe('the list', () => {
  it('shows a ringing call only to who is on duty, free and covers the branch', async () => {
    const other = await callback();
    await onDuty(w, ['mgrA', 'mgrB', 'owner']);
    const { id } = await start();
    expect((await stored(id)).status).toBe('ringing');
    expect(ids((await list('mgrA')).calls)).toEqual([id]);
    expect(ids((await list('mgrB')).calls)).toEqual([]);

    await service.setDuty(actor('mgrA'), OFF);
    expect((await stored(id)).status).toBe('ringing'); // still rings for the owner
    expect(ids((await list('mgrA')).calls)).toEqual([]);

    await service.setDuty(actor('mgrA'), ON);
    const own = (await service.callBack(actor('mgrA'), other.id)).call.id;
    expect(ids((await list('mgrA')).calls)).toEqual([own]);
    expect(ids((await list('owner')).calls)).toEqual([id]);
  });

  it('counts the waiting customers and lists the callbacks of the covered branches', async () => {
    const owedA = await callback(f.branchA);
    const owedB = await callback(f.branchB);
    await start(f.branchA);
    await start(f.branchA);
    const late = await start(f.branchB);
    const seen = async (key: PortalActor) => {
      const { calls, waiting, callbacks } = await list(key);
      expect(calls, key).toEqual([]);
      return [waiting, ids(callbacks)];
    };
    expect(await seen('mgrA')).toEqual([2, [owedA.id]]);
    expect(await seen('mgrB')).toEqual([1, [owedB.id]]);
    const [waiting, callbacks] = await seen('owner');
    expect(waiting).toBe(3);
    expect([...(callbacks as string[])].sort()).toEqual([owedA.id, owedB.id].sort());
    expect(await seen('ownerB')).toEqual([0, []]);

    // Past its wait it no longer counts; reading the list changes nothing.
    await ageCall(f.ta, late.id, 301);
    expect(await seen('mgrB')).toEqual([0, [owedB.id]]);
    expect((await stored(late.id)).status).toBe('waiting');
  });

  it('masks a phone number in the name of a callback', async () => {
    const { customer, id } = await callback();
    await asOwnerTenant(f.ta, (client) =>
      client.query('UPDATE customers SET nickname = NULL, full_name = $2 WHERE id = $1', [
        customer.customerId,
        'Lan 0912345678',
      ]),
    );
    const { callbacks } = await list('mgrA');
    expect(callbacks).toHaveLength(1);
    expect(callbacks[0]).toMatchObject({ id, customerName: maskPhonesInText('Lan 0912345678') });
    expect(JSON.stringify(callbacks)).not.toContain('0912345678');
  });
});

describe('calling back', () => {
  it('rings the customer at the branch of the callback, for who covers it', async () => {
    const { customer, id } = await callback();
    const settled = await callback();
    await service.settle(actor('mgrA'), settled.id);
    for (const [key, target] of [
      ['mgrB', id],
      ['ownerB', id],
      ['mgrA', uuidv7()],
      ['mgrA', 'not-a-uuid'],
      ['mgrA', settled.id],
    ] as const) {
      expect(await refusal(service.callBack(actor(key), target)), `${key} ${target}`).toEqual(
        NOT_FOUND,
      );
    }
    expect(await refusal(unconfigured.callBack(actor('mgrA'), id))).toEqual([
      503,
      'CALL_UNAVAILABLE',
    ]);
    expect((await service.current(customer)).call).toBeNull();

    const session = await service.callBack(actor('mgrA'), id);
    expect(staffCallSessionSchema.safeParse(session).success).toBe(true);
    expect(session.call).toMatchObject({
      branchId: f.branchA,
      direction: 'outbound',
      status: 'ringing',
      staffUserId: f.actors.mgrA.userId,
    });
    expect((await service.current(customer)).call?.id).toBe(session.call.id);
    expect(await stored(id)).toMatchObject({ status: 'callback', ended: false });
  });

  it('is settled by the caller once the customer answers', async () => {
    const { customer, id } = await callback();
    const { call } = await service.callBack(actor('mgrA'), id);
    await service.customerAccept(customer, call.id);
    expect(await stored(id)).toMatchObject({
      status: 'callback',
      ended: true,
      staff: f.actors.mgrA.userId,
    });
    expect((await list('mgrA')).callbacks).toEqual([]);
  });

  it('stays pending when the customer declines or misses it', async () => {
    const { customer, id } = await callback();
    const declined = (await service.callBack(actor('mgrA'), id)).call.id;
    await service.customerEnd(customer, declined);
    expect((await stored(declined)).status).toBe('rejected');
    expect(await stored(id)).toMatchObject({ ended: false, staff: null });

    const missed = (await service.callBack(actor('mgrA'), id)).call.id;
    await ageCall(f.ta, missed, 31);
    expect((await service.get(customer, missed)).status).toBe('missed');
    expect(await stored(id)).toMatchObject({ ended: false, staff: null });
    expect(ids((await list('mgrA')).callbacks)).toEqual([id]);
  });

  it('is refused while the caller, or the customer, is on a call', async () => {
    const owed = await callback();
    await onDuty(w, ['mgrA']);
    const other = await start();
    await service.accept(actor('mgrA'), other.id);
    expect(await refusal(service.callBack(actor('mgrA'), owed.id))).toEqual([
      409,
      'CALL_STAFF_BUSY',
    ]);
    await start(f.branchA, owed.customer); // the customer tries again meanwhile
    expect(await refusal(service.callBack(actor('owner'), owed.id))).toEqual([409, 'CALL_BUSY']);
    expect(await stored(owed.id)).toMatchObject({ status: 'callback', ended: false });
  });

  it('lets exactly one of two staff ring the customer', async () => {
    const { id } = await callback();
    const runs = (['mgrA', 'owner'] as const).map((key) => service.callBack(actor(key), id));
    const results = await Promise.allSettled(runs);
    const lost = results.filter((result) => result.status === 'rejected');
    expect(lost).toHaveLength(1);
    expect(await refusal(Promise.reject(lost[0]!.reason as Error))).toEqual([409, 'CALL_BUSY']);
  });

  it('rings the kept profile of a customer merged meanwhile', async () => {
    const { customer, id } = await callback();
    const kept = await w.newUser();
    await asOwnerTenant(f.ta, (client) =>
      client.query('UPDATE customers SET merged_into_id = $1, merged_at = now() WHERE id = $2', [
        kept.customerId,
        customer.customerId,
      ]),
    );
    const { call } = await service.callBack(actor('mgrA'), id);
    await service.customerAccept(kept, call.id);
    expect(await stored(id)).toMatchObject({ ended: true, staff: f.actors.mgrA.userId });
  });
});

describe('settling by hand', () => {
  it('closes the callback once, however often it is asked', async () => {
    const { id } = await callback();
    const before = await events(id);
    await service.settle(actor('mgrA'), id);
    await service.settle(actor('mgrA'), id);
    await service.settle(actor('owner'), id);
    expect(await stored(id)).toMatchObject({
      status: 'callback',
      ended: true,
      staff: f.actors.mgrA.userId,
    });
    expect(await events(id)).toBe(before + 1);
    expect((await list('mgrA')).callbacks).toEqual([]);
  });

  it('answers 404 for another branch or tenant and for a call that is no callback', async () => {
    const { id } = await callback();
    for (const key of ['mgrB', 'ownerB'] as const) {
      expect(await refusal(service.settle(actor(key), id)), key).toEqual(NOT_FOUND);
    }
    expect(await stored(id)).toMatchObject({ ended: false, staff: null });
    expect(await refusal(service.settle(actor('mgrA'), uuidv7()))).toEqual(NOT_FOUND);

    const waiting = await start();
    expect(await refusal(service.settle(actor('mgrA'), waiting.id))).toEqual(NOT_FOUND);
    await service.setDuty(actor('mgrA'), ON);
    await ageCall(f.ta, waiting.id, 31);
    expect((await service.get(waiting.customer, waiting.id)).status).toBe('missed');
    expect(await refusal(service.settle(actor('mgrA'), waiting.id))).toEqual(NOT_FOUND);
  });
});

// Replaces the role of `mgrB`: keep it last.
it('a grant revoked between two requests applies to the next one', async () => {
  const { id } = await callback();
  const role = await f.setPermissions('mgrB', [{ permission: 'call.answer', scope: 'all' }]);
  const mgrB = actor('mgrB');
  expect((await service.setDuty(mgrB, ON)).onDutyUntil).not.toBeNull();
  expect(ids((await list('mgrB')).callbacks)).toEqual([id]);
  await role.revoke();
  for (const run of [
    () => service.list(mgrB),
    () => service.setDuty(mgrB, OFF),
    () => service.callBack(mgrB, id),
    () => service.settle(mgrB, id),
  ]) {
    expect(await refusal(run())).toEqual(DENIED);
  }
  expect(await stored(id)).toMatchObject({ status: 'callback', ended: false });
});
