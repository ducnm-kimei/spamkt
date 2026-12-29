// S3-08c: quick replies rendered for one conversation over HTTP (Compose only; US-INB-13;
// permissions.md §5, §7.1 items 2d, 2f, §8; CLAUDE.md invariants 2, 6, 7, 8). Four permission
// cases (real system roles plus custom roles), the queue reaches it without assigning, locking,
// queueing or touching the conversation row, whole-spa replies plus the conversation's branch
// only, variables filled with the name masked without customer.phone.full (one
// conversation.phone_viewed when an unmasked name with a phone is shown), an empty `text` when the
// result is blank or too long (the composer never gets the raw template), and the name and the
// reply text never in the API log, an audit row or an outbox payload.
// S15-04c (M12): the replies follow the Zalo account's branch list (whole spa + each listed branch
// the sender covers: chat.send ∪ queue reach, or a role there with an assigned/own send), with
// the branch name.
import type { AddressInfo } from 'node:net';
import { createLogger } from '@spamkt/logger';
import {
  type ConversationQuickReply,
  conversationQuickReplyListSchema,
  quickReplySchema,
} from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app.module.js';
import { branches, rolePermissions, roles, userBranchRoles } from '../../src/db/schema/index.js';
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

const hostA = `cqr-a-${uuidv7()}.spa.localhost`;
const MARKER = `Bi mat ${uuidv7()}`;
const PHONE = '0901234567';
// S35-01c: the list shows `<code> - <name>` to staff; a reply sent to the customer never does.
const CODE = 'KHLEAK01';
const logs: string[] = [];
let server: Server;
let ta: string;
let tb: string;
let B: string;
let C: string;
let accB: string;
let systemRoles: Awaited<ReturnType<typeof seedSystemRoles>>;
type Key =
  'owner' | 'mgrB' | 'saleB1' | 'saleB2' | 'saleBQueue' | 'noQueue' | 'saleC' | 'ktvB' | 'ownerT2';
let u: Record<Key, SignedIn>;
let foreignConv: string;
const t: Record<'spaHi' | 'spaPlain' | 'inB' | 'inC', string> = {
  spaHi: '',
  spaPlain: '',
  inB: '',
  inC: '',
};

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
/** A conversation of a new customer (`name` its display name; `sale` assigned when given). */
async function conversation(
  tenantId: string,
  branchId: string,
  accountId: string,
  opts: { sale?: string; name?: string | null; group?: boolean } = {},
) {
  const [id, customerId] = [uuidv7(), uuidv7()];
  await withTenant(tenantId, async (tx) => {
    if (opts.group !== true) {
      await tx.execute(sql`INSERT INTO customers (id, tenant_id, source,
          display_name, customer_code)
        VALUES (${customerId}, ${tenantId}, 'zalo', ${opts.name ?? null}, ${CODE})`);
    }
    await tx.execute(sql`INSERT INTO conversations (id, tenant_id, branch_id, channel_account_id,
        customer_id, thread_type, thread_id, status, status_at, last_message_at,
        awaiting_reply_since)
      VALUES (${id}, ${tenantId}, ${branchId}, ${accountId},
        ${opts.group === true ? null : customerId}, ${opts.group === true ? 'group' : 'user'},
        ${`thr-${uuidv7()}`}, 'new', now(), now() - interval '1 hour',
        ${opts.group === true ? null : sql`now() - interval '1 hour'`})`);
  });
  if (opts.sale !== undefined) {
    await asOwnerTenant(tenantId, (client) =>
      client.query(
        "INSERT INTO customer_assignees (tenant_id, customer_id, user_id, kind) VALUES ($1, $2, $3, 'sale')",
        [tenantId, customerId, opts.sale],
      ),
    );
  }
  return { id, customerId };
}

async function call(method: string, path: string, actor: SignedIn, body?: unknown) {
  return send(server.port, method, `${hostA}:${server.port}`, path, {
    lines: [['authorization', `Bearer ${actor.token}`]],
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}
const get = (conv: string, actor: SignedIn) =>
  call('GET', `/conversations/${conv}/quick-replies`, actor);
async function itemsOf(conv: string, actor: SignedIn): Promise<ConversationQuickReply[]> {
  const reply = await get(conv, actor);
  expect(reply.status).toBe(200);
  expect(reply.headers['cache-control']).toBe('no-store');
  expect(reply.text).not.toContain(CODE);
  return conversationQuickReplyListSchema.parse(json(reply.text)).items;
}
async function reply(branchId: string | null, title: string, body: string) {
  const made = await call('POST', '/quick-replies', u.owner, { branchId, title, body });
  expect(made.status).toBe(201);
  return quickReplySchema.parse(json(made.text)).id;
}
const dropReply = async (id: string) =>
  expect((await call('DELETE', `/quick-replies/${id}`, u.owner)).status).toBe(204);
const byId = (items: ConversationQuickReply[], id: string) => items.find((i) => i.id === id)!;

function problemOf(text: string) {
  const problem = json(text);
  delete problem.requestId;
  delete problem.instance;
  return problem;
}
function sameMisses(replies: { status: number; text: string; headers: object }[]) {
  for (const r of replies) expect(codeOf(r)).toBe('404 NOT_FOUND');
  const first = problemOf(replies[0]!.text);
  for (const r of replies) expect(problemOf(r.text)).toEqual(first);
}
const tenantRows = <T extends Record<string, unknown>>(
  tenantId: string,
  query: ReturnType<typeof sql>,
) => withTenant(tenantId, async (tx) => (await tx.execute<T>(query)).rows);
const phoneViews = (objectId: string) =>
  tenantRows<{ actorId: string; before: unknown; after: unknown }>(
    ta,
    sql`SELECT actor_id AS "actorId", before, after FROM audit_logs
      WHERE object_id = ${objectId} AND action = 'conversation.phone_viewed'`,
  );

beforeAll(async () => {
  ta = await createTestTenant(`CQR A ${uuidv7()}`);
  tb = await createTestTenant(`CQR B ${uuidv7()}`);
  const keys = Object.keys({
    owner: 1,
    mgrB: 1,
    saleB1: 1,
    saleB2: 1,
    saleBQueue: 1,
    noQueue: 1,
    saleC: 1,
    ktvB: 1,
    ownerT2: 1,
  }) as Key[];
  const entries: [Key, SignedIn][] = [];
  for (const key of keys) {
    entries.push([
      key,
      await signedIn(key === 'ownerT2' ? tb : ta, `Nhan Vien ${key} ${uuidv7()}`),
    ]);
  }
  u = Object.fromEntries(entries) as Record<Key, SignedIn>;
  [B, C] = [await branch(ta, 'CQR B'), await branch(ta, 'CQR C')];
  const T2 = await branch(tb, 'CQR T2');
  await withTenant(ta, async (tx) => {
    const ids = await seedSystemRoles(tx, ta);
    systemRoles = ids;
    const custom = async (name: string, grants: [string, 'branch' | 'assigned'][]) => {
      const id = uuidv7();
      await tx.insert(roles).values({ id, tenantId: ta, name: `${name} ${id}` });
      for (const [permissionKey, scope] of grants) {
        await tx.insert(rolePermissions).values({ tenantId: ta, roleId: id, permissionKey, scope });
      }
      return id;
    };
    const queueRole = await custom('Sale queue', [
      ['chat.send', 'assigned'],
      ['chat.queue', 'branch'],
    ]);
    const noQueueRole = await custom('Sale no queue', [
      ['chat.view', 'assigned'],
      ['chat.send', 'assigned'],
    ]);
    const viewRole = await custom('View only', [['chat.view', 'branch']]);
    const plan: [Key, string, string | null][] = [
      ['owner', ids.owner, null],
      ['mgrB', ids.manager, B],
      ['saleB1', ids.sale, B],
      ['saleB2', ids.sale, B],
      ['saleBQueue', queueRole, B],
      ['noQueue', noQueueRole, B],
      ['saleC', ids.sale, C],
      ['ktvB', viewRole, B],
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
  accB = await account(ta, B, u.owner.userId);
  const accT2 = await account(tb, T2, u.ownerT2.userId);
  foreignConv = (await conversation(tb, T2, accT2, { sale: u.ownerT2.userId })).id;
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
  t.spaHi = await reply(null, 'A chao', 'Chào {ten_khach}');
  t.spaPlain = await reply(null, 'b cam on', 'Cảm ơn chị');
  t.inB = await reply(B, 'C hen', 'Hẹn {gio_hen}');
  t.inC = await reply(C, 'D khac', 'Khác');
}, 60_000);
afterAll(async () => {
  await server?.app.close();
  await closeDatabase();
});

describe('GET /conversations/:id/quick-replies', () => {
  it('four cases: 200 in scope, 403 without chat.send, 404 out of scope / other tenant', async () => {
    const conv = await conversation(ta, B, accB, { sale: u.saleB1.userId, name: 'Chị Lan' });
    expect((await itemsOf(conv.id, u.saleB1)).length).toBeGreaterThan(0);
    expect(codeOf(await get(conv.id, u.ktvB))).toBe('403 PERMISSION_DENIED');
    const misses = [
      await get(conv.id, u.saleB2),
      await get(conv.id, u.saleC),
      await get(foreignConv, u.owner),
      await get(uuidv7(), u.owner),
      await get('not-a-uuid', u.owner),
    ];
    sameMisses(misses);
    for (const miss of misses) expect(miss.headers['cache-control']).toBe('no-store');
  });

  it('the queue: 200 without assigning or writing anything; no chat.queue → 404', async () => {
    const queue = await conversation(ta, B, accB, { name: 'Chị Hoa' });
    const stateOf = () =>
      tenantRows<Record<string, unknown>>(
        ta,
        sql`SELECT status, last_message_at::text AS "lastMessageAt",
            awaiting_reply_since::text AS "awaitingReplySince", updated_at::text AS "updatedAt",
            (SELECT count(*)::int FROM messages m WHERE m.conversation_id = c.id) AS "messages",
            (SELECT count(*)::int FROM customer_assignees a
              WHERE a.customer_id = c.customer_id) AS "assignees",
            (SELECT count(*)::int FROM customer_assignee_events e
              WHERE e.customer_id = c.customer_id) AS "assigneeEvents",
            (SELECT count(*)::int FROM outbox_events) AS "outbox"
          FROM conversations c WHERE c.id = ${queue.id}`,
      );
    const before = await stateOf();
    const items = await itemsOf(queue.id, u.saleBQueue);
    expect(byId(items, t.spaHi).text).toBe('Chào Chị Hoa');
    expect(await stateOf()).toEqual(before);
    expect(before[0]).toMatchObject({ messages: 0, assignees: 0, assigneeEvents: 0 });
    sameMisses([await get(queue.id, u.noQueue), await get(uuidv7(), u.owner)]);
  });

  it('whole spa first, then the conversation branch only, by title', async () => {
    const conv = await conversation(ta, B, accB, { sale: u.saleB1.userId, name: 'Chị Lan' });
    for (const actor of [u.saleB1, u.mgrB, u.owner]) {
      const items = await itemsOf(conv.id, actor);
      expect(items.map((i) => i.id)).toEqual([t.spaHi, t.spaPlain, t.inB]);
      expect(items.map((i) => i.branchId)).toEqual([null, null, B]);
    }
    const items = await itemsOf(conv.id, u.saleB1);
    expect(items[0]).toEqual({
      id: t.spaHi,
      branchId: null,
      branchName: null,
      title: 'A chao',
      text: 'Chào Chị Lan',
      missing: [],
      tooLong: false,
    });
    expect(items[1]).toMatchObject({ text: 'Cảm ơn chị', missing: [], tooLong: false });
  });

  it('fills variables: gio_hen missing (until S4), no name or a group: ten_khach missing', async () => {
    const conv = await conversation(ta, B, accB, { sale: u.saleB1.userId, name: 'Chị Lan' });
    const hen = byId(await itemsOf(conv.id, u.saleB1), t.inB);
    expect(hen).toMatchObject({ text: 'Hẹn ', missing: ['gio_hen'], tooLong: false });
    expect(hen.text).not.toContain('{gio_hen}');
    const nameless = await conversation(ta, B, accB, { sale: u.saleB1.userId, name: null });
    const hi = byId(await itemsOf(nameless.id, u.saleB1), t.spaHi);
    expect(hi).toMatchObject({ text: 'Chào ', missing: ['ten_khach'], tooLong: false });
    const group = await conversation(ta, B, accB, { group: true });
    const inGroup = byId(await itemsOf(group.id, u.owner), t.spaHi);
    expect(inGroup).toMatchObject({ text: 'Chào ', missing: ['ten_khach'] });
    expect(await phoneViews(group.id)).toHaveLength(0);
  });

  it('never hands the raw template: blank or too long → text "" (tooLong flags the length)', async () => {
    const conv = await conversation(ta, B, accB, {
      sale: u.saleB1.userId,
      name: 'Nguyễn Thị Thanh Hương Spa VIP',
    });
    const blank = await reply(B, 'E trong', '{gio_hen}');
    const spaces = await reply(B, 'F trong', '  {gio_hen} \n');
    const long = await reply(B, 'G dai', '{ten_khach}'.repeat(181));
    const items = await itemsOf(conv.id, u.saleB1);
    expect(byId(items, blank)).toMatchObject({ text: '', missing: ['gio_hen'], tooLong: false });
    expect(byId(items, spaces)).toMatchObject({ text: '', missing: ['gio_hen'], tooLong: false });
    expect(byId(items, long)).toMatchObject({ text: '', missing: [], tooLong: true });
    for (const id of [blank, spaces, long]) await dropReply(id);
  });

  it('the name and the reply text are in no log line, audit row or outbox payload', async () => {
    const conv = await conversation(ta, B, accB, {
      sale: u.saleB1.userId,
      name: `Chi ${MARKER}`,
    });
    const marked = await reply(B, `H ${uuidv7()}`, `Noi dung ${MARKER} {ten_khach}`);
    expect(byId(await itemsOf(conv.id, u.saleB1), marked).text).toContain(MARKER);
    await itemsOf(conv.id, u.owner);
    await dropReply(marked);
    expect(logs.join('\n')).not.toContain(MARKER);
    const audits = await tenantRows<{ before: unknown; after: unknown }>(
      ta,
      sql`SELECT before, after FROM audit_logs`,
    );
    expect(JSON.stringify(audits)).not.toContain(MARKER);
    const outbox = await tenantRows<{ payload: unknown }>(
      ta,
      sql`SELECT payload FROM outbox_events`,
    );
    expect(JSON.stringify(outbox)).not.toContain(MARKER);
  });

  it('masks a phone in the name without customer.phone.full; unmasked is audited once', async () => {
    const conv = await conversation(ta, B, accB, { sale: u.saleB1.userId, name: PHONE });
    const masked = byId(await itemsOf(conv.id, u.saleB1), t.spaHi);
    expect(masked.text).not.toContain(PHONE);
    expect(masked.text).toMatch(/^Chào .*567$/);
    expect(await phoneViews(conv.id)).toHaveLength(0);
    const full = byId(await itemsOf(conv.id, u.owner), t.spaHi);
    expect(full.text).toBe(`Chào ${PHONE}`);
    const views = await phoneViews(conv.id);
    expect(views).toHaveLength(1);
    expect(views[0]!.actorId).toBe(u.owner.userId);
    expect(JSON.stringify(views)).not.toContain(PHONE);
    // A name without a phone: no audit.
    const plain = await conversation(ta, B, accB, { sale: u.saleB1.userId, name: 'Chị Lan' });
    await itemsOf(plain.id, u.owner);
    expect(await phoneViews(plain.id)).toHaveLength(0);
    // No reply shows {ten_khach}: no audit either.
    await dropReply(t.spaHi);
    const items = await itemsOf(conv.id, u.owner);
    expect(items.map((i) => i.id)).toEqual([t.spaPlain, t.inB]);
    expect(await phoneViews(conv.id)).toHaveLength(1);
  });
});

describe('S15-04c account list', () => {
  // Runs after the block above: t.spaHi is gone, so the whole spa is t.spaPlain only; B holds
  // t.inB, C holds t.inC. The A account's list is {A, B}.
  let A: string;
  let accA: string;
  let rA: string;
  let saleA: SignedIn;
  let mgrC: SignedIn;
  const ids = (items: ConversationQuickReply[]) => items.map((i) => i.id);
  beforeAll(async () => {
    A = await branch(ta, 'CQR A');
    saleA = await signedIn(ta, `Nhan Vien saleA ${uuidv7()}`);
    mgrC = await signedIn(ta, `Nhan Vien mgrC ${uuidv7()}`);
    await withTenant(ta, (tx) =>
      tx.insert(userBranchRoles).values([
        { tenantId: ta, userId: saleA.userId, roleId: systemRoles.sale, branchId: A },
        { tenantId: ta, userId: mgrC.userId, roleId: systemRoles.manager, branchId: C },
      ]),
    );
    accA = await account(ta, A, u.owner.userId);
    await withTenant(ta, (tx) =>
      tx.execute(sql`INSERT INTO channel_account_branches (tenant_id, channel_account_id, branch_id)
        VALUES (${ta}, ${accA}, ${B})`),
    );
    rA = await reply(A, 'Z cua A', 'Của A');
  }, 60_000);

  it('each sender gets the whole spa + the listed branches they cover; a link removal applies', async () => {
    const saleB = await conversation(ta, A, accA, { sale: u.saleB1.userId, name: 'Chị Mai' });
    const saleAConv = await conversation(ta, A, accA, { sale: saleA.userId, name: 'Chị Đào' });
    const queue = await conversation(ta, A, accA, { name: 'Chị Cúc' });

    // 1. Owner (all): whole spa, then A and B by branch name, with the names; never C.
    const all = await itemsOf(saleB.id, u.owner);
    expect(ids(all)).toEqual([t.spaPlain, rA, t.inB]);
    expect(all.map((i) => i.branchName)).toEqual([null, 'CQR A', 'CQR B']);
    expect(ids(all)).not.toContain(t.inC);
    // 2. Manager of B (chat.send branch B).
    expect(ids(await itemsOf(saleB.id, u.mgrB))).toEqual([t.spaPlain, t.inB]);
    // 3. Sale of B, assigned (a role at B).
    expect(ids(await itemsOf(saleB.id, u.saleB1))).toEqual([t.spaPlain, t.inB]);
    // 4. Sale of A, assigned (a role at A).
    expect(ids(await itemsOf(saleAConv.id, saleA))).toEqual([t.spaPlain, rA]);
    // 5. Sale of B from the queue (no sale yet, chat.queue branch B).
    expect(ids(await itemsOf(queue.id, u.saleBQueue))).toEqual([t.spaPlain, t.inB]);
    // 8. Manager of C: the conversation is out of scope.
    // 9. Another tenant's conversation. 10. No chat.send.
    sameMisses([await get(saleB.id, mgrC), await get(foreignConv, u.owner)]);
    expect(codeOf(await get(saleB.id, u.ktvB))).toBe('403 PERMISSION_DENIED');

    await withTenant(ta, (tx) =>
      tx.execute(sql`DELETE FROM channel_account_branches
        WHERE channel_account_id = ${accA} AND branch_id = ${B}`),
    );
    // 6. Manager of B once B left the list: 404.
    sameMisses([await get(saleB.id, u.mgrB), await get(uuidv7(), u.owner)]);
    // 7. The assigned sale of B still reaches it (assigned, M4) but B is no longer listed.
    expect(ids(await itemsOf(saleB.id, u.saleB1))).toEqual([t.spaPlain]);
  });
});
