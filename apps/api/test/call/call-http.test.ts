// S36-02c, S36-05c: call routes over real HTTP + database (permissions.md §7.15; CLAUDE.md invariants 1, 2, 7):
// the session and permission gates, the branch scope, the two directions end to end and what the
// answers and tokens carry. Races, expiry and TURN are in call.service.test.ts. Nothing leaves the
// machine: no TURN pair is configured and fetch throws.
import {
  CALL_QUEUE_MAX,
  callDutySchema,
  customerCallSchema,
  customerCallSessionSchema,
  customerCurrentCallSchema,
  staffCallListSchema,
  staffCallSessionSchema,
  startedCallSchema,
} from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { decodeJwt } from 'jose';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { withTenant } from '../../src/platform/db/index.js';
import {
  type BookingWorld,
  bookingWorld,
  json,
  type PortalUser,
} from '../portal/portal-booking.fixture.js';
import type { PortalActor } from '../portal/portal.fixture.js';
import type { Reply } from '../support/http.js';
import { ageCall, clearCalls, onDuty } from './call.fixture.js';

let w: BookingWorld;
let unconfigured: BookingWorld | undefined;
const noFetch = vi.fn<typeof fetch>(async () => {
  throw new Error('no outgoing request in this suite');
});
beforeAll(async () => {
  w = await bookingWorld({ calls: { apiKey: 'test-key', apiSecret: () => 'x'.repeat(32) } });
}, 120_000);
beforeEach(async () => {
  vi.stubGlobal('fetch', noFetch);
  // A call only rings while someone at its branch is on duty and free.
  await clearCalls(w);
  await onDuty(w, ['owner', 'mgrA']);
});
afterEach(() => {
  vi.unstubAllGlobals();
  expect(noFetch).not.toHaveBeenCalled();
});
afterAll(async () => {
  await unconfigured?.close();
  await w?.close();
});

type Route = readonly [method: string, path: string, body?: unknown];
const ID = uuidv7();
const portalRoutes = (id = ID): Route[] => [
  ['GET', '/portal/me/calls/current'],
  ['GET', `/portal/me/calls/${id}`],
  ['POST', '/portal/me/calls', { branchId: w.f.branchA }],
  ['POST', `/portal/me/calls/${id}/accept`],
  ['POST', `/portal/me/calls/${id}/end`],
];
const staffRoutes = (id = ID): Route[] => [
  ['GET', '/calls'],
  ['POST', '/calls', { conversationId: ID }],
  ['PUT', '/calls/duty', { onDuty: true }],
  ['POST', `/calls/${id}/accept`],
  ['POST', `/calls/${id}/callback`],
  ['POST', `/calls/${id}/callback/done`],
  ['POST', `/calls/${id}/end`],
];

const bearer = (key: PortalActor) => ({ authorization: `Bearer ${w.f.actors[key].token}` });
const staff = (key: PortalActor, method: string, path: string, body?: unknown) =>
  w.call(key === 'ownerB' ? 'b' : 'a', method, path, { body, headers: bearer(key) });
const customer = (u: PortalUser, method: string, path: string, body?: unknown) =>
  w.call(u.host, method, `/portal/me/calls${path}`, { cookie: u.cookie, body });
const start = (u: PortalUser, branchId = w.f.branchA) => customer(u, 'POST', '', { branchId });

/** `401 CODE` of a refusal; the bare status of a success. */
const outcome = (reply: Reply) =>
  reply.status < 400
    ? String(reply.status)
    : `${reply.status} ${json<{ code: string }>(reply).code}`;
const countOf = (customerId: string) =>
  w.count(sql`SELECT count(*)::int AS n FROM calls WHERE customer_id = ${customerId}::uuid`);
const statusOf = async (id: string) =>
  (await w.rows<{ status: string }>(sql`SELECT status FROM calls WHERE id = ${id}::uuid`))[0]
    ?.status;
/** A fresh customer and the id of the call they just started at branch A. */
async function ringing() {
  const u = await w.newUser();
  const reply = await start(u);
  expect(reply.status, reply.text).toBe(201);
  return { u, id: startedCallSchema.parse(json(reply)).call.id };
}
/** A 1-1 thread of the customer on the Zalo account of branch A. */
async function thread(customerId: string): Promise<string> {
  const id = uuidv7();
  await withTenant(w.f.ta, (tx) =>
    tx.execute(sql`INSERT INTO conversations (id, tenant_id, channel_account_id, branch_id,
      thread_type, thread_id, customer_id, status, status_at, last_message_at)
      VALUES (${id}, ${w.f.ta}, ${w.f.acctOk}, ${w.f.branchA}, 'user', ${uuidv7()}, ${customerId},
        'new', now(), now())`),
  );
  return id;
}

describe('gates', () => {
  it('portal routes need a live customer session of this tenant', async () => {
    const live = await w.newUser();
    const scenarios = [
      ['no cookie', 'a', {}],
      ['staff bearer only', 'a', { headers: bearer('owner') }],
      ['cookie of tenant A on host B', 'b', { cookie: live.cookie }],
    ] as const;
    for (const [label, host, credentials] of scenarios) {
      for (const [method, path, body] of portalRoutes()) {
        const reply = await w.call(host, method, path, { ...credentials, body });
        expect(outcome(reply), `${label}: ${method} ${path}`).toBe('401 PORTAL_SESSION_INVALID');
      }
    }
  });

  it('portal routes answer 404 PORTAL_UNAVAILABLE while the portal is disabled', async () => {
    const u = await w.newUser();
    await w.setEnabled('owner', false);
    try {
      for (const [method, path, body] of portalRoutes()) {
        const reply = await w.call('a', method, path, { cookie: u.cookie, body });
        expect(outcome(reply), `${method} ${path}`).toBe('404 PORTAL_UNAVAILABLE');
      }
    } finally {
      await w.setEnabled('owner', true);
    }
    expect(await countOf(u.customerId)).toBe(0);
  });

  it('staff routes need a staff token: none or a customer cookie is 401', async () => {
    const { cookie } = await w.newUser();
    for (const [label, credentials] of [
      ['no token', {}],
      ['customer cookie only', { cookie }],
    ] as const) {
      for (const [method, path, body] of staffRoutes()) {
        const reply = await w.call('a', method, path, { ...credentials, body });
        expect(reply.status, `${label}: ${method} ${path}`).toBe(401);
      }
    }
  });

  it('staff without call.answer are refused on every route', async () => {
    const { id } = await ringing();
    for (const [method, path, body] of staffRoutes(id)) {
      const reply = await staff('sale', method, path, body);
      expect(outcome(reply), `${method} ${path}`).toBe('403 PERMISSION_DENIED');
    }
    expect(await statusOf(id)).toBe('ringing');
  });

  it('an id that is not a UUID is 400', async () => {
    const u = await w.newUser();
    for (const action of ['accept', 'end']) {
      expect(outcome(await staff('mgrA', 'POST', `/calls/nope/${action}`))).toBe('400 BAD_REQUEST');
      expect(outcome(await customer(u, 'POST', `/nope/${action}`))).toBe('400 BAD_REQUEST');
    }
    expect(outcome(await customer(u, 'GET', '/nope'))).toBe('400 BAD_REQUEST');
    for (const action of ['callback', 'callback/done']) {
      expect(outcome(await staff('mgrA', 'POST', `/calls/nope/${action}`))).toBe('400 BAD_REQUEST');
    }
  });

  it('a malformed duty body is 400', async () => {
    for (const body of [{}, { onDuty: 'x' }, { onDuty: true, userId: w.f.actors.mgrB.userId }]) {
      const reply = await staff('mgrA', 'PUT', '/calls/duty', body);
      expect(outcome(reply), JSON.stringify(body)).toBe('400 BAD_REQUEST');
    }
  });
});

describe('scope', () => {
  it('a call of branch A is 404 for the manager of branch B and for another tenant', async () => {
    await onDuty(w, ['mgrB']);
    const { id } = await ringing();
    for (const key of ['mgrB', 'ownerB'] as const) {
      const list = staffCallListSchema.parse(json(await staff(key, 'GET', '/calls')));
      expect(
        list.calls.map((call) => call.id),
        key,
      ).not.toContain(id);
      for (const action of ['accept', 'end']) {
        const reply = await staff(key, 'POST', `/calls/${id}/${action}`);
        expect(outcome(reply), `${key} ${action}`).toBe('404 NOT_FOUND');
      }
    }
    expect(await statusOf(id)).toBe('ringing');
  });

  it('a callback of branch A is 404 for them too', async () => {
    await clearCalls(w); // nobody is on duty: the customer waits
    const { u, id } = await ringing();
    await ageCall(w.f.ta, id, 301);
    expect(json(await customer(u, 'GET', `/${id}`))).toMatchObject({ status: 'callback' });
    for (const key of ['mgrB', 'ownerB'] as const) {
      const list = staffCallListSchema.parse(json(await staff(key, 'GET', '/calls')));
      expect(list.callbacks, key).toEqual([]);
      for (const action of ['callback', 'callback/done']) {
        const reply = await staff(key, 'POST', `/calls/${id}/${action}`);
        expect(outcome(reply), `${key} ${action}`).toBe('404 NOT_FOUND');
      }
    }
    const own = staffCallListSchema.parse(json(await staff('mgrA', 'GET', '/calls')));
    expect(own.callbacks.map((call) => call.id)).toEqual([id]);
  });

  it("another customer's call is 404", async () => {
    const { id } = await ringing();
    for (const other of [await w.newUser(), await w.newUser('b')]) {
      for (const [method, path] of [
        ['GET', `/${id}`],
        ['POST', `/${id}/accept`],
        ['POST', `/${id}/end`],
      ] as const) {
        const reply = await customer(other, method, path);
        expect(outcome(reply), `${other.host} ${method} ${path}`).toBe('404 NOT_FOUND');
      }
    }
    expect(await statusOf(id)).toBe('ringing');
  });
});

describe('the customer calls a branch', () => {
  it('rings, is listed and answered by its manager, and both may hang up', async () => {
    const u = await w.newUser();
    const started = await start(u);
    expect(started.status, started.text).toBe(201);
    expect(started.headers['cache-control']).toBe('no-store');
    expect(started.headers['referrer-policy']).toBe('no-referrer');
    const { call } = startedCallSchema.parse(json(started));
    expect(call).toMatchObject({
      branchId: w.f.branchA,
      direction: 'inbound',
      status: 'ringing',
    });

    const listed = await staff('mgrA', 'GET', '/calls');
    expect(listed.status, listed.text).toBe(200);
    expect(listed.headers['cache-control']).toBe('no-store');
    expect(
      staffCallListSchema.parse(json(listed)).calls.filter((item) => item.id === call.id),
    ).toHaveLength(1);

    const accepted = await staff('mgrA', 'POST', `/calls/${call.id}/accept`);
    expect(accepted.status, accepted.text).toBe(200);
    expect(accepted.headers['cache-control']).toBe('no-store');
    expect(staffCallSessionSchema.parse(json(accepted)).call).toMatchObject({
      id: call.id,
      status: 'active',
      staffUserId: w.f.actors.mgrA.userId,
    });
    const seen = customerCallSchema.parse(json(await customer(u, 'GET', `/${call.id}`)));
    expect(seen.status).toBe('active');

    expect((await staff('mgrA', 'POST', `/calls/${call.id}/end`)).status).toBe(204);
    expect((await customer(u, 'POST', `/${call.id}/end`)).status).toBe(204);
    expect(await statusOf(call.id)).toBe('ended');
    expect(json(await customer(u, 'GET', '/current'))).toEqual({ call: null });
    // A closed call never gives a token again.
    expect(outcome(await staff('mgrA', 'POST', `/calls/${call.id}/accept`))).toBe(
      '409 CALL_NOT_RINGING',
    );
    expect(outcome(await customer(u, 'POST', `/${call.id}/accept`))).toBe('409 CALL_NOT_RINGING');
  });

  it('refuses a malformed body and a branch of another tenant without a row', async () => {
    const u = await w.newUser();
    for (const [body, expected] of [
      [{}, '400 BAD_REQUEST'],
      [{ branchId: w.f.branchA, customerId: u.customerId }, '400 BAD_REQUEST'],
      [{ branchId: w.f.foreignBranch }, '404 NOT_FOUND'],
    ] as const) {
      expect(outcome(await customer(u, 'POST', '', body)), JSON.stringify(body)).toBe(expected);
    }
    expect(await countOf(u.customerId)).toBe(0);
  });

  it('refuses the sixth call in five minutes', async () => {
    const u = await w.newUser();
    for (let i = 0; i < 5; i++) expect((await start(u)).status).toBe(201);
    expect(outcome(await start(u))).toBe('429 CALL_RATE_LIMITED');
    expect(await countOf(u.customerId)).toBe(5);
  });

  it('answers 503 and writes no row when calls are not configured', async () => {
    unconfigured = await bookingWorld();
    const u = await unconfigured.newUser();
    const reply = await unconfigured.call('a', 'POST', '/portal/me/calls', {
      cookie: u.cookie,
      body: { branchId: unconfigured.f.branchA },
    });
    expect(outcome(reply)).toBe('503 CALL_UNAVAILABLE');
    expect(
      await unconfigured.count(
        sql`SELECT count(*)::int AS n FROM calls WHERE customer_id = ${u.customerId}::uuid`,
      ),
    ).toBe(0);
  }, 120_000);
});

describe('staff call the customer', () => {
  it('rings in the customer app and the customer answers', async () => {
    const u = await w.newUser();
    const conversationId = await thread(u.customerId);
    const placed = await staff('mgrA', 'POST', '/calls', { conversationId });
    expect(placed.status, placed.text).toBe(201);
    expect(placed.headers['cache-control']).toBe('no-store');
    const { call } = staffCallSessionSchema.parse(json(placed));
    expect(call).toMatchObject({
      branchId: w.f.branchA,
      direction: 'outbound',
      status: 'ringing',
    });

    const current = await customer(u, 'GET', '/current');
    expect(current.status, current.text).toBe(200);
    expect(current.headers['cache-control']).toBe('no-store');
    expect(current.headers['referrer-policy']).toBe('no-referrer');
    expect(customerCurrentCallSchema.parse(json(current)).call).toMatchObject({
      id: call.id,
      status: 'ringing',
    });

    const accepted = await customer(u, 'POST', `/${call.id}/accept`);
    expect(accepted.status, accepted.text).toBe(200);
    expect(customerCallSessionSchema.parse(json(accepted)).call.status).toBe('active');
    expect(await statusOf(call.id)).toBe('active');
  });
});

describe('the queue of a branch', () => {
  it('duty, a full queue, a callback that is called back and then settled', async () => {
    await clearCalls(w);
    const on = await staff('mgrA', 'PUT', '/calls/duty', { onDuty: true });
    expect(on.status, on.text).toBe(200);
    expect(on.headers['cache-control']).toBe('no-store');
    const { onDutyUntil } = callDutySchema.parse(json(on));
    expect(onDutyUntil).not.toBeNull();
    const listed = async () => {
      const reply = await staff('mgrA', 'GET', '/calls');
      expect(reply.status, reply.text).toBe(200);
      return staffCallListSchema.parse(json(reply));
    };

    // The only person on duty is on a call, so nobody is free.
    const first = await ringing();
    expect((await staff('mgrA', 'POST', `/calls/${first.id}/accept`)).status).toBe(200);
    for (let i = 0; i < CALL_QUEUE_MAX; i++) await ringing();
    const eleventh = await w.newUser();
    const started = startedCallSchema.parse(json(await start(eleventh)));
    expect(started).toMatchObject({ call: { status: 'callback' }, join: null });
    const owed = started.call.id;
    const full = await listed();
    expect(full).toMatchObject({ enabled: true, onDutyUntil, waiting: CALL_QUEUE_MAX });
    expect(full.calls.map((call) => call.id)).toEqual([first.id]);
    expect(full.callbacks.map((call) => call.id)).toEqual([owed]);

    expect(outcome(await staff('mgrA', 'POST', `/calls/${owed}/callback`))).toBe(
      '409 CALL_STAFF_BUSY',
    );
    expect((await staff('mgrA', 'POST', `/calls/${first.id}/end`)).status).toBe(204);
    const called = await staff('mgrA', 'POST', `/calls/${owed}/callback`);
    expect(called.status, called.text).toBe(201);
    expect(called.headers['cache-control']).toBe('no-store');
    const { call } = staffCallSessionSchema.parse(json(called));
    expect(call).toMatchObject({
      branchId: w.f.branchA,
      direction: 'outbound',
      status: 'ringing',
    });
    expect(json(await customer(eleventh, 'GET', '/current'))).toMatchObject({
      call: { id: call.id, status: 'ringing' },
    });

    // Declined: the branch still owes the call, until staff settle it.
    expect((await customer(eleventh, 'POST', `/${call.id}/end`)).status).toBe(204);
    expect((await listed()).callbacks.map((item) => item.id)).toEqual([owed]);
    for (let i = 0; i < 2; i++) {
      const done = await staff('mgrA', 'POST', `/calls/${owed}/callback/done`);
      expect(done.status, done.text).toBe(204);
      expect(done.headers['cache-control']).toBe('no-store');
    }
    expect((await listed()).callbacks).toEqual([]);

    const off = await staff('mgrA', 'PUT', '/calls/duty', { onDuty: false });
    expect(json(off)).toEqual({ onDutyUntil: null });
  });
});

describe('what leaves the server', () => {
  it('tokens and customer answers carry no user id, name or phone', async () => {
    const u = await w.newUser();
    const started = json(await start(u));
    const fromCustomer = startedCallSchema.parse(started);
    const { id } = fromCustomer.call;
    const fromStaff = staffCallSessionSchema.parse(
      json(await staff('mgrA', 'POST', `/calls/${id}/accept`)),
    );
    const tokens = [fromCustomer.join!.token, fromStaff.join.token].map((token) =>
      decodeJwt(token),
    );
    expect(tokens.map((claims) => claims.sub)).toEqual(['customer', 'staff']);
    for (const claims of tokens) expect(claims.video).toMatchObject({ room: `${w.f.ta}:${id}` });

    const answers = [
      fromCustomer.call,
      json(await customer(u, 'GET', '/current')),
      json(await customer(u, 'GET', `/${id}`)),
      customerCallSessionSchema.parse(json(await customer(u, 'POST', `/${id}/accept`))).call,
    ];
    const text = JSON.stringify([tokens, answers]);
    for (const secret of [
      w.f.actors.mgrA.userId,
      u.customerId,
      u.accountId,
      'Portal mgrA',
      'Portal Customer',
    ]) {
      expect(text).not.toContain(secret);
    }
    expect(text).not.toMatch(/(?<![\da-f-])(?:\+?84|0)\d{9}(?![\da-f-])/i);
  });
});

// Replaces the role of `sale`: keep it last.
describe('a grant that was just revoked', () => {
  it('applies to the next request', async () => {
    const { id } = await ringing();
    const role = await w.f.setPermissions('sale', [{ permission: 'call.answer', scope: 'all' }]);
    await onDuty(w, ['sale']);
    const before = staffCallListSchema.parse(json(await staff('sale', 'GET', '/calls')));
    expect(before.calls.map((call) => call.id)).toContain(id);
    await role.revoke();
    for (const [method, path, body] of staffRoutes(id)) {
      const reply = await staff('sale', method, path, body);
      expect(outcome(reply), `${method} ${path}`).toBe('403 PERMISSION_DENIED');
    }
    expect(await statusOf(id)).toBe('ringing');
  });
});
