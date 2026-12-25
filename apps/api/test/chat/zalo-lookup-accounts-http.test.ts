// S34-03a (US-CUS-22; permissions.md §7.1 item 2j; CLAUDE.md invariants 1, 2, 3, 5): the Zalo
// accounts a typed phone may be looked up on, over real HTTP (guards, service, RLS as spa_app).
// Read only: no Zalo call, no lookup spent.
import { customerZaloLookupAccountListSchema, type Permission } from '@spamkt/shared';
import { sql, type SQL } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closeDatabase, withTenant } from '../../src/platform/db/index.js';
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
const PATH = '/customers/zalo-lookups/accounts';
/** Everything a lookup of a typed phone needs. */
const GRANTS = {
  'customer.view': 'all',
  'customer.edit': 'all',
  'chat.view': 'branch',
  'chat.send': 'branch',
} as const satisfies Partial<Record<Permission, Scope>>;

let server: Server;
let w: MbWorld;
let foreign: MbWorld;
let owner: Actor, foreignOwner: Actor, saleQ1: Actor;

const signIn = async (t: MbWorld, userId: string): Promise<Actor> => ({
  t,
  userId,
  token: (await openSession(t.tenantId, userId)).token,
});
async function holder(grants: Partial<Record<Permission, Scope>>, loc: 'chain' | 'q1' = 'chain') {
  const rows = Object.entries(grants).map(([permission, scope]) => ({
    permission: permission as Permission,
    scope,
  }));
  const roleId = await addRoleWithGrants(w, rows);
  return { roleId, actor: await signIn(w, await addRoleHolder(w, roleId, loc)) };
}
const run = (t: MbWorld, query: SQL) => withTenant(t.tenantId, (tx) => tx.execute(query));

beforeAll(async () => {
  w = await mbWorld(`lookup-accounts-${Date.now()}`);
  foreign = await mbWorld(`lookup-accounts-b-${Date.now()}`);
  for (const t of [w, foreign]) bindHost(t.host, t.tenantId);
  owner = await signIn(w, await addStaff(w, [{ loc: 'chain', role: 'owner' }]));
  foreignOwner = await signIn(foreign, await addStaff(foreign, [{ loc: 'chain', role: 'owner' }]));
  saleQ1 = await signIn(w, await addStaff(w, [{ loc: 'q1', role: 'sale' }]));
  server = await startServer();
}, 120_000);
afterAll(async () => {
  await server?.app.close();
  await closeDatabase();
});

const get = (who: Actor): Promise<Reply> =>
  send(server.port, 'GET', `${who.t.host}:${server.port}`, PATH, {
    headers: { authorization: `Bearer ${who.token}` },
  });
async function items(who: Actor) {
  const reply = await get(who);
  expect(reply.status, reply.text).toBe(200);
  expect(reply.headers['cache-control']).toBe('no-store');
  return customerZaloLookupAccountListSchema.parse(json(reply.text)).items;
}
const ids = async (who: Actor) => (await items(who)).map((item) => item.channelAccountId);
async function refused(who: Actor) {
  const reply = await get(who);
  expect(codeOf(reply), reply.text).toBe('403 PERMISSION_DENIED');
}

describe('GET /customers/zalo-lookups/accounts', () => {
  it('lists every account of the tenant for the owner, three keys each', async () => {
    const list = await items(owner);
    expect(list.map((item) => item.channelAccountId)).toEqual(
      expect.arrayContaining([w.accountS, w.accountR]),
    );
    for (const item of list)
      expect(Object.keys(item).sort()).toEqual([
        'channelAccountId',
        'displayName',
        'needsReconnect',
      ]);
  });

  it('lists only the accounts of their branch for a sale', async () => {
    const list = await ids(saleQ1);
    expect(list).toContain(w.accountS);
    expect(list).not.toContain(w.accountR);
  });

  it('leaves out an account only the queue reaches', async () => {
    const { actor } = await holder(
      { ...GRANTS, 'chat.send': 'assigned', 'chat.queue': 'all' },
      'q1',
    );
    const list = await ids(actor);
    expect(list).toContain(w.accountS);
    expect(list).not.toContain(w.accountR);
  });

  it.each([
    ['chat.send', ['chat.send']],
    ['customer.edit', ['customer.edit']],
    ['a chat read permission', ['chat.view']],
  ] as const)('403 without %s', async (_name, missing) => {
    const grants: Partial<Record<Permission, Scope>> = { ...GRANTS };
    for (const permission of missing) delete grants[permission];
    await refused((await holder(grants)).actor);
  });

  it('403 when customer.view is branch only', async () => {
    await refused((await holder({ ...GRANTS, 'customer.view': 'branch' })).actor);
  });

  it('403 right after the permission is taken away', async () => {
    const { roleId, actor } = await holder(GRANTS);
    expect(await ids(actor)).toContain(w.accountS);
    await run(
      w,
      sql`DELETE FROM role_permissions WHERE role_id = ${roleId} AND permission_key = 'chat.send'`,
    );
    await refused(actor);
  });

  it("never lists another tenant's account", async () => {
    const list = await ids(foreignOwner);
    expect(list).toContain(foreign.accountS);
    expect(list).not.toContain(w.accountS);
    expect(list).not.toContain(w.accountR);
  });

  // The two cases below change the foreign tenant's accounts: keep them after the tenant one.
  it('flags an account that needs a new QR scan', async () => {
    await run(
      foreign,
      sql`UPDATE channel_accounts SET session_state = 'qr_required' WHERE id = ${foreign.accountS}`,
    );
    const item = (await items(foreignOwner)).find((i) => i.channelAccountId === foreign.accountS);
    expect(item?.needsReconnect).toBe(true);
  });

  it('leaves out a removed account', async () => {
    await run(
      foreign,
      sql`UPDATE channel_accounts SET lifecycle = 'removed', desired_state = 'stopped',
          removed_at = now() WHERE id = ${foreign.accountR}`,
    );
    expect(await ids(foreignOwner)).not.toContain(foreign.accountR);
  });

  it('401 without a token', async () => {
    const reply = await send(server.port, 'GET', `${w.host}:${server.port}`, PATH, {});
    expect(reply.status, reply.text).toBe(401);
  });
});
