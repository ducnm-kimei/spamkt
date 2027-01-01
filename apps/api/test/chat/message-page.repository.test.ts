// S2-13c: message page, read marker and "done" repository as spa_app with RLS underneath (four
// permission cases, microsecond cursor, merged/recalled rows, no source link, the read marker
// never going back, done idempotent with one outbox event, status_at never moving backwards).
import { type Scope } from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { branches, users } from '../../src/db/schema/index.js';
import { createChannelAccount } from '../../src/modules/channel/channel-account.repository.js';
import { type ConversationAccess } from '../../src/modules/chat/conversation-scope.js';
import {
  buildMessagePageQuery,
  listAttachments,
  listMessages,
  markDone,
  markRead,
} from '../../src/modules/chat/message-page.repository.js';
import {
  type ScopeAccess,
  scopedNotFound,
  verifiedScope,
} from '../../src/modules/rbac/scope-sql.js';
import { closeDatabase, type Tx, withTenant } from '../../src/platform/db/index.js';
import { AppException } from '../../src/platform/errors/problem.filter.js';
import { asOwnerTenant } from '../support/bare-tenant-fixture.js';
import { createTestTenant } from '../support/tenant-fixture.js';

afterAll(closeDatabase);

// Instants inside the current UTC month (its messages partition exists), microsecond text.
const now = new Date();
const ym = `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, '0')}`;
const at = (sec: number, us = 0) =>
  `${ym}-01T01:00:${String(sec).padStart(2, '0')}.${String(us).padStart(6, '0')}Z`;
const ms = (instant: string) => Date.parse(`${instant.slice(0, 23)}Z`);
const SOURCE_URL = `https://f21-zpc.zdn.vn/jpg/${uuidv7()}.jpg`;

const scope = (p: { all?: boolean; branches?: string[]; assigned?: boolean }): Scope =>
  verifiedScope({
    all: p.all ?? false,
    branchIds: [...(p.branches ?? [])].sort(),
    assigned: p.assigned ?? false,
    own: false,
  });
const view = (userId: string, v?: Scope, queue?: Scope): ConversationAccess => ({
  userId,
  view: v,
  queue,
});
const send = (userId: string, s: Scope): ScopeAccess => ({ userId, scope: s });

async function miss<T>(tenantId: string, fn: (tx: Tx) => Promise<T>) {
  const error = await withTenant(tenantId, fn).then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(AppException);
  expect((error as AppException).getStatus()).toBe(404);
  expect((error as AppException).getResponse()).toEqual(scopedNotFound().getResponse());
}

const U = ['owner', 'sale', 'otherSale', 'tech', 'manager2'] as const;
let A: string;
let B: string;
const user = {} as Record<(typeof U)[number], string>;
const q1 = uuidv7();
const q2 = uuidv7();
const ca1 = uuidv7();
// cv: q1, Sale = sale, technician = tech; cq: q1 queue (no assignee); cf: q1, status_at in the
// future; cb: tenant B.
const conv = {} as Record<'cv' | 'cq' | 'cf' | 'cb', string>;
const M = ['m1', 'm2', 'm3', 'm4', 'm5', 'm6', 'm7', 'merged', 'mq'] as const;
const m = Object.fromEntries(M.map((k) => [k, uuidv7()])) as Record<(typeof M)[number], string>;
let stored: string;
// Expected page order of cv: (sent_at desc, id desc), merged echo excluded.
let expected: string[] = [];

async function conversation(
  tx: Tx,
  tenantId: string,
  branchId: string,
  accountId: string,
  status: string,
  statusAt: string,
  lastAt: string,
) {
  const [id, customerId] = [uuidv7(), uuidv7()];
  await tx.execute(sql`INSERT INTO customers (id, tenant_id, source)
    VALUES (${customerId}, ${tenantId}, 'zalo')`);
  await tx.execute(sql`INSERT INTO conversations (id, tenant_id, branch_id, channel_account_id,
      customer_id, thread_type, thread_id, status, status_at, last_message_at)
    VALUES (${id}, ${tenantId}, ${branchId}, ${accountId}, ${customerId}, 'user',
      ${`thr-${uuidv7()}`}, ${status}, ${statusAt}::timestamptz, ${lastAt}::timestamptz)`);
  return { id, customerId };
}
async function inbound(
  tx: Tx,
  conversationId: string,
  id: string,
  sentAt: string,
  extra: { text?: string; recalledAt?: string } = {},
) {
  const e = { text: 'xin chao', recalledAt: null as string | null, ...extra };
  await tx.execute(sql`INSERT INTO messages (id, tenant_id, sent_at, conversation_id,
      channel_account_id, direction, origin, msg_type, content_kind, text, zalo_msg_id,
      sender_uid, received_at, recalled_at)
    VALUES (${id}, current_setting('app.tenant_id')::uuid, ${sentAt}::timestamptz,
      ${conversationId}, ${ca1}, 'inbound', 'customer', 'webchat', 'text', ${e.text},
      ${`z-${uuidv7()}`}, ${`uid-${uuidv7()}`}, now(), ${e.recalledAt}::timestamptz)`);
}

beforeAll(async () => {
  A = await createTestTenant(`Messages A ${uuidv7()}`);
  B = await createTestTenant(`Messages B ${uuidv7()}`);
  for (const u of U) user[u] = uuidv7();
  const customers: Record<string, string> = {};
  await withTenant(A, async (tx) => {
    await tx.insert(users).values(
      U.map((u) => ({
        id: user[u],
        tenantId: A,
        fullName: `Staff ${u}`,
        email: `${uuidv7()}@spa.vn`,
        status: 'active' as const,
      })),
    );
    for (const id of [q1, q2]) await tx.insert(branches).values({ id, tenantId: A, name: id });
    const input = { id: ca1, tenantId: A, branchId: q1, kind: 'zalo_personal' as const };
    const made = await createChannelAccount(tx, { ...input, createdBy: user.owner }, 1);
    if (!made.ok) throw new Error('FIXTURE_ACCOUNT_REFUSED');
    const cv = await conversation(tx, A, q1, ca1, 'new', at(0), at(7));
    const cq = await conversation(tx, A, q1, ca1, 'new', at(0), at(9));
    const future = new Date(Date.now() + 86_400_000).toISOString();
    const cf = await conversation(tx, A, q1, ca1, 'open', future, at(8));
    conv.cv = cv.id;
    conv.cq = cq.id;
    conv.cf = cf.id;
    customers.cv = cv.customerId;
    // Two equal sent_at (m2, m3), two 1 µs apart (m4, m5), a staff message, a recalled one.
    await inbound(tx, cv.id, m.m1, at(1));
    await inbound(tx, cv.id, m.m2, at(2));
    await inbound(tx, cv.id, m.m3, at(2));
    await inbound(tx, cv.id, m.m4, at(3, 1));
    await inbound(tx, cv.id, m.m5, at(3, 2));
    await tx.execute(sql`INSERT INTO messages (id, tenant_id, sent_at, conversation_id,
        channel_account_id, direction, origin, msg_type, content_kind, text, external_message_id,
        send_status, sent_by_user_id, received_at)
      VALUES (${m.m6}, ${A}, ${at(5)}::timestamptz, ${cv.id}, ${ca1}, 'outbound', 'staff',
        'webchat', 'text', 'da nhan', ${uuidv7()}, 'sent', ${user.sale}, now())`);
    // The phone echo of m6, merged into it (ERD decision 9): never shown.
    await tx.execute(sql`INSERT INTO messages (id, tenant_id, sent_at, conversation_id,
        channel_account_id, direction, origin, msg_type, content_kind, text, zalo_msg_id,
        received_at, merged_into_id, merged_into_sent_at)
      VALUES (${m.merged}, ${A}, ${at(6)}::timestamptz, ${cv.id}, ${ca1}, 'outbound',
        'other_device', 'webchat', 'text', 'da nhan', ${`z-${uuidv7()}`}, now(), ${m.m6},
        ${at(5)}::timestamptz)`);
    await inbound(tx, cv.id, m.m7, at(7), { text: 'secret recalled', recalledAt: at(8) });
    await inbound(tx, cq.id, m.mq, at(9));
    // As ingest does; without a last message markRead takes the thread as empty.
    await tx.execute(sql`UPDATE conversations SET last_message_id = ${m.m7} WHERE id = ${cv.id}`);
    stored = uuidv7();
    const key = `tenants/${A}/media/${ym.replace('-', '/')}/${m.m1}/${stored}`;
    for (const [messageId, sentAt] of [
      [m.m1, at(1)],
      [m.m7, at(7)],
    ] as const) {
      await tx.execute(sql`INSERT INTO attachments (id, tenant_id, message_id, message_sent_at,
          position, kind, status, source_url)
        VALUES (${uuidv7()}, ${A}, ${messageId}, ${sentAt}::timestamptz, 1, 'photo', 'pending',
          ${SOURCE_URL})`);
    }
    await tx.execute(sql`INSERT INTO attachments (id, tenant_id, message_id, message_sent_at,
        position, kind, status, storage_key, stored_at, mime_type, size_bytes, width, height)
      VALUES (${stored}, ${A}, ${m.m1}, ${at(1)}::timestamptz, 0, 'photo', 'stored', ${key}, now(),
        'image/jpeg', 1234, 10, 20)`);
    // otherSale already read up to m1: that row must never change.
    await tx.execute(sql`INSERT INTO conversation_reads (tenant_id, conversation_id, user_id,
        last_read_at) VALUES (${A}, ${cv.id}, ${user.otherSale}, ${at(1)}::timestamptz)`);
  });
  await asOwnerTenant(A, async (client) => {
    for (const [userId, kind] of [
      [user.sale, 'sale'],
      [user.tech, 'technician'],
    ] as const) {
      await client.query(
        'INSERT INTO customer_assignees (tenant_id, customer_id, user_id, kind) VALUES ($1, $2, $3, $4)',
        [A, customers.cv, userId, kind],
      );
    }
  });
  await withTenant(B, async (tx) => {
    const [branchId, accountId, ownerB] = [uuidv7(), uuidv7(), uuidv7()];
    await tx.insert(users).values({
      id: ownerB,
      tenantId: B,
      fullName: 'Owner B',
      email: `${uuidv7()}@spa.vn`,
      status: 'active',
    });
    await tx.insert(branches).values({ id: branchId, tenantId: B, name: 'B' });
    const input = { id: accountId, tenantId: B, branchId, kind: 'zalo_personal' as const };
    const made = await createChannelAccount(tx, { ...input, createdBy: ownerB }, 1);
    if (!made.ok) throw new Error('FIXTURE_ACCOUNT_REFUSED');
    conv.cb = (await conversation(tx, B, branchId, accountId, 'new', at(0), at(1))).id;
  });
  const keyed = [
    [m.m1, at(1)],
    [m.m2, at(2)],
    [m.m3, at(2)],
    [m.m4, at(3, 1)],
    [m.m5, at(3, 2)],
    [m.m6, at(5)],
    [m.m7, at(7)],
  ] as const;
  expected = [...keyed]
    .sort(([ia, ta], [ib, tb]) => (ta === tb ? (ia < ib ? 1 : -1) : ta < tb ? 1 : -1))
    .map(([id]) => id);
}, 60_000);

const owner = () => view(user.owner, scope({ all: true }), scope({ all: true }));
const saleView = () => view(user.sale, scope({ assigned: true }), scope({ branches: [q1] }));
const q2Only = () => view(user.manager2, scope({ branches: [q2] }));

describe('listMessages', () => {
  it('four cases: in scope, out of scope, another tenant, malformed id', async () => {
    const page = await withTenant(A, (tx) => listMessages(tx, owner(), conv.cv, { limit: 50 }));
    expect(page.conversation.id).toBe(conv.cv);
    expect(page.rows.map((r) => r.id)).toEqual(expected);
    expect(page.nextCursor).toBeNull();
    await miss(A, (tx) => listMessages(tx, q2Only(), conv.cv, { limit: 50 }));
    await miss(A, (tx) => listMessages(tx, owner(), conv.cb, { limit: 50 }));
    await miss(A, (tx) => listMessages(tx, owner(), 'not-a-uuid', { limit: 50 }));
    expect(() => buildMessagePageQuery({} as Tx, conv.cv, { limit: 51 })).toThrow(RangeError);
  });

  it('pages of 2 walk the full order (equal and 1 µs apart sent_at), no merged echo', async () => {
    const seen: string[] = [];
    let after: ReturnType<typeof decode> = undefined;
    let pages = 0;
    do {
      const page = await withTenant(A, (tx) =>
        listMessages(tx, saleView(), conv.cv, { ...(after ? { after } : {}), limit: 2 }),
      );
      seen.push(...page.rows.map((r) => r.id));
      after = decode(page.nextCursor);
      pages++;
    } while (after !== undefined && pages < 10);
    expect(pages).toBe(4);
    expect(seen).toEqual(expected);
    expect(seen).not.toContain(m.merged);
  });

  it('leaves out a campaign message that failed or is unconfirmed, keeps the rest', async () => {
    const rows = await withTenant(A, async (tx) => {
      const { id } = await conversation(tx, A, q1, ca1, 'open', at(0), at(5));
      for (const [i, origin, status] of [
        [1, 'campaign', 'sent'],
        [2, 'campaign', 'failed'],
        [3, 'campaign', 'unknown'],
        [4, 'staff', 'failed'],
      ] as const) {
        await tx.execute(sql`INSERT INTO messages (id, tenant_id, sent_at, conversation_id,
            channel_account_id, direction, origin, msg_type, content_kind, text,
            external_message_id, send_status, received_at, sent_by_user_id)
          VALUES (${uuidv7()}, current_setting('app.tenant_id')::uuid, ${at(i)}::timestamptz,
            ${id}, ${ca1}, 'outbound', ${origin}, 'webchat', 'text', ${`${origin}-${status}`},
            ${uuidv7()}, ${status}, now(), ${origin === 'staff' ? user.sale : null})`);
      }
      return (await listMessages(tx, owner(), id, { limit: 50 })).rows;
    });
    expect(rows.map((r) => r.text)).toEqual(['staff-failed', 'campaign-sent']);
  });

  it('recalled: no text; staff sender name from users; no provider id in the row', async () => {
    const { rows } = await withTenant(A, (tx) => listMessages(tx, owner(), conv.cv, { limit: 50 }));
    const byId = new Map(rows.map((r) => [r.id, r]));
    expect(byId.get(m.m7)).toMatchObject({ text: null, recalled: true });
    expect(byId.get(m.m1)).toMatchObject({ text: 'xin chao', recalled: false, sentByName: null });
    expect(byId.get(m.m6)).toMatchObject({
      origin: 'staff',
      sentByUserId: user.sale,
      sentByName: 'Staff sale',
      sendStatus: 'sent',
    });
    const text = JSON.stringify(rows);
    for (const leak of ['secret recalled', 'zaloMsgId', 'senderUid', 'uid-']) {
      expect(text).not.toContain(leak);
    }
  });

  it('phoneFull: the list rule (customer primary branch or assignee), else false', async () => {
    const flag = (access: ConversationAccess, phone?: Scope) =>
      withTenant(A, async (tx) => {
        const page = await listMessages(tx, access, conv.cv, { limit: 1 }, phone);
        return page.phoneFull;
      });
    expect(await flag(owner())).toBe(false);
    expect(await flag(owner(), scope({ all: true }))).toBe(true);
    // cv's customer has primary branch q1; the sale is one of its assignees, the owner is not.
    expect(await flag(owner(), scope({ branches: [q1] }))).toBe(true);
    expect(await flag(owner(), scope({ branches: [q2] }))).toBe(false);
    expect(await flag(owner(), scope({ assigned: true }))).toBe(false);
    expect(await flag(saleView(), scope({ assigned: true }))).toBe(true);
    expect(await flag(saleView())).toBe(false);
    await miss(A, (tx) => listMessages(tx, q2Only(), conv.cv, { limit: 1 }, scope({ all: true })));
  });
});

function decode(cursor: string | null) {
  if (cursor === null) return undefined;
  const [instant, id] = Buffer.from(cursor, 'base64url').toString('utf8').split('|');
  return { at: instant!, id: id! };
}

describe('listAttachments', () => {
  it('returns explicit columns only, never the source link', async () => {
    const rows = await withTenant(A, (tx) => listAttachments(tx, [m.m1]));
    expect(rows.map((r) => r.id)[0]).toBe(stored);
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      expect(Object.keys(row).sort()).toEqual(
        [
          'errorCode',
          'fileName',
          'height',
          'id',
          'kind',
          'messageId',
          'mimeType',
          'sizeBytes',
          'status',
          'storageKey',
          'thumbnailKey',
          'width',
        ].sort(),
      );
    }
    expect(JSON.stringify(rows)).not.toContain('zdn.vn');
    expect(rows[0]).toMatchObject({ messageId: m.m1, status: 'stored', sizeBytes: 1234 });
    expect(await withTenant(A, (tx) => listAttachments(tx, []))).toEqual([]);
  });
});

const readRow = (userId: string) =>
  withTenant(A, async (tx) => {
    const { rows } = await tx.execute<{ at: string }>(sql`SELECT to_char(last_read_at AT TIME ZONE
        'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "at" FROM conversation_reads
      WHERE conversation_id = ${conv.cv} AND user_id = ${userId}`);
    return rows[0]?.at;
  });

describe('markRead', () => {
  it('four cases', async () => {
    const ok = await withTenant(A, (tx) => markRead(tx, saleView(), conv.cv, user.sale));
    expect(ok).toMatchObject({ conversationId: conv.cv, unreadCount: 0 });
    expect(Date.parse(ok.lastReadAt)).toBe(ms(at(7)));
    await miss(A, (tx) => markRead(tx, q2Only(), conv.cv, user.manager2));
    await miss(A, (tx) => markRead(tx, owner(), conv.cb, user.owner));
    await miss(A, (tx) => markRead(tx, owner(), 'x', user.owner));
    await expect(withTenant(A, (tx) => markRead(tx, owner(), conv.cv, user.sale))).rejects.toThrow(
      TypeError,
    );
  });

  it('never goes back, keeps microseconds, writes only the caller row', async () => {
    const mark = (messageId: string) =>
      withTenant(A, (tx) => markRead(tx, owner(), conv.cv, user.owner, messageId));
    // After m2: m4, m5 (m3 has the same sent_at, m6 is outbound, m7 recalled).
    expect(await mark(m.m2)).toMatchObject({ unreadCount: 2 });
    const newer = await mark(m.m5);
    expect(newer.unreadCount).toBe(0);
    expect(Date.parse(newer.lastReadAt)).toBe(ms(at(3, 2)));
    expect(await readRow(user.owner)).toBe(at(3, 2));
    const older = await mark(m.m2);
    expect(older).toEqual(newer);
    expect(await readRow(user.owner)).toBe(at(3, 2));
    expect(await readRow(user.otherSale)).toBe(at(1));
    expect(await readRow(user.tech)).toBeUndefined();
  });

  it('a message of another conversation, or a merged echo, is a 404', async () => {
    await miss(A, (tx) => markRead(tx, owner(), conv.cv, user.owner, m.mq));
    await miss(A, (tx) => markRead(tx, owner(), conv.cv, user.owner, m.merged));
    await miss(A, (tx) => markRead(tx, owner(), conv.cv, user.owner, uuidv7()));
    expect(await readRow(user.owner)).toBe(at(3, 2));
  });
});

const events = (conversationId: string) =>
  withTenant(A, async (tx) => {
    const { rows } = await tx.execute<{ payload: { status: string } }>(sql`SELECT payload
      FROM outbox_events WHERE event_type = 'conversation.updated'
        AND payload->>'conversationId' = ${conversationId}`);
    return rows;
  });
const statusOf = (id: string) =>
  withTenant(A, async (tx) => {
    const { rows } = await tx.execute<{ status: string; statusAt: string }>(sql`SELECT status,
        to_char(status_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "statusAt"
      FROM conversations WHERE id = ${id}`);
    return rows[0]!;
  });

describe('markDone', () => {
  it('four cases; a Sale (chat.send assigned) cannot close a queue thread', async () => {
    const assigned = scope({ assigned: true });
    await miss(A, (tx) => markDone(tx, send(user.manager2, scope({ branches: [q2] })), conv.cv));
    await miss(A, (tx) => markDone(tx, send(user.owner, scope({ all: true })), conv.cb));
    await miss(A, (tx) => markDone(tx, send(user.owner, scope({ all: true })), 'not-a-uuid'));
    await miss(A, (tx) => markDone(tx, send(user.sale, assigned), conv.cq));
    expect((await statusOf(conv.cq)).status).toBe('new');
    expect(await events(conv.cq)).toEqual([]);
  });

  it('a KTV assignee closes once: one outbox event, then idempotent', async () => {
    const before = await statusOf(conv.cv);
    const tech = send(user.tech, scope({ assigned: true }));
    const first = await withTenant(A, (tx) => markDone(tx, tech, conv.cv));
    expect(first).toMatchObject({ id: conv.cv, status: 'done' });
    expect(Date.parse(first.statusAt)).toBeGreaterThanOrEqual(Date.parse(before.statusAt));
    expect(await statusOf(conv.cv)).toEqual({ status: 'done', statusAt: first.statusAt });
    const after = await events(conv.cv);
    expect(after).toHaveLength(1);
    expect(after[0]!.payload).toMatchObject({ conversationId: conv.cv, status: 'done' });
    const second = await withTenant(A, (tx) => markDone(tx, tech, conv.cv));
    expect(second).toEqual(first);
    expect(await events(conv.cv)).toHaveLength(1);
  });

  it('keeps a future status_at (never backwards)', async () => {
    const before = await statusOf(conv.cf);
    const done = await withTenant(A, (tx) =>
      markDone(tx, send(user.owner, scope({ all: true })), conv.cf),
    );
    expect(done.statusAt).toBe(before.statusAt);
    expect(await statusOf(conv.cf)).toEqual({ status: 'done', statusAt: before.statusAt });
    expect(await events(conv.cf)).toHaveLength(1);
  });
});
