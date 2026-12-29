// S2-13b: conversation list, counts and detail over HTTP (Compose only): four permission cases,
// Sale assigned + queue, phone masking and the customer.phone_viewed audit, validation, no-store,
// no provider id leak. Real system roles (seedSystemRoles) as in channel-health-http.test.ts.
import type { AddressInfo } from 'node:net';
import { createLogger } from '@spamkt/logger';
import {
  conversationCountsSchema,
  conversationDetailSchema,
  conversationListSchema,
} from '@spamkt/shared';
import { eq, sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app.module.js';
import {
  branches,
  customers,
  rolePermissions,
  roles,
  userBranchRoles,
} from '../../src/db/schema/index.js';
import { createChannelAccount } from '../../src/modules/channel/channel-account.repository.js';
import { lockRbacRevision } from '../../src/modules/rbac/revision-lock.js';
import { seedSystemRoles } from '../../src/modules/rbac/seed-system-roles.js';
import { closeDatabase, withTenant } from '../../src/platform/db/index.js';
import { asOwnerTenant } from '../support/bare-tenant-fixture.js';
import { onGatewayConnection } from '../support/db.js';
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

const hostA = `inbox-a-${uuidv7()}.spa.localhost`;
const hostB = `inbox-b-${uuidv7()}.spa.localhost`;
const selfUid = `inbox-uid-${uuidv7()}`;
const RAW_NAME = '0912345678';
const RAW_PHONE = '+84912345678';
const MASKED = '09xx xxx 678';
const threadIds: string[] = [];
const texts: string[] = [];
let server: Server;
let ta: string;
let tb: string;
let actors: Record<string, SignedIn>;
// c1: q1, Sale = sale; c2: q1, Sale = otherSale; c3: q1 unassigned; c4: q2 unassigned;
// cp: q1 unassigned, phone-like name and a phone identity; foreign: tenant B.
let c: Record<'c1' | 'c2' | 'c3' | 'c4' | 'cp' | 'foreign', { id: string; customerId: string }>;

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
  return made.id;
}
let ageSeconds = 0;
async function conversation(
  tenantId: string,
  branchId: string,
  accountId: string,
  name: string | null = null,
) {
  const [id, customerId, threadId] = [uuidv7(), uuidv7(), `thr-${uuidv7()}`];
  threadIds.push(threadId);
  const age = ++ageSeconds;
  await withTenant(tenantId, async (tx) => {
    await tx.execute(sql`INSERT INTO customers (id, tenant_id, source,
        display_name) VALUES (${customerId}, ${tenantId}, 'zalo', ${name})`);
    await tx.execute(sql`INSERT INTO conversations (id, tenant_id, branch_id, channel_account_id,
        customer_id, thread_type, thread_id, status, status_at, last_message_at, last_message_preview)
      VALUES (${id}, ${tenantId}, ${branchId}, ${accountId}, ${customerId}, 'user', ${threadId},
        'new', now(), now() - ${age}::int * interval '1 second', ${name})`);
  });
  return { id, customerId };
}
async function call(path: string, actor: SignedIn, host = hostA) {
  const reply = await send(server.port, 'GET', `${host}:${server.port}`, path, {
    lines: [['authorization', `Bearer ${actor.token}`]],
  });
  texts.push(reply.text);
  return reply;
}
const listIds = async (path: string, actor: SignedIn) => {
  const reply = await call(path, actor);
  expect(reply.status).toBe(200);
  return conversationListSchema
    .parse(json(reply.text))
    .items.map((item) => item.id)
    .sort();
};
const ids = (...keys: (keyof typeof c)[]) => keys.map((k) => c[k].id).sort();
/** The problem body without its per-request id. */
function problemOf(text: string) {
  const body = json(text);
  delete body.requestId;
  return body;
}
const phoneAudits = (customerId: string) =>
  withTenant(ta, async (tx) => {
    const { rows } = await tx.execute<{ actorId: string }>(sql`SELECT actor_id AS "actorId"
      FROM audit_logs WHERE object_id = ${customerId} AND action = 'customer.phone_viewed'`);
    return rows;
  });

beforeAll(async () => {
  ta = await createTestTenant(`Inbox A ${uuidv7()}`);
  tb = await createTestTenant(`Inbox B ${uuidv7()}`);
  const names = [
    'owner',
    'manager',
    'sale',
    'otherSale',
    'doctor',
    'technician',
    'custom',
    'ownerB',
  ];
  actors = Object.fromEntries(
    await Promise.all(
      names.map(async (name) => [
        name,
        await signedIn(name === 'ownerB' ? tb : ta, `${name} ${uuidv7()}`),
      ]),
    ),
  );
  const [q1, q2, qb] = await Promise.all([
    branch(ta, 'Inbox q1'),
    branch(ta, 'Inbox q2'),
    branch(tb, 'Inbox foreign'),
  ]);
  for (const [tenantId, roleRows] of [
    [
      ta,
      [
        ['owner', null],
        ['manager', q1],
        ['sale', q1],
        ['otherSale', q1],
        ['doctor', null],
        ['technician', q1],
        ['custom', null],
      ],
    ],
    [tb, [['ownerB', null]]],
  ] as const) {
    await withTenant(tenantId, async (tx) => {
      const roleIds = await seedSystemRoles(tx, tenantId);
      const customId = uuidv7();
      if (tenantId === ta) {
        await tx.insert(roles).values({ id: customId, tenantId, name: `Inbox custom ${customId}` });
        await tx.insert(rolePermissions).values({
          tenantId,
          roleId: customId,
          permissionKey: 'customer.view',
          scope: 'assigned',
        });
      }
      for (const [key, branchId] of roleRows) {
        const role = key === 'ownerB' ? 'owner' : key === 'otherSale' ? 'sale' : key;
        await tx.insert(userBranchRoles).values({
          tenantId,
          userId: actors[key]!.userId,
          roleId: role === 'custom' ? customId : roleIds[role as keyof typeof roleIds],
          branchId: role === 'custom' ? q1 : branchId,
        });
      }
    });
  }
  const a1 = await account(ta, q1, actors.owner!.userId);
  const a2 = await account(ta, q2, actors.owner!.userId);
  const ab = await account(tb, qb, actors.ownerB!.userId);
  c = {
    c1: await conversation(ta, q1, a1, 'Lan'),
    c2: await conversation(ta, q1, a1, 'Mai'),
    c3: await conversation(ta, q1, a1),
    c4: await conversation(ta, q2, a2),
    cp: await conversation(ta, q1, a1, RAW_NAME),
    foreign: await conversation(tb, qb, ab),
  };
  await asOwnerTenant(ta, async (client) => {
    for (const [customerId, userId] of [
      [c.c1.customerId, actors.sale!.userId],
      [c.c2.customerId, actors.otherSale!.userId],
      [c.c1.customerId, actors.technician!.userId],
    ]) {
      await client.query(
        "INSERT INTO customer_assignees (tenant_id, customer_id, user_id, kind) VALUES ($1, $2, $3, 'sale')",
        [ta, customerId, userId],
      );
    }
  });
  await withTenant(ta, (tx) =>
    tx.execute(sql`INSERT INTO customer_identities (id, tenant_id, customer_id, kind, value,
        value_bidx) VALUES (${uuidv7()}, ${ta}, ${c.cp.customerId}, 'phone', ${RAW_PHONE},
        decode(md5(random()::text) || md5(random()::text), 'hex'))`),
  );
  // spa_gateway is the only role that writes self_uid; RLS needs the tenant in the same transaction.
  await onGatewayConnection(async (query) => {
    await query('BEGIN');
    try {
      await query("SELECT set_config('app.tenant_id', $1, true)", [ta]);
      await query('UPDATE channel_accounts SET self_uid = $1 WHERE id = $2', [selfUid, a1]);
      await query('COMMIT');
    } catch (error) {
      await query('ROLLBACK');
      throw error;
    }
  });
  const app = await createApp(config, createLogger('warn', { write: () => undefined }), [], {
    tenantResolver: {
      resolve: async (req) =>
        (req.headers.host ?? '').startsWith(hostA)
          ? ta
          : (req.headers.host ?? '').startsWith(hostB)
            ? tb
            : (() => {
                throw new Error('UNKNOWN_TEST_HOST');
              })(),
    },
  });
  await app.listen(0, '127.0.0.1');
  server = { app, port: (app.getHttpServer().address() as AddressInfo).port };
}, 60_000);
afterAll(async () => {
  await server?.app.close();
  await closeDatabase();
});

describe('GET /conversations', () => {
  it('scopes rows (owner, doctor, manager), denies a role without chat.view, isolates B', async () => {
    const everyA = ids('c1', 'c2', 'c3', 'c4', 'cp');
    expect(await listIds('/conversations', actors.owner!)).toEqual(everyA);
    expect(await listIds('/conversations', actors.doctor!)).toEqual(everyA);
    expect(await listIds('/conversations', actors.manager!)).toEqual(ids('c1', 'c2', 'c3', 'cp'));
    expect(await listIds(`/conversations?branchIds=${c.c4.id}`, actors.owner!)).toEqual([]);
    expect(codeOf(await call('/conversations', actors.custom!))).toBe('403 PERMISSION_DENIED');
    const b = await call('/conversations', actors.ownerB!, hostB);
    expect(conversationListSchema.parse(json(b.text)).items.map((i) => i.id)).toEqual([
      c.foreign.id,
    ]);
    for (const text of texts.slice(0, -1)) expect(text).not.toContain(c.foreign.id);
  });

  it('Sale: assigned + q1 queue, never another Sale customer; queue tabs narrow', async () => {
    const sale = actors.sale!;
    expect(await listIds('/conversations', sale)).toEqual(ids('c1', 'c3', 'cp'));
    expect(await listIds('/conversations?queue=exclude', sale)).toEqual(ids('c1'));
    expect(await listIds('/conversations?queue=unassigned', sale)).toEqual(ids('c3', 'cp'));
    expect(await listIds('/conversations', actors.otherSale!)).toEqual(ids('c2', 'c3', 'cp'));
  });

  it('validates the query and round-trips the cursor', async () => {
    for (const query of ['limit=51', 'limit=0', 'cursor=garbage', 'foo=1', 'status=closed']) {
      expect(codeOf(await call(`/conversations?${query}`, actors.owner!)), query).toBe(
        '400 BAD_REQUEST',
      );
    }
    expect((await call('/conversations?branchIds[]=x', actors.owner!)).status).toBe(400);
    expect(codeOf(await call('/conversations?branchIds=abc', actors.owner!))).toBe(
      '400 INVALID_BRANCH_FILTER',
    );
    const seen: string[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const query: string = cursor === null ? '' : `&cursor=${encodeURIComponent(cursor)}`;
      const reply = await call(`/conversations?limit=2${query}`, actors.owner!);
      expect(reply.status).toBe(200);
      const page = conversationListSchema.parse(json(reply.text));
      expect(page.items.length).toBeLessThanOrEqual(2);
      seen.push(...page.items.map((item) => item.id));
      cursor = page.nextCursor;
      pages++;
    } while (cursor !== null && pages < 10);
    expect(pages).toBe(3);
    expect(new Set(seen).size).toBe(seen.length);
    expect([...seen].sort()).toEqual(ids('c1', 'c2', 'c3', 'c4', 'cp'));
  });
});

describe('GET /conversations/counts', () => {
  // A conversation id is a valid UUID that names no branch: an empty filter result.
  const count = async (actor: SignedIn, query = '') => {
    const reply = await call(`/conversations/counts${query}`, actor);
    expect(reply.status).toBe(200);
    return conversationCountsSchema.parse(json(reply.text)).unassigned;
  };
  it('counts in-scope unassigned threads only', async () => {
    expect(await count(actors.owner!)).toBe(3);
    expect(await count(actors.manager!)).toBe(2);
    expect(await count(actors.sale!)).toBe(2);
    expect(await count(actors.owner!, `?branchIds=${c.c4.id}`)).toBe(0);
    const b = await call('/conversations/counts', actors.ownerB!, hostB);
    expect(conversationCountsSchema.parse(json(b.text)).unassigned).toBe(1);
  });
  it('denies a role without chat.view and rejects other keys', async () => {
    expect(codeOf(await call('/conversations/counts', actors.custom!))).toBe(
      '403 PERMISSION_DENIED',
    );
    expect(codeOf(await call('/conversations/counts?foo=1', actors.owner!))).toBe(
      '400 BAD_REQUEST',
    );
    expect(codeOf(await call('/conversations/counts?branchIds=abc', actors.owner!))).toBe(
      '400 INVALID_BRANCH_FILTER',
    );
  });
});

describe('GET /conversations/:id', () => {
  it('returns an in-scope detail; the same 404 out of scope, for B, unknown and malformed', async () => {
    const ok = await call(`/conversations/${c.c1.id}`, actors.manager!);
    expect(ok.status).toBe(200);
    const detail = conversationDetailSchema.parse(json(ok.text));
    expect(detail).toMatchObject({
      id: c.c1.id,
      name: 'Lan',
      canSend: true,
      canViewRecalled: true,
      channelAccount: { removed: false },
    });
    expect(detail.customer).toEqual({
      id: c.c1.customerId,
      displayName: 'Lan',
      phone: null,
      optedOut: false,
    });
    expect(codeOf(await call(`/conversations/${c.c1.id}`, actors.custom!))).toBe(
      '403 PERMISSION_DENIED',
    );
    const misses = [
      await call(`/conversations/${c.c4.id}`, actors.manager!),
      await call(`/conversations/${c.foreign.id}`, actors.owner!),
      await call(`/conversations/${uuidv7()}`, actors.owner!),
      await call('/conversations/not-a-uuid', actors.owner!),
      await call(`/conversations/${c.c2.id}`, actors.sale!),
    ];
    for (const miss of misses) expect(codeOf(miss)).toBe('404 NOT_FOUND');
    const first = problemOf(misses[0]!.text);
    for (const miss of misses) expect(problemOf(miss.text)).toEqual(first);
  });

  it('returns the customer panel without branch fields when the customer has no branch', async () => {
    // S15-07: the fixture customer is created without a branch; it exists under RLS.
    const customerId = c.c1.customerId;
    const found = await withTenant(
      ta,
      async (tx) =>
        (await tx.execute<{ id: string }>(sql`SELECT id FROM customers WHERE id = ${customerId}`))
          .rows,
    );
    expect(found).toEqual([{ id: customerId }]);
    for (const actor of [actors.owner!, actors.manager!]) {
      const reply = await call(`/conversations/${c.c1.id}`, actor);
      expect(reply.status, reply.text).toBe(200);
      const detail = conversationDetailSchema.parse(json(reply.text));
      expect(detail.customer).toEqual({
        id: customerId,
        displayName: 'Lan',
        phone: null,
        optedOut: false,
      });
    }
  });

  it('keeps the conversation customerId when its customer has been merged', async () => {
    const [id, customerId, targetId, threadId] = [uuidv7(), uuidv7(), uuidv7(), `thr-${uuidv7()}`];
    threadIds.push(threadId);
    await withTenant(ta, async (tx) => {
      await tx.execute(sql`INSERT INTO customers (id, tenant_id, source, display_name)
        VALUES (${customerId}, ${ta}, 'zalo', 'Lan'),
          (${targetId}, ${ta}, 'manual', 'Merge target')`);
      // Reuse only the in-scope branch/account; the customer and conversation are test-local.
      await tx.execute(sql`INSERT INTO conversations (id, tenant_id, branch_id, channel_account_id,
          customer_id, thread_type, thread_id, status, status_at, last_message_at, last_message_preview)
        SELECT ${id}, ${ta}, branch_id, channel_account_id, ${customerId}, 'user', ${threadId},
          'new', now(), now(), 'Lan'
        FROM conversations WHERE tenant_id = ${ta} AND id = ${c.c1.id}`);
      await tx
        .update(customers)
        .set({ mergedIntoId: targetId, mergedAt: new Date() })
        .where(eq(customers.id, customerId));
    });
    for (const actor of [actors.owner!, actors.manager!]) {
      const reply = await call(`/conversations/${id}`, actor);
      expect(reply.status, reply.text).toBe(200);
      const detail = conversationDetailSchema.parse(json(reply.text));
      expect(detail.id).toBe(id);
      expect(detail.customerId).toBe(customerId);
      expect(detail.customer).toEqual({
        id: customerId,
        displayName: 'Lan',
        phone: null,
        optedOut: false,
      });
    }
  });

  it('limits recalled visibility and reloads permissions between requests', async () => {
    const flag = async (key: keyof typeof c, actor: SignedIn) => {
      const reply = await call(`/conversations/${c[key].id}`, actor);
      expect(reply.status).toBe(200);
      return json(reply.text).canViewRecalled;
    };
    expect(await flag('c1', actors.owner!)).toBe(true);
    expect(await flag('c1', actors.manager!)).toBe(true);
    expect(await flag('c1', actors.sale!)).toBe(false);
    expect(await flag('c1', actors.technician!)).toBe(false);
    await withTenant(ta, async (tx) => {
      await lockRbacRevision(tx);
      const [role] = await tx
        .select()
        .from(roles)
        .where(sql`name LIKE 'Inbox custom %'`);
      await tx.insert(rolePermissions).values([
        { tenantId: ta, roleId: role!.id, permissionKey: 'chat.view', scope: 'all' },
        { tenantId: ta, roleId: role!.id, permissionKey: 'chat.recalled.view', scope: 'branch' },
      ]);
    });
    try {
      expect(await flag('c1', actors.custom!)).toBe(true);
      expect(await flag('c4', actors.custom!)).toBe(false);
      await withTenant(ta, async (tx) => {
        await lockRbacRevision(tx);
        await tx.execute(sql`DELETE FROM role_permissions
          WHERE permission_key = 'chat.recalled.view'
          AND role_id IN (SELECT id FROM roles WHERE name LIKE 'Inbox custom %')`);
      });
      expect(await flag('c1', actors.custom!)).toBe(false);
    } finally {
      await withTenant(ta, async (tx) => {
        await lockRbacRevision(tx);
        await tx.execute(sql`DELETE FROM role_permissions
          WHERE permission_key IN ('chat.view', 'chat.recalled.view')
          AND role_id IN (SELECT id FROM roles WHERE name LIKE 'Inbox custom %')`);
      });
    }
  });

  it('canSend follows the send route (S2-17a, S3-06a): Sale sends to its customer and the queue', async () => {
    const canSendOf = async (key: keyof typeof c, actor: SignedIn) => {
      const reply = await call(`/conversations/${c[key].id}`, actor);
      expect(reply.status).toBe(200);
      const detail = conversationDetailSchema.parse(json(reply.text));
      expect(detail.channelAccount.removed).toBe(false);
      return detail.canSend;
    };
    expect(await canSendOf('c1', actors.sale!)).toBe(true);
    // S3-06a: the Sale role holds chat.queue at q1, so it replies into the unassigned c3.
    expect(await canSendOf('c3', actors.sale!)).toBe(true);
    expect(await canSendOf('c3', actors.manager!)).toBe(true);
    expect(await canSendOf('c4', actors.owner!)).toBe(true);
  });

  it('full phone with customer.phone.full (one audit row), masked otherwise (none)', async () => {
    const id = c.cp.id;
    const customerId = c.cp.customerId;
    expect(await phoneAudits(customerId)).toEqual([]);
    const manager = await call(`/conversations/${id}`, actors.manager!);
    expect(manager.status).toBe(200);
    const full = conversationDetailSchema.parse(json(manager.text));
    expect(full.name).toBe(RAW_NAME);
    expect(full.customer).toMatchObject({ displayName: RAW_NAME, phone: RAW_PHONE });
    expect(await phoneAudits(customerId)).toEqual([{ actorId: actors.manager!.userId }]);
    const managerList = await call('/conversations', actors.manager!);
    expect(
      conversationListSchema.parse(json(managerList.text)).items.find((i) => i.id === id)?.name,
    ).toBe(RAW_NAME);

    for (const key of ['sale', 'doctor']) {
      const reply = await call(`/conversations/${id}`, actors[key]!);
      expect(reply.status).toBe(200);
      const masked = conversationDetailSchema.parse(json(reply.text));
      expect(masked.name).toBe(MASKED);
      expect(masked.customer).toMatchObject({ displayName: MASKED, phone: MASKED });
      const list = await call('/conversations', actors[key]!);
      expect(
        conversationListSchema.parse(json(list.text)).items.find((i) => i.id === id)?.name,
      ).toBe(MASKED);
      for (const text of [reply.text, list.text]) {
        for (const raw of [RAW_NAME, RAW_PHONE, '912345678']) expect(text).not.toContain(raw);
      }
    }
    expect(await phoneAudits(customerId)).toHaveLength(1);
  });
});

// S35-01c: `<code> - <full name>` over HTTP, by the caller's real role (the custom role holds no
// chat.view / chat.queue: 403, asserted above and here).
describe('customer name with code', () => {
  it('shows code and full name in list and detail inside customer.view, never on a 403 or 404', async () => {
    const id = c.c1.id;
    const set = (code: string | null, full: string | null) =>
      withTenant(ta, (tx) =>
        tx.execute(sql`UPDATE customers SET customer_code = ${code}, full_name = ${full}
          WHERE id = ${c.c1.customerId}`),
      );
    await set('KHHTTP01', 'Lan Anh');
    try {
      const detail = await call(`/conversations/${id}`, actors.manager!);
      expect(conversationDetailSchema.parse(json(detail.text))).toMatchObject({
        name: 'KHHTTP01 - Lan Anh',
        avatarName: 'Lan Anh',
        customer: { displayName: 'KHHTTP01 - Lan Anh' },
      });
      const list = await call('/conversations', actors.manager!);
      expect(
        conversationListSchema.parse(json(list.text)).items.find((i) => i.id === id),
      ).toMatchObject({ name: 'KHHTTP01 - Lan Anh', avatarName: 'Lan Anh' });
      for (const reply of [
        await call(`/conversations/${id}`, actors.custom!),
        await call('/conversations', actors.custom!),
        await call(`/conversations/${c.foreign.id}`, actors.owner!),
      ]) {
        expect([403, 404]).toContain(reply.status);
        expect(reply.text).not.toContain('KHHTTP01');
        expect(reply.text).not.toContain('Lan Anh');
      }
    } finally {
      await set(null, null);
    }
  });
});

describe('headers and leaks', () => {
  it('sends no-store on 200, 403 and 404', async () => {
    const replies = [
      await call('/conversations', actors.owner!),
      await call('/conversations/counts', actors.owner!),
      await call(`/conversations/${c.c1.id}`, actors.owner!),
      await call('/conversations', actors.custom!),
      await call(`/conversations/${uuidv7()}`, actors.owner!),
    ];
    expect(replies.map((reply) => reply.status)).toEqual([200, 200, 200, 403, 404]);
    for (const reply of replies) expect(reply.headers['cache-control']).toBe('no-store');
  });

  it('never returns a thread id or the account self uid', () => {
    expect(texts.length).toBeGreaterThan(20);
    for (const text of texts) {
      for (const secret of [...threadIds, selfUid, 'threadId', 'selfUid']) {
        expect(text).not.toContain(secret);
      }
    }
  });
});

// S3-16d; US-INB-14/15; brainstorm §3.7; invariants 1, 2, 7: scoped read-time SLA.
describe('inbox SLA at read time', () => {
  it('uses the current threshold for list/detail, filters within scope, and fails closed', async () => {
    const ta = await createTestTenant(`Inbox SLA A ${uuidv7()}`);
    const tb = await createTestTenant(`Inbox SLA B ${uuidv7()}`);
    const actors = Object.fromEntries(
      await Promise.all(
        ['owner', 'sale', 'otherSale', 'custom', 'ownerB'].map(async (key) => [
          key,
          await signedIn(key === 'ownerB' ? tb : ta, `SLA ${uuidv7()}`),
        ]),
      ),
    );
    const q1 = await branch(ta, 'SLA A');
    const qb = await branch(tb, 'SLA B');
    for (const tenantId of [ta, tb]) {
      await withTenant(tenantId, async (tx) => {
        const roleIds = await seedSystemRoles(tx, tenantId);
        for (const key of tenantId === ta ? ['owner', 'sale', 'otherSale'] : ['ownerB']) {
          await tx.insert(userBranchRoles).values({
            tenantId,
            userId: actors[key]!.userId,
            roleId: roleIds[key === 'owner' || key === 'ownerB' ? 'owner' : 'sale'],
            branchId: key === 'owner' || key === 'ownerB' ? null : q1,
          });
        }
      });
    }
    const ca = await account(ta, q1, actors.owner!.userId);
    const cb = await account(tb, qb, actors.ownerB!.userId);
    const c = {
      c1: await conversation(ta, q1, ca),
      c2: await conversation(ta, q1, ca),
      c3: await conversation(ta, q1, ca),
      foreign: await conversation(tb, qb, cb),
    };
    await withTenant(ta, async (tx) => {
      for (const [customerId, userId] of [
        [c.c1.customerId, actors.sale!.userId],
        [c.c2.customerId, actors.otherSale!.userId],
      ]) {
        await tx.execute(sql`INSERT INTO customer_assignees (tenant_id, customer_id, user_id, kind)
          VALUES (${ta}, ${customerId}, ${userId}, 'sale')`);
      }
    });
    const app = await createApp(config, createLogger('warn', { write: () => undefined }), [], {
      tenantResolver: { resolve: async () => ta },
    });
    await app.listen(0, '127.0.0.1');
    const port = (app.getHttpServer().address() as AddressInfo).port;
    const call = (path: string, actor: SignedIn) =>
      send(port, 'GET', `${hostA}:${port}`, path, {
        lines: [['authorization', `Bearer ${actor.token}`]],
      });
    const listIds = async (path: string, actor: SignedIn) => {
      const reply = await call(path, actor);
      expect(reply.status).toBe(200);
      return conversationListSchema
        .parse(json(reply.text))
        .items.map((i) => i.id)
        .sort();
    };
    const ids = (...keys: (keyof typeof c)[]) => keys.map((key) => c[key].id).sort();
    const setThreshold = (minutes: number | null) =>
      withTenant(ta, (tx) =>
        tx.execute(sql`UPDATE tenants SET settings = jsonb_set(settings, '{inbox}',
          jsonb_build_object('slaMinutes', ${minutes}::int))`),
      );
    const list = async () => {
      const reply = await call('/conversations', actors.owner!);
      expect(reply.status).toBe(200);
      return conversationListSchema.parse(json(reply.text)).items;
    };
    const detail = async () => {
      const reply = await call(`/conversations/${c.c1.id}`, actors.sale!);
      expect(reply.status).toBe(200);
      return conversationDetailSchema.parse(json(reply.text));
    };
    const waiting = await withTenant(ta, async (tx) => {
      const { rows } = await tx.execute<{ at: string }>(sql`UPDATE conversations
        SET awaiting_reply_since = now() - interval '20 minutes'
        WHERE id IN (${c.c1.id}, ${c.c2.id})
        RETURNING to_char(awaiting_reply_since AT TIME ZONE 'UTC',
          'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS at`);
      return rows[0]!.at;
    });
    await withTenant(tb, (tx) =>
      tx.execute(sql`UPDATE conversations SET awaiting_reply_since = now() - interval '20 minutes'
        WHERE id = ${c.foreign.id}`),
    );
    try {
      await setThreshold(15);
      expect((await list()).find((i) => i.id === c.c1.id)).toMatchObject({
        awaitingReplySince: waiting,
        slaOverdue: true,
      });
      expect(await detail()).toMatchObject({ awaitingReplySince: waiting, slaOverdue: true });
      expect((await list()).find((i) => i.id === c.c3.id)).toMatchObject({
        awaitingReplySince: null,
        slaOverdue: false,
      });
      expect(await listIds('/conversations?sla=overdue', actors.owner!)).toEqual(ids('c1', 'c2'));
      expect(await listIds('/conversations?sla=overdue', actors.sale!)).toEqual(ids('c1'));
      expect(codeOf(await call('/conversations?sla=overdue', actors.custom!))).toBe(
        '403 PERMISSION_DENIED',
      );
      expect(codeOf(await call('/conversations?sla=abc', actors.owner!))).toBe('400 BAD_REQUEST');
      await setThreshold(30);
      expect((await list()).find((i) => i.id === c.c1.id)?.slaOverdue).toBe(false);
      expect((await detail()).slaOverdue).toBe(false);
      await setThreshold(null);
      expect((await list()).find((i) => i.id === c.c1.id)).toMatchObject({
        awaitingReplySince: waiting,
        slaOverdue: false,
      });
      expect((await detail()).slaOverdue).toBe(false);
      expect(await listIds('/conversations?sla=overdue', actors.owner!)).toEqual([]);
      await withTenant(ta, (tx) =>
        tx.execute(sql`UPDATE conversations SET awaiting_reply_since = NULL WHERE id = ${c.c1.id}`),
      );
      expect(await detail()).toMatchObject({ awaitingReplySince: null, slaOverdue: false });
    } finally {
      await app.close();
    }
  }, 60_000);
});

// S3-17a; US-INB-17; brainstorm §3.1; invariants 1, 2, 7: unread / assignee / tag filters inside
// the scoped WHERE, before the cursor; tagId also needs customer.view and is narrowed to it.
describe('inbox filters: unread, assigneeUserId, tagId', () => {
  it('filters within scope, four permission cases, combined and paged', async () => {
    // The app first: the previous describe's app.close() closed the database (DatabaseLifecycle
    // onApplicationShutdown); createApp opens it again before any fixture query.
    const hostFb = `filters-b-${uuidv7()}.spa.localhost`;
    let fa = '';
    let fb = '';
    const app = await createApp(config, createLogger('warn', { write: () => undefined }), [], {
      tenantResolver: {
        resolve: async (req) => ((req.headers.host ?? '').startsWith(hostFb) ? fb : fa),
      },
    });
    await app.listen(0, '127.0.0.1');
    fa = await createTestTenant(`Inbox filters A ${uuidv7()}`);
    fb = await createTestTenant(`Inbox filters B ${uuidv7()}`);
    const keys = ['owner', 'managerA', 'managerB', 'saleA', 'noCv', 'cvAssigned', 'noChat'];
    const actors = Object.fromEntries(
      await Promise.all(
        [...keys, 'ownerB'].map(async (key) => [
          key,
          await signedIn(key === 'ownerB' ? fb : fa, `Filters ${uuidv7()}`),
        ]),
      ),
    ) as Record<string, SignedIn>;
    const qa = await branch(fa, 'Filters qa');
    const qb = await branch(fa, 'Filters qb');
    const qf = await branch(fb, 'Filters qf');
    // Custom roles (branch null): noCv = chat.view all; cvAssigned = chat.view all +
    // customer.view assigned; noChat = customer.view assigned only (no chat.view, no chat.queue).
    const custom: Record<string, [string, 'all' | 'assigned'][]> = {
      noCv: [['chat.view', 'all']],
      cvAssigned: [
        ['chat.view', 'all'],
        ['customer.view', 'assigned'],
      ],
      noChat: [['customer.view', 'assigned']],
    };
    await withTenant(fa, async (tx) => {
      const roleIds = await seedSystemRoles(tx, fa);
      const system = [
        ['owner', 'owner', null],
        ['managerA', 'manager', qa],
        ['managerB', 'manager', qb],
        ['saleA', 'sale', qa],
      ] as const;
      for (const [key, role, branchId] of system) {
        await tx.insert(userBranchRoles).values({
          tenantId: fa,
          userId: actors[key]!.userId,
          roleId: roleIds[role],
          branchId,
        });
      }
      for (const [key, grants] of Object.entries(custom)) {
        const roleId = uuidv7();
        await tx.insert(roles).values({ id: roleId, tenantId: fa, name: `Filters ${roleId}` });
        for (const [permissionKey, scope] of grants) {
          await tx.insert(rolePermissions).values({ tenantId: fa, roleId, permissionKey, scope });
        }
        await tx.insert(userBranchRoles).values({
          tenantId: fa,
          userId: actors[key]!.userId,
          roleId,
          branchId: null,
        });
      }
    });
    await withTenant(fb, async (tx) => {
      const roleIds = await seedSystemRoles(tx, fb);
      await tx.insert(userBranchRoles).values({
        tenantId: fb,
        userId: actors.ownerB!.userId,
        roleId: roleIds.owner,
        branchId: null,
      });
    });
    const aa = await account(fa, qa, actors.owner!.userId);
    const ab = await account(fa, qb, actors.owner!.userId);
    const af = await account(fb, qf, actors.ownerB!.userId);
    // Most recent first: x, y, z, w, v. x/z: Sale A's customers (x also cvAssigned's), tag T on
    // x, y, z; w has only a recalled inbound message; v has no message.
    const c = {
      x: await conversation(fa, qa, aa),
      y: await conversation(fa, qa, aa),
      z: await conversation(fa, qb, ab),
      w: await conversation(fa, qa, aa),
      v: await conversation(fa, qa, aa),
      foreign: await conversation(fb, qf, af),
    };
    const [tagT, tagF] = [uuidv7(), uuidv7()];
    const inbound = (conversationId: string) => sql`INSERT INTO messages (id, tenant_id, sent_at,
        conversation_id, channel_account_id, direction, origin, msg_type, content_kind, text,
        zalo_msg_id, received_at)
      SELECT ${uuidv7()}::uuid, c.tenant_id, now() - interval '1 minute', c.id,
        c.channel_account_id, 'inbound', 'customer', 'webchat', 'text', 'xin chao',
        ${`z-${uuidv7()}`}, now()
      FROM conversations c WHERE c.id = ${conversationId}::uuid`;
    const tag = (tenantId: string, customerId: string, tagId: string, by: string) =>
      sql`INSERT INTO customer_tags (tenant_id, customer_id, tag_id, created_by)
        VALUES (${tenantId}, ${customerId}, ${tagId}, ${by})`;
    await withTenant(fa, async (tx) => {
      await tx.execute(sql`INSERT INTO customer_tag_defs (id, tenant_id, name, color)
        VALUES (${tagT}, ${fa}, 'VIP', 'rose')`);
      for (const key of ['x', 'y', 'z'] as const) {
        await tx.execute(tag(fa, c[key].customerId, tagT, actors.owner!.userId));
        await tx.execute(inbound(c[key].id));
        await tx.execute(sql`UPDATE conversations SET last_message_id =
          (SELECT m.id FROM messages m WHERE m.conversation_id = ${c[key].id})
          WHERE id = ${c[key].id}`);
      }
      await tx.execute(inbound(c.w.id));
      await tx.execute(sql`UPDATE messages SET recalled_at = now()
        WHERE conversation_id = ${c.w.id}`);
      for (const [key, userId, kind] of [
        ['x', actors.saleA!.userId, 'sale'],
        ['z', actors.saleA!.userId, 'sale'],
        ['v', actors.saleA!.userId, 'sale'],
        ['x', actors.cvAssigned!.userId, 'doctor'],
      ] as const) {
        await tx.execute(sql`INSERT INTO customer_assignees (tenant_id, customer_id, user_id, kind)
          VALUES (${fa}, ${c[key].customerId}, ${userId}, ${kind})`);
      }
      await tx.execute(sql`UPDATE conversations
        SET awaiting_reply_since = now() - interval '20 minutes'
        WHERE id IN (${c.x.id}, ${c.z.id}, ${c.v.id})`);
      await tx.execute(sql`UPDATE tenants SET settings = jsonb_set(settings, '{inbox}',
        jsonb_build_object('slaMinutes', 15))`);
    });
    await withTenant(fb, async (tx) => {
      await tx.execute(sql`INSERT INTO customer_tag_defs (id, tenant_id, name, color)
        VALUES (${tagF}, ${fb}, 'VIP', 'rose')`);
      await tx.execute(tag(fb, c.foreign.customerId, tagF, actors.ownerB!.userId));
      await tx.execute(inbound(c.foreign.id));
    });
    const port = (app.getHttpServer().address() as AddressInfo).port;
    const call = (path: string, actor: SignedIn, method: 'GET' | 'POST' = 'GET') =>
      send(port, method, `${actor === actors.ownerB ? hostFb : hostA}:${port}`, path, {
        lines: [['authorization', `Bearer ${actor.token}`]],
        ...(method === 'POST' ? { body: '{}' } : {}),
      });
    const page = async (path: string, actor: SignedIn) => {
      const reply = await call(path, actor);
      expect(reply.status, path).toBe(200);
      return conversationListSchema.parse(json(reply.text));
    };
    const listIds = async (path: string, actor: SignedIn) =>
      (await page(path, actor)).items.map((i) => i.id).sort();
    const ids = (...k: (keyof typeof c)[]) => k.map((key) => c[key].id).sort();
    const [owner, managerA, managerB, saleA] = [
      actors.owner!,
      actors.managerA!,
      actors.managerB!,
      actors.saleA!,
    ];
    try {
      // unread: the caller's own marker; recalled inbound messages never count.
      expect(await listIds('/conversations?unread=true', owner)).toEqual(ids('x', 'y', 'z'));
      expect(await listIds('/conversations?unread=true', managerA)).toEqual(ids('x', 'y'));
      expect(await listIds('/conversations?unread=true', actors.ownerB!)).toEqual(ids('foreign'));

      // assigneeUserId: inside the caller's scope only; another tenant's user matches nothing.
      const bySale = `/conversations?assigneeUserId=${saleA.userId.toUpperCase()}`;
      expect(await listIds(bySale, owner)).toEqual(ids('x', 'z', 'v'));
      expect(await listIds(bySale, managerA)).toEqual(ids('x', 'v'));
      expect(await listIds(bySale, managerB)).toEqual(ids('z'));
      expect(await listIds(bySale, actors.ownerB!)).toEqual([]);
      const byB = `/conversations?assigneeUserId=${actors.ownerB!.userId}`;
      expect(await listIds(byB, owner)).toEqual([]);

      // tagId: needs customer.view (403 without), narrowed to the customer.view scope.
      const byTag = `/conversations?tagId=${tagT}`;
      expect(await listIds(byTag, owner)).toEqual(ids('x', 'y', 'z'));
      expect(await listIds('/conversations', actors.noCv!)).toEqual(ids('x', 'y', 'z', 'w', 'v'));
      const denied = await call(byTag, actors.noCv!);
      expect(codeOf(denied)).toBe('403 PERMISSION_DENIED');
      expect(denied.text).not.toContain(tagT);
      expect(await listIds('/conversations', actors.cvAssigned!)).toEqual(
        ids('x', 'y', 'z', 'w', 'v'),
      );
      expect(await listIds(byTag, actors.cvAssigned!)).toEqual(ids('x'));
      expect(await listIds(`/conversations?tagId=${tagF}`, owner)).toEqual([]);
      expect(await listIds(byTag, actors.ownerB!)).toEqual([]);

      // Combined: the intersection, inside the queue tab and the SLA filter.
      const combo =
        `/conversations?unread=true&sla=overdue&tagId=${tagT}` +
        `&assigneeUserId=${saleA.userId}&queue=exclude`;
      expect(await listIds(combo, owner)).toEqual(ids('x', 'z'));
      expect(await listIds(combo, managerA)).toEqual(ids('x'));
      expect(await listIds(combo, actors.cvAssigned!)).toEqual(ids('x'));

      // Cursor pages with a filter: stable, no repeat, no gap.
      const seen: string[] = [];
      let cursor: string | null = null;
      let pages = 0;
      do {
        const after: string = cursor === null ? '' : `&cursor=${encodeURIComponent(cursor)}`;
        const one = await page(`/conversations?tagId=${tagT}&unread=true&limit=1${after}`, owner);
        seen.push(...one.items.map((i) => i.id));
        cursor = one.nextCursor;
        pages++;
      } while (cursor !== null && pages < 10);
      expect(seen).toEqual([c.x.id, c.y.id, c.z.id]);

      // Reading x moves only the owner's marker: x leaves the owner's unread list, not others'.
      expect((await call(`/conversations/${c.x.id}/read`, owner, 'POST')).status).toBe(200);
      expect(await listIds('/conversations?unread=true', owner)).toEqual(ids('y', 'z'));
      expect(await listIds('/conversations?unread=true', managerA)).toEqual(ids('x', 'y'));
      expect(await listIds(combo, owner)).toEqual(ids('z'));

      // Validation and the missing chat.view / chat.queue regression.
      for (const query of [
        'unread=yes',
        'unread=false',
        'unread=1',
        'assigneeUserId=abc',
        'tagId=abc',
      ]) {
        expect(codeOf(await call(`/conversations?${query}`, owner)), query).toBe('400 BAD_REQUEST');
      }
      for (const query of ['', `?tagId=${tagT}`, '?unread=true']) {
        expect(codeOf(await call(`/conversations${query}`, actors.noChat!)), query).toBe(
          '403 PERMISSION_DENIED',
        );
      }
    } finally {
      await app.close();
    }
  }, 60_000);
});
