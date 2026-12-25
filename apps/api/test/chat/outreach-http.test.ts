// S34-01b (US-CUS-21; permissions.md §7.1 item 2i; CLAUDE.md invariants 1, 2, 5, 6): the two
// customer routes over real HTTP (guards, service, RLS as spa_app). The repository cases are in
// outreach.repository.test.ts. No Zalo call: opening sends nothing, a message is only queued.
import {
  customerZaloAccountListSchema,
  openCustomerConversationResultSchema,
  type Permission,
} from '@spamkt/shared';
import { type SQL, sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closeDatabase, withTenant } from '../../src/platform/db/index.js';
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

let server: Server;
let w: MbWorld;
let foreign: MbWorld;
let owner: Actor, managerQ1: Actor, saleQ1: Actor, otherSaleQ1: Actor;
/** Every uid seeded here: no response may contain one. */
const uids: string[] = [];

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
  w = await mbWorld(`outreach-http-${Date.now()}`);
  foreign = await mbWorld(`outreach-http-b-${Date.now()}`);
  for (const t of [w, foreign]) bindHost(t.host, t.tenantId);
  owner = await staff(w, 'chain', 'owner');
  managerQ1 = await staff(w, 'q1', 'manager');
  saleQ1 = await staff(w, 'q1', 'sale');
  otherSaleQ1 = await staff(w, 'q1', 'sale');
  server = await startServer();
}, 120_000);
afterAll(async () => {
  await server?.app.close();
  await closeDatabase();
});

/** One request; checks on every response that no seeded uid leaves the server. */
async function request(who: Actor, method: 'GET' | 'POST', path: string, body?: unknown) {
  const reply = await send(server.port, method, `${who.t.host}:${server.port}`, path, {
    headers: { authorization: `Bearer ${who.token}` },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  for (const uid of uids) expect(reply.text).not.toContain(uid);
  return reply;
}
const list = (who: Actor, customerId: string) =>
  request(who, 'GET', `/customers/${customerId}/zalo-accounts`);
const openWith = (who: Actor, customerId: string, body: unknown) =>
  request(who, 'POST', `/customers/${customerId}/conversations`, body);
const open = (who: Actor, customerId: string, channelAccountId: string) =>
  openWith(who, customerId, { channelAccountId });

const itemsOf = (reply: Reply) => {
  expect(reply.status).toBe(200);
  expect(reply.headers['cache-control']).toBe('no-store');
  return customerZaloAccountListSchema.parse(json(reply.text)).items;
};
const openedOf = (reply: Reply) => {
  expect(reply.status).toBe(200);
  expect(reply.headers['cache-control']).toBe('no-store');
  return openCustomerConversationResultSchema.parse(json(reply.text)).conversationId;
};
/** The problem body without its per-request id. */
const problemOf = (reply: Reply) => {
  const body = json(reply.text);
  delete body.requestId;
  return body;
};

const read = async <R extends Record<string, unknown>>(t: MbWorld, query: SQL) =>
  withTenant(t.tenantId, async (tx) => (await tx.execute<R>(query)).rows);
async function customer(t: MbWorld, mergedInto: string | null = null): Promise<string> {
  const id = uuidv7();
  await read(
    t,
    sql`INSERT INTO customers (id, tenant_id, source, full_name, merged_into_id, merged_at)
      VALUES (${id}, ${t.tenantId}, 'manual', 'Khach mo hoi thoai', ${mergedInto},
        ${mergedInto === null ? null : new Date()})`,
  );
  return id;
}
/** A fresh customer with a zalo_uid identity on `account` (reach `known`). */
async function known(t: MbWorld, account: string): Promise<string> {
  const id = await customer(t);
  const uid = `uid-${uuidv7()}`;
  uids.push(uid);
  await read(
    t,
    sql`INSERT INTO customer_identities (id, tenant_id, customer_id, kind, channel_account_id, value)
      VALUES (${uuidv7()}, ${t.tenantId}, ${id}, 'zalo_uid', ${account}, ${uid})`,
  );
  return id;
}
const assignSale = (customerId: string, userId: string) =>
  read(
    w,
    sql`INSERT INTO customer_assignees (tenant_id, customer_id, user_id, kind)
      VALUES (${w.tenantId}, ${customerId}, ${userId}, 'sale')`,
  );
const threadsOf = async (t: MbWorld, customerId: string) =>
  (
    await read<{ id: string }>(
      t,
      sql`SELECT id::text FROM conversations WHERE customer_id = ${customerId}`,
    )
  ).map((row) => row.id);
const threadCount = async (t: MbWorld) =>
  (await read<{ n: number }>(t, sql`SELECT count(*)::int AS n FROM conversations`))[0]!.n;

describe('opening a Zalo conversation from a customer', () => {
  it('lists a known account, opens its thread and then lists the thread', async () => {
    const id = await known(w, w.accountS);
    const accountS = async () =>
      itemsOf(await list(owner, id)).find((item) => item.channelAccountId === w.accountS);
    expect(await accountS()).toMatchObject({ reach: 'known', conversationId: null });
    const conversationId = openedOf(await open(owner, id, w.accountS));
    expect(await accountS()).toMatchObject({ reach: 'conversation', conversationId });
    expect((await request(owner, 'GET', `/conversations/${conversationId}`)).status).toBe(200);
  });

  it('answers a double click with one thread', async () => {
    const id = await known(w, w.accountS);
    const replies = await Promise.all([open(owner, id, w.accountS), open(owner, id, w.accountS)]);
    const [first, second] = replies.map(openedOf);
    expect(second).toBe(first);
    expect(await threadsOf(w, id)).toEqual([first]);
  });

  it('lets a Sale open and message their own customer', async () => {
    const id = await known(w, w.accountS);
    await assignSale(id, saleQ1.userId);
    const conversationId = openedOf(await open(saleQ1, id, w.accountS));
    const sent = await request(saleQ1, 'POST', `/conversations/${conversationId}/messages`, {
      externalMessageId: uuidv7(),
      text: 'Chao chi, em la tu van cua spa',
    });
    expect(sent.status).toBe(202);
  });
});

describe('permissions and scope', () => {
  it('needs customer.view and chat.send: 403 on both routes, also for a random id', async () => {
    const id = await known(w, w.accountS);
    const noView = await holder({ 'chat.view': 'all', 'chat.send': 'all' });
    const onlyView = await holder({ 'customer.view': 'all' });
    for (const who of [noView, onlyView]) {
      for (const target of [id, uuidv7()]) {
        expect(codeOf(await list(who, target))).toBe('403 PERMISSION_DENIED');
        expect(codeOf(await open(who, target, w.accountS))).toBe('403 PERMISSION_DENIED');
      }
    }
    expect(await threadsOf(w, id)).toEqual([]);
  });

  it("hides another Sale's customer", async () => {
    const id = await known(w, w.accountS);
    await assignSale(id, otherSaleQ1.userId);
    expect(codeOf(await list(saleQ1, id))).toBe('404 NOT_FOUND');
    expect(codeOf(await open(saleQ1, id, w.accountS))).toBe('404 NOT_FOUND');
    expect(await threadsOf(w, id)).toEqual([]);
  });

  it('hides an account of another branch', async () => {
    const id = await known(w, w.accountR);
    const listed = itemsOf(await list(managerQ1, id)).map((item) => item.channelAccountId);
    expect(listed.sort()).toEqual([w.accountQ1, w.accountS].sort());
    expect(codeOf(await open(managerQ1, id, w.accountR))).toBe('404 NOT_FOUND');
    expect(await threadsOf(w, id)).toEqual([]);
  });

  it('follows a branch link removed between two requests', async () => {
    const t = await mbWorld(`outreach-http-link-${Date.now()}`);
    bindHost(t.host, t.tenantId);
    const managerQ3 = await staff(t, 'q3', 'manager');
    const id = await known(t, t.accountS);
    const listed = async () =>
      itemsOf(await list(managerQ3, id)).map((item) => item.channelAccountId);
    await linkQ3(t);
    openedOf(await open(managerQ3, id, t.accountS));
    expect(await listed()).toContain(t.accountS);
    await unlinkQ3(t);
    expect(codeOf(await open(managerQ3, id, t.accountS))).toBe('404 NOT_FOUND');
    expect(await listed()).toEqual([t.accountR]);
  }, 60_000);

  it('answers another tenant exactly as a random id and writes nothing', async () => {
    const own = await known(w, w.accountS);
    const theirs = await known(foreign, foreign.accountS);
    const before = [await threadCount(w), await threadCount(foreign)];
    const pairs = [
      [await list(owner, theirs), await list(owner, uuidv7())],
      [await open(owner, theirs, w.accountS), await open(owner, uuidv7(), w.accountS)],
      [await open(owner, own, foreign.accountS), await open(owner, own, uuidv7())],
    ] as const;
    for (const [reply, random] of pairs) {
      expect(codeOf(reply)).toBe('404 NOT_FOUND');
      expect(problemOf(reply)).toEqual(problemOf(random));
    }
    expect([await threadCount(w), await threadCount(foreign)]).toEqual(before);
  });

  it('answers 404 for a malformed id and a merged customer', async () => {
    const merged = await customer(w, await known(w, w.accountS));
    for (const id of ['not-a-uuid', merged]) {
      expect(codeOf(await list(owner, id))).toBe('404 NOT_FOUND');
      expect(codeOf(await open(owner, id, w.accountS))).toBe('404 NOT_FOUND');
    }
  });
});

describe('refused openings', () => {
  it('refuses an invalid body, a client uid included', async () => {
    const id = await known(w, w.accountS);
    const bodies = [
      {},
      { channelAccountId: 'not-a-uuid' },
      { channelAccountId: w.accountS, uid: 'uid-from-client' },
    ];
    for (const body of bodies)
      expect(codeOf(await openWith(owner, id, body))).toBe('400 BAD_REQUEST');
    expect(await threadsOf(w, id)).toEqual([]);
  });

  it('409 when the customer is unknown on the account', async () => {
    const id = await known(w, w.accountQ1);
    const item = itemsOf(await list(owner, id)).find((i) => i.channelAccountId === w.accountS);
    expect(item).toMatchObject({ reach: 'unknown', conversationId: null });
    expect(codeOf(await open(owner, id, w.accountS))).toBe('409 ZALO_IDENTITY_UNKNOWN');
    expect(await threadsOf(w, id)).toEqual([]);
  });

  it('409 for a new thread on an account that needs a new QR scan', async () => {
    const t = await mbWorld(`outreach-http-qr-${Date.now()}`);
    bindHost(t.host, t.tenantId);
    const boss = await staff(t, 'chain', 'owner');
    const id = await known(t, t.accountS);
    await read(
      t,
      sql`UPDATE channel_accounts SET session_state = 'qr_required' WHERE id = ${t.accountS}`,
    );
    const item = itemsOf(await list(boss, id)).find((i) => i.channelAccountId === t.accountS);
    expect(item).toMatchObject({ reach: 'known', needsReconnect: true });
    expect(codeOf(await open(boss, id, t.accountS))).toBe('409 CHANNEL_ACCOUNT_DISCONNECTED');
    expect(await threadsOf(t, id)).toEqual([]);
  }, 60_000);
});
