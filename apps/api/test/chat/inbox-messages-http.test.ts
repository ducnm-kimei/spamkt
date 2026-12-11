// S2-13c: message history, read marker and "done" over HTTP (Compose only): four permission cases
// per route, Sale reads a queue thread but cannot close it, signed media links under the tenant
// prefix, validation, no-store, no provider id or media source link in any response. Real system
// roles (seedSystemRoles) as in inbox-http.test.ts; the tools service configures the test bucket,
// so the app signs links (local computation, no network). Attachment file names are masked like
// text; an unmasked page writes one conversation.phone_viewed audit row; "done" re-reads chat.send
// in its transaction (a stale guard grant is not the scope).
import type { AddressInfo } from 'node:net';
import { createLogger } from '@spamkt/logger';
import { markReadResultSchema, messagePageSchema } from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createApp } from '../../src/app.module.js';
import { branches, rolePermissions, roles, userBranchRoles } from '../../src/db/schema/index.js';
import { createChannelAccount } from '../../src/modules/channel/channel-account.repository.js';
import { PermissionsService } from '../../src/modules/rbac/permissions.service.js';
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

const hostA = `msgs-a-${uuidv7()}.spa.localhost`;
const hostB = `msgs-b-${uuidv7()}.spa.localhost`;
const SOURCE_URL = `https://f21-zpc.zdn.vn/jpg/${uuidv7()}.jpg`;
const RAW_NAME = '0912345678';
const PHONE_TEXT = `SĐT em ${RAW_NAME}`;
const MASKED_TEXT = 'SĐT em 09xx xxx 678';
const FILE_NAME = `anh-${RAW_NAME}.jpg`;
const MASKED_FILE = 'anh-09xx xxx 678.jpg';
// 1992 code points (column limit 2000), phones apart (a comma is no phone separator); masked it
// grows past the schema's 2000 and is cut back.
const LONG_FILE = `${RAW_NAME}, `.repeat(166);
const secrets: string[] = [SOURCE_URL];
const texts: string[] = [];
let server: Server;
let ta: string;
let tb: string;
let actors: Record<string, SignedIn>;
// c1: q1, Sale = sale (messages + attachments); c3: q1 queue; c4: q2; c5: q1 thread of a
// customer whose primary branch is q2 (a q1 member through that thread, ADR 0003 M6); foreign:
// tenant B.
let c: Record<'c1' | 'c3' | 'c4' | 'c5' | 'foreign', string>;
let storedId: string;
let firstMessage: string;
let customRoleId: string;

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
/** A user conversation with two inbound messages, both with a phone-like sender name; the newer
 * one has a phone in its text. The customer's primary branch defaults to the thread's. */
async function conversation(
  tenantId: string,
  branchId: string,
  accountId: string,
  customerBranchId = branchId,
) {
  const [id, customerId, older, newer] = [uuidv7(), uuidv7(), uuidv7(), uuidv7()];
  const ids = [`z-${uuidv7()}`, `z-${uuidv7()}`, `uid-${uuidv7()}`];
  secrets.push(...ids);
  await withTenant(tenantId, async (tx) => {
    await tx.execute(sql`INSERT INTO customers (id, tenant_id, primary_branch_id, source)
      VALUES (${customerId}, ${tenantId}, ${customerBranchId}, 'zalo')`);
    await tx.execute(sql`INSERT INTO conversations (id, tenant_id, branch_id, channel_account_id,
        customer_id, thread_type, thread_id, status, status_at, last_message_at)
      VALUES (${id}, ${tenantId}, ${branchId}, ${accountId}, ${customerId}, 'user',
        ${`thr-${uuidv7()}`}, 'new', now() - interval '1 hour', now())`);
    for (const [messageId, zaloId, age, text] of [
      [older, ids[0]!, 60, 'hello'],
      [newer, ids[1]!, 0, PHONE_TEXT],
    ] as const) {
      await tx.execute(sql`INSERT INTO messages (id, tenant_id, sent_at, conversation_id,
          channel_account_id, direction, origin, msg_type, content_kind, text, zalo_msg_id,
          sender_uid, sender_name, received_at)
        VALUES (${messageId}, ${tenantId}, now() - ${age}::int * interval '1 second', ${id},
          ${accountId}, 'inbound', 'customer', 'webchat', 'photo', ${text}, ${zaloId}, ${ids[2]!},
          ${RAW_NAME}, now())`);
    }
  });
  return { id, older, customerId };
}
async function attachments(tenantId: string, messageId: string) {
  const id = uuidv7();
  const month = new Date().toISOString().slice(0, 7).replace('-', '/');
  await withTenant(tenantId, async (tx) => {
    const { rows } = await tx.execute<{ sentAt: string }>(sql`SELECT sent_at::text AS "sentAt"
      FROM messages WHERE id = ${messageId}`);
    const sentAt = rows[0]!.sentAt;
    await tx.execute(sql`INSERT INTO attachments (id, tenant_id, message_id, message_sent_at,
        position, kind, status, storage_key, stored_at, mime_type, file_name)
      VALUES (${id}, ${tenantId}, ${messageId}, ${sentAt}::timestamptz, 0, 'photo', 'stored',
        ${`tenants/${tenantId}/media/${month}/${messageId}/${id}`}, now(), 'image/jpeg',
        ${FILE_NAME})`);
    await tx.execute(sql`INSERT INTO attachments (id, tenant_id, message_id, message_sent_at,
        position, kind, status, source_url, file_name)
      VALUES (${uuidv7()}, ${tenantId}, ${messageId}, ${sentAt}::timestamptz, 1, 'photo',
        'pending', ${SOURCE_URL}, ${LONG_FILE})`);
  });
  return id;
}
async function call(method: 'GET' | 'POST', path: string, actor: SignedIn, body?: unknown) {
  const reply = await send(server.port, method, `${hostA}:${server.port}`, path, {
    lines: [['authorization', `Bearer ${actor.token}`]],
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  texts.push(reply.text);
  return reply;
}
/** The problem body without its per-request id. */
function problemOf(text: string) {
  const body = json(text);
  delete body.requestId;
  return body;
}
const page = (text: string) => messagePageSchema.parse(json(text));
/** conversation.phone_viewed rows of a conversation, with everything they stored as text. */
const phoneAudits = (conversationId: string) =>
  withTenant(ta, async (tx) => {
    const { rows } = await tx.execute<{ actorId: string; objectType: string; stored: string }>(
      sql`SELECT a.actor_id AS "actorId", a.object_type AS "objectType",
          concat_ws(' ', a.before::text, a.after::text, o.payload::text) AS "stored"
        FROM audit_logs a JOIN outbox_events o
          ON o.tenant_id = a.tenant_id AND o.id = a.outbox_event_id
        WHERE a.object_id = ${conversationId} AND a.action = 'conversation.phone_viewed'
        ORDER BY a.created_at, a.id`,
    );
    return rows;
  });
const statusOf = (conversationId: string) =>
  withTenant(ta, async (tx) => {
    const { rows } = await tx.execute<{ status: string }>(
      sql`SELECT status FROM conversations WHERE id = ${conversationId}`,
    );
    return rows[0]!.status;
  });

beforeAll(async () => {
  ta = await createTestTenant(`Msgs A ${uuidv7()}`);
  tb = await createTestTenant(`Msgs B ${uuidv7()}`);
  const names = ['owner', 'manager', 'sale', 'custom', 'phoneB', 'ownerB'];
  actors = Object.fromEntries(
    await Promise.all(
      names.map(async (name) => [
        name,
        await signedIn(name === 'ownerB' ? tb : ta, `${name} ${uuidv7()}`),
      ]),
    ),
  );
  const [q1, q2, qb] = await Promise.all([
    branch(ta, 'Msgs q1'),
    branch(ta, 'Msgs q2'),
    branch(tb, 'Msgs foreign'),
  ]);
  for (const [tenantId, roleRows] of [
    [
      ta,
      [
        ['owner', null],
        ['manager', q1],
        ['sale', q1],
        ['custom', q1],
        ['phoneB', q1],
      ],
    ],
    [tb, [['ownerB', null]]],
  ] as const) {
    await withTenant(tenantId, async (tx) => {
      const roleIds = await seedSystemRoles(tx, tenantId);
      const customId = uuidv7();
      // S15-06a: Quản lý holds customer.* at all (ADR 0003 M6), so the branch-scoped phone case
      // (customer.phone.full at q1 only) is a custom role of its own. S15-06b: chat.view at all,
      // so it opens c4 (q2 thread, q2 customer) whose customer is no q1 member: the masked case.
      const phoneBId = uuidv7();
      if (tenantId === ta) {
        customRoleId = customId;
        await tx.insert(roles).values({ id: customId, tenantId, name: `Msgs custom ${customId}` });
        await tx.insert(rolePermissions).values({
          tenantId,
          roleId: customId,
          permissionKey: 'customer.view',
          scope: 'assigned',
        });
        await tx.insert(roles).values({ id: phoneBId, tenantId, name: `Msgs phone ${phoneBId}` });
        await tx.insert(rolePermissions).values(
          (['chat.view', 'customer.view', 'customer.phone.full'] as const).map((permissionKey) => ({
            tenantId,
            roleId: phoneBId,
            permissionKey,
            scope: permissionKey === 'chat.view' ? ('all' as const) : ('branch' as const),
          })),
        );
      }
      for (const [key, branchId] of roleRows) {
        const role = key === 'ownerB' ? 'owner' : key;
        await tx.insert(userBranchRoles).values({
          tenantId,
          userId: actors[key]!.userId,
          roleId:
            role === 'custom'
              ? customId
              : role === 'phoneB'
                ? phoneBId
                : roleIds[role as keyof typeof roleIds],
          branchId,
        });
      }
    });
  }
  const a1 = await account(ta, q1, actors.owner!.userId);
  const a2 = await account(ta, q2, actors.owner!.userId);
  const ab = await account(tb, qb, actors.ownerB!.userId);
  const c1 = await conversation(ta, q1, a1);
  firstMessage = c1.older;
  storedId = await attachments(ta, c1.older);
  c = {
    c1: c1.id,
    c3: (await conversation(ta, q1, a1)).id,
    c4: (await conversation(ta, q2, a2)).id,
    c5: (await conversation(ta, q1, a1, q2)).id,
    foreign: (await conversation(tb, qb, ab)).id,
  };
  await asOwnerTenant(ta, (client) =>
    client.query(
      "INSERT INTO customer_assignees (tenant_id, customer_id, user_id, kind) VALUES ($1, $2, $3, 'sale')",
      [ta, c1.customerId, actors.sale!.userId],
    ),
  );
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

/** Same 404 body for out of scope, another tenant's, unknown and malformed. */
function sameMisses(replies: { status: number; text: string }[]) {
  for (const reply of replies) expect(codeOf(reply)).toBe('404 NOT_FOUND');
  const first = problemOf(replies[0]!.text);
  for (const reply of replies) expect(problemOf(reply.text)).toEqual(first);
}

describe('GET /conversations/:id/messages', () => {
  it('four cases; signed media under the tenant prefix; owner sees full phones', async () => {
    const ok = await call('GET', `/conversations/${c.c1}/messages`, actors.owner!);
    expect(ok.status).toBe(200);
    const items = page(ok.text).items;
    expect(items).toHaveLength(2);
    const first = items.find((item) => item.id === firstMessage)!;
    expect(first.senderName).toBe(RAW_NAME);
    expect(items.find((item) => item.id !== firstMessage)!.text).toBe(PHONE_TEXT);
    expect(first.attachments.map((a) => a.id)[0]).toBe(storedId);
    const [storedView, pending] = first.attachments;
    expect(storedView).toMatchObject({ status: 'stored', fileName: FILE_NAME });
    expect(new URL(storedView!.url!).pathname).toContain(`tenants/${ta}/media/`);
    expect(pending).toMatchObject({ status: 'pending', url: null, thumbnailUrl: null });
    expect(pending!.fileName).toBe(LONG_FILE);
    expect(codeOf(await call('GET', `/conversations/${c.c1}/messages`, actors.custom!))).toBe(
      '403 PERMISSION_DENIED',
    );
    sameMisses([
      await call('GET', `/conversations/${c.c4}/messages`, actors.manager!),
      await call('GET', `/conversations/${c.foreign}/messages`, actors.owner!),
      await call('GET', `/conversations/${uuidv7()}/messages`, actors.owner!),
      await call('GET', '/conversations/not-a-uuid/messages', actors.owner!),
    ]);
  });

  it('phones in text and sender names follow the list phoneFull of the conversation', async () => {
    const view = async (id: string, actor: SignedIn) => {
      const reply = await call('GET', `/conversations/${id}/messages`, actor);
      expect(reply.status).toBe(200);
      const items = page(reply.text).items;
      return { reply, items, text: items.map((item) => item.text).filter((t) => t !== 'hello') };
    };
    // Sale: no customer.phone.full (the list preview is masked too).
    const sale = await view(c.c1, actors.sale!);
    expect(sale.text).toEqual([MASKED_TEXT]);
    expect(sale.items.every((item) => item.senderName === '09xx xxx 678')).toBe(true);
    expect(sale.reply.text).not.toContain(RAW_NAME);
    // phoneB: customer.phone.full on q1. The customer of c1 is a q1 member: full. S15-06b (ADR
    // 0003 M6): the customer of c5 (primary branch q2) is a q1 member through its q1 thread: full;
    // the customer of c4 (q2 thread, primary q2) is not: masked.
    const inBranch = await view(c.c1, actors.phoneB!);
    expect(inBranch.text).toEqual([PHONE_TEXT]);
    expect(inBranch.items.every((item) => item.senderName === RAW_NAME)).toBe(true);
    // S15-06a: the manager holds customer.phone.full at all, so c5 is full for it.
    const managerOutside = await view(c.c5, actors.manager!);
    expect(managerOutside.text).toEqual([PHONE_TEXT]);
    expect(managerOutside.items.every((item) => item.senderName === RAW_NAME)).toBe(true);
    const member = await view(c.c5, actors.phoneB!);
    expect(member.text).toEqual([PHONE_TEXT]);
    expect(member.items.every((item) => item.senderName === RAW_NAME)).toBe(true);
    const outside = await view(c.c4, actors.phoneB!);
    expect(outside.text).toEqual([MASKED_TEXT]);
    expect(outside.items.every((item) => item.senderName === '09xx xxx 678')).toBe(true);
    expect(outside.reply.text).not.toContain(RAW_NAME);
  });

  it('a link message carries its address; a phone in it or a recall leaves it out (S2-21c)', async () => {
    const urls = ['https://spa.example.vn/gia', 'https://zalo.example.vn/0912345678'];
    const ids = [uuidv7(), uuidv7(), uuidv7()];
    await withTenant(ta, async (tx) => {
      for (const [i, id] of ids.entries())
        await tx.execute(sql`INSERT INTO messages (id, tenant_id, sent_at, conversation_id,
            channel_account_id, direction, origin, msg_type, content_kind, text, zalo_msg_id,
            received_at, link_url, recalled_at)
          SELECT ${id}, tenant_id, now() + ${i}::int * interval '1 second', id, channel_account_id,
            'inbound', 'customer', 'chat.recommended', 'link', 'Bảng giá', ${`z-${uuidv7()}`},
            now(), ${urls[i] ?? urls[0]!}, ${i === 2 ? sql`now()` : sql`NULL`}
          FROM conversations WHERE id = ${c.c4}`);
    });
    const linksOf = async (actor: SignedIn) => {
      const reply = await call('GET', `/conversations/${c.c4}/messages`, actor);
      expect(reply.status).toBe(200);
      const items = page(reply.text).items;
      expect(items.filter((m) => !ids.includes(m.id)).every((m) => !('linkUrl' in m))).toBe(true);
      return ids.map((id) => items.find((m) => m.id === id)!);
    };
    const owner = await linksOf(actors.owner!);
    expect(owner.map((m) => [m.contentKind, m.linkUrl, m.attachments])).toEqual([
      ['link', urls[0], []],
      ['link', urls[1], []],
      ['link', undefined, []],
    ]);
    expect(owner[2]).toMatchObject({ recalled: true, text: null });
    // phoneB on c4: masked (no q1 member), so the address with a phone is gone.
    const phoneB = await linksOf(actors.phoneB!);
    expect(phoneB.map((m) => m.linkUrl)).toEqual([urls[0], undefined, undefined]);
    expect(texts.at(-1)).not.toContain('0912345678');
  });

  it('S3-09b: holders of chat.recalled.view still get no recalled content on the page', async () => {
    const marker = `SECRET-${uuidv7()}`;
    const id = uuidv7();
    await withTenant(ta, (tx) =>
      tx.execute(sql`INSERT INTO messages (id, tenant_id, sent_at, conversation_id,
          channel_account_id, direction, origin, msg_type, content_kind, text, zalo_msg_id,
          received_at, link_url, recalled_at)
        SELECT ${id}, tenant_id, now() + interval '5 seconds', id, channel_account_id, 'inbound',
          'customer', 'chat.recommended', 'link', ${marker}, ${`z-${uuidv7()}`}, now(),
          ${`https://spa.example.vn/${marker}`}, now()
        FROM conversations WHERE id = ${c.c3}`),
    );
    await withTenant(ta, async (tx) => {
      const { rows } = await tx.execute<{ sentAt: string }>(
        sql`SELECT sent_at::text AS "sentAt" FROM messages WHERE id = ${id}`,
      );
      await tx.execute(sql`INSERT INTO attachments (id, tenant_id, message_id, message_sent_at,
          position, kind, status, source_url, file_name)
        VALUES (${uuidv7()}, ${ta}, ${id}, ${rows[0]!.sentAt}::timestamptz, 0, 'photo', 'pending',
          ${SOURCE_URL}, ${`${marker}.jpg`})`);
    });
    // Owner (all) and manager (branch q1) both hold chat.recalled.view since S3-09a.
    for (const actor of [actors.owner!, actors.manager!]) {
      const reply = await call('GET', `/conversations/${c.c3}/messages`, actor);
      expect(reply.status).toBe(200);
      const item = page(reply.text).items.find((m) => m.id === id)!;
      expect(item).toMatchObject({ recalled: true, text: null, attachments: [] });
      expect('linkUrl' in item).toBe(false);
      expect(JSON.stringify(json(reply.text))).not.toContain(marker);
    }
  });

  it('attachment file names follow the same phoneFull (masked, cut back to the schema)', async () => {
    const filesOf = async (actor: SignedIn) => {
      const reply = await call('GET', `/conversations/${c.c1}/messages`, actor);
      expect(reply.status).toBe(200);
      const first = page(reply.text).items.find((item) => item.id === firstMessage)!;
      return { reply, files: first.attachments.map((a) => a.fileName) };
    };
    const sale = await filesOf(actors.sale!);
    expect(sale.files[0]).toBe(MASKED_FILE);
    expect([...sale.files[1]!]).toHaveLength(2000);
    expect(sale.files[1]!.startsWith('09xx xxx 678, 09xx xxx 678, ')).toBe(true);
    expect(sale.reply.text).not.toContain(RAW_NAME);
    expect((await filesOf(actors.manager!)).files).toEqual([FILE_NAME, LONG_FILE]);
  });

  it('an unmasked page writes one conversation.phone_viewed row; a masked page none', async () => {
    const before = { c1: (await phoneAudits(c.c1)).length, c4: (await phoneAudits(c.c4)).length };
    // Masked: Sale on c1 (no customer.phone.full), phoneB on c4 (customer of no q1 membership).
    expect((await call('GET', `/conversations/${c.c1}/messages`, actors.sale!)).status).toBe(200);
    expect((await call('GET', `/conversations/${c.c4}/messages`, actors.phoneB!)).status).toBe(200);
    expect(await phoneAudits(c.c1)).toHaveLength(before.c1);
    expect(await phoneAudits(c.c4)).toHaveLength(before.c4);
    // A refused page writes nothing either.
    const miss = await call('GET', `/conversations/${c.c1}/messages?limit=51`, actors.manager!);
    expect(codeOf(miss)).toBe('400 BAD_REQUEST');
    expect(await phoneAudits(c.c1)).toHaveLength(before.c1);
    // Unmasked: exactly one row for the request, the viewer and the conversation only.
    expect((await call('GET', `/conversations/${c.c1}/messages`, actors.manager!)).status).toBe(
      200,
    );
    const rows = await phoneAudits(c.c1);
    expect(rows).toHaveLength(before.c1 + 1);
    const row = rows.at(-1)!;
    expect({ actorId: row.actorId, objectType: row.objectType }).toEqual({
      actorId: actors.manager!.userId,
      objectType: 'conversation',
    });
    for (const raw of [RAW_NAME, '912345678', PHONE_TEXT, FILE_NAME]) {
      expect(row.stored).not.toContain(raw);
    }
  });

  it('validates limit and cursor; pages with the cursor', async () => {
    for (const query of ['limit=51', 'limit=0', 'cursor=garbage', 'foo=1', 'branchIds=all']) {
      const reply = await call('GET', `/conversations/${c.c1}/messages?${query}`, actors.owner!);
      expect(codeOf(reply), query).toBe('400 BAD_REQUEST');
    }
    const path = `/conversations/${c.c1}/messages?limit=1`;
    const one = page((await call('GET', path, actors.owner!)).text);
    expect(one.items).toHaveLength(1);
    const cursor = encodeURIComponent(one.nextCursor!);
    const next = await call('GET', `${path}&cursor=${cursor}`, actors.owner!);
    expect(page(next.text).items.map((item) => item.id)).toEqual([firstMessage]);
    expect(page(next.text).nextCursor).toBeNull();
  });
});

describe('POST /conversations/:id/read', () => {
  it('four cases and body validation', async () => {
    const ok = await call('POST', `/conversations/${c.c1}/read`, actors.manager!, {});
    expect(ok.status).toBe(200);
    expect(markReadResultSchema.parse(json(ok.text))).toMatchObject({
      conversationId: c.c1,
      unreadCount: 0,
    });
    const at = await call('POST', `/conversations/${c.c1}/read`, actors.owner!, {
      messageId: firstMessage,
    });
    expect(markReadResultSchema.parse(json(at.text)).unreadCount).toBe(1);
    expect((await call('POST', `/conversations/${c.c1}/read`, actors.sale!)).status).toBe(200);
    expect(codeOf(await call('POST', `/conversations/${c.c1}/read`, actors.custom!, {}))).toBe(
      '403 PERMISSION_DENIED',
    );
    sameMisses([
      await call('POST', `/conversations/${c.c4}/read`, actors.manager!, {}),
      await call('POST', `/conversations/${c.foreign}/read`, actors.owner!, {}),
      await call('POST', `/conversations/${c.c1}/read`, actors.owner!, { messageId: uuidv7() }),
    ]);
    for (const body of [{ messageId: 'x' }, { x: 1 }, { messageId: firstMessage, x: 1 }]) {
      const reply = await call('POST', `/conversations/${c.c1}/read`, actors.owner!, body);
      expect(codeOf(reply), JSON.stringify(body)).toBe('400 BAD_REQUEST');
    }
  });
});

describe('POST /conversations/:id/done', () => {
  it('four cases; Sale reads a queue thread but cannot close it; idempotent', async () => {
    expect((await call('GET', `/conversations/${c.c3}/messages`, actors.sale!)).status).toBe(200);
    sameMisses([
      await call('POST', `/conversations/${c.c3}/done`, actors.sale!, {}),
      await call('POST', `/conversations/${c.c4}/done`, actors.manager!, {}),
      await call('POST', `/conversations/${c.foreign}/done`, actors.owner!, {}),
      await call('POST', '/conversations/not-a-uuid/done', actors.owner!, {}),
    ]);
    expect(codeOf(await call('POST', `/conversations/${c.c1}/done`, actors.custom!, {}))).toBe(
      '403 PERMISSION_DENIED',
    );
    const extra = await call('POST', `/conversations/${c.c1}/done`, actors.owner!, { x: 1 });
    expect(codeOf(extra)).toBe('400 BAD_REQUEST');
    const first = await call('POST', `/conversations/${c.c1}/done`, actors.manager!, {});
    expect(first.status).toBe(200);
    expect(json(first.text)).toMatchObject({ id: c.c1, status: 'done' });
    const again = await call('POST', `/conversations/${c.c1}/done`, actors.sale!);
    expect(again.status).toBe(200);
    expect(json(again.text)).toEqual(json(first.text));
  });
});

// S3-16b (US-INB-14/15; brainstorm §3.2): "done" ends the wait without a response event; the
// "already notified" mark is left as it was.
describe('POST /conversations/:id/done: SLA waiting mark', () => {
  it('clears awaiting_reply_since, keeps sla_notified_since, records no response', async () => {
    const sla = (conversationId: string) =>
      withTenant(ta, async (tx) => {
        const { rows } = await tx.execute<Record<string, unknown>>(sql`SELECT
            awaiting_reply_since::text AS "awaiting", sla_notified_since::text AS "notified",
            (SELECT count(*)::int FROM conversation_response_events e
              WHERE e.conversation_id = c.id) AS "responses"
          FROM conversations c WHERE c.id = ${conversationId}`);
        return rows[0]!;
      });
    const where = await withTenant(ta, (tx) =>
      tx.execute<{ branchId: string; accountId: string }>(sql`SELECT branch_id::text AS "branchId",
          channel_account_id::text AS "accountId" FROM conversations WHERE id = ${c.c1}`),
    );
    const { branchId, accountId } = where.rows[0]!;
    const waiting = (await conversation(ta, branchId, accountId)).id;
    await withTenant(ta, (tx) =>
      tx.execute(sql`UPDATE conversations SET awaiting_reply_since = now() - interval '20 minutes',
          sla_notified_since = now() - interval '20 minutes' WHERE id = ${waiting}`),
    );
    const before = await sla(waiting);
    expect(before.awaiting).not.toBeNull();
    const reply = await call('POST', `/conversations/${waiting}/done`, actors.owner!, {});
    expect(reply.status).toBe(200);
    expect(await sla(waiting)).toEqual({ awaiting: null, notified: before.notified, responses: 0 });
  });
});

describe('POST /conversations/:id/done: chat.send read in the transaction', () => {
  // What a guard check before the revocation (or a stale cache entry) would have granted.
  const staleAll = {
    isOwner: false,
    permissions: { 'chat.send': { all: true, branchIds: [], assigned: false, own: false } },
  };

  it('a chat.send revoked in the database is 403 though the guard still granted it', async () => {
    await withTenant(ta, (tx) =>
      tx.insert(rolePermissions).values({
        tenantId: ta,
        roleId: customRoleId,
        permissionKey: 'chat.send',
        scope: 'all',
      }),
    );
    await withTenant(ta, (tx) =>
      tx.execute(sql`DELETE FROM role_permissions
        WHERE role_id = ${customRoleId} AND permission_key = 'chat.send'`),
    );
    const spy = vi
      .spyOn(PermissionsService.prototype, 'effectivePermissions')
      .mockResolvedValue(staleAll);
    try {
      const reply = await call('POST', `/conversations/${c.c3}/done`, actors.custom!, {});
      expect(codeOf(reply)).toBe('403 PERMISSION_DENIED');
      expect(spy).toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
    expect(await statusOf(c.c3)).not.toBe('done');
  });

  it('a narrower chat.send in the database is 404 outside it, whatever the guard granted', async () => {
    const spy = vi
      .spyOn(PermissionsService.prototype, 'effectivePermissions')
      .mockResolvedValue(staleAll);
    try {
      // The manager's chat.send is `branch` at q1; c4 is a q2 thread.
      const reply = await call('POST', `/conversations/${c.c4}/done`, actors.manager!, {});
      expect(codeOf(reply)).toBe('404 NOT_FOUND');
      expect(spy).toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
    expect(await statusOf(c.c4)).not.toBe('done');
  });
});

describe('headers and leaks', () => {
  it('sends no-store on 200, 400, 403 and 404 of every route', async () => {
    const replies = [
      await call('GET', `/conversations/${c.c1}/messages`, actors.owner!),
      await call('POST', `/conversations/${c.c1}/read`, actors.owner!, {}),
      await call('POST', `/conversations/${c.c1}/done`, actors.owner!, {}),
      await call('GET', `/conversations/${c.c1}/messages?limit=51`, actors.owner!),
      await call('POST', `/conversations/${c.c1}/done`, actors.custom!, {}),
      await call('POST', `/conversations/${uuidv7()}/read`, actors.owner!, {}),
    ];
    expect(replies.map((reply) => reply.status)).toEqual([200, 200, 200, 400, 403, 404]);
    for (const reply of replies) expect(reply.headers['cache-control']).toBe('no-store');
  });

  it('never returns a media source link, a Zalo message id or a sender uid', () => {
    expect(texts.length).toBeGreaterThan(30);
    for (const text of texts) {
      for (const secret of [...secrets, 'zdn.vn', 'storageKey', 'zaloMsgId', 'senderUid']) {
        expect(text).not.toContain(secret);
      }
    }
  });
});
