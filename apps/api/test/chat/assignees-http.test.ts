// S3-06b: the assignee API over HTTP (Compose only; US-INB-10; permissions.md §2 chat.assign, §5,
// §7.1 items 2b and 6, §8; erd.md decisions 11, 21, 22). Four permission cases per route (real
// system roles), eligibility (422), PK without kind (200 / 409), transfer atomicity, the queue
// after a change, Q-36 (a customer with 1-1 threads in two branches), groups, two managers at once,
// and no staff phone/email in a response, no staff or customer name or staff phone in an
// audit/outbox row or the API log.
// S3-17b (brainstorm §3.2; permissions.md §7.1 item 2b, §8): the display flag canAssign on the
// list and GET …/assignees/candidates (chat.assign, the scope of the write routes; a suggestion,
// the POST 422 stays the final check): four cases, who is suggested, q escaping, at most 20.
import type { AddressInfo } from 'node:net';
import { createLogger } from '@spamkt/logger';
import {
  ASSIGNEE_CANDIDATES_MAX,
  assigneeCandidateListSchema,
  assigneeListSchema,
  assigneeSchema,
} from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app.module.js';
import {
  branches,
  rolePermissions,
  roles,
  userBranchRoles,
  users,
} from '../../src/db/schema/index.js';
import { createChannelAccount } from '../../src/modules/channel/channel-account.repository.js';
import { seedSystemRoles } from '../../src/modules/rbac/seed-system-roles.js';
import { closeDatabase, withTenant } from '../../src/platform/db/index.js';
import { asOwnerTenant } from '../support/bare-tenant-fixture.js';
import { send } from '../support/http.js';
import {
  codeOf,
  config,
  json,
  signedIn,
  type Server,
  type SignedIn,
} from '../support/session-http.js';
import { createTestTenant } from '../support/tenant-fixture.js';

const hostA = `assign-a-${uuidv7()}.spa.localhost`;
const CUSTOMER_NAME = `Khach Hang ${uuidv7()}`;
const logs: string[] = [];
const names: Record<string, string> = {};
let server: Server;
let ta: string;
let tb: string;
let B: string;
let C: string;
let accB: string;
let accC: string;
let accT2: string;
type Key =
  | 'owner'
  | 'mgrB'
  | 'mgrC'
  | 'saleB1'
  | 'saleB2'
  | 'techB'
  | 'saleC'
  | 'techC'
  | 'disabled'
  | 'noRole'
  | 'queueOnly'
  | 'ownerT2'
  | 'mgrB2'
  | 'viewOnly'
  | 'pct';
let u: Record<Key, SignedIn>;
let foreign: { id: string; customerId: string };
let saleRole: string;

async function branch(tenantId: string, name: string) {
  const id = uuidv7();
  await withTenant(tenantId, (tx) => tx.insert(branches).values({ id, tenantId, name }));
  return id;
}
async function account(tenantId: string, branchId: string, userId: string) {
  const made = await withTenant(tenantId, (tx) =>
    createChannelAccount(tx, { tenantId, branchId, kind: 'zalo_personal', createdBy: userId }, 10),
  );
  if (!made.ok) throw new Error('FIXTURE_ACCOUNT_REFUSED');
  await withTenant(tenantId, (tx) =>
    tx.execute(sql`UPDATE channel_accounts SET session_state = 'connected' WHERE id = ${made.id}`),
  );
  return made.id;
}
/** A 1-1 conversation (a new customer unless `customerId`) or a group of `branchId`. */
async function conversation(
  tenantId: string,
  branchId: string,
  accountId: string,
  opts: { customerId?: string; group?: boolean } = {},
) {
  const id = uuidv7();
  const customerId = opts.group ? null : (opts.customerId ?? uuidv7());
  await withTenant(tenantId, async (tx) => {
    if (customerId !== null && opts.customerId === undefined) {
      await tx.execute(sql`INSERT INTO customers (id, tenant_id, source,
          display_name) VALUES (${customerId}, ${tenantId}, 'zalo', ${CUSTOMER_NAME})`);
    }
    await tx.execute(sql`INSERT INTO conversations (id, tenant_id, branch_id, channel_account_id,
        customer_id, thread_type, thread_id, status, status_at, last_message_at)
      VALUES (${id}, ${tenantId}, ${branchId}, ${accountId}, ${customerId},
        ${opts.group ? 'group' : 'user'}, ${`thr-${uuidv7()}`}, 'new', now(), now())`);
  });
  return { id, customerId: customerId! };
}
/** Assignee rows written as the schema owner (fixture), as outbound-http.test.ts does. */
async function assign(tenantId: string, customerId: string, userId: string, kind = 'sale') {
  await asOwnerTenant(tenantId, (client) =>
    client.query(
      'INSERT INTO customer_assignees (tenant_id, customer_id, user_id, kind) VALUES ($1, $2, $3, $4)',
      [tenantId, customerId, userId, kind],
    ),
  );
}
const qB = () => conversation(ta, B, accB);
async function assignedB(...rows: [Key, string?][]) {
  const conv = await qB();
  for (const [key, kind] of rows) await assign(ta, conv.customerId, u[key].userId, kind);
  return conv;
}

async function call(method: string, path: string, actor: SignedIn, body?: unknown) {
  return send(server.port, method, `${hostA}:${server.port}`, path, {
    lines: [['authorization', `Bearer ${actor.token}`]],
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}
const base = (conv: string) => `/conversations/${conv}/assignees`;
const list = (conv: string, actor: SignedIn) => call('GET', base(conv), actor);
const add = (conv: string, actor: SignedIn, body: unknown) => call('POST', base(conv), actor, body);
const remove = (conv: string, actor: SignedIn, userId: string) =>
  call('DELETE', `${base(conv)}/${userId}`, actor);
const transfer = (conv: string, actor: SignedIn, userId: string, body: unknown) =>
  call('POST', `${base(conv)}/${userId}/transfer`, actor, body);

function problemOf(text: string) {
  const problem = json(text);
  delete problem.requestId;
  delete problem.instance;
  return problem;
}
/** Same 404 body (route pattern aside) for out of scope, another tenant's, unknown, malformed. */
function sameMisses(replies: { status: number; text: string; headers: object }[]) {
  for (const reply of replies) expect(codeOf(reply)).toBe('404 NOT_FOUND');
  const first = problemOf(replies[0]!.text);
  for (const reply of replies) expect(problemOf(reply.text)).toEqual(first);
}

async function rowsOf(customerId: string) {
  return withTenant(ta, async (tx) => {
    const assignees = await tx.execute<{ userId: string; kind: string; assignedBy: string | null }>(
      sql`SELECT user_id AS "userId", kind, assigned_by AS "assignedBy" FROM customer_assignees
        WHERE customer_id = ${customerId} ORDER BY created_at, user_id`,
    );
    const events = await tx.execute<Record<string, unknown>>(
      sql`SELECT user_id AS "userId", kind, action, source, actor_user_id AS "actorUserId",
          conversation_id AS "conversationId"
        FROM customer_assignee_events WHERE customer_id = ${customerId} ORDER BY created_at, id`,
    );
    const audits = await tx.execute<Record<string, unknown>>(
      sql`SELECT action, actor_id AS "actorId", before, after FROM audit_logs
        WHERE object_id = ${customerId} AND action LIKE 'customer.assignee_%'
        ORDER BY created_at, id`,
    );
    const outbox = await tx.execute<{ payload: Record<string, unknown> }>(
      sql`SELECT payload FROM outbox_events WHERE event_type = 'customer.assignees_changed'
        AND payload->>'customerId' = ${customerId} ORDER BY created_at, id`,
    );
    return {
      assignees: assignees.rows,
      events: events.rows,
      audits: audits.rows,
      outbox: outbox.rows.map((r) => r.payload),
    };
  });
}
async function unassignedIdsOf(actor: SignedIn) {
  const reply = await call('GET', '/conversations?queue=unassigned&limit=50', actor);
  expect(reply.status).toBe(200);
  return (json(reply.text) as { items: { id: string }[] }).items.map((i) => i.id);
}

beforeAll(async () => {
  ta = await createTestTenant(`Assign A ${uuidv7()}`);
  tb = await createTestTenant(`Assign B ${uuidv7()}`);
  const keys: Key[] = [
    'owner',
    'mgrB',
    'mgrC',
    'saleB1',
    'saleB2',
    'techB',
    'saleC',
    'techC',
    'disabled',
    'noRole',
    'queueOnly',
    'ownerT2',
    'mgrB2',
    'viewOnly',
    'pct',
  ];
  const entries: [Key, SignedIn][] = [];
  for (const key of keys) {
    // S3-17b: `pct` carries the LIKE wildcards literally (q escaping).
    names[key] = key === 'pct' ? `Nhan Vien 50%_off ${uuidv7()}` : `Nhan Vien ${key} ${uuidv7()}`;
    entries.push([key, await signedIn(key === 'ownerT2' ? tb : ta, names[key])]);
  }
  u = Object.fromEntries(entries) as Record<Key, SignedIn>;
  [B, C] = [await branch(ta, 'Assign B'), await branch(ta, 'Assign C')];
  const T2 = await branch(tb, 'Assign T2');
  await withTenant(ta, async (tx) => {
    const ids = await seedSystemRoles(tx, ta);
    const queueRole = uuidv7();
    await tx.insert(roles).values({ id: queueRole, tenantId: ta, name: `Queue only ${queueRole}` });
    await tx.insert(rolePermissions).values({
      tenantId: ta,
      roleId: queueRole,
      permissionKey: 'chat.queue',
      scope: 'branch',
    });
    // S3-17b: a custom role with chat.view only (no chat.assign).
    const viewRole = uuidv7();
    await tx.insert(roles).values({ id: viewRole, tenantId: ta, name: `View only ${viewRole}` });
    await tx.insert(rolePermissions).values({
      tenantId: ta,
      roleId: viewRole,
      permissionKey: 'chat.view',
      scope: 'branch',
    });
    saleRole = ids.sale;
    const plan: [Key, string, string | null][] = [
      ['owner', ids.owner, null],
      ['mgrB', ids.manager, B],
      ['mgrC', ids.manager, C],
      ['saleB1', ids.sale, B],
      ['saleB2', ids.sale, B],
      ['techB', ids.technician, B],
      ['saleC', ids.sale, C],
      ['techC', ids.technician, C],
      ['disabled', ids.sale, B],
      ['queueOnly', queueRole, B],
      ['mgrB2', ids.manager, B],
      ['viewOnly', viewRole, B],
      ['pct', ids.sale, B],
    ];
    for (const [key, roleId, branchId] of plan) {
      await tx
        .insert(userBranchRoles)
        .values({ tenantId: ta, userId: u[key].userId, roleId, branchId });
    }
  });
  await withTenant(tb, async (tx) => {
    const ids = await seedSystemRoles(tx, tb);
    await tx
      .insert(userBranchRoles)
      .values({ tenantId: tb, userId: u.ownerT2.userId, roleId: ids.owner, branchId: null });
  });
  await asOwnerTenant(ta, (client) =>
    client.query(
      "UPDATE users SET status = 'disabled', disabled_at = now() WHERE tenant_id = $1 AND id = $2",
      [ta, u.disabled.userId],
    ),
  );
  accB = await account(ta, B, u.owner.userId);
  accC = await account(ta, C, u.owner.userId);
  accT2 = await account(tb, T2, u.ownerT2.userId);
  foreign = await conversation(tb, T2, accT2);
  await assign(tb, foreign.customerId, u.ownerT2.userId);
  const destination = { write: (line: string) => void logs.push(line) };
  const app = await createApp(config, createLogger('debug', destination), [], {
    tenantResolver: {
      resolve: async (req) => {
        if ((req.headers.host ?? '').startsWith(hostA)) return ta;
        throw new Error('UNKNOWN_TEST_HOST');
      },
    },
  });
  await app.listen(0, '127.0.0.1');
  server = { app, port: (app.getHttpServer().address() as AddressInfo).port };
}, 60_000);
afterAll(async () => {
  await server?.app.close();
  await closeDatabase();
});

describe('GET /conversations/:id/assignees', () => {
  it('four cases: 200 in scope, 403 without chat.view, 404 out of scope / other tenant', async () => {
    const aB = await assignedB(['saleB1']);
    const ok = await list(aB.id, u.mgrB);
    expect(ok.status).toBe(200);
    expect(ok.headers['cache-control']).toBe('no-store');
    const body = assigneeListSchema.parse(json(ok.text));
    expect(body.items).toEqual([
      {
        userId: u.saleB1.userId,
        name: names.saleB1,
        kind: 'sale',
        mode: 'auto',
        assignedAt: expect.any(String),
      },
    ]);
    // The assignee reads it too (chat.view assigned).
    expect((await list(aB.id, u.saleB1)).status).toBe(200);
    expect(codeOf(await list(aB.id, u.queueOnly))).toBe('403 PERMISSION_DENIED');
    const misses = [
      await list(aB.id, u.saleB2),
      await list(aB.id, u.mgrC),
      await list(foreign.id, u.owner),
      await list(uuidv7(), u.owner),
      await list('not-a-uuid', u.owner),
    ];
    sameMisses(misses);
    for (const miss of misses) expect(miss.headers['cache-control']).toBe('no-store');
  });

  it('a group conversation in scope has no assignee: 200 with an empty list', async () => {
    const group = await conversation(ta, B, accB, { group: true });
    const reply = await list(group.id, u.mgrB);
    expect(reply.status).toBe(200);
    expect(assigneeListSchema.parse(json(reply.text))).toEqual({ items: [], canAssign: false });
  });

  // S3-17b: canAssign = chat.assign and findAssignTarget (the write routes' scope, Q-36 default).
  it('canAssign: owner and the manager of the branch true; assignee, chat.view only false', async () => {
    const aB = await assignedB(['saleB1']);
    const flag = async (actor: SignedIn) => {
      const reply = await list(aB.id, actor);
      expect(reply.status).toBe(200);
      return assigneeListSchema.parse(json(reply.text)).canAssign;
    };
    expect(await flag(u.owner)).toBe(true);
    expect(await flag(u.mgrB)).toBe(true);
    expect(await flag(u.mgrB2)).toBe(true);
    expect(await flag(u.saleB1)).toBe(false);
    expect(await flag(u.viewOnly)).toBe(false);
    // The manager of another branch does not see it at all (no other permission reaches it).
    expect(codeOf(await list(aB.id, u.mgrC))).toBe('404 NOT_FOUND');
  });

  it('canAssign: false for a manager when the customer has a 1-1 thread out of their chat.assign (Q-36)', async () => {
    const inB = await qB();
    await conversation(ta, C, accC, { customerId: inB.customerId });
    const mgr = await list(inB.id, u.mgrB);
    expect(mgr.status).toBe(200);
    expect(assigneeListSchema.parse(json(mgr.text)).canAssign).toBe(false);
    const owner = await list(inB.id, u.owner);
    expect(assigneeListSchema.parse(json(owner.text)).canAssign).toBe(true);
  });
});

// S3-17b: candidates = active staff with a role at the branch or chain-wide, own chat.view, not
// yet an assignee; id + name only, by name, at most 20. Final eligibility: the POST (422).
describe('GET /conversations/:id/assignees/candidates', () => {
  const candidates = (conv: string, actor: SignedIn, query = '') =>
    call('GET', `${base(conv)}/candidates${query}`, actor);
  const idsOf = (text: string) =>
    assigneeCandidateListSchema
      .parse(json(text))
      .items.map((i) => i.userId)
      .sort();

  it('suggests active staff of the branch with chat.view who are not assignees yet', async () => {
    const aB = await assignedB(['saleB1']);
    const reply = await candidates(aB.id, u.mgrB);
    expect(reply.status).toBe(200);
    expect(reply.headers['cache-control']).toBe('no-store');
    const body = assigneeCandidateListSchema.parse(json(reply.text));
    for (const item of body.items) expect(Object.keys(item).sort()).toEqual(['name', 'userId']);
    const included: Key[] = ['owner', 'mgrB', 'mgrB2', 'saleB2', 'techB', 'viewOnly', 'pct'];
    expect(idsOf(reply.text)).toEqual(included.map((k) => u[k].userId).sort());
    for (const key of included) {
      expect(body.items.find((i) => i.userId === u[key].userId)?.name).toBe(names[key]);
    }
    // Excluded: assigned, disabled, a role only at C, no role, no chat.view, another tenant.
    const excluded: Key[] = [
      'saleB1',
      'disabled',
      'mgrC',
      'saleC',
      'techC',
      'noRole',
      'queueOnly',
      'ownerT2',
    ];
    for (const key of excluded) {
      expect(reply.text, key).not.toContain(u[key].userId);
    }
    expect(reply.text).not.toContain(CUSTOMER_NAME);
  });

  it('q filters by name, LIKE wildcards literal; 400 on an unknown key or a q over 100', async () => {
    const conv = await qB();
    // A part of the name (its uuid), so no full staff name reaches the request log (leaks below).
    const part = names.saleB2!.split(' ').at(-1)!.toUpperCase();
    const byName = await candidates(conv.id, u.mgrB, `?q=${part}`);
    expect(idsOf(byName.text)).toEqual([u.saleB2.userId]);
    const wildcards = await candidates(conv.id, u.mgrB, `?q=${encodeURIComponent('%_')}`);
    expect(idsOf(wildcards.text)).toEqual([u.pct.userId]);
    const underscore = await candidates(conv.id, u.mgrB, '?q=_');
    expect(idsOf(underscore.text)).toEqual([u.pct.userId]);
    expect(idsOf((await candidates(conv.id, u.mgrB, '?q=')).text)).toContain(u.saleB2.userId);
    expect(codeOf(await candidates(conv.id, u.mgrB, '?foo=1'))).toBe('400 BAD_REQUEST');
    expect(codeOf(await candidates(conv.id, u.mgrB, `?q=${'a'.repeat(101)}`))).toBe(
      '400 BAD_REQUEST',
    );
  });

  it('at most 20, ordered by name', async () => {
    const D = await branch(ta, 'Assign D');
    const accD = await account(ta, D, u.owner.userId);
    const conv = await conversation(ta, D, accD);
    const tag = uuidv7();
    const made: string[] = [];
    await withTenant(ta, async (tx) => {
      for (let i = 1; i <= ASSIGNEE_CANDIDATES_MAX + 2; i++) {
        const id = uuidv7();
        const fullName = `Ung Vien ${tag} ${String(i).padStart(2, '0')}`;
        await tx.insert(users).values({
          id,
          tenantId: ta,
          fullName,
          email: `${id}@spa.vn`,
          status: 'active',
        });
        await tx
          .insert(userBranchRoles)
          .values({ tenantId: ta, userId: id, roleId: saleRole, branchId: D });
        made.push(id);
      }
    });
    const reply = await candidates(conv.id, u.owner, `?q=${encodeURIComponent(`Ung Vien ${tag}`)}`);
    expect(reply.status).toBe(200);
    const { items } = assigneeCandidateListSchema.parse(json(reply.text));
    expect(items.map((i) => i.userId)).toEqual(made.slice(0, ASSIGNEE_CANDIDATES_MAX));
  });

  it('four cases: 200 in scope, 403 without chat.assign, 404 out of scope / other tenant (same body)', async () => {
    const aB = await assignedB(['saleB1']);
    expect((await candidates(aB.id, u.owner)).status).toBe(200);
    expect(codeOf(await candidates(aB.id, u.saleB1))).toBe('403 PERMISSION_DENIED');
    expect(codeOf(await candidates(aB.id, u.viewOnly))).toBe('403 PERMISSION_DENIED');
    expect(codeOf(await candidates(aB.id, u.queueOnly))).toBe('403 PERMISSION_DENIED');
    const group = await conversation(ta, B, accB, { group: true });
    const inB = await qB();
    await conversation(ta, C, accC, { customerId: inB.customerId });
    const misses = [
      await candidates(aB.id, u.mgrC),
      await candidates(foreign.id, u.owner),
      await candidates(uuidv7(), u.owner),
      await candidates('not-a-uuid', u.owner),
      await candidates(group.id, u.owner),
      await candidates(inB.id, u.mgrB),
    ];
    sameMisses(misses);
    for (const miss of misses) expect(miss.headers['cache-control']).toBe('no-store');
  });

  it('a suggested candidate is assignable: POST with a Sale of the branch is 201', async () => {
    const conv = await qB();
    const suggested = idsOf((await candidates(conv.id, u.mgrB)).text);
    expect(suggested).toContain(u.saleB2.userId);
    const reply = await add(conv.id, u.mgrB, { userId: u.saleB2.userId, kind: 'sale' });
    expect(reply.status).toBe(201);
    expect(idsOf((await candidates(conv.id, u.mgrB)).text)).not.toContain(u.saleB2.userId);
  });
});

describe('POST /conversations/:id/assignees', () => {
  it('four cases: 201 in scope, 403 without chat.assign (even for oneself), 404 out of scope / other tenant', async () => {
    const conv = await qB();
    const ok = await add(conv.id, u.mgrB, { userId: u.saleB2.userId, kind: 'sale' });
    expect(ok.status).toBe(201);
    expect(ok.headers['cache-control']).toBe('no-store');
    expect(assigneeSchema.parse(json(ok.text))).toEqual({
      userId: u.saleB2.userId,
      name: names.saleB2,
      kind: 'sale',
      mode: 'manual',
      assignedAt: expect.any(String),
    });
    const other = await qB();
    const self = { userId: u.saleB1.userId, kind: 'sale' };
    expect(codeOf(await add(other.id, u.saleB1, self))).toBe('403 PERMISSION_DENIED');
    expect(codeOf(await add(other.id, u.techB, self))).toBe('403 PERMISSION_DENIED');
    const body = { userId: u.saleB1.userId, kind: 'sale' };
    const misses = [
      await add(other.id, u.mgrC, body),
      await add(foreign.id, u.owner, { userId: u.ownerT2.userId, kind: 'sale' }),
      await add(uuidv7(), u.owner, body),
      await add('not-a-uuid', u.owner, body),
    ];
    sameMisses(misses);
    expect((await rowsOf(other.customerId)).assignees).toEqual([]);
  });

  it('writes the row, one manager event, one manual audit and one outbox event; queue left', async () => {
    const conv = await qB();
    expect(await unassignedIdsOf(u.saleB2)).toContain(conv.id);
    const reply = await add(conv.id, u.mgrB, { userId: u.saleB1.userId, kind: 'sale' });
    expect(reply.status).toBe(201);
    const rows = await rowsOf(conv.customerId);
    expect(rows.assignees).toEqual([
      { userId: u.saleB1.userId, kind: 'sale', assignedBy: u.mgrB.userId },
    ]);
    expect(rows.events).toEqual([
      {
        userId: u.saleB1.userId,
        kind: 'sale',
        action: 'assigned',
        source: 'manager',
        actorUserId: u.mgrB.userId,
        conversationId: conv.id,
      },
    ]);
    const fields = {
      userId: u.saleB1.userId,
      kind: 'sale',
      mode: 'manual',
      conversationId: conv.id,
    };
    expect(rows.audits).toEqual([
      { action: 'customer.assignee_added', actorId: u.mgrB.userId, before: null, after: fields },
    ]);
    expect(rows.outbox).toEqual([
      {
        customerId: conv.customerId,
        conversationId: conv.id,
        addedUserIds: [u.saleB1.userId],
        removedUserIds: [],
        queueBefore: true,
        queueAfter: false,
      },
    ]);
    expect(await unassignedIdsOf(u.saleB2)).not.toContain(conv.id);
    // The same person with the same kind again: 200, nothing written.
    const again = await add(conv.id, u.mgrB, { userId: u.saleB1.userId, kind: 'sale' });
    expect(again.status).toBe(200);
    expect(assigneeSchema.parse(json(again.text)).userId).toBe(u.saleB1.userId);
    // The same person with another kind: 409 (the key has no kind).
    const other = await add(conv.id, u.owner, { userId: u.saleB1.userId, kind: 'technician' });
    expect(codeOf(other)).toBe('409 ASSIGNEE_EXISTS');
    expect(await rowsOf(conv.customerId)).toEqual(rows);
  });

  it('422 ASSIGNEE_NOT_ELIGIBLE: disabled, no role at the branch, a technician of another branch, another tenant, unknown; nothing written', async () => {
    const conv = await qB();
    for (const userId of [
      u.disabled.userId,
      u.noRole.userId,
      u.techC.userId,
      u.saleC.userId,
      u.ownerT2.userId,
      u.queueOnly.userId,
      uuidv7(),
    ]) {
      const reply = await add(conv.id, u.mgrB, { userId, kind: 'sale' });
      expect(codeOf(reply), userId).toBe('422 ASSIGNEE_NOT_ELIGIBLE');
    }
    // Queue-only access is not enough for any kind (a technician keeps the thread in the queue).
    const queueOnly = await add(conv.id, u.mgrB, {
      userId: u.queueOnly.userId,
      kind: 'technician',
    });
    expect(codeOf(queueOnly)).toBe('422 ASSIGNEE_NOT_ELIGIBLE');
    expect(await rowsOf(conv.customerId)).toEqual({
      assignees: [],
      events: [],
      audits: [],
      outbox: [],
    });
  });

  it('a technician assignee keeps the conversation in the Sale queue', async () => {
    const conv = await qB();
    const reply = await add(conv.id, u.mgrB, { userId: u.techB.userId, kind: 'technician' });
    expect(reply.status).toBe(201);
    expect(await unassignedIdsOf(u.saleB2)).toContain(conv.id);
    expect((await rowsOf(conv.customerId)).outbox).toMatchObject([
      { queueBefore: true, queueAfter: true },
    ]);
    // The technician now reads it (chat.view assigned).
    expect((await call('GET', `/conversations/${conv.id}`, u.techB)).status).toBe(200);
  });

  it('400 on an invalid body', async () => {
    const conv = await qB();
    for (const invalid of [
      {},
      { userId: u.saleB1.userId },
      { kind: 'sale' },
      { userId: 'x', kind: 'sale' },
      { userId: u.saleB1.userId, kind: 'manager' },
      { userId: u.saleB1.userId, kind: 'sale', mode: 'auto' },
    ]) {
      const reply = await add(conv.id, u.mgrB, invalid);
      expect(codeOf(reply), JSON.stringify(invalid)).toBe('400 BAD_REQUEST');
    }
  });

  it('two managers assign two Sales at once: both 201, two sale rows, no deadlock', async () => {
    const conv = await qB();
    const [a, b] = await Promise.all([
      add(conv.id, u.owner, { userId: u.saleB1.userId, kind: 'sale' }),
      add(conv.id, u.mgrB, { userId: u.saleB2.userId, kind: 'sale' }),
    ]);
    expect([a.status, b.status]).toEqual([201, 201]);
    const rows = await rowsOf(conv.customerId);
    expect(rows.assignees.map((r) => r.userId).sort()).toEqual(
      [u.saleB1.userId, u.saleB2.userId].sort(),
    );
    expect(rows.assignees.every((r) => r.kind === 'sale')).toBe(true);
    // Serialized by the customer lock: exactly one of them saw the queue.
    expect(rows.outbox.map((o) => o.queueBefore).sort()).toEqual([false, true]);
  });
});

describe('DELETE /conversations/:id/assignees/:userId', () => {
  it('four cases: 204 in scope, 403 without chat.assign, 404 out of scope / other tenant', async () => {
    const aB = await assignedB(['saleB1']);
    expect(codeOf(await remove(aB.id, u.saleB1, u.saleB1.userId))).toBe('403 PERMISSION_DENIED');
    const misses = [
      await remove(aB.id, u.mgrC, u.saleB1.userId),
      await remove(foreign.id, u.owner, u.ownerT2.userId),
      await remove(uuidv7(), u.owner, u.saleB1.userId),
      await remove('not-a-uuid', u.owner, u.saleB1.userId),
      await remove(aB.id, u.mgrB, 'not-a-uuid'),
      await remove(aB.id, u.mgrB, u.saleB2.userId),
    ];
    sameMisses(misses);
    expect((await rowsOf(aB.customerId)).assignees).toHaveLength(1);
    const ok = await remove(aB.id, u.mgrB, u.saleB1.userId);
    expect(ok.status).toBe(204);
    expect(ok.text).toBe('');
    expect(ok.headers['cache-control']).toBe('no-store');
  });

  it('removing the last Sale puts the conversation back in the queue; audit before, one outbox', async () => {
    const aB = await assignedB(['saleB1']);
    expect((await call('GET', `/conversations/${aB.id}`, u.saleB1)).status).toBe(200);
    expect(await unassignedIdsOf(u.saleB2)).not.toContain(aB.id);
    expect((await remove(aB.id, u.mgrB, u.saleB1.userId)).status).toBe(204);
    expect(await unassignedIdsOf(u.saleB2)).toContain(aB.id);
    // Back in the queue, a Sale of B (default role: chat.queue branch) still reads it, the removed
    // one included: losing it at once is shown where the customer keeps a Sale (below, transfer).
    const rows = await rowsOf(aB.customerId);
    expect(rows.assignees).toEqual([]);
    expect(rows.events).toMatchObject([
      {
        userId: u.saleB1.userId,
        action: 'unassigned',
        source: 'manager',
        actorUserId: u.mgrB.userId,
      },
    ]);
    const fields = { userId: u.saleB1.userId, kind: 'sale', mode: 'manual', conversationId: aB.id };
    expect(rows.audits).toEqual([
      { action: 'customer.assignee_removed', actorId: u.mgrB.userId, before: fields, after: null },
    ]);
    expect(rows.outbox).toEqual([
      {
        customerId: aB.customerId,
        conversationId: aB.id,
        addedUserIds: [],
        removedUserIds: [u.saleB1.userId],
        queueBefore: false,
        queueAfter: true,
      },
    ]);
  });
  it('a removed assignee without queue access to the thread loses it on the next request', async () => {
    const aB = await assignedB(['saleB1'], ['saleB2']);
    expect((await call('GET', `/conversations/${aB.id}`, u.saleB1)).status).toBe(200);
    expect((await remove(aB.id, u.mgrB, u.saleB1.userId)).status).toBe(204);
    // Another Sale remains: not in the queue, so the removed Sale has no way in.
    expect(codeOf(await call('GET', `/conversations/${aB.id}`, u.saleB1))).toBe('404 NOT_FOUND');
    expect(await unassignedIdsOf(u.saleB1)).not.toContain(aB.id);
    expect((await rowsOf(aB.customerId)).outbox).toMatchObject([
      { removedUserIds: [u.saleB1.userId], queueBefore: false, queueAfter: false },
    ]);
  });
});

describe('POST /conversations/:id/assignees/:userId/transfer', () => {
  it('four cases: 200 in scope, 403 without chat.assign, 404 out of scope / other tenant', async () => {
    const aB = await assignedB(['saleB1']);
    const to = { toUserId: u.saleB2.userId };
    expect(codeOf(await transfer(aB.id, u.saleB1, u.saleB1.userId, to))).toBe(
      '403 PERMISSION_DENIED',
    );
    const misses = [
      await transfer(aB.id, u.mgrC, u.saleB1.userId, to),
      await transfer(foreign.id, u.owner, u.ownerT2.userId, { toUserId: u.owner.userId }),
      await transfer(uuidv7(), u.owner, u.saleB1.userId, to),
      await transfer('not-a-uuid', u.owner, u.saleB1.userId, to),
      await transfer(aB.id, u.mgrB, u.techB.userId, to),
    ];
    sameMisses(misses);
    const ok = await transfer(aB.id, u.mgrB, u.saleB1.userId, to);
    expect(ok.status).toBe(200);
    expect(ok.headers['cache-control']).toBe('no-store');
    expect(assigneeSchema.parse(json(ok.text))).toEqual({
      userId: u.saleB2.userId,
      name: names.saleB2,
      kind: 'sale',
      mode: 'manual',
      assignedAt: expect.any(String),
    });
  });

  it('one transaction: two events, two audits, one outbox event; the queue untouched', async () => {
    const aB = await assignedB(['saleB1']);
    expect(
      (await transfer(aB.id, u.mgrB, u.saleB1.userId, { toUserId: u.saleB2.userId })).status,
    ).toBe(200);
    const rows = await rowsOf(aB.customerId);
    expect(rows.assignees).toEqual([
      { userId: u.saleB2.userId, kind: 'sale', assignedBy: u.mgrB.userId },
    ]);
    expect(rows.events.map((e) => [e.userId, e.action, e.source])).toEqual([
      [u.saleB1.userId, 'unassigned', 'manager'],
      [u.saleB2.userId, 'assigned', 'manager'],
    ]);
    expect(rows.audits.map((a) => a.action)).toEqual([
      'customer.assignee_removed',
      'customer.assignee_added',
    ]);
    expect(rows.outbox).toEqual([
      {
        customerId: aB.customerId,
        conversationId: aB.id,
        addedUserIds: [u.saleB2.userId],
        removedUserIds: [u.saleB1.userId],
        queueBefore: false,
        queueAfter: false,
      },
    ]);
    expect(codeOf(await call('GET', `/conversations/${aB.id}`, u.saleB1))).toBe('404 NOT_FOUND');
    expect((await call('GET', `/conversations/${aB.id}`, u.saleB2)).status).toBe(200);
  });

  it('422 / 409 / 400 leave the old assignee in place with nothing written', async () => {
    const aB = await assignedB(['saleB1'], ['techB', 'technician']);
    const before = await rowsOf(aB.customerId);
    const notEligible = await transfer(aB.id, u.mgrB, u.saleB1.userId, {
      toUserId: u.disabled.userId,
    });
    expect(codeOf(notEligible)).toBe('422 ASSIGNEE_NOT_ELIGIBLE');
    const otherBranch = await transfer(aB.id, u.mgrB, u.saleB1.userId, {
      toUserId: u.saleC.userId,
    });
    expect(codeOf(otherBranch)).toBe('422 ASSIGNEE_NOT_ELIGIBLE');
    const exists = await transfer(aB.id, u.mgrB, u.saleB1.userId, { toUserId: u.techB.userId });
    expect(codeOf(exists)).toBe('409 ASSIGNEE_EXISTS');
    const same = await transfer(aB.id, u.mgrB, u.saleB1.userId, { toUserId: u.saleB1.userId });
    expect(codeOf(same)).toBe('400 BAD_REQUEST');
    for (const invalid of [{}, { toUserId: 'x' }, { toUserId: u.saleB2.userId, kind: 'sale' }]) {
      const reply = await transfer(aB.id, u.mgrB, u.saleB1.userId, invalid);
      expect(codeOf(reply), JSON.stringify(invalid)).toBe('400 BAD_REQUEST');
    }
    expect(await rowsOf(aB.customerId)).toEqual(before);
  });
});

describe('write scope beyond the conversation', () => {
  it('Q-36 default: a customer with 1-1 threads in B and C needs chat.assign over both', async () => {
    const inB = await qB();
    const inC = await conversation(ta, C, accC, { customerId: inB.customerId });
    const body = { userId: u.saleB1.userId, kind: 'sale' };
    sameMisses([
      await add(inB.id, u.mgrB, body),
      await add(inC.id, u.mgrC, { userId: u.saleC.userId, kind: 'sale' }),
      await add(uuidv7(), u.mgrB, body),
    ]);
    expect((await rowsOf(inB.customerId)).assignees).toEqual([]);
    expect((await add(inB.id, u.owner, body)).status).toBe(201);
    sameMisses([
      await remove(inB.id, u.mgrB, u.saleB1.userId),
      await transfer(inB.id, u.mgrB, u.saleB1.userId, { toUserId: u.saleB2.userId }),
      await remove(uuidv7(), u.mgrB, u.saleB1.userId),
    ]);
  });

  it('a group conversation: 404 on every write route', async () => {
    const group = await conversation(ta, B, accB, { group: true });
    const body = { userId: u.saleB1.userId, kind: 'sale' };
    sameMisses([
      await add(group.id, u.mgrB, body),
      await add(group.id, u.owner, body),
      await remove(group.id, u.owner, u.saleB1.userId),
      await transfer(group.id, u.owner, u.saleB1.userId, { toUserId: u.saleB2.userId }),
      await add(uuidv7(), u.owner, body),
    ]);
  });
});

// S3-06c (US-INB-10; erd.md notifications; brainstorm §3 item 10): a manual assignment notifies the
// assignee in the same transaction; never the actor, an automatic assignment, a removal or a 200.
describe('notifications of kind assigned', () => {
  type Note = Record<string, unknown>;
  async function notesOf(customerId: string): Promise<Note[]> {
    return withTenant(ta, async (tx) => {
      const { rows } = await tx.execute<Note>(sql`SELECT * FROM notifications
        WHERE ref_id = ${customerId} ORDER BY created_at, id`);
      return rows;
    });
  }
  async function assignedEventId(customerId: string, userId: string) {
    return withTenant(ta, async (tx) => {
      const { rows } = await tx.execute<{ id: string }>(sql`SELECT id FROM customer_assignee_events
        WHERE customer_id = ${customerId} AND user_id = ${userId} AND action = 'assigned'`);
      expect(rows).toHaveLength(1);
      return rows[0]!.id;
    });
  }

  it('POST notifies the assignee once: ids and codes only; a repeat (200) adds nothing', async () => {
    const conv = await qB();
    expect((await add(conv.id, u.mgrB, { userId: u.saleB2.userId, kind: 'sale' })).status).toBe(
      201,
    );
    const notes = await notesOf(conv.customerId);
    expect(notes).toHaveLength(1);
    const [note] = notes;
    expect(Object.keys(note!).sort()).toEqual(
      [
        'id',
        'tenant_id',
        'user_id',
        'kind',
        'conversation_id',
        'ref_id',
        'dedupe_key',
        'read_at',
        'created_at',
        'updated_at',
      ].sort(),
    );
    expect(note).toMatchObject({
      tenant_id: ta,
      user_id: u.saleB2.userId,
      kind: 'assigned',
      conversation_id: conv.id,
      ref_id: conv.customerId,
      read_at: null,
      dedupe_key: `assigned:${await assignedEventId(conv.customerId, u.saleB2.userId)}`,
    });
    const raw = JSON.stringify(notes);
    for (const name of [...Object.values(names), CUSTOMER_NAME]) expect(raw).not.toContain(name);
    expect((await add(conv.id, u.mgrB, { userId: u.saleB2.userId, kind: 'sale' })).status).toBe(
      200,
    );
    expect(await notesOf(conv.customerId)).toEqual(notes);
  });

  it('a manager assigning themselves is not notified', async () => {
    const conv = await qB();
    expect((await add(conv.id, u.mgrB, { userId: u.mgrB.userId, kind: 'sale' })).status).toBe(201);
    expect(await notesOf(conv.customerId)).toEqual([]);
  });

  it('an upper-case id of the actor still counts as self-assignment (no notification)', async () => {
    const conv = await qB();
    const res = await add(conv.id, u.mgrB, { userId: u.mgrB.userId.toUpperCase(), kind: 'sale' });
    expect(res.status).toBe(201);
    expect(await notesOf(conv.customerId)).toEqual([]);
  });

  it('transfer notifies the new assignee only; DELETE notifies nobody', async () => {
    const aB = await assignedB(['saleB1']);
    const moved = await transfer(aB.id, u.mgrB, u.saleB1.userId, { toUserId: u.saleB2.userId });
    expect(moved.status).toBe(200);
    const notes = await notesOf(aB.customerId);
    expect(notes.map((n) => [n.user_id, n.kind, n.conversation_id])).toEqual([
      [u.saleB2.userId, 'assigned', aB.id],
    ]);
    expect(notes[0]!.dedupe_key).toBe(
      `assigned:${await assignedEventId(aB.customerId, u.saleB2.userId)}`,
    );
    expect((await remove(aB.id, u.mgrB, u.saleB2.userId)).status).toBe(204);
    expect(await notesOf(aB.customerId)).toEqual(notes);
  });

  it('the automatic assignment of a first reply notifies nobody', async () => {
    const conv = await qB();
    const reply = await call('POST', `/conversations/${conv.id}/messages`, u.saleB1, {
      externalMessageId: uuidv7(),
      text: 'Da em chao chi',
    });
    expect(reply.status).toBe(202);
    expect((await rowsOf(conv.customerId)).assignees).toEqual([
      { userId: u.saleB1.userId, kind: 'sale', assignedBy: null },
    ]);
    expect(await notesOf(conv.customerId)).toEqual([]);
  });
});

// S3-07b (brainstorm §3 item 13): every write of a notification row also writes the outbox event
// notifications.changed { userIds } (phase c rings the bell); nothing else writes one.
describe('outbox notifications.changed of an assigned notification', () => {
  const changed = () =>
    withTenant(ta, async (tx) => {
      const { rows } = await tx.execute<{ payload: { userIds: string[] } }>(sql`SELECT payload
        FROM outbox_events WHERE event_type = 'notifications.changed' ORDER BY created_at, id`);
      return rows.map((r) => r.payload);
    });

  it('a manual assignment writes exactly one event naming the assignee', async () => {
    const conv = await qB();
    const before = await changed();
    const res = await add(conv.id, u.mgrB, { userId: u.saleB2.userId, kind: 'sale' });
    expect(res.status).toBe(201);
    expect((await changed()).slice(before.length)).toEqual([{ userIds: [u.saleB2.userId] }]);
  });

  it('self-assignment, removal, a repeat (200) and the first-reply assignment write none', async () => {
    const before = await changed();
    const conv = await qB();
    expect((await add(conv.id, u.mgrB, { userId: u.mgrB.userId, kind: 'sale' })).status).toBe(201);
    expect((await remove(conv.id, u.mgrB, u.mgrB.userId)).status).toBe(204);
    const again = await assignedB(['saleB1', 'sale']);
    const repeat = await add(again.id, u.mgrB, { userId: u.saleB1.userId, kind: 'sale' });
    expect(repeat.status).toBe(200);
    const queue = await qB();
    const reply = await call('POST', `/conversations/${queue.id}/messages`, u.saleB1, {
      externalMessageId: uuidv7(),
      text: 'Da em chao chi',
    });
    expect(reply.status).toBe(202);
    expect(await changed()).toEqual(before);
  });
});

describe('leaks', () => {
  it('no phone or email in a response; no name or phone in audit, outbox or the API log', async () => {
    const aB = await assignedB(['saleB1']);
    const replies = [
      await list(aB.id, u.mgrB),
      await add(aB.id, u.mgrB, { userId: u.techB.userId, kind: 'technician' }),
      await transfer(aB.id, u.mgrB, u.saleB1.userId, { toUserId: u.saleB2.userId }),
      await list(aB.id, u.mgrB),
    ];
    const phones = await withTenant(ta, async (tx) => {
      const { rows } = await tx.execute<{ phone: string; email: string }>(
        sql`SELECT phone_e164 AS "phone", email FROM users`,
      );
      return rows.flatMap((r) => [r.phone, r.email]).filter(Boolean);
    });
    for (const reply of replies) {
      expect(reply.status).toBeLessThan(300);
      for (const p of phones) expect(reply.text).not.toContain(p);
      expect(reply.text).not.toContain(CUSTOMER_NAME);
    }
    const stored = await withTenant(ta, async (tx) => {
      const { rows } = await tx.execute<{ stored: string }>(sql`SELECT concat_ws(' ', a.action,
          a.before::text, a.after::text) AS "stored" FROM audit_logs a
        UNION ALL SELECT payload::text FROM outbox_events`);
      return rows.map((r) => r.stored).join('\n');
    });
    const logged = logs.join('\n');
    expect(logged.length).toBeGreaterThan(0);
    for (const text of [stored, logged]) {
      for (const name of Object.values(names)) expect(text).not.toContain(name);
      for (const p of phones) expect(text).not.toContain(p);
      expect(text).not.toContain(CUSTOMER_NAME);
    }
  });
});

// S3-11c: a stale conversation must not allow assignment to a merged customer.
it('returns 409 CUSTOMER_MERGED with no assignee writes for a stale conversation', async () => {
  const stale = await qB();
  const kept = await qB();
  await withTenant(ta, (tx) =>
    tx.execute(sql`UPDATE customers
    SET merged_into_id = ${kept.customerId}, merged_at = now() WHERE id = ${stale.customerId}`),
  );
  const before = await rowsOf(stale.customerId);
  expect(before.assignees).toEqual([]);
  expect(before.events).toEqual([]);
  expect(before.audits).toEqual([]);
  const reply = await add(stale.id, u.mgrB, { userId: u.saleB1.userId, kind: 'sale' });
  expect(codeOf(reply)).toBe('409 CUSTOMER_MERGED');
  expect(await rowsOf(stale.customerId)).toEqual(before);
});

// S3-15e1 (US-PUSH-03; brainstorm §3.7; invariants 1, 2): manual assignment only, same tx.
it('enqueues one push.notify for manual assignment and none for self assignment', async () => {
  const conv = await qB();
  const jobs = () =>
    withTenant(ta, async (tx) => {
      const { rows } = await tx.execute(sql`SELECT payload->'data' AS data
        FROM outbox_events WHERE event_type = 'queue.job' AND payload->>'type' = 'push.notify'
          AND payload->'data'->>'notificationId' IN
            (SELECT id::text FROM notifications WHERE conversation_id = ${conv.id})`);
      return rows;
    });
  expect((await add(conv.id, u.mgrB, { userId: u.saleB1.userId, kind: 'sale' })).status).toBe(201);
  const rows = await withTenant(ta, async (tx) => {
    const result = await tx.execute<{ id: string }>(sql`SELECT id FROM notifications
      WHERE conversation_id = ${conv.id} AND user_id = ${u.saleB1.userId}`);
    return result.rows;
  });
  expect(rows).toHaveLength(1);
  expect(await jobs()).toEqual([{ data: { notificationId: rows[0]!.id } }]);
  const before = await jobs();
  expect((await add(conv.id, u.mgrB, { userId: u.mgrB.userId, kind: 'technician' })).status).toBe(
    201,
  );
  expect(await jobs()).toEqual(before);
  const self = await withTenant(ta, async (tx) => {
    const result = await tx.execute(sql`SELECT id FROM notifications
      WHERE conversation_id = ${conv.id} AND user_id = ${u.mgrB.userId}`);
    return result.rows;
  });
  expect(self).toEqual([]);
});
