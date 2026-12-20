// S3-07c: the in-app notification list and its read marker over HTTP (Compose only; US-INB-12;
// permissions.md §7.1 item 2g, §8; erd.md decision 24; CLAUDE.md invariants 1, 2, 7). Only the
// caller's own rows (RLS keeps tenants apart); the conversation of each row is re-scoped at read
// time with the caller's permissions NOW: lost through the assignee API, the same row keeps only
// its kind and time (no conversation id, no name). The name is masked without customer.phone.full;
// keyset pages; the unread count stops at 100; marking read touches only the caller's unread rows
// and rings the caller's bell (outbox notifications.changed) only when something changed.
import {
  maskPhonesInText,
  markNotificationsReadResultSchema,
  notificationListSchema,
} from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { branches, rolePermissions, roles, userBranchRoles } from '../../src/db/schema/index.js';
import { createChannelAccount } from '../../src/modules/channel/channel-account.repository.js';
import { seedSystemRoles } from '../../src/modules/rbac/seed-system-roles.js';
import { closeDatabase, withTenant } from '../../src/platform/db/index.js';
import { onGatewayConnection } from '../support/db.js';
import { send } from '../support/http.js';
import {
  bindHost,
  codeOf,
  json,
  type Server,
  type SignedIn,
  signedIn,
  startServer,
} from '../support/session-http.js';
import { createTestTenant } from '../support/tenant-fixture.js';

const hostA = `notif-a-${uuidv7().slice(-12)}.spa.localhost`;
const hostB = `notif-b-${uuidv7().slice(-12)}.spa.localhost`;
const PHONE = `09${String(Date.now()).slice(-8)}`;
const NAME = `Chi Lan ${PHONE}`;
let server: Server;
let ta: string;
let tb: string;
let B: string;
type Key = 'owner' | 'mgrB' | 'saleB1' | 'saleB2' | 'noChat' | 'pager' | 'counter' | 'ownerT2';
let u: Record<Key, SignedIn>;
let conv: { id: string; customerId: string };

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
/** A 1-1 conversation of a new customer named `name`, no assignee. */
async function conversation(tenantId: string, branchId: string, accountId: string, name: string) {
  const [id, customerId] = [uuidv7(), uuidv7()];
  await withTenant(tenantId, async (tx) => {
    await tx.execute(sql`INSERT INTO customers (id, tenant_id, source,
        display_name) VALUES (${customerId}, ${tenantId}, 'zalo', ${name})`);
    await tx.execute(sql`INSERT INTO conversations (id, tenant_id, branch_id, channel_account_id,
        customer_id, thread_type, thread_id, status, status_at, last_message_at)
      VALUES (${id}, ${tenantId}, ${branchId}, ${accountId}, ${customerId}, 'user',
        ${`thr-${uuidv7()}`}, 'new', now(), now() - interval '1 hour')`);
  });
  return { id, customerId };
}
/** Fixture notification rows of `userId` (as spa_app), each `at` given or now(); their ids. */
async function rows(
  tenantId: string,
  userId: string,
  n: number,
  opts: { conversationId?: string; at?: string; kind?: string } = {},
) {
  const ids: string[] = [];
  await withTenant(tenantId, async (tx) => {
    for (let i = 0; i < n; i++) {
      const id = uuidv7();
      ids.push(id);
      await tx.execute(sql`INSERT INTO notifications (id, tenant_id, user_id, kind,
          conversation_id, ref_id, dedupe_key, created_at)
        VALUES (${id}, ${tenantId}, ${userId}, ${opts.kind ?? 'assigned'},
          ${opts.conversationId ?? null}, ${uuidv7()}, ${`fixture:${id}`},
          COALESCE(${opts.at ?? null}::timestamptz, now()))`);
    }
  });
  return ids;
}

const call = (host: string, method: string, path: string, who?: SignedIn, body?: unknown) =>
  send(server.port, method, `${host}:${server.port}`, path, {
    lines: who === undefined ? [] : [['authorization', `Bearer ${who.token}`]],
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
const list = (who: SignedIn, query = '', host = hostA) =>
  call(host, 'GET', `/notifications${query}`, who);
async function listed(who: SignedIn, query = '', host = hostA) {
  const reply = await list(who, query, host);
  expect(reply.status).toBe(200);
  return notificationListSchema.parse(json(reply.text));
}
const markRead = (who: SignedIn, body: unknown, host = hostA) =>
  call(host, 'POST', '/notifications/read', who, body);
const readAtOf = async (tenantId: string, id: string) =>
  withTenant(tenantId, async (tx) => {
    const { rows: found } = await tx.execute<{ readAt: string | null }>(
      sql`SELECT read_at AS "readAt" FROM notifications WHERE id = ${id}`,
    );
    return found[0]!.readAt;
  });
const bellEvents = (userId: string) =>
  withTenant(ta, async (tx) => {
    const { rows: found } = await tx.execute<{ payload: { userIds: string[] } }>(sql`SELECT payload
      FROM outbox_events WHERE event_type = 'notifications.changed'
        AND payload->'userIds' ? ${userId} ORDER BY created_at, id`);
    return found.map((r) => r.payload);
  });

beforeAll(async () => {
  ta = await createTestTenant(`Notifications A ${uuidv7()}`);
  tb = await createTestTenant(`Notifications B ${uuidv7()}`);
  bindHost(hostA, ta);
  bindHost(hostB, tb);
  const keys: Key[] = ['owner', 'mgrB', 'saleB1', 'saleB2', 'noChat', 'pager', 'counter'];
  const entries: [Key, SignedIn][] = [];
  for (const key of keys) entries.push([key, await signedIn(ta, `Nhan Vien ${key}`)]);
  entries.push(['ownerT2', await signedIn(tb, 'Chu T2')]);
  u = Object.fromEntries(entries) as Record<Key, SignedIn>;
  B = await branch(ta, 'Notifications B');
  const T2 = await branch(tb, 'Notifications T2');
  await withTenant(ta, async (tx) => {
    const ids = await seedSystemRoles(tx, ta);
    const noChatRole = uuidv7();
    await tx.insert(roles).values({ id: noChatRole, tenantId: ta, name: `No chat ${noChatRole}` });
    await tx.insert(rolePermissions).values({
      tenantId: ta,
      roleId: noChatRole,
      permissionKey: 'customer.view',
      scope: 'assigned',
    });
    const plan: [Key, string, string | null][] = [
      ['owner', ids.owner, null],
      ['mgrB', ids.manager, B],
      ['saleB1', ids.sale, B],
      ['saleB2', ids.sale, B],
      ['noChat', noChatRole, B],
      ['pager', ids.sale, B],
      ['counter', ids.sale, B],
    ];
    for (const [key, roleId, branchId] of plan) {
      await tx
        .insert(userBranchRoles)
        .values({ tenantId: ta, userId: u[key].userId, roleId, branchId });
    }
  });
  await withTenant(tb, async (tx) => {
    const t2 = await seedSystemRoles(tx, tb);
    await tx
      .insert(userBranchRoles)
      .values({ tenantId: tb, userId: u.ownerT2.userId, roleId: t2.owner, branchId: null });
  });
  const accB = await account(ta, B, u.owner.userId);
  await account(tb, T2, u.ownerT2.userId);
  conv = await conversation(ta, B, accB, NAME);
  server = await startServer();
}, 120_000);
afterAll(async () => {
  await server?.app.close();
  await closeDatabase();
});

describe('GET /notifications and POST /notifications/read', () => {
  let saleMention = '';
  let saleAssigned = '';
  let mgrMention = '';
  let mgrNote = '';

  it('401 without a token on both routes', async () => {
    expect(codeOf(await call(hostA, 'GET', '/notifications'))).toBe('401 AUTH_UNAUTHENTICATED');
    expect(codeOf(await call(hostA, 'POST', '/notifications/read', undefined, { all: true }))).toBe(
      '401 AUTH_UNAUTHENTICATED',
    );
  });

  it('assigned and mention rows written by the API list with their conversation', async () => {
    const base = `/conversations/${conv.id}/assignees`;
    for (const who of [u.saleB1, u.saleB2]) {
      const reply = await call(hostA, 'POST', base, u.mgrB, { userId: who.userId, kind: 'sale' });
      expect(reply.status).toBe(201);
    }
    const toMgr = await call(hostA, 'POST', `/conversations/${conv.id}/notes`, u.saleB1, {
      body: 'Nho chi goi lai',
      mentionUserIds: [u.mgrB.userId],
    });
    expect(toMgr.status).toBe(201);
    mgrNote = String(json(toMgr.text).id);
    const toSale = await call(hostA, 'POST', `/conversations/${conv.id}/notes`, u.mgrB, {
      body: 'Em xem nhe',
      mentionUserIds: [u.saleB1.userId],
    });
    expect(toSale.status).toBe(201);
    const saleNote = String(json(toSale.text).id);

    const reply = await list(u.mgrB);
    expect(reply.headers['cache-control']).toBe('no-store');
    const mgr = notificationListSchema.parse(json(reply.text));
    expect(mgr.items).toHaveLength(1);
    expect(mgr.items[0]).toMatchObject({
      kind: 'mention',
      readAt: null,
      conversation: { id: conv.id, name: NAME }, // customer.phone.full on branch B: unmasked
      noteId: mgrNote,
    });
    expect(mgr.unreadCount).toBe(1);
    mgrMention = mgr.items[0]!.id;

    const sale = await listed(u.saleB1);
    expect(sale.items.map((i) => i.kind)).toEqual(['mention', 'assigned']); // newest first
    const masked = { id: conv.id, name: maskPhonesInText(NAME) };
    expect(masked.name).not.toBe(NAME);
    expect(sale.items[0]).toMatchObject({ conversation: masked, noteId: saleNote });
    expect(sale.items[1]).toMatchObject({ conversation: masked, noteId: null });
    expect(sale.unreadCount).toBe(2);
    expect(Object.keys(sale.items[0]!).sort()).toEqual(
      ['campaign', 'conversation', 'createdAt', 'id', 'kind', 'noteId', 'readAt'].sort(),
    );
    [saleMention, saleAssigned] = [sale.items[0]!.id, sale.items[1]!.id];
  });

  it('only the caller rows; another user id is ignored by mark read', async () => {
    const mgr = await listed(u.mgrB);
    expect(mgr.items.map((i) => i.id)).toEqual([mgrMention]);
    const before = await bellEvents(u.mgrB.userId);
    const reply = await markRead(u.mgrB, { ids: [saleMention, saleAssigned] });
    expect(reply.status).toBe(200);
    expect(markNotificationsReadResultSchema.parse(json(reply.text))).toEqual({ unreadCount: 1 });
    expect(await readAtOf(ta, saleMention)).toBeNull();
    expect(await readAtOf(ta, saleAssigned)).toBeNull();
    expect(await bellEvents(u.mgrB.userId)).toEqual(before); // nothing of mine changed
    expect(await bellEvents(u.saleB1.userId)).toHaveLength(2); // assigned + mention (phase b)
  });

  it('tenants never cross: neither the list nor mark read reaches the other tenant', async () => {
    const [foreign] = await rows(tb, u.ownerT2.userId, 1);
    const own = await listed(u.ownerT2, '', hostB);
    expect(own.items.map((i) => i.id)).toEqual([foreign]);
    const owner = await listed(u.owner);
    expect(owner.items.map((i) => i.id)).not.toContain(foreign);
    expect((await markRead(u.owner, { ids: [foreign!, uuidv7()] })).status).toBe(200);
    expect(await readAtOf(tb, foreign!)).toBeNull();
  });

  it('losing the conversation through the assignee API hides its id and name', async () => {
    const removed = await call(
      hostA,
      'DELETE',
      `/conversations/${conv.id}/assignees/${u.saleB1.userId}`,
      u.mgrB,
    );
    expect(removed.status).toBe(204);
    expect((await call(hostA, 'GET', `/conversations/${conv.id}`, u.saleB1)).status).toBe(404);
    const reply = await list(u.saleB1);
    expect(reply.status).toBe(200);
    const sale = notificationListSchema.parse(json(reply.text));
    expect(sale.items.map((i) => [i.id, i.kind, i.conversation, i.noteId])).toEqual([
      [saleMention, 'mention', null, null],
      [saleAssigned, 'assigned', null, null],
    ]);
    expect(sale.unreadCount).toBe(2);
    for (const secret of [conv.id, conv.customerId, NAME, PHONE, 'Chi Lan', mgrNote]) {
      expect(reply.text).not.toContain(secret);
    }
    // The manager still sees it.
    expect((await listed(u.mgrB)).items[0]!.conversation).toEqual({ id: conv.id, name: NAME });
  });

  it('without chat.view and chat.queue: 200, every item without conversation', async () => {
    const [id] = await rows(ta, u.noChat.userId, 1, { conversationId: conv.id });
    const reply = await list(u.noChat);
    expect(reply.status).toBe(200);
    const page = notificationListSchema.parse(json(reply.text));
    expect(page.items).toEqual([
      expect.objectContaining({ id, kind: 'assigned', conversation: null, noteId: null }),
    ]);
    expect(reply.text).not.toContain(conv.id);
    expect(reply.text).not.toContain(PHONE);
  });

  it('a group notification names the group from channel_contacts, else the title, else null', async () => {
    const accountId = await withTenant(ta, async (tx) => {
      const found = await tx.execute<{ id: string }>(
        sql`SELECT id FROM channel_accounts WHERE branch_id = ${B} LIMIT 1`,
      );
      return found.rows[0]!.id;
    });
    const group = async (title: string | null, contactName: string | null | undefined) => {
      const [id, threadId] = [uuidv7(), `grp-${uuidv7()}`];
      await withTenant(ta, async (tx) => {
        await tx.execute(sql`INSERT INTO conversations (id, tenant_id, branch_id,
            channel_account_id, customer_id, thread_type, thread_id, title, status, status_at,
            last_message_at)
          VALUES (${id}, ${ta}, ${B}, ${accountId}, NULL, 'group', ${threadId}, ${title}, 'new',
            now(), now() - interval '1 hour')`);
      });
      if (contactName !== undefined) {
        await onGatewayConnection(async (query) => {
          await query('BEGIN');
          try {
            await query("SELECT set_config('app.tenant_id', $1, true)", [ta]);
            await query(
              `INSERT INTO channel_contacts (tenant_id, id, channel_account_id,
                 kind, external_id, display_name, global_id, is_friend, member_count, last_synced_at)
               VALUES ($1, $2, $3, 'group', $4, $5, NULL, false, NULL, now())`,
              [ta, uuidv7(), accountId, threadId, contactName],
            );
            await query('COMMIT');
          } catch (error) {
            await query('ROLLBACK');
            throw error;
          }
        });
      }
      return id;
    };
    const synced = await group('Tieu de cu', 'Nhom Spa Hoa');
    const titled = await group('Tieu de nhom', undefined);
    const bare = await group(null, undefined);
    const rowOf = async (conversationId: string) =>
      (await rows(ta, u.mgrB.userId, 1, { conversationId }))[0]!;
    const [nSynced, nTitled, nBare] = [await rowOf(synced), await rowOf(titled), await rowOf(bare)];
    const mgr = new Map((await listed(u.mgrB, '?limit=50')).items.map((i) => [i.id, i]));
    expect(mgr.get(nSynced)!.conversation).toEqual({ id: synced, name: 'Nhom Spa Hoa' });
    expect(mgr.get(nTitled)!.conversation).toEqual({ id: titled, name: 'Tieu de nhom' });
    expect(mgr.get(nBare)!.conversation).toEqual({ id: bare, name: null });

    // Out of scope: the same group row keeps neither conversation id nor name.
    const [hidden] = await rows(ta, u.noChat.userId, 1, { conversationId: synced });
    const reply = await list(u.noChat, '?limit=50');
    expect(reply.status).toBe(200);
    const page = notificationListSchema.parse(json(reply.text));
    expect(page.items.find((i) => i.id === hidden)).toMatchObject({ conversation: null });
    expect(reply.text).not.toContain('Nhom Spa Hoa');
    expect(reply.text).not.toContain(synced);
  });

  it('campaign kinds carry the campaign id only while the caller still passes its view scope', async () => {
    const campaignId = uuidv7();
    const segmentId = uuidv7();
    await withTenant(ta, async (tx) => {
      const acc = (
        await tx.execute<{ id: string }>(
          sql`SELECT id FROM channel_accounts WHERE branch_id = ${B} LIMIT 1`,
        )
      ).rows[0]!;
      await tx.execute(sql`INSERT INTO segments (id, tenant_id, branch_id, name, filter,
          filter_version, created_by) VALUES (${segmentId}, ${ta}, ${B}, 'S', '{}'::jsonb, 1,
          ${u.mgrB.userId})`);
      await tx.execute(sql`INSERT INTO campaigns (id, tenant_id, branch_id, channel_account_id,
          name, segment_id, template, created_by)
        VALUES (${campaignId}, ${ta}, ${B}, ${acc.id}, 'Campaign', ${segmentId}, 'Hello',
          ${u.mgrB.userId})`);
    });
    const insert = (kind: string, userId: string) =>
      withTenant(ta, async (tx) => {
        const id = uuidv7();
        await tx.execute(sql`INSERT INTO notifications (id, tenant_id, user_id, kind,
            conversation_id, ref_id, dedupe_key)
          VALUES (${id}, ${ta}, ${userId}, ${kind}, NULL, ${campaignId}, ${`fixture:${id}`})`);
        return id;
      });
    const own = await insert('campaign_auto_paused', u.mgrB.userId);
    const sale = await insert('campaign_auto_paused', u.counter.userId);
    const assigned = (await rows(ta, u.mgrB.userId, 1))[0]!;
    const byId = async (who: SignedIn) =>
      new Map((await listed(who, '?limit=50')).items.map((item) => [item.id, item]));
    const before = await byId(u.mgrB);
    expect(before.get(own)!.campaign).toEqual({ id: campaignId });
    expect(before.get(assigned)!.campaign).toBeNull();
    // A sale has no campaign permission: the row stays listed, without the campaign.
    expect((await byId(u.counter)).get(sale)!.campaign).toBeNull();
    // Downgrade the manager to a sale role: the same row loses the campaign.
    const saleRole = await withTenant(ta, async (tx) => {
      const found = await tx.execute<{ id: string }>(
        sql`SELECT id FROM roles WHERE system_key = 'sale'`,
      );
      return found.rows[0]!.id;
    });
    const saved = await withTenant(ta, async (tx) => {
      const found = await tx.execute<{ roleId: string }>(
        sql`SELECT role_id AS "roleId" FROM user_branch_roles WHERE user_id = ${u.mgrB.userId}`,
      );
      await tx.execute(
        sql`UPDATE user_branch_roles SET role_id = ${saleRole} WHERE user_id = ${u.mgrB.userId}`,
      );
      return found.rows[0]!.roleId;
    });
    try {
      expect((await byId(u.mgrB)).get(own)!.campaign).toBeNull();
    } finally {
      await withTenant(ta, (tx) =>
        tx.execute(
          sql`UPDATE user_branch_roles SET role_id = ${saved} WHERE user_id = ${u.mgrB.userId}`,
        ),
      );
    }
  });

  it('keyset pages: no repeat, no gap, also on equal instants; 400 on a bad cursor or limit', async () => {
    const at = '2026-11-01T01:02:03.456789Z';
    const tied = await rows(ta, u.pager.userId, 3, { at });
    const older = await rows(ta, u.pager.userId, 2, { at: '2026-10-01T00:00:00.000001Z' });
    const newer = await rows(ta, u.pager.userId, 2);
    const want = [...[...newer].reverse(), ...[...tied].reverse(), ...[...older].reverse()];
    const seen: string[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const query: string = `?limit=2${cursor === null ? '' : `&cursor=${cursor}`}`;
      const page = await listed(u.pager, query);
      expect(page.items.length).toBeLessThanOrEqual(2);
      seen.push(...page.items.map((i) => i.id));
      cursor = page.nextCursor;
      pages++;
    } while (cursor !== null && pages < 10);
    expect(seen).toEqual(want);
    expect(pages).toBe(4);
    const first = await listed(u.pager);
    expect(first.items.map((i) => i.id)).toEqual(want); // default limit 20
    for (const query of ['?cursor=bm90LWEtY3Vyc29y', '?cursor=', '?limit=51', '?limit=0', '?x=1']) {
      expect(codeOf(await list(u.pager, query)), query).toBe('400 BAD_REQUEST');
    }
    expect((await list(u.pager, '?limit=50')).status).toBe(200);
  });

  it('mark read { ids }: only my unread rows; readAt shows in the list; one bell event', async () => {
    const page = await listed(u.pager);
    const [x, y] = [page.items[0]!.id, page.items[1]!.id];
    const before = await bellEvents(u.pager.userId);
    const reply = await markRead(u.pager, { ids: [x, y.toUpperCase(), saleMention] });
    expect(reply.status).toBe(200);
    expect(json(reply.text)).toEqual({ unreadCount: page.unreadCount - 2 });
    expect(await readAtOf(ta, saleMention)).toBeNull();
    const after = await listed(u.pager);
    expect(after.items.filter((i) => i.readAt !== null).map((i) => i.id)).toEqual([x, y]);
    expect(after.unreadCount).toBe(page.unreadCount - 2);
    expect((await bellEvents(u.pager.userId)).slice(before.length)).toEqual([
      { userIds: [u.pager.userId] },
    ]);
    // Again: nothing unread among them, nothing written, no event.
    const again = await markRead(u.pager, { ids: [x, y] });
    expect(json(again.text)).toEqual({ unreadCount: page.unreadCount - 2 });
    expect(await bellEvents(u.pager.userId)).toHaveLength(before.length + 1);
  });

  it('unreadCount stops at 100; { all: true } reads everything mine, once', async () => {
    await rows(ta, u.counter.userId, 105);
    const page = await listed(u.counter, '?limit=5');
    expect(page.unreadCount).toBe(100);
    expect(page.items).toHaveLength(5);
    const before = await bellEvents(u.counter.userId);
    const reply = await markRead(u.counter, { all: true });
    expect(reply.status).toBe(200);
    expect(json(reply.text)).toEqual({ unreadCount: 0 });
    expect((await listed(u.counter)).unreadCount).toBe(0);
    expect((await bellEvents(u.counter.userId)).slice(before.length)).toEqual([
      { userIds: [u.counter.userId] },
    ]);
    expect(await readAtOf(ta, saleAssigned)).toBeNull(); // not mine
    expect(json((await markRead(u.counter, { all: true })).text)).toEqual({ unreadCount: 0 });
    expect(await bellEvents(u.counter.userId)).toHaveLength(before.length + 1);
  });

  it('400 on a body that is not exactly one of { ids } or { all: true }', async () => {
    const hundredOne = Array.from({ length: 101 }, () => uuidv7());
    const bad: unknown[] = [
      {},
      { ids: [] },
      { ids: hundredOne },
      { ids: ['x'] },
      { all: false },
      { ids: [uuidv7()], all: true },
      { all: true, extra: 1 },
      [],
    ];
    const before = await bellEvents(u.saleB1.userId);
    for (const body of bad) {
      expect(codeOf(await markRead(u.saleB1, body)), JSON.stringify(body)).toBe('400 BAD_REQUEST');
    }
    expect(codeOf(await markRead(u.saleB1, undefined))).toBe('400 BAD_REQUEST');
    expect(await readAtOf(ta, saleMention)).toBeNull();
    expect(await bellEvents(u.saleB1.userId)).toEqual(before);
    expect((await markRead(u.saleB1, { ids: hundredOne.slice(0, 100) })).status).toBe(200);
  });
});
