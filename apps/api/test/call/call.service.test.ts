// S36-02b: who may place, see, answer and end a call (permissions.md §2; CLAUDE.md invariants 1, 2, 7),
// on real tenants and the database; LiveKit tokens are signed locally and Cloudflare is a stubbed fetch.
import { maskPhonesInText, staffCallSessionSchema, startedCallSchema } from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { CallMedia } from '../../src/modules/call/call-media.js';
import { CallService, type StaffActor } from '../../src/modules/call/call.service.js';
import type { ApiConfig } from '../../src/platform/config/config.module.js';
import { withTenant } from '../../src/platform/db/index.js';
import { AppException } from '../../src/platform/errors/problem.filter.js';
import { bookingWorld, type BookingWorld } from '../portal/portal-booking.fixture.js';
import type { PortalActor } from '../portal/portal.fixture.js';
import { asOwnerTenant } from '../support/bare-tenant-fixture.js';
import { ageCall, clearCalls, onDuty } from './call.fixture.js';

const livekit = { apiKey: 'key1', apiSecret: () => 'livekit-test-secret-0123456789ab' };
const serviceWith = (calls?: object) =>
  new CallService(new CallMedia({ calls } as unknown as ApiConfig));
const service = serviceWith(livekit);
const unconfigured = serviceWith();
const withTurn = serviceWith({ ...livekit, turn: { keyId: 'k', apiToken: () => 'turn-token' } });

let w: BookingWorld;
let f: BookingWorld['f'];
beforeAll(async () => {
  w = await bookingWorld();
  f = w.f;
}, 120_000);
afterAll(async () => {
  await w?.close();
});
// A call only rings while someone at its branch is free: every test starts with an empty queue.
beforeEach(async () => {
  await clearCalls(w);
  await onDuty(w, ['owner', 'mgrA']);
});
afterEach(() => {
  vi.unstubAllGlobals();
});

const actor = (key: PortalActor): StaffActor => ({
  tenantId: key === 'ownerB' ? f.tb : f.ta,
  userId: f.actors[key].userId,
});
/** An inbound call of a fresh customer at `branchId` (branch A unless given). */
async function inbound(branchId = f.branchA) {
  const customer = await w.newUser();
  const { call } = await service.start(customer, { branchId });
  return { customer, id: call.id };
}

/** Status and code of the refusal; anything but an AppException fails the test. */
async function refusal(run: Promise<unknown>): Promise<[number, string]> {
  const error = await run.then(
    () => new Error('expected a refusal'),
    (caught: unknown) => caught,
  );
  if (!(error instanceof AppException)) throw error;
  return [error.getStatus(), error.code];
}
const NOT_FOUND = [404, 'NOT_FOUND'];
const NOT_RINGING = [409, 'CALL_NOT_RINGING'];
const UNAVAILABLE = [503, 'CALL_UNAVAILABLE'];

/** Cloudflare answers only after `release`; `waiting` settles once `requests` of them have asked. */
function heldTurn(requests = 1) {
  const asked = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  let count = 0;
  vi.stubGlobal(
    'fetch',
    vi.fn<typeof fetch>(async () => {
      count += 1;
      if (count === requests) asked.resolve();
      await gate.promise;
      return Response.json({
        iceServers: [{ urls: ['turn:turn.test:3478'], username: 'u', credential: 'c' }],
      });
    }),
  );
  return { waiting: asked.promise, release: () => gate.resolve() };
}

type StoredCall = {
  id: string;
  branchId: string;
  direction: string;
  status: string;
  staff: string | null;
};
const callsOf = (customerId: string, tenantId = f.ta) =>
  w.rows<StoredCall>(
    sql`SELECT id::text, branch_id::text AS "branchId", direction, status,
      staff_user_id::text AS staff FROM calls WHERE customer_id = ${customerId}::uuid
      ORDER BY created_at, id`,
    tenantId,
  );
const stored = async (id: string) =>
  (
    await w.rows<{ status: string; staff: string | null }>(
      sql`SELECT status, staff_user_id::text AS staff FROM calls WHERE id = ${id}::uuid`,
    )
  )[0];
const age = (id: string, seconds: number) => ageCall(f.ta, id, seconds);
const listed = async (key: PortalActor, id: string) =>
  (await service.list(actor(key))).calls.filter((call) => call.id === id);

/** A thread; a `user` thread carries its customer, a group has none (conversations CHECK). */
async function thread(
  customerId: string | null,
  o: { tenantId?: string; account?: string; branchId?: string } = {},
): Promise<string> {
  const id = uuidv7();
  const tenantId = o.tenantId ?? f.ta;
  await withTenant(tenantId, (tx) =>
    tx.execute(sql`INSERT INTO conversations (id, tenant_id, channel_account_id, branch_id,
      thread_type, thread_id, customer_id, status, status_at, last_message_at)
      VALUES (${id}, ${tenantId}, ${o.account ?? f.acctOk}, ${o.branchId ?? f.branchA},
        ${customerId === null ? 'group' : 'user'}, ${uuidv7()}, ${customerId}, 'new', now(), now())`),
  );
  return id;
}

describe('the customer calls a branch', () => {
  it('creates one call that waits, then rings at that branch, and one timeout job', async () => {
    const customer = await w.newUser();
    const session = await service.start(customer, { branchId: f.branchA.toUpperCase() });
    expect(startedCallSchema.safeParse(session).success).toBe(true);
    expect(Object.keys(session.call)).not.toContain('staffUserId');
    const { id } = session.call;
    expect(await callsOf(customer.customerId)).toEqual([
      { id, branchId: f.branchA, direction: 'inbound', status: 'ringing', staff: null },
    ]);
    expect(
      await w.rows(sql`SELECT payload FROM outbox_events
        WHERE event_type = 'call.changed' AND payload->>'callId' = ${id} ORDER BY id`),
    ).toEqual([
      { payload: { callId: id, status: 'waiting' } },
      { payload: { callId: id, status: 'ringing' } },
    ]);
    const jobs = await w.rows<{ payload: unknown }>(sql`SELECT payload FROM outbox_events
      WHERE event_type = 'queue.job' AND payload->'data'->>'callId' = ${id}`);
    expect(jobs).toHaveLength(1);
    expect(jobs[0]!.payload).toMatchObject({
      tenantId: f.ta,
      type: 'call.ring_timeout',
      version: 1,
      data: { callId: id },
    });
    expect((await service.current(customer)).call).toEqual(session.call);
  });

  it('refuses a missing, archived, foreign or unknown branch without a row', async () => {
    const customer = await w.newUser();
    expect(await refusal(service.start(customer, {}))).toEqual([400, 'BAD_REQUEST']);
    for (const branchId of [f.archivedBranch, f.foreignBranch, uuidv7()]) {
      expect(await refusal(service.start(customer, { branchId }))).toEqual(NOT_FOUND);
    }
    expect(await callsOf(customer.customerId)).toEqual([]);
  });

  it('closes the call left open, and refuses the sixth call in five minutes', async () => {
    const customer = await w.newUser();
    for (let i = 0; i < 5; i++) await service.start(customer, { branchId: f.branchA });
    const five = await callsOf(customer.customerId);
    expect(five.map((call) => call.status).sort()).toEqual([
      ...Array<string>(4).fill('cancelled'),
      'ringing',
    ]);
    expect(await refusal(service.start(customer, { branchId: f.branchA }))).toEqual([
      429,
      'CALL_RATE_LIMITED',
    ]);
    expect(await callsOf(customer.customerId)).toEqual(five);
  });
});

describe('a customer with a merged profile', () => {
  it('closes the open calls of both profiles before the new one', async () => {
    const kept = await w.newUser();
    const merged = await w.newUser();
    const older = (await service.start(kept, { branchId: f.branchA })).call.id;
    await service.accept(actor('mgrA'), older);
    const newer = (await service.start(merged, { branchId: f.branchA })).call.id;
    await asOwnerTenant(f.ta, (client) =>
      client.query('UPDATE customers SET merged_into_id = $1, merged_at = now() WHERE id = $2', [
        kept.customerId,
        merged.customerId,
      ]),
    );
    const { call } = await service.start(kept, { branchId: f.branchA });
    expect((await stored(older))?.status).toBe('ended');
    expect((await stored(newer))?.status).toBe('cancelled');
    expect((await stored(call.id))?.status).toBe('ringing');
    for (const [id, status] of [
      [older, 'ended'],
      [newer, 'cancelled'],
    ] as const) {
      expect(
        await w.rows(sql`SELECT payload FROM outbox_events WHERE event_type = 'call.changed'
          AND payload->>'callId' = ${id} AND payload->>'status' = ${status}`),
      ).toHaveLength(1);
    }
  });
});

describe('staff answer', () => {
  it('lists a call to the staff of its branch only', async () => {
    await onDuty(w, ['mgrB']);
    const { id } = await inbound();
    expect(await listed('owner', id)).toHaveLength(1);
    expect(await listed('mgrA', id)).toHaveLength(1);
    expect(await listed('mgrB', id)).toEqual([]);
  });

  it('answers 404 outside the branch or tenant and 403 without call.answer', async () => {
    const { id } = await inbound();
    expect(await refusal(service.accept(actor('mgrB'), id))).toEqual(NOT_FOUND);
    expect(await refusal(service.accept(actor('ownerB'), id))).toEqual(NOT_FOUND);
    expect(await refusal(service.accept(actor('mgrA'), 'not-a-uuid'))).toEqual(NOT_FOUND);
    expect(await refusal(service.accept(actor('sale'), id))).toEqual([403, 'PERMISSION_DENIED']);
    expect(await stored(id)).toEqual({ status: 'ringing', staff: null });
  });

  it('lets exactly one of two staff win', async () => {
    const { id } = await inbound();
    const keys = ['mgrA', 'owner'] as const;
    const results = await Promise.allSettled(keys.map((key) => service.accept(actor(key), id)));
    const winner = results.findIndex((result) => result.status === 'fulfilled');
    const won = results[winner];
    const lost = results[1 - winner];
    if (won?.status !== 'fulfilled' || lost?.status !== 'rejected') {
      throw new Error('expected one winner and one loser');
    }
    expect(staffCallSessionSchema.safeParse(won.value).success).toBe(true);
    expect(await refusal(Promise.reject(lost.reason as Error))).toEqual(NOT_RINGING);
    expect(await stored(id)).toEqual({
      status: 'active',
      staff: f.actors[keys[winner]!].userId,
    });
  });

  it('lets the winner rejoin until the call ends', async () => {
    const { customer, id } = await inbound();
    await service.accept(actor('mgrA'), id);
    const again = await service.accept(actor('mgrA'), id.toUpperCase());
    expect(again.call).toMatchObject({ id, status: 'active' });
    expect(again.join.token).not.toBe('');
    expect((await service.customerAccept(customer, id)).call.status).toBe('active');
    expect(await refusal(service.accept(actor('owner'), id))).toEqual(NOT_RINGING);
    expect(await refusal(service.end(actor('owner'), id))).toEqual(NOT_FOUND);
    await service.end(actor('mgrA'), id);
    await service.end(actor('mgrA'), id);
    expect((await stored(id))?.status).toBe('ended');
    expect(await refusal(service.accept(actor('mgrA'), id))).toEqual(NOT_RINGING);
    expect(await refusal(service.customerAccept(customer, id))).toEqual(NOT_RINGING);
  });

  it('refuses a call that rang out, and the customer then reads missed', async () => {
    const { customer, id } = await inbound();
    await age(id, 31);
    expect(await listed('mgrA', id)).toEqual([]);
    expect(await refusal(service.accept(actor('mgrA'), id))).toEqual(NOT_RINGING);
    expect((await service.current(customer)).call).toBeNull();
    expect((await service.get(customer, id)).status).toBe('missed');
    expect((await stored(id))?.status).toBe('missed');
  });
});

describe('a customer reaches only their own calls', () => {
  it('answers 404 to another customer', async () => {
    const { id } = await inbound();
    const other = await w.newUser();
    const foreign = await w.newUser('b');
    for (const principal of [other, foreign]) {
      expect(await refusal(service.get(principal, id))).toEqual(NOT_FOUND);
      expect(await refusal(service.customerAccept(principal, id))).toEqual(NOT_FOUND);
      expect(await refusal(service.customerEnd(principal, id))).toEqual(NOT_FOUND);
    }
    expect((await stored(id))?.status).toBe('ringing');
  });

  it('cannot answer their own inbound call, and hanging up cancels it', async () => {
    const { customer, id } = await inbound();
    expect(await refusal(service.customerAccept(customer, id))).toEqual(NOT_RINGING);
    await service.customerEnd(customer, id);
    await service.customerEnd(customer, id);
    expect((await stored(id))?.status).toBe('cancelled');
  });
});

describe('staff call a customer', () => {
  it('places an outbound call at the branch of the thread; the customer answers it', async () => {
    const customer = await w.newUser();
    const session = await service.place(actor('mgrA'), {
      conversationId: await thread(customer.customerId),
    });
    expect(staffCallSessionSchema.safeParse(session).success).toBe(true);
    const { id } = session.call;
    const staff = f.actors.mgrA.userId;
    const row = { id, branchId: f.branchA, direction: 'outbound', staff };
    expect(await callsOf(customer.customerId)).toEqual([{ ...row, status: 'ringing' }]);
    expect(await listed('mgrA', id)).toHaveLength(1);
    expect(await listed('owner', id)).toEqual([]);
    expect(await refusal(service.accept(actor('owner'), id))).toEqual(NOT_RINGING);
    expect((await service.customerAccept(customer, id)).call.status).toBe('active');
    expect(await callsOf(customer.customerId)).toEqual([{ ...row, status: 'active' }]);
  });

  it.each([
    ['the customer declines', 'rejected'],
    ['the caller hangs up', 'cancelled'],
  ])('closes a ringing outbound call when %s as %s', async (_name, status) => {
    const customer = await w.newUser();
    const conversationId = await thread(customer.customerId);
    const { call } = await service.place(actor('mgrA'), { conversationId });
    if (status === 'rejected') await service.customerEnd(customer, call.id);
    else await service.end(actor('mgrA'), call.id);
    expect((await stored(call.id))?.status).toBe(status);
  });

  it("uses the caller's own branch when the Zalo account serves two", async () => {
    await withTenant(f.ta, (tx) =>
      tx.execute(sql`INSERT INTO channel_account_branches (tenant_id, channel_account_id, branch_id)
        VALUES (${f.ta}, ${f.acctDown}, ${f.branchB})`),
    );
    for (const [key, branchId] of [
      ['mgrB', f.branchB],
      ['mgrA', f.branchA],
      ['owner', f.branchA],
    ] as const) {
      const customer = await w.newUser();
      const conversationId = await thread(customer.customerId, { account: f.acctDown });
      const { call } = await service.place(actor(key), { conversationId });
      expect(call.branchId).toBe(branchId);
    }
  });

  it('answers 404 outside the scope, for a group and for another tenant', async () => {
    const customer = await w.newUser();
    const foreign = await w.newUser('b');
    const conversationId = await thread(customer.customerId);
    const group = await thread(null);
    const foreignThread = await thread(foreign.customerId, {
      tenantId: f.tb,
      account: f.acctB,
      branchId: f.foreignBranch,
    });
    expect(await refusal(service.place(actor('mgrB'), { conversationId }))).toEqual(NOT_FOUND);
    for (const id of [group, foreignThread, uuidv7()]) {
      const placed = service.place(actor('owner'), { conversationId: id });
      expect(await refusal(placed)).toEqual(NOT_FOUND);
    }
    expect(await refusal(service.place(actor('owner'), {}))).toEqual([400, 'BAD_REQUEST']);
    expect(await callsOf(customer.customerId)).toEqual([]);
    expect(await callsOf(foreign.customerId, f.tb)).toEqual([]);
  });

  it('answers 409 for a customer without an account or already on a call', async () => {
    const withoutAccount = uuidv7();
    await withTenant(f.ta, (tx) =>
      tx.execute(sql`INSERT INTO customers (id, tenant_id, source, full_name)
        VALUES (${withoutAccount}, ${f.ta}, 'manual', 'No Account')`),
    );
    const unreachable = await thread(withoutAccount);
    expect(await refusal(service.place(actor('mgrA'), { conversationId: unreachable }))).toEqual([
      409,
      'CALL_CUSTOMER_UNREACHABLE',
    ]);
    expect(await callsOf(withoutAccount)).toEqual([]);

    const { customer, id } = await inbound();
    const conversationId = await thread(customer.customerId);
    expect(await refusal(service.place(actor('mgrA'), { conversationId }))).toEqual([
      409,
      'CALL_BUSY',
    ]);
    expect(await callsOf(customer.customerId)).toHaveLength(1);
    // A call that rang out no longer blocks the customer.
    await age(id, 31);
    await service.place(actor('mgrA'), { conversationId });
    expect((await callsOf(customer.customerId)).map((call) => call.status)).toEqual([
      'missed',
      'ringing',
    ]);
  });
});

describe('a staff member who is already on a call', () => {
  it('cannot place another one, while it rings and once it is answered', async () => {
    const customer = await w.newUser();
    const other = await w.newUser();
    const conversationId = await thread(other.customerId);
    const { call } = await service.place(actor('mgrA'), {
      conversationId: await thread(customer.customerId),
    });
    const busy = [409, 'CALL_STAFF_BUSY'];
    expect(await refusal(service.place(actor('mgrA'), { conversationId }))).toEqual(busy);
    await service.customerAccept(customer, call.id);
    expect(await refusal(service.place(actor('mgrA'), { conversationId }))).toEqual(busy);
    expect(await callsOf(other.customerId)).toEqual([]);
    await service.end(actor('mgrA'), call.id);
    expect((await service.place(actor('mgrA'), { conversationId })).call.status).toBe('ringing');
  });
});

describe('media credentials', () => {
  it('answers 503 and writes nothing when calls are not configured, after the 404', async () => {
    const customer = await w.newUser();
    const conversationId = await thread(customer.customerId);
    expect(await refusal(unconfigured.start(customer, { branchId: f.branchA }))).toEqual(
      UNAVAILABLE,
    );
    expect(await refusal(unconfigured.start(customer, { branchId: f.foreignBranch }))).toEqual(
      NOT_FOUND,
    );
    expect(await refusal(unconfigured.place(actor('mgrA'), { conversationId }))).toEqual(
      UNAVAILABLE,
    );
    expect(await refusal(unconfigured.place(actor('mgrB'), { conversationId }))).toEqual(NOT_FOUND);
    expect(await callsOf(customer.customerId)).toEqual([]);
    const { id } = await inbound();
    expect(await refusal(unconfigured.accept(actor('mgrA'), id))).toEqual(UNAVAILABLE);
    expect(await refusal(unconfigured.accept(actor('mgrB'), id))).toEqual(NOT_FOUND);
    expect(await stored(id)).toEqual({ status: 'ringing', staff: null });
  });

  it('a TURN failure cancels a new call and leaves an unanswered one ringing', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>(async () => Response.json({}, { status: 500 })),
    );
    const customer = await w.newUser();
    expect(await refusal(withTurn.start(customer, { branchId: f.branchA }))).toEqual(UNAVAILABLE);
    expect((await callsOf(customer.customerId)).map((call) => call.status)).toEqual(['cancelled']);
    const { id } = await inbound();
    expect(await refusal(withTurn.accept(actor('mgrA'), id))).toEqual(UNAVAILABLE);
    expect(await stored(id)).toEqual({ status: 'ringing', staff: null });
  });
});

describe('a call that changes while the TURN credentials are on their way', () => {
  it('gives the customer no token for a call they cancelled meanwhile', async () => {
    const turn = heldTurn();
    const customer = await w.newUser();
    const outcome = refusal(withTurn.start(customer, { branchId: f.branchA }));
    await turn.waiting;
    const [call] = await callsOf(customer.customerId);
    await service.customerEnd(customer, call!.id);
    turn.release();
    expect(await outcome).toEqual(NOT_RINGING);
    expect((await stored(call!.id))?.status).toBe('cancelled');
  });

  it('gives staff no token for a call the customer declined meanwhile', async () => {
    const turn = heldTurn();
    const customer = await w.newUser();
    const conversationId = await thread(customer.customerId);
    const outcome = refusal(withTurn.place(actor('mgrA'), { conversationId }));
    await turn.waiting;
    const [call] = await callsOf(customer.customerId);
    await service.customerEnd(customer, call!.id);
    turn.release();
    expect(await outcome).toEqual(NOT_RINGING);
    expect((await stored(call!.id))?.status).toBe('rejected');
  });

  it('returns the call as active when staff answered it meanwhile', async () => {
    const turn = heldTurn();
    const customer = await w.newUser();
    const started = withTurn.start(customer, { branchId: f.branchA });
    await turn.waiting;
    const [row] = await callsOf(customer.customerId);
    await service.accept(actor('mgrA'), row!.id);
    turn.release();
    const { call, join } = await started;
    expect(call).toMatchObject({ id: row!.id, status: 'active' });
    expect(call.answeredAt).not.toBeNull();
    expect(join!.token).not.toBe('');
  });

  it('lets both requests of a double click by the same staff member join', async () => {
    const { id } = await inbound();
    const turn = heldTurn(2);
    const clicks = Promise.all([1, 2].map(() => withTurn.accept(actor('mgrA'), id)));
    await turn.waiting;
    turn.release();
    for (const { call, join } of await clicks) {
      expect(call).toMatchObject({ id, status: 'active', staffUserId: f.actors.mgrA.userId });
      expect(join.token).not.toBe('');
    }
  });

  it('still refuses another staff member who was waiting too', async () => {
    const { id } = await inbound();
    const turn = heldTurn();
    const outcome = refusal(withTurn.accept(actor('owner'), id));
    await turn.waiting;
    await service.accept(actor('mgrA'), id);
    turn.release();
    expect(await outcome).toEqual(NOT_RINGING);
    expect(await stored(id)).toEqual({ status: 'active', staff: f.actors.mgrA.userId });
  });

  it('lets both requests of a double click by the customer join', async () => {
    const customer = await w.newUser();
    const conversationId = await thread(customer.customerId);
    const { id } = (await service.place(actor('mgrA'), { conversationId })).call;
    const turn = heldTurn(2);
    const clicks = Promise.all([1, 2].map(() => withTurn.customerAccept(customer, id)));
    await turn.waiting;
    turn.release();
    for (const { call, join } of await clicks) {
      expect(call).toMatchObject({ id, status: 'active' });
      expect(join.token).not.toBe('');
    }
  });
});

describe('what staff see of the customer', () => {
  const rename = (id: string, nickname: string | null, fullName: string, code: string) =>
    asOwnerTenant(f.ta, (client) =>
      client.query(
        'UPDATE customers SET nickname = $2, full_name = $3, customer_code = $4 WHERE id = $1',
        [id, nickname, fullName, code],
      ),
    );

  it('shows the nickname without the code, else the masked name with it', async () => {
    const { customer, id } = await inbound();
    const { customerId } = customer;
    await rename(customerId, 'Chị Lan VIP', 'Lan', 'KH-CALL-1');
    expect((await listed('owner', id))[0]).toMatchObject({
      customerId,
      customerName: 'Chị Lan VIP',
      customerCode: null,
    });
    await rename(customerId, null, 'Lan 0912345678', 'KH-CALL-1');
    const [call] = await listed('owner', id);
    expect(call).toMatchObject({
      customerId,
      customerName: maskPhonesInText('Lan 0912345678'),
      customerCode: 'KH-CALL-1',
    });
    expect(JSON.stringify(call)).not.toContain('0912345678');
  });

  // From here on the tests replace roles: keep them last.
  it('gives the name only to staff without customer.view', async () => {
    const { customer, id } = await inbound();
    await rename(customer.customerId, null, 'Lan', 'KH-CALL-2');
    await f.setPermissions('sale', [{ permission: 'call.answer', scope: 'all' }]);
    await onDuty(w, ['sale']);
    expect((await listed('sale', id))[0]).toMatchObject({
      customerId: null,
      customerName: 'Lan',
      customerCode: null,
    });
  });

  it('needs chat.send to place a call, and reads the grant again on every request', async () => {
    const { customer, id } = await inbound();
    const conversationId = await thread(customer.customerId);
    const role = await f.setPermissions('mgrB', [{ permission: 'call.answer', scope: 'all' }]);
    await onDuty(w, ['mgrB']);
    expect(await refusal(service.place(actor('mgrB'), { conversationId }))).toEqual([
      403,
      'PERMISSION_DENIED',
    ]);
    expect(await listed('mgrB', id)).toHaveLength(1);
    await role.revoke();
    expect(await refusal(service.accept(actor('mgrB'), id))).toEqual([403, 'PERMISSION_DENIED']);
    expect(await stored(id)).toEqual({ status: 'ringing', staff: null });
  });
});
