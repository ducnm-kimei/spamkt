// S34-02c (US-CUS-22; permissions.md §7.1 items 2i, 2j; ADR 0003 M13, M17, M18; CLAUDE.md invariants
// 1, 2, 3, 5, 6, 7, 8): confirming a phone lookup over real HTTP (guards, service, RLS as spa_app)
// and Redis. The codes are stored directly, as a lookup would (phone-lookup-http.test.ts covers the
// lookup itself): no gateway and no Zalo call. No response and no audit row may hold a uid, a
// globalId or a phone; a refusal writes nothing, except a conflict, which is recorded.
import { randomInt } from 'node:crypto';
import {
  type ConfirmCustomerZaloLookupResult,
  confirmCustomerZaloLookupResultSchema,
  JOB_EVENT_TYPE,
  type Permission,
} from '@spamkt/shared';
import { type SQL, sql } from 'drizzle-orm';
import { Redis } from 'ioredis';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { lockAccount } from '../../src/modules/channel/inbound/ingest.js';
import { messageHandler } from '../../src/modules/chat/inbound/message-ingest.js';
import {
  LOOKUP_TICKET_LIFE_MS,
  type LookupTicket,
  putLookupTicket,
} from '../../src/modules/chat/outreach/lookup-ticket.js';
import { closeDatabase, withTenant } from '../../src/platform/db/index.js';
import { connection, type IngestFixture, message } from '../support/core-ingest.js';
import { type Reply, send } from '../support/http.js';
import { linkQ3, type MbWorld, mbWorld, unlinkQ3 } from '../support/multi-branch-world.js';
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
type Grants = Partial<Record<Permission, Scope>>;

const redis = new Redis(connection);
redis.on('error', () => undefined);
let server: Server;
let w: MbWorld;
let foreign: MbWorld;
let owner: Actor, otherOwner: Actor, foreignOwner: Actor;
let saleQ1: Actor, otherSaleQ1: Actor, saleQ3: Actor;
/** Every uid, globalId and phone (its last 9 digits) used here. */
const secrets: string[] = [];

const phoneBase = randomInt(10_000_000);
let seq = 0;
/** A valid mobile number, unique in the run. */
function newPhone(): string {
  const phone = `+8491${String((phoneBase + ++seq) % 10_000_000).padStart(7, '0')}`;
  secrets.push(phone.slice(3));
  return phone;
}
const secret = (prefix: string) => {
  const value = `${prefix}-${uuidv7()}`;
  secrets.push(value);
  return value;
};

const signIn = async (t: MbWorld, userId: string): Promise<Actor> => ({
  t,
  userId,
  token: (await openSession(t.tenantId, userId)).token,
});
const staff = async (t: MbWorld, loc: 'chain' | 'q1' | 'q3', role: 'owner' | 'sale') =>
  signIn(t, await addStaff(t, [{ loc, role }]));
/** A chain-wide holder of a fresh role with exactly `grants`. */
const holder = async (grants: Grants) => {
  const rows = Object.entries(grants).map(([permission, scope]) => ({
    permission: permission as Permission,
    scope,
  }));
  return signIn(w, await addRoleHolder(w, await addRoleWithGrants(w, rows), 'chain'));
};
const EVERYTHING: Grants = {
  'customer.view': 'all',
  'customer.edit': 'all',
  'chat.view': 'all',
  'chat.send': 'all',
};

beforeAll(async () => {
  w = await mbWorld(`confirm-http-${Date.now()}`);
  foreign = await mbWorld(`confirm-http-b-${Date.now()}`);
  for (const t of [w, foreign]) bindHost(t.host, t.tenantId);
  owner = await staff(w, 'chain', 'owner');
  otherOwner = await staff(w, 'chain', 'owner');
  foreignOwner = await staff(foreign, 'chain', 'owner');
  saleQ1 = await staff(w, 'q1', 'sale');
  otherSaleQ1 = await staff(w, 'q1', 'sale');
  saleQ3 = await staff(w, 'q3', 'sale');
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
const confirm = (who: Actor, lookupId: string, rest: Record<string, unknown> = {}) =>
  post(who, '/customers/zalo-lookups/confirm', { lookupId, ...rest });

const resultOf = (reply: Reply): ConfirmCustomerZaloLookupResult => {
  expect(reply.status, reply.text).toBe(200);
  expect(reply.headers['cache-control']).toBe('no-store');
  return confirmCustomerZaloLookupResultSchema.parse(json(reply.text));
};
/** The problem body without its per-request id. */
const problemOf = (reply: Reply) => {
  const body = json(reply.text);
  delete body.requestId;
  return body;
};

const read = async <R extends Record<string, unknown>>(t: MbWorld, query: SQL) =>
  withTenant(t.tenantId, async (tx) => (await tx.execute<R>(query)).rows);

type Person = Pick<LookupTicket, 'uid' | 'globalId'>;
const newPerson = (): Person => ({ uid: secret('uid'), globalId: secret('gid') });
/** The code of a lookup by `who` on account S unless `over` says otherwise. */
const ticket = (
  who: Actor,
  over: Pick<LookupTicket, 'customerId' | 'phone'> & Partial<LookupTicket>,
): Promise<string> =>
  putLookupTicket(redis, {
    tenantId: who.t.tenantId,
    userId: who.userId,
    channelAccountId: who.t.accountS,
    ...newPerson(),
    displayName: null,
    expiresAt: Date.now() + LOOKUP_TICKET_LIFE_MS,
    ...over,
  });

/** A customer added by the owner (nobody's), with a phone when given (real blind index). */
async function customer(who: Actor, phone?: string): Promise<string> {
  const reply = await post(who, '/customers', {
    fullName: 'Khach xac nhan Zalo',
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
const addUid = (customerId: string, uid: string) =>
  read(
    w,
    sql`INSERT INTO customer_identities (id, tenant_id, customer_id, kind, channel_account_id, value)
      VALUES (${uuidv7()}, ${w.tenantId}, ${customerId}, 'zalo_uid', ${w.accountS}, ${uid})`,
  );
/** An existing 1-1 thread of `uid` on account S, last active `daysAgo` days ago. */
async function addThread(customerId: string, uid: string, daysAgo: number): Promise<string> {
  const id = uuidv7();
  await read(
    w,
    sql`INSERT INTO conversations (id, tenant_id, branch_id, channel_account_id, customer_id,
        thread_type, thread_id, status, status_at, last_message_at)
      SELECT ${id}, ca.tenant_id, ca.branch_id, ca.id, ${customerId}, 'user', ${uid}, 'new',
        now() - make_interval(days => ${daysAgo}::int),
        now() - make_interval(days => ${daysAgo}::int)
      FROM channel_accounts ca WHERE ca.id = ${w.accountS}`,
  );
  return id;
}
const addGlobalId = (customerId: string, globalId: string) =>
  read(
    w,
    sql`INSERT INTO customer_global_ids (tenant_id, global_id, customer_id, source_channel_account_id)
      VALUES (${w.tenantId}, ${globalId}, ${customerId}, ${w.accountS})`,
  );

const identitiesOf = (customerId: string) =>
  read<{ kind: string; value: string; accountId: string | null }>(
    w,
    sql`SELECT kind, value, channel_account_id::text AS "accountId" FROM customer_identities
      WHERE customer_id = ${customerId} ORDER BY kind, value`,
  );
const globalIdsOf = async (customerId: string) =>
  (
    await read<{ g: string }>(
      w,
      sql`SELECT global_id AS g FROM customer_global_ids WHERE customer_id = ${customerId}`,
    )
  ).map((row) => row.g);
const salesOf = async (customerId: string) =>
  (
    await read<{ userId: string }>(
      w,
      sql`SELECT user_id::text AS "userId" FROM customer_assignees
        WHERE customer_id = ${customerId} AND kind = 'sale'`,
    )
  ).map((row) => row.userId);
const threadsOf = async (customerId: string) =>
  (
    await read<{ id: string }>(
      w,
      sql`SELECT id::text FROM conversations WHERE customer_id = ${customerId}`,
    )
  ).map((row) => row.id);
const holdersOf = async (phone: string) =>
  (
    await read<{ id: string }>(
      w,
      sql`SELECT customer_id::text AS id FROM customer_identities
        WHERE kind = 'phone' AND value = ${phone}`,
    )
  ).map((row) => row.id);
const linkAudits = async (t: MbWorld) =>
  read<{ objectId: string; actorId: string; after: Record<string, unknown> }>(
    t,
    sql`SELECT object_id::text AS "objectId", actor_id::text AS "actorId", after FROM audit_logs
      WHERE action = 'customer.zalo_link' ORDER BY created_at, id`,
  );
/** Row counts of everything a confirm can write. */
const TABLES = [
  'customers',
  'customer_identities',
  'customer_global_ids',
  'customer_assignees',
  'customer_assignee_events',
  'customer_identity_conflicts',
  'customer_merges',
  'conversations',
  'messages',
  'zalo_profile_lookups',
  'audit_logs',
] as const;
async function counts(t: MbWorld): Promise<Record<string, unknown>> {
  const columns = sql.join(
    TABLES.map(
      (name) => sql`(SELECT count(*)::int FROM ${sql.identifier(name)})
      AS ${sql.identifier(name)}`,
    ),
    sql`, `,
  );
  return (await read(t, sql`SELECT ${columns}`))[0]!;
}
/** The answer to `work`, which must leave every table as it was. */
async function refused(t: MbWorld, work: () => Promise<Reply>): Promise<Reply> {
  const before = await counts(t);
  const reply = await work();
  expect(await counts(t)).toEqual(before);
  return reply;
}

afterEach(async () => {
  for (const t of [w, foreign]) {
    const rows = await read<{ row: string }>(
      t,
      sql`SELECT row_to_json(a)::text AS row FROM audit_logs a`,
    );
    const text = rows.map(({ row }) => row).join('\n');
    // Not toContain: a failure would print every audit row.
    expect(secrets.filter((value) => text.includes(value))).toEqual([]);
  }
});

describe('confirming a phone lookup', () => {
  it('links the person to the customer looked up and opens the conversation', async () => {
    const phone = newPhone();
    const id = await customer(owner, phone);
    const person = newPerson();
    const code = await ticket(owner, {
      customerId: id,
      phone,
      ...person,
      displayName: 'Hoa Nguyen',
    });
    const before = (await linkAudits(w)).length;
    const result = resultOf(await confirm(owner, code, { fullName: 'Khong doi ten' }));
    expect(result).toMatchObject({ customerId: id, created: false });
    expect(await threadsOf(id)).toEqual([result.conversationId]);
    expect(await identitiesOf(id)).toEqual([
      { kind: 'phone', value: phone, accountId: null },
      { kind: 'zalo_uid', value: person.uid, accountId: w.accountS },
    ]);
    expect(await globalIdsOf(id)).toEqual([person.globalId]);
    expect(
      await read(
        w,
        sql`SELECT full_name AS "fullName", display_name AS "displayName" FROM customers
          WHERE id = ${id}`,
      ),
    ).toEqual([{ fullName: 'Khach xac nhan Zalo', displayName: 'Hoa Nguyen' }]);
    expect((await linkAudits(w)).slice(before)).toEqual([
      {
        objectId: w.accountS,
        actorId: owner.userId,
        after: {
          outcome: 'linked',
          customerId: id,
          via: 'phone',
          phoneAdded: false,
          uidAdded: true,
          globalIdAdded: true,
        },
      },
    ]);
  });

  it('reuses nothing of another tenant that holds the same phone and globalId', async () => {
    const phone = newPhone();
    const person = newPerson();
    const theirs = await customer(foreignOwner, phone);
    await read(
      foreign,
      sql`INSERT INTO customer_global_ids (tenant_id, global_id, customer_id, source_channel_account_id)
        VALUES (${foreign.tenantId}, ${person.globalId}, ${theirs}, ${foreign.accountS})`,
    );
    const before = await counts(foreign);
    const code = await ticket(owner, { customerId: null, phone, ...person });
    const result = resultOf(await confirm(owner, code, { fullName: 'Khach tenant A' }));
    expect(result.created).toBe(true);
    expect(result.customerId).not.toBe(theirs);
    expect(await counts(foreign)).toEqual(before);
  });

  it('creates the customer of a new phone, with the caller as sale, and sends nothing', async () => {
    const phone = newPhone();
    const person = newPerson();
    const code = await ticket(saleQ1, { customerId: null, phone, ...person });
    const result = resultOf(await confirm(saleQ1, code, { fullName: 'Chi Moi' }));
    const { customerId, conversationId } = result;
    expect(result.created).toBe(true);
    expect(
      await read(
        w,
        sql`SELECT source, full_name AS "fullName", provisional FROM customers
          WHERE id = ${customerId}`,
      ),
    ).toEqual([{ source: 'manual', fullName: 'Chi Moi', provisional: false }]);
    expect(await holdersOf(phone)).toEqual([customerId]);
    expect(await salesOf(customerId)).toEqual([saleQ1.userId]);
    expect(await threadsOf(customerId)).toEqual([conversationId]);
    expect(
      await read(
        w,
        sql`SELECT action, after FROM audit_logs WHERE object_id = ${customerId} ORDER BY action`,
      ),
    ).toEqual([
      {
        action: 'customer.assignee_added',
        after: { userId: saleQ1.userId, kind: 'sale', mode: 'auto' },
      },
      { action: 'customer.created', after: { source: 'manual', withPhone: true } },
    ]);
    // The sweep fills the missing name and photo; nothing was sent.
    expect(
      await read(w, sql`SELECT status FROM zalo_profile_lookups WHERE uid = ${person.uid}`),
    ).toEqual([{ status: 'pending' }]);
    expect(
      await read(w, sql`SELECT id FROM messages WHERE conversation_id = ${conversationId}`),
    ).toEqual([]);
    expect(
      await read(
        w,
        sql`SELECT id FROM outbox_events
          WHERE event_type = ${JOB_EVENT_TYPE} AND payload->>'type' = 'message.send'`,
      ),
    ).toEqual([]);
  });

  it('gives the same conversation for a code confirmed again or twice at once', async () => {
    for (const parallel of [false, true]) {
      const phone = newPhone();
      const code = await ticket(saleQ1, { customerId: null, phone });
      const replies = parallel
        ? await Promise.all([confirm(saleQ1, code), confirm(saleQ1, code)])
        : [await confirm(saleQ1, code), await confirm(saleQ1, code)];
      const [first, second] = replies.map(resultOf);
      expect(second!.conversationId).toBe(first!.conversationId);
      expect(second!.customerId).toBe(first!.customerId);
      expect([first!.created, second!.created].sort()).toEqual([false, true]);
      expect(await holdersOf(phone)).toEqual([first!.customerId]);
      expect(await threadsOf(first!.customerId)).toEqual([first!.conversationId]);
      expect(await salesOf(first!.customerId)).toEqual([saleQ1.userId]);
    }
  }, 30_000);

  it('ends on one customer when two people who see everyone confirm the same phone', async () => {
    const phone = newPhone();
    const person = newPerson();
    const [a, b] = await Promise.all(
      [owner, otherOwner].map((who) => ticket(who, { customerId: null, phone, ...person })),
    );
    const [first, second] = (await Promise.all([confirm(owner, a!), confirm(otherOwner, b!)])).map(
      resultOf,
    );
    expect(second!.conversationId).toBe(first!.conversationId);
    expect(second!.customerId).toBe(first!.customerId);
    expect([first!.created, second!.created].sort()).toEqual([false, true]);
    expect(await holdersOf(phone)).toEqual([first!.customerId]);
    expect(await salesOf(first!.customerId)).toEqual([
      first!.created ? owner.userId : otherOwner.userId,
    ]);
  }, 30_000);

  it('lets one of two sales have the customer; the other hears the phone is taken', async () => {
    const phone = newPhone();
    const person = newPerson();
    const [a, b] = await Promise.all(
      [saleQ1, otherSaleQ1].map((who) => ticket(who, { customerId: null, phone, ...person })),
    );
    const replies = await Promise.all([confirm(saleQ1, a!), confirm(otherSaleQ1, b!)]);
    expect(replies.map((reply) => reply.status).sort()).toEqual([200, 409]);
    const winner = replies[0]!.status === 200 ? 0 : 1;
    expect(codeOf(replies[1 - winner]!)).toBe('409 PHONE_EXISTS');
    const { customerId } = resultOf(replies[winner]!);
    expect(await holdersOf(phone)).toEqual([customerId]);
    expect(await salesOf(customerId)).toEqual([[saleQ1, otherSaleQ1][winner]!.userId]);
  }, 30_000);

  it('uses the customer who already has the globalId when the caller may edit them', async () => {
    const id = await customer(owner);
    const phone = newPhone();
    const person = newPerson();
    await addGlobalId(id, person.globalId!);
    const result = resultOf(
      await confirm(owner, await ticket(owner, { customerId: null, phone, ...person })),
    );
    expect(result).toMatchObject({ customerId: id, created: false });
    expect(await holdersOf(phone)).toEqual([id]);
    expect(await globalIdsOf(id)).toEqual([person.globalId]);
  });

  it.each([
    { name: 'a new thread', hasThread: false },
    { name: 'their older thread', hasThread: true },
  ])(
    'opens $name of the person looked up, not of another uid of the customer',
    async ({ hasThread }) => {
      const id = await customer(owner);
      const otherUid = secret('uid');
      const person = newPerson();
      await addUid(id, otherUid);
      await addUid(id, person.uid);
      const otherThread = await addThread(id, otherUid, 0);
      const older = hasThread ? await addThread(id, person.uid, 3) : null;
      const code = await ticket(owner, { customerId: null, phone: newPhone(), ...person });
      const result = resultOf(await confirm(owner, code));
      expect(result).toMatchObject({ customerId: id, created: false });
      expect(result.conversationId).not.toBe(otherThread);
      if (older !== null) expect(result.conversationId).toBe(older);
      // Not compared as text: a failure would print the uid.
      const [thread] = await read<{ uid: string; accountId: string }>(
        w,
        sql`SELECT thread_id AS uid, channel_account_id::text AS "accountId" FROM conversations
          WHERE id = ${result.conversationId}`,
      );
      expect(thread!.uid === person.uid).toBe(true);
      expect(thread!.accountId).toBe(w.accountS);
      expect((await threadsOf(id)).sort()).toEqual([otherThread, result.conversationId].sort());
    },
  );

  it('opens for a role that sees everyone but sends only to its own customers', async () => {
    const who = await holder({ ...EVERYTHING, 'chat.view': 'assigned', 'chat.send': 'assigned' });
    const code = await ticket(who, { customerId: null, phone: newPhone() });
    const result = resultOf(await confirm(who, code));
    expect(result.created).toBe(true);
    expect(await salesOf(result.customerId)).toEqual([who.userId]);
    expect(await threadsOf(result.customerId)).toEqual([result.conversationId]);
  });

  it('joins an untouched synced stranger to the customer looked up', async () => {
    const phone = newPhone();
    const id = await customer(owner, phone);
    const person = newPerson();
    const stranger = uuidv7();
    await read(
      w,
      sql`INSERT INTO customers (id, tenant_id, source, display_name, provisional)
        VALUES (${stranger}, ${w.tenantId}, 'zalo_sync', 'Nguoi la', true)`,
    );
    await addUid(stranger, person.uid);
    const code = await ticket(owner, { customerId: id, phone, ...person });
    const result = resultOf(await confirm(owner, code));
    expect(result).toMatchObject({ customerId: id, created: false });
    expect(await threadsOf(id)).toEqual([result.conversationId]);
    expect(
      await read(
        w,
        sql`SELECT merged_into_id::text AS "into" FROM customers WHERE id = ${stranger}`,
      ),
    ).toEqual([{ into: id }]);
  });

  it('receives the next message of that person in the same conversation', async () => {
    const person = newPerson();
    const code = await ticket(saleQ1, { customerId: null, phone: newPhone(), ...person });
    const { customerId, conversationId } = resultOf(await confirm(saleQ1, code));
    const { customers } = await counts(w);
    // The message fixture reads only the scope fields; its streams and FakeChannel are unused.
    const scope = { tenantId: w.tenantId, channelAccountId: w.accountS, kind: 'zalo_personal' };
    const event = message(scope as IngestFixture, { threadId: person.uid, senderUid: person.uid });
    await withTenant(w.tenantId, async (tx) =>
      messageHandler(tx, await lockAccount(tx, w.accountS, 'event'), event, {} as never, null),
    );
    expect(
      await read(w, sql`SELECT direction FROM messages WHERE conversation_id = ${conversationId}`),
    ).toEqual([{ direction: 'inbound' }]);
    expect(await threadsOf(customerId)).toEqual([conversationId]);
    expect((await counts(w)).customers).toEqual(customers);
  });
});

describe('two profiles for one person', () => {
  /** A confirm that ends in a conflict: only its audit row and `conflicts` rows are written. */
  async function conflicting(code: string, customerId: string, conflicts: number) {
    const before = await counts(w);
    const audits = (await linkAudits(w)).length;
    const reply = await confirm(owner, code);
    expect(codeOf(reply)).toBe('409 ZALO_IDENTITY_CONFLICT');
    expect(await counts(w)).toEqual({
      ...before,
      audit_logs: Number(before.audit_logs) + 1,
      customer_identity_conflicts: Number(before.customer_identity_conflicts) + conflicts,
    });
    expect((await linkAudits(w)).slice(audits)).toEqual([
      {
        objectId: w.accountS,
        actorId: owner.userId,
        after: { outcome: 'conflict', customerId },
      },
    ]);
  }

  it('records a conflict when the uid belongs to another customer, and merges nothing', async () => {
    const phone = newPhone();
    const [a, b] = [await customer(owner, phone), await customer(owner, newPhone())];
    const person = newPerson();
    await addUid(b, person.uid);
    await conflicting(await ticket(owner, { customerId: a, phone, ...person }), a, 1);
    const pair = [a, b].sort();
    expect(
      await read(
        w,
        sql`SELECT kind, customer_id::text AS a, other_customer_id::text AS b
          FROM customer_identity_conflicts WHERE status = 'open' AND customer_id = ${pair[0]!}`,
      ),
    ).toEqual([{ kind: 'phone', a: pair[0], b: pair[1] }]);
    expect(await threadsOf(a)).toEqual([]);
  });

  it('refuses a customer who already has another globalId, and adds no uid', async () => {
    const phone = newPhone();
    const id = await customer(owner, phone);
    const other = secret('gid');
    await addGlobalId(id, other);
    await conflicting(await ticket(owner, { customerId: id, phone }), id, 0);
    expect(await globalIdsOf(id)).toEqual([other]);
    expect((await identitiesOf(id)).map((row) => row.kind)).toEqual(['phone']);
  });
});

describe('refusals write nothing', () => {
  it('404 with one body for a code of another user or tenant, or an unknown one', async () => {
    const typed = { customerId: null, phone: newPhone() };
    const codes = [
      'A'.repeat(43),
      await ticket(otherOwner, typed),
      await ticket(foreignOwner, typed),
      // Another person's code is not "expired" either.
      await ticket(otherOwner, { ...typed, expiresAt: Date.now() - 1 }),
    ];
    const replies: Reply[] = [];
    for (const code of codes) replies.push(await refused(w, () => confirm(owner, code)));
    for (const reply of replies) {
      expect(codeOf(reply)).toBe('404 NOT_FOUND');
      expect(problemOf(reply)).toEqual(problemOf(replies[0]!));
    }
    // The owner of a code cannot use it in another tenant's host either.
    const across = await refused(foreign, () => confirm(foreignOwner, codes[1]!));
    expect(codeOf(across)).toBe('404 NOT_FOUND');
  });

  it("409 for the caller's own code past its life", async () => {
    const code = await ticket(owner, {
      customerId: null,
      phone: newPhone(),
      expiresAt: Date.now() - 1,
    });
    const reply = await refused(w, () => confirm(owner, code));
    expect(codeOf(reply)).toBe('409 ZALO_LOOKUP_EXPIRED');
  });

  it('409 when the phone left the customer after the lookup', async () => {
    const phone = newPhone();
    const id = await customer(owner, phone);
    const code = await ticket(owner, { customerId: id, phone });
    await read(
      w,
      sql`DELETE FROM customer_identities WHERE customer_id = ${id} AND kind = 'phone'`,
    );
    const gone = await refused(w, () => confirm(owner, code));
    expect(codeOf(gone)).toBe('409 ZALO_LOOKUP_EXPIRED');
    expect(await holdersOf(phone)).toEqual([]);
    // Now someone else's: still about nobody the caller looked up.
    await customer(owner, phone);
    const moved = await refused(w, () => confirm(owner, code));
    expect(codeOf(moved)).toBe('409 ZALO_LOOKUP_EXPIRED');
  });

  it('409 PHONE_EXISTS when the person is a customer the caller may not edit', async () => {
    const id = await customer(owner);
    await assignSale(id, otherSaleQ1.userId);
    const person = newPerson();
    await addGlobalId(id, person.globalId!);
    const code = await ticket(saleQ1, { customerId: null, phone: newPhone(), ...person });
    const reply = await refused(w, () => confirm(saleQ1, code));
    expect(codeOf(reply)).toBe('409 PHONE_EXISTS');
    expect(reply.text).not.toContain(id);
  });

  it.each(['customer.edit', 'chat.send'] as const)(
    '403 once %s was taken away after the lookup',
    async (permission) => {
      const who = await holder(EVERYTHING);
      const code = await ticket(who, { customerId: null, phone: newPhone() });
      await read(
        w,
        sql`DELETE FROM role_permissions WHERE permission_key = ${permission}
          AND role_id IN (SELECT role_id FROM user_branch_roles WHERE user_id = ${who.userId})`,
      );
      const reply = await refused(w, () => confirm(who, code));
      expect(codeOf(reply)).toBe('403 PERMISSION_DENIED');
    },
  );

  it('404 once the customer went to another sale', async () => {
    const phone = newPhone();
    const id = await customer(owner, phone);
    await assignSale(id, saleQ1.userId);
    const code = await ticket(saleQ1, { customerId: id, phone });
    await read(w, sql`DELETE FROM customer_assignees WHERE customer_id = ${id}`);
    await assignSale(id, otherSaleQ1.userId);
    const reply = await refused(w, () => confirm(saleQ1, code));
    expect(codeOf(reply)).toBe('404 NOT_FOUND');
  });

  it("404 once the account left the caller's branch", async () => {
    const phone = newPhone();
    const id = await customer(owner, phone);
    await assignSale(id, saleQ3.userId);
    await linkQ3(w);
    try {
      // While it is linked, the same sale can confirm.
      const typed = await ticket(saleQ3, { customerId: null, phone: newPhone() });
      expect(resultOf(await confirm(saleQ3, typed)).created).toBe(true);
    } finally {
      await unlinkQ3(w);
    }
    const codes = [
      await ticket(saleQ3, { customerId: id, phone }),
      await ticket(saleQ3, { customerId: null, phone: newPhone() }),
    ];
    for (const code of codes)
      expect(codeOf(await refused(w, () => confirm(saleQ3, code)))).toBe('404 NOT_FOUND');
  });

  it('409 on an account that needs a new QR scan, the new customer rolled back', async () => {
    const t = await mbWorld(`confirm-http-qr-${Date.now()}`);
    bindHost(t.host, t.tenantId);
    const boss = await staff(t, 'chain', 'owner');
    await read(
      t,
      sql`UPDATE channel_accounts SET session_state = 'qr_required' WHERE id = ${t.accountS}`,
    );
    const code = await ticket(boss, { customerId: null, phone: newPhone() });
    const reply = await refused(t, () => confirm(boss, code));
    expect(codeOf(reply)).toBe('409 CHANNEL_ACCOUNT_DISCONNECTED');
  }, 60_000);

  it('400 for an invalid body, a client customerId or uid included', async () => {
    const lookupId = await ticket(owner, { customerId: null, phone: newPhone() });
    const bodies = [
      {},
      { lookupId: 'short' },
      { lookupId, customerId: uuidv7() },
      { lookupId, uid: 'uid-from-client' },
      { lookupId, fullName: '' },
    ];
    for (const body of bodies) {
      const reply = await refused(w, () => post(owner, '/customers/zalo-lookups/confirm', body));
      expect(codeOf(reply)).toBe('400 BAD_REQUEST');
    }
  });
});
