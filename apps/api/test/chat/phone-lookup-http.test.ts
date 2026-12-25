// S34-02b (US-CUS-22; permissions.md §7.1 item 2j; CLAUDE.md invariants 1, 2, 5, 6, 7, 8): staff look
// a phone up on Zalo over real HTTP (guards, service, RLS as spa_app) and Redis. This test plays the
// gateway on the lookup and profile keys; no Zalo call. Every refusal is checked to cost nothing: no
// queued command and no audit row. No response may hold a uid, a globalId or a phone.
import { randomInt } from 'node:crypto';
import {
  type CustomerZaloLookupResult,
  customerZaloLookupResultSchema,
  maskPhonesInText,
  type Permission,
  PLATFORM_BLOCKED_GLOBAL_IDS,
  zaloLookupCommandKey,
  zaloLookupReplyKey,
  type ZaloLookupRequest,
  zaloLookupRequestSchema,
  zaloProfileCommandKey,
  zaloProfileReplyKey,
  zaloProfileRequestSchema,
} from '@spamkt/shared';
import { type SQL, sql } from 'drizzle-orm';
import { Redis } from 'ioredis';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { readLookupTicket } from '../../src/modules/chat/outreach/lookup-ticket.js';
import { closeDatabase, withTenant } from '../../src/platform/db/index.js';
import { connection } from '../support/core-ingest.js';
import { onGatewayConnection } from '../support/db.js';
import { type Reply, send } from '../support/http.js';
import { type MbWorld, mbWorld } from '../support/multi-branch-world.js';
import {
  addRoleHolder,
  addRoleWithGrants,
  addStaff,
  type Scope,
} from '../support/permission-world.js';
import {
  bindHost,
  codeOf,
  json,
  openSession,
  type Server,
  startServer,
} from '../support/session-http.js';

interface Actor {
  readonly t: MbWorld;
  readonly userId: string;
  readonly token: string;
}
type Body = Record<string, unknown> & { readonly channelAccountId: string };

const redis = new Redis(connection);
redis.on('error', () => undefined);
let server: Server;
let w: MbWorld;
let foreign: MbWorld;
let owner: Actor, foreignOwner: Actor, managerQ1: Actor, saleQ1: Actor, otherSaleQ1: Actor;
/** Every uid, globalId and phone (its last 9 digits) used here: no response may contain one. */
const secrets: string[] = [];

const phoneBase = randomInt(10_000_000);
let seq = 0;
/** A valid mobile number, unique in the run. */
function newPhone(): string {
  const phone = `+8490${String((phoneBase + ++seq) % 10_000_000).padStart(7, '0')}`;
  secrets.push(phone.slice(3));
  return phone;
}
const secret = (prefix: string) => {
  const value = `${prefix}-${uuidv7()}`;
  secrets.push(value);
  return value;
};
const foundPerson = () => ({
  status: 'found' as const,
  uid: secret('uid'),
  globalId: secret('gid') as string | null,
});

const signIn = async (t: MbWorld, userId: string): Promise<Actor> => ({
  t,
  userId,
  token: (await openSession(t.tenantId, userId)).token,
});
const staff = async (t: MbWorld, loc: 'chain' | 'q1' | 'q3', role: 'owner' | 'manager' | 'sale') =>
  signIn(t, await addStaff(t, [{ loc, role }]));
const holder = async (grants: Partial<Record<Permission, Scope>>) => {
  const rows = Object.entries(grants).map(([permission, scope]) => ({
    permission: permission as Permission,
    scope,
  }));
  return signIn(w, await addRoleHolder(w, await addRoleWithGrants(w, rows), 'chain'));
};

beforeAll(async () => {
  w = await mbWorld(`lookup-http-${Date.now()}`);
  foreign = await mbWorld(`lookup-http-b-${Date.now()}`);
  for (const t of [w, foreign]) bindHost(t.host, t.tenantId);
  owner = await staff(w, 'chain', 'owner');
  foreignOwner = await staff(foreign, 'chain', 'owner');
  managerQ1 = await staff(w, 'q1', 'manager');
  saleQ1 = await staff(w, 'q1', 'sale');
  otherSaleQ1 = await staff(w, 'q1', 'sale');
  server = await startServer();
}, 120_000);
afterAll(async () => {
  await server?.app.close();
  await redis.quit();
  await closeDatabase();
});

/** One request; checks on every response that no uid, globalId or phone leaves the server. */
async function post(who: Actor, path: string, body: unknown): Promise<Reply> {
  const reply = await send(server.port, 'POST', `${who.t.host}:${server.port}`, path, {
    headers: { authorization: `Bearer ${who.token}` },
    body: JSON.stringify(body),
  });
  for (const value of secrets) expect(reply.text).not.toContain(value);
  return reply;
}
const ask = (who: Actor, body: unknown) => post(who, '/customers/zalo-lookups', body);

const resultOf = (reply: Reply): CustomerZaloLookupResult => {
  expect(reply.status, reply.text).toBe(200);
  expect(reply.headers['cache-control']).toBe('no-store');
  return customerZaloLookupResultSchema.parse(json(reply.text));
};
/** The problem body without its per-request id. */
const problemOf = (reply: Reply) => {
  const body = json(reply.text);
  delete body.requestId;
  return body;
};

const read = async <R extends Record<string, unknown>>(t: MbWorld, query: SQL) =>
  withTenant(t.tenantId, async (tx) => (await tx.execute<R>(query)).rows);
const asGateway = (t: MbWorld, text: string, params: unknown[]) =>
  onGatewayConnection(async (query) => {
    await query('BEGIN');
    await query("SELECT set_config('app.tenant_id', $1, true)", [t.tenantId]);
    await query(text, params);
    await query('COMMIT');
  });

/** A customer added by the owner, with a phone when `phone` is given (real blind index). */
async function customer(who: Actor, phone?: string): Promise<string> {
  const reply = await post(who, '/customers', {
    fullName: 'Khach tra Zalo',
    ...(phone === undefined ? {} : { phone }),
  });
  expect(reply.status, reply.text).toBe(201);
  return json(reply.text).id as string;
}
const assignSale = (customerId: string, userId: string) =>
  read(
    w,
    sql`INSERT INTO customer_assignees (tenant_id, customer_id, user_id, kind)
      VALUES (${w.tenantId}, ${customerId}, ${userId}, 'sale')`,
  );
async function identity(t: MbWorld, customerId: string, account: string): Promise<string> {
  const uid = secret('uid');
  await read(
    t,
    sql`INSERT INTO customer_identities (id, tenant_id, customer_id, kind, channel_account_id, value)
      VALUES (${uuidv7()}, ${t.tenantId}, ${customerId}, 'zalo_uid', ${account}, ${uid})`,
  );
  return uid;
}

type Audit = { objectId: string; actorId: string; after: Record<string, unknown>; row: string };
const audits = (t: MbWorld) =>
  read<Audit>(
    t,
    sql`SELECT a.object_id::text AS "objectId", a.actor_id::text AS "actorId", a.after,
        row_to_json(a)::text AS row
      FROM audit_logs a WHERE a.action = 'customer.zalo_lookup' ORDER BY a.created_at, a.id`,
  );
/** Runs `work` and returns its value with the lookup audit rows it added. */
async function audited<T>(t: MbWorld, work: () => Promise<T>) {
  const before = (await audits(t)).length;
  const value = await work();
  const rows = (await audits(t)).slice(before);
  for (const { row } of rows) for (const text of secrets) expect(row).not.toContain(text);
  return { value, rows };
}
const queued = (account: string) => redis.llen(zaloLookupCommandKey(account));
const tickets = (t: MbWorld) => redis.keys(`zalo:lookup:ticket:${t.tenantId}:*`);
const counts = async (t: MbWorld) =>
  (
    await read<{ customers: number; conversations: number }>(
      t,
      sql`SELECT (SELECT count(*)::int FROM customers) AS customers,
        (SELECT count(*)::int FROM conversations) AS conversations`,
    )
  )[0]!;

async function pop(key: string): Promise<unknown> {
  await vi.waitFor(async () => expect(await redis.llen(key)).toBe(1), {
    timeout: 5_000,
    interval: 10,
  });
  return JSON.parse((await redis.rpop(key))!);
}
const takeLookup = async (account: string) =>
  zaloLookupRequestSchema.parse(await pop(zaloLookupCommandKey(account)));
const answerLookup = (command: ZaloLookupRequest, outcome: Record<string, unknown>) =>
  redis.set(
    zaloLookupReplyKey(command.channelAccountId, command.requestId),
    JSON.stringify({
      tenantId: command.tenantId,
      channelAccountId: command.channelAccountId,
      phone: command.phone,
      ...outcome,
    }),
    'EX',
    30,
  );
/** The gateway answers the profile question that follows `found`, after `meanwhile`. */
async function answerProfile(
  account: string,
  displayName: string | null,
  meanwhile?: () => Promise<unknown>,
) {
  const command = zaloProfileRequestSchema.parse(await pop(zaloProfileCommandKey(account)));
  await meanwhile?.();
  const reply = { status: 'found', phone: null, globalId: null, avatarUrl: null, displayName };
  await redis.set(
    zaloProfileReplyKey(command.channelAccountId, command.requestId),
    JSON.stringify(reply),
    'EX',
    30,
  );
}
/** One lookup with this test as the gateway; `profile` is the name Zalo shows (found only). */
async function lookup(
  who: Actor,
  body: Body,
  outcome: Record<string, unknown>,
  profile?: { readonly displayName: string | null },
) {
  const pending = ask(who, body);
  const command = await takeLookup(body.channelAccountId);
  await answerLookup(command, outcome);
  if (profile !== undefined) await answerProfile(body.channelAccountId, profile.displayName);
  return { command, reply: await pending };
}

describe('looking a phone up on Zalo', () => {
  it('does not see a customer of another tenant that holds the phone', async () => {
    const phone = newPhone();
    await customer(foreignOwner, phone);
    const body = { channelAccountId: w.accountS, phone };
    const { reply } = await lookup(owner, body, { status: 'not_found' });
    expect(resultOf(reply).status).toBe('not_found');
  });

  it('finds the person behind the phone of a customer', async () => {
    const phone = newPhone();
    const id = await customer(owner, phone);
    const person = foundPerson();
    const { value, rows } = await audited(w, () =>
      lookup(owner, { channelAccountId: w.accountS, customerId: id }, person, {
        displayName: 'Hoa Nguyen',
      }),
    );
    expect(value.command).toMatchObject({ phone, tenantId: w.tenantId });
    const result = resultOf(value.reply);
    expect(result).toMatchObject({ status: 'found', displayName: 'Hoa Nguyen', avatarUrl: null });
    expect(result.lookupId).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ objectId: w.accountS, actorId: owner.userId });
    expect(rows[0]!.after).toEqual({ customerId: id, outcome: 'found', reused: false });
    const ticket = await readLookupTicket(
      redis,
      { tenantId: w.tenantId, userId: owner.userId },
      result.lookupId!,
    );
    expect(ticket).toMatchObject({
      kind: 'ok',
      ticket: { customerId: id, phone, uid: person.uid, globalId: person.globalId },
    });
  });

  it('looks up the phone the caller picked', async () => {
    const id = await customer(owner, newPhone());
    const second = newPhone();
    expect((await post(owner, `/customers/${id}/phones`, { phone: second })).status).toBe(201);
    const [picked] = await read<{ id: string }>(
      w,
      sql`SELECT id::text FROM customer_identities
        WHERE customer_id = ${id} AND kind = 'phone' AND value = ${second}`,
    );
    const body = { channelAccountId: w.accountS, customerId: id, phoneIdentityId: picked!.id };
    const { command, reply } = await lookup(owner, body, { status: 'not_found' });
    expect(command.phone).toBe(second);
    expect(resultOf(reply).status).toBe('not_found');
  });

  it('finds the person behind a new phone and creates nothing', async () => {
    const phone = newPhone();
    const before = await counts(w);
    const { value, rows } = await audited(w, () =>
      lookup(saleQ1, { channelAccountId: w.accountS, phone: `0${phone.slice(3)}` }, foundPerson(), {
        displayName: null,
      }),
    );
    expect(value.command.phone).toBe(phone);
    expect(resultOf(value.reply)).toMatchObject({ status: 'found', displayName: null });
    expect(rows.map((row) => row.after)).toEqual([{ outcome: 'found', reused: false }]);
    expect(await counts(w)).toEqual(before);
  });

  it.each([
    ['not_found', {}],
    ['blocked', {}],
    ['rate_limited', {}],
    ['not_connected', {}],
    ['failed', { reason: 'provider_error' }],
  ])('answers %s without a code', async (status, extra) => {
    const body = { channelAccountId: w.accountS, phone: newPhone() };
    const { value, rows } = await audited(w, () => lookup(owner, body, { status, ...extra }));
    expect(resultOf(value.reply)).toEqual({
      status,
      lookupId: null,
      expiresAt: null,
      displayName: null,
      avatarUrl: null,
    });
    expect(rows.map((row) => row.after)).toEqual([{ outcome: status, reused: false }]);
  });

  it('remembers a miss instead of asking Zalo again', async () => {
    const body = { channelAccountId: w.accountS, phone: newPhone() };
    await lookup(owner, body, { status: 'not_found' });
    const { value, rows } = await audited(w, () => ask(saleQ1, body));
    expect(resultOf(value).status).toBe('not_found');
    expect(await queued(w.accountS)).toBe(0);
    expect(rows.map((row) => row.after)).toEqual([{ outcome: 'not_found', reused: true }]);
  });

  it('asks again after rate_limited', async () => {
    const body = { channelAccountId: w.accountS, phone: newPhone() };
    await lookup(owner, body, { status: 'rate_limited' });
    const again = await lookup(owner, body, { status: 'not_found' });
    expect(resultOf(again.reply).status).toBe('not_found');
  });

  it("hides Zalo's own accounts and the account itself", async () => {
    const selfUid = secret('self');
    await asGateway(w, 'UPDATE channel_accounts SET self_uid = $1 WHERE id = $2', [
      selfUid,
      w.accountR,
    ]);
    const people = [
      { ...foundPerson(), globalId: PLATFORM_BLOCKED_GLOBAL_IDS[0]! },
      { ...foundPerson(), uid: selfUid },
    ];
    const before = await tickets(w);
    for (const person of people) {
      const body = { channelAccountId: w.accountR, phone: newPhone() };
      const { value, rows } = await audited(w, () => lookup(owner, body, person));
      expect(resultOf(value.reply)).toMatchObject({ status: 'not_found', lookupId: null });
      expect(rows.map((row) => row.after)).toEqual([{ outcome: 'system_account', reused: false }]);
    }
    expect((await tickets(w)).sort()).toEqual(before.sort());
  });

  it('answers known for a customer already reachable on the account', async () => {
    const byUid = await customer(owner, newPhone());
    await identity(w, byUid, w.accountS);
    const { value, rows } = await audited(w, async () => [
      await ask(owner, { channelAccountId: w.accountS, customerId: byUid }),
      await ask(owner, { channelAccountId: w.accountS, customerId: w.customerIds.S }),
    ]);
    for (const reply of value) expect(resultOf(reply)).toMatchObject({ status: 'known' });
    expect(rows).toEqual([]);
    expect(await queued(w.accountS)).toBe(0);
  });

  it('shows the name stored for the account, its phone masked', async () => {
    const person = foundPerson();
    const phone = newPhone();
    const name = `Chi Hoa 0${phone.slice(3)}`;
    await asGateway(
      w,
      `INSERT INTO channel_contacts (id, tenant_id, channel_account_id, kind, external_id,
         display_name, is_friend, last_synced_at)
       VALUES ($1, $2, $3, 'user', $4, $5, true, now())`,
      [uuidv7(), w.tenantId, w.accountS, person.uid, name],
    );
    const body = { channelAccountId: w.accountS, phone: newPhone() };
    const { reply } = await lookup(owner, body, person, { displayName: 'Ten khac' });
    const result = resultOf(reply);
    expect(result.displayName).toBe(maskPhonesInText(name));
    const owned = { tenantId: w.tenantId, userId: owner.userId };
    expect(await readLookupTicket(redis, owned, result.lookupId!)).toMatchObject({
      ticket: { displayName: name },
    });
  });
});

describe('refusals cost no lookup', () => {
  /** The answer to `body`; no command was queued for the account and nothing was audited. */
  async function refused(who: Actor, body: Body): Promise<Reply> {
    const { value, rows } = await audited(who.t, () => ask(who, body));
    expect(rows).toEqual([]);
    expect(await queued(body.channelAccountId)).toBe(0);
    return value;
  }
  const byCustomer = (channelAccountId: string, customerId: string): Body => ({
    channelAccountId,
    customerId,
  });
  const byPhone = (channelAccountId: string, phone = newPhone()): Body => ({
    channelAccountId,
    phone,
  });

  it('403 without customer.view, chat.send or a chat read permission', async () => {
    const id = await customer(owner, newPhone());
    const noView = await holder({ 'chat.view': 'all', 'chat.send': 'all' });
    const noSend = await holder({
      'customer.view': 'all',
      'customer.edit': 'all',
      'chat.view': 'all',
    });
    const noChat = await holder({
      'customer.view': 'all',
      'customer.edit': 'all',
      'chat.send': 'all',
    });
    for (const who of [noView, noSend, noChat])
      for (const body of [byCustomer(w.accountS, id), byPhone(w.accountS)])
        expect(codeOf(await refused(who, body))).toBe('403 PERMISSION_DENIED');
  });

  it('403 for a typed phone without customer.edit; the phone of a customer needs only view', async () => {
    const viewer = await holder({ 'customer.view': 'all', 'chat.view': 'all', 'chat.send': 'all' });
    expect(codeOf(await refused(viewer, byPhone(w.accountS)))).toBe('403 PERMISSION_DENIED');
    const id = await customer(owner, newPhone());
    const { reply } = await lookup(viewer, byCustomer(w.accountS, id), { status: 'not_found' });
    expect(resultOf(reply).status).toBe('not_found');
  });

  it('404 with one body for every customer or account out of reach', async () => {
    const own = await customer(owner, newPhone());
    const others = await customer(owner, newPhone());
    await assignSale(others, otherSaleQ1.userId);
    const merged = uuidv7();
    await read(
      w,
      sql`INSERT INTO customers (id, tenant_id, source, full_name, merged_into_id, merged_at)
        VALUES (${merged}, ${w.tenantId}, 'manual', 'Khach da gop', ${own}, now())`,
    );
    const theirs = await customer(foreignOwner, newPhone());
    const [theirPhone] = await read<{ id: string }>(
      foreign,
      sql`SELECT id::text FROM customer_identities
        WHERE customer_id = ${theirs} AND kind = 'phone'`,
    );
    const random = problemOf(await refused(owner, byCustomer(w.accountS, uuidv7())));
    const cases: [Actor, Body][] = [
      [saleQ1, byCustomer(w.accountS, others)],
      [owner, byCustomer(w.accountS, merged)],
      [owner, byCustomer(w.accountS, theirs)],
      [owner, byCustomer(foreign.accountS, own)],
      [owner, byPhone(foreign.accountS)],
      [managerQ1, byCustomer(w.accountR, own)],
      [managerQ1, byPhone(w.accountR)],
      [saleQ1, byPhone(w.accountR)],
      [owner, byPhone(uuidv7())],
      [owner, { ...byCustomer(w.accountS, own), phoneIdentityId: uuidv7() }],
      [owner, { ...byCustomer(w.accountS, own), phoneIdentityId: theirPhone!.id }],
    ];
    for (const [who, body] of cases) {
      const reply = await refused(who, body);
      expect(codeOf(reply)).toBe('404 NOT_FOUND');
      expect(problemOf(reply)).toEqual(random);
    }
  });

  it("409 PHONE_EXISTS with one body, in or out of the caller's scope", async () => {
    const [mine, hidden] = [newPhone(), newPhone()];
    await assignSale(await customer(owner, mine), saleQ1.userId);
    await assignSale(await customer(owner, hidden), otherSaleQ1.userId);
    const [first, second] = [
      await refused(saleQ1, byPhone(w.accountS, mine)),
      await refused(saleQ1, byPhone(w.accountS, hidden)),
    ];
    expect(codeOf(first)).toBe('409 PHONE_EXISTS');
    expect(problemOf(second)).toEqual(problemOf(first));
  });

  it('409 for a customer without a phone', async () => {
    const id = await customer(owner);
    const reply = await refused(owner, byCustomer(w.accountS, id));
    expect(codeOf(reply)).toBe('409 CUSTOMER_PHONE_MISSING');
  });

  it('409 on an account that needs a new QR scan', async () => {
    const t = await mbWorld(`lookup-http-qr-${Date.now()}`);
    bindHost(t.host, t.tenantId);
    const boss = await staff(t, 'chain', 'owner');
    const id = await customer(boss, newPhone());
    await read(
      t,
      sql`UPDATE channel_accounts SET session_state = 'qr_required' WHERE id = ${t.accountS}`,
    );
    for (const body of [byCustomer(t.accountS, id), byPhone(t.accountS)])
      expect(codeOf(await refused(boss, body))).toBe('409 CHANNEL_ACCOUNT_DISCONNECTED');
  }, 60_000);

  it('400 for an invalid body, a client uid included', async () => {
    const id = await customer(owner, newPhone());
    const bodies: Body[] = [
      { channelAccountId: w.accountS },
      { ...byCustomer(w.accountS, id), uid: 'uid-from-client' },
      { ...byPhone(w.accountS), uid: 'uid-from-client' },
      { ...byCustomer(w.accountS, id), phone: newPhone() },
      byPhone(w.accountS, '0912'),
      byPhone(w.accountS, 'khong phai so'),
    ];
    for (const body of bodies) expect(codeOf(await refused(owner, body))).toBe('400 BAD_REQUEST');
  });
});

describe('access lost while Zalo is asked', () => {
  it('refuses the result, keeps the audit row and stores no ticket', async () => {
    const fired = await staff(w, 'q1', 'sale');
    const unassigned = await staff(w, 'q1', 'sale');
    const id = await customer(owner, newPhone());
    await assignSale(id, unassigned.userId);
    const cases: [Actor, Body, SQL, string][] = [
      [
        fired,
        { channelAccountId: w.accountS, phone: newPhone() },
        sql`DELETE FROM user_branch_roles WHERE user_id = ${fired.userId}`,
        '403 PERMISSION_DENIED',
      ],
      [
        unassigned,
        { channelAccountId: w.accountS, customerId: id },
        sql`DELETE FROM customer_assignees WHERE customer_id = ${id}`,
        '404 NOT_FOUND',
      ],
    ];
    for (const [who, body, revoke, code] of cases) {
      const before = await tickets(w);
      const { value, rows } = await audited(w, async () => {
        const pending = ask(who, body);
        const command = await takeLookup(w.accountS);
        await read(w, revoke);
        await answerLookup(command, foundPerson());
        return pending;
      });
      expect(codeOf(value)).toBe(code);
      expect(rows.map((row) => row.after.outcome)).toEqual(['found']);
      expect((await tickets(w)).sort()).toEqual(before.sort());
    }
  });

  it('refuses the result when access is lost while the name and photo are fetched', async () => {
    const fired = await staff(w, 'q1', 'sale');
    const before = await tickets(w);
    const { value, rows } = await audited(w, async () => {
      const pending = ask(fired, { channelAccountId: w.accountS, phone: newPhone() });
      await answerLookup(await takeLookup(w.accountS), foundPerson());
      await answerProfile(w.accountS, 'Hoa Nguyen', () =>
        read(w, sql`DELETE FROM user_branch_roles WHERE user_id = ${fired.userId}`),
      );
      return pending;
    });
    expect(codeOf(value)).toBe('403 PERMISSION_DENIED');
    expect(value.text).not.toContain('Hoa Nguyen');
    expect(rows.map((row) => row.after.outcome)).toEqual(['found']);
    expect((await tickets(w)).sort()).toEqual(before.sort());
  });
});
