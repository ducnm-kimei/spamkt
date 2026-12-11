// S3-09b (US-INB-16, Q-10; permissions.md §2, §5; CLAUDE.md invariants 1, 2, 7, 8, 10): the
// original content of one recalled message over HTTP (Compose only). Four permission cases with
// real system roles (owner, manager, Sale, KTV) plus a custom role whose chat.view is wider than
// its chat.recalled.view, the same 404 body for every miss (not recalled, merged echo, another
// conversation's message, malformed ids, out of scope, another tenant's), phones masked without
// customer.phone.full, signed media links, one message.recalled_viewed audit row per reveal in the
// same transaction (none on 403/404; an audit failure returns no content), no-store, and the
// content never in an audit row, an outbox payload or the API log.
import type { AddressInfo } from 'node:net';
import { createLogger } from '@spamkt/logger';
import { recalledContentSchema } from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createApp } from '../../src/app.module.js';
import { branches, rolePermissions, roles, userBranchRoles } from '../../src/db/schema/index.js';
import { AuditWriter } from '../../src/modules/audit/audit-writer.js';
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

const hostA = `recall-a-${uuidv7()}.spa.localhost`;
const hostB = `recall-b-${uuidv7()}.spa.localhost`;
// Random markers without digits: a uuid's digit runs could read as a phone and be masked.
const letters = () =>
  uuidv7().replace(/[-\d]/g, (d) => (d === '-' ? '' : 'ghijklmnop'[Number(d)]!));
const SECRET = `SECRET-${letters()}`;
const PHONE = '0912345678';
const MASKED = '09xx xxx 678';
const SENDER = `Lan ${letters()}`;
const FILE_NAME = `anh-${letters()}.jpg`;
const SOURCE_URL = `https://f21-zpc.zdn.vn/jpg/${uuidv7()}.jpg`;
const logs: string[] = [];
const texts: string[] = [];
let server: Server;
let ta: string;
let tb: string;
type Key = 'owner' | 'mgrB' | 'mgrC' | 'saleB' | 'ktvB' | 'custom' | 'ownerT2';
let u: Record<Key, SignedIn>;
// cB: branch B, customer of B (saleB assigned); cB2: branch B, customer of C; cB3: branch B;
// cC: branch C; cT2: tenant B.
let cv: Record<'cB' | 'cB2' | 'cB3' | 'cC' | 'cT2', string>;
let m: Record<
  | 'recalled'
  | 'plain'
  | 'merged'
  | 'outbound'
  | 'photo'
  | 'photoFailed'
  | 'noPhone'
  | 'masked'
  | 'other'
  | 'inC'
  | 'inT2',
  string
>;
let storedAttachment: string;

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
/** A 1-1 conversation of a new customer whose primary branch is `customerBranchId`. */
async function conversation(
  tenantId: string,
  branchId: string,
  accountId: string,
  customerBranchId = branchId,
) {
  const [id, customerId] = [uuidv7(), uuidv7()];
  await withTenant(tenantId, async (tx) => {
    await tx.execute(sql`INSERT INTO customers (id, tenant_id, primary_branch_id, source)
      VALUES (${customerId}, ${tenantId}, ${customerBranchId}, 'zalo')`);
    await tx.execute(sql`INSERT INTO conversations (id, tenant_id, branch_id, channel_account_id,
        customer_id, thread_type, thread_id, status, status_at, last_message_at)
      VALUES (${id}, ${tenantId}, ${branchId}, ${accountId}, ${customerId}, 'user',
        ${`thr-${uuidv7()}`}, 'open', now() - interval '1 hour', now())`);
  });
  return { id, customerId };
}
interface MessageOptions {
  text?: string | null;
  recalled?: boolean;
  kind?: 'text' | 'photo';
  /** Outbound staff message sent by this user. */
  staff?: string;
}
/** An inbound message (or an outbound staff one) of `conversationId`, as the app role. */
async function message(tenantId: string, conversationId: string, o: MessageOptions = {}) {
  const id = uuidv7();
  const staff = o.staff;
  await withTenant(tenantId, (tx) =>
    tx.execute(sql`INSERT INTO messages (id, tenant_id, sent_at, conversation_id,
        channel_account_id, direction, origin, msg_type, content_kind, text, zalo_msg_id,
        sender_uid, sender_name, received_at, recalled_at, sent_by_user_id, external_message_id,
        send_status)
      SELECT ${id}, tenant_id, now(), id, channel_account_id,
        ${staff === undefined ? 'inbound' : 'outbound'},
        ${staff === undefined ? 'customer' : 'staff'}, 'webchat', ${o.kind ?? 'text'},
        ${o.text === undefined ? `${SECRET} goi em ${PHONE}` : o.text}, ${`z-${uuidv7()}`},
        ${staff === undefined ? `uid-${uuidv7()}` : null}, ${staff === undefined ? SENDER : null},
        now(), ${o.recalled === false ? null : sql`now()`}, ${staff ?? null},
        ${staff === undefined ? null : uuidv7()}, ${staff === undefined ? null : 'sent'}
      FROM conversations WHERE id = ${conversationId}`),
  );
  return id;
}
/** A recalled other-device echo merged into `target` (hidden everywhere, ERD decision 9). */
async function mergedEcho(tenantId: string, conversationId: string, target: string) {
  const id = uuidv7();
  await asOwnerTenant(tenantId, (client) =>
    client.query(
      `INSERT INTO messages (id, tenant_id, sent_at, conversation_id, channel_account_id,
          direction, origin, msg_type, content_kind, text, zalo_msg_id, received_at, recalled_at,
          merged_into_id, merged_into_sent_at)
        SELECT $1, c.tenant_id, now(), c.id, c.channel_account_id, 'outbound', 'other_device',
          'webchat', 'text', $3, $4, now(), now(), t.id, t.sent_at
        FROM conversations c JOIN messages t ON t.id = $5 AND t.conversation_id = c.id
        WHERE c.id = $2`,
      [id, conversationId, `${SECRET} merged`, `z-${uuidv7()}`, target],
    ),
  );
  return id;
}
async function attachment(
  tenantId: string,
  messageId: string,
  status: 'stored' | 'failed',
): Promise<string> {
  const id = uuidv7();
  const month = new Date().toISOString().slice(0, 7).replace('-', '/');
  await withTenant(tenantId, async (tx) => {
    const { rows } = await tx.execute<{ sentAt: string }>(sql`SELECT sent_at::text AS "sentAt"
      FROM messages WHERE id = ${messageId}`);
    const sentAt = rows[0]!.sentAt;
    if (status === 'stored') {
      await tx.execute(sql`INSERT INTO attachments (id, tenant_id, message_id, message_sent_at,
          position, kind, status, storage_key, stored_at, mime_type, file_name)
        VALUES (${id}, ${tenantId}, ${messageId}, ${sentAt}::timestamptz, 0, 'photo', 'stored',
          ${`tenants/${tenantId}/media/${month}/${messageId}/${id}`}, now(), 'image/jpeg',
          ${FILE_NAME})`);
    } else {
      await tx.execute(sql`INSERT INTO attachments (id, tenant_id, message_id, message_sent_at,
          position, kind, status, error_code, source_url, file_name)
        VALUES (${id}, ${tenantId}, ${messageId}, ${sentAt}::timestamptz, 0, 'photo', 'failed',
          'recalled', ${SOURCE_URL}, ${FILE_NAME})`);
    }
  });
  return id;
}

const pathOf = (conversationId: string, messageId: string) =>
  `/conversations/${conversationId}/messages/${messageId}/recalled-content`;
async function call(
  actor: SignedIn,
  path: string,
  {
    method = 'POST',
    host = hostA,
    body = {},
  }: { method?: string; host?: string; body?: unknown } = {},
) {
  const reply = await send(server.port, method, `${host}:${server.port}`, path, {
    lines: [['authorization', `Bearer ${actor.token}`]],
    ...(method === 'POST' ? { body: JSON.stringify(body) } : {}),
  });
  texts.push(reply.text);
  return reply;
}
const reveal = (actor: SignedIn, conversationId: string, messageId: string) =>
  call(actor, pathOf(conversationId, messageId));
const content = (text: string) => recalledContentSchema.parse(json(text));
function problemOf(text: string) {
  const body = json(text);
  delete body.requestId;
  return body;
}
/** Same 404 body for every miss. */
function sameMisses(replies: { status: number; text: string }[]) {
  for (const reply of replies) expect(codeOf(reply)).toBe('404 NOT_FOUND');
  const first = problemOf(replies[0]!.text);
  for (const reply of replies) expect(problemOf(reply.text)).toEqual(first);
}
/** Audit rows of `action` on `objectId` in tenant A (oldest first). */
const audits = (action: string, objectId: string) =>
  withTenant(ta, async (tx) => {
    const { rows } = await tx.execute<{
      actorId: string;
      objectType: string;
      after: unknown;
    }>(sql`SELECT actor_id AS "actorId", object_type AS "objectType", after
      FROM audit_logs WHERE action = ${action} AND object_id = ${objectId}
      ORDER BY created_at, id`);
    return rows;
  });
const viewed = (messageId: string) => audits('message.recalled_viewed', messageId);
const phoneViewed = (conversationId: string) => audits('conversation.phone_viewed', conversationId);

beforeAll(async () => {
  ta = await createTestTenant(`Recall A ${uuidv7()}`);
  tb = await createTestTenant(`Recall B ${uuidv7()}`);
  const keys: Key[] = ['owner', 'mgrB', 'mgrC', 'saleB', 'ktvB', 'custom', 'ownerT2'];
  u = Object.fromEntries(
    await Promise.all(
      keys.map(async (k) => [k, await signedIn(k === 'ownerT2' ? tb : ta, `${k} ${uuidv7()}`)]),
    ),
  ) as Record<Key, SignedIn>;
  const [B, C, qT2] = await Promise.all([
    branch(ta, 'Recall B'),
    branch(ta, 'Recall C'),
    branch(tb, 'Recall T2'),
  ]);
  await withTenant(ta, async (tx) => {
    const ids = await seedSystemRoles(tx, ta);
    const customId = uuidv7();
    const phoneId = uuidv7();
    await tx.insert(roles).values([
      { id: customId, tenantId: ta, name: `Recall custom ${customId}` },
      { id: phoneId, tenantId: ta, name: `Recall phone ${phoneId}` },
    ]);
    await tx.insert(rolePermissions).values([
      { tenantId: ta, roleId: customId, permissionKey: 'chat.view', scope: 'all' },
      { tenantId: ta, roleId: customId, permissionKey: 'chat.recalled.view', scope: 'branch' },
      // S15-06a: the branch-scoped phone case (Quản lý holds customer.phone.full at all now).
      // S15-06b (ADR 0003 M6): held at C, since every customer of a B thread is a member of B.
      { tenantId: ta, roleId: phoneId, permissionKey: 'customer.phone.full', scope: 'branch' },
    ]);
    const rows: [Key, string, string | null][] = [
      ['owner', ids.owner, null],
      ['mgrB', ids.manager, B],
      ['mgrC', ids.manager, C],
      ['saleB', ids.sale, B],
      ['ktvB', ids.technician, B],
      ['custom', customId, B],
      ['custom', phoneId, C],
    ];
    for (const [key, roleId, branchId] of rows) {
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
  const [aB, aC, aT2] = [
    await account(ta, B, u.owner.userId),
    await account(ta, C, u.owner.userId),
    await account(tb, qT2, u.ownerT2.userId),
  ];
  const cB = await conversation(ta, B, aB);
  cv = {
    cB: cB.id,
    cB2: (await conversation(ta, B, aB, C)).id,
    cB3: (await conversation(ta, B, aB)).id,
    cC: (await conversation(ta, C, aC)).id,
    cT2: (await conversation(tb, qT2, aT2)).id,
  };
  await asOwnerTenant(ta, (client) =>
    client.query(
      "INSERT INTO customer_assignees (tenant_id, customer_id, user_id, kind) VALUES ($1, $2, $3, 'sale')",
      [ta, cB.customerId, u.saleB.userId],
    ),
  );
  const outbound = await message(ta, cv.cB, { staff: u.owner.userId, text: `${SECRET} tu spa` });
  m = {
    recalled: await message(ta, cv.cB),
    plain: await message(ta, cv.cB, { recalled: false }),
    outbound,
    merged: await mergedEcho(ta, cv.cB, outbound),
    photo: await message(ta, cv.cB, { kind: 'photo', text: null }),
    photoFailed: await message(ta, cv.cB, { kind: 'photo', text: null }),
    noPhone: await message(ta, cv.cB3, { text: `${SECRET} khong so` }),
    masked: await message(ta, cv.cB2),
    other: await message(ta, cv.cB3),
    inC: await message(ta, cv.cC),
    inT2: await message(tb, cv.cT2),
  };
  storedAttachment = await attachment(ta, m.photo, 'stored');
  await attachment(ta, m.photoFailed, 'failed');
  const destination = { write: (line: string) => void logs.push(line) };
  const app = await createApp(config, createLogger('debug', destination), [], {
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
  vi.restoreAllMocks();
  await server?.app.close();
  await closeDatabase();
});

describe('POST /conversations/:id/messages/:messageId/recalled-content', () => {
  it('(1) owner and the manager of the branch see the original content', async () => {
    for (const actor of [u.owner, u.mgrB]) {
      const reply = await reveal(actor, cv.cB, m.recalled);
      expect(reply.status).toBe(200);
      const body = content(reply.text);
      expect(body).toMatchObject({
        id: m.recalled,
        conversationId: cv.cB,
        direction: 'inbound',
        origin: 'customer',
        contentKind: 'text',
        text: `${SECRET} goi em ${PHONE}`,
        senderName: SENDER,
        attachments: [],
      });
      expect(Date.parse(body.recalledAt)).not.toBeNaN();
    }
    // The manager of C on a recalled message of C; a custom chat.recalled.view at B on B.
    expect((await reveal(u.mgrC, cv.cC, m.inC)).status).toBe(200);
    expect((await reveal(u.custom, cv.cB, m.recalled)).status).toBe(200);
  });

  it('(2) Sale and KTV (no chat.recalled.view) get 403 without any content', async () => {
    for (const actor of [u.saleB, u.ktvB]) {
      const reply = await reveal(actor, cv.cB, m.recalled);
      expect(codeOf(reply)).toBe('403 PERMISSION_DENIED');
      expect(reply.text).not.toContain('SECRET');
    }
  });

  it('(3)(4) out of the recall scope, another tenant and every other miss: the same 404', async () => {
    // The custom role sees C (chat.view all) but its chat.recalled.view stops at B.
    const page = await call(u.custom, `/conversations/${cv.cC}/messages`, { method: 'GET' });
    expect(page.status).toBe(200);
    const misses = [
      await reveal(u.mgrB, cv.cC, m.inC),
      await reveal(u.custom, cv.cC, m.inC),
      await reveal(u.owner, cv.cT2, m.inT2),
      await reveal(u.owner, cv.cB, m.inT2),
      await call(u.ownerT2, pathOf(cv.cB, m.recalled), { host: hostB }),
      await reveal(u.owner, cv.cB, m.plain),
      await reveal(u.owner, cv.cB, m.merged),
      await reveal(u.owner, cv.cB, m.other),
      await reveal(u.owner, cv.cB3, m.recalled),
      await reveal(u.owner, cv.cB, 'not-a-uuid'),
      await reveal(u.owner, 'not-a-uuid', m.recalled),
      await reveal(u.owner, cv.cB, uuidv7()),
    ];
    sameMisses(misses);
    for (const reply of misses) expect(reply.text).not.toContain('SECRET');
  });

  it('masks phones without customer.phone.full; a full phone is audited once', async () => {
    const phoneBefore = (await phoneViewed(cv.cB2)).length;
    const viewedBefore = (await viewed(m.masked)).length;
    // custom (customer.phone.full at C) on a B thread of a customer whose primary branch is C:
    // M6 membership is B only (the thread's account), never the primary branch: no full phone.
    const masked = await reveal(u.custom, cv.cB2, m.masked);
    expect(masked.status).toBe(200);
    expect(content(masked.text).text).toBe(`${SECRET} goi em ${MASKED}`);
    expect(masked.text).not.toContain(PHONE);
    expect(await viewed(m.masked)).toHaveLength(viewedBefore + 1);
    expect(await phoneViewed(cv.cB2)).toHaveLength(phoneBefore);
    // S15-06a (ADR 0003 M6): the manager of B holds customer.phone.full at all: full, one row.
    const manager = await reveal(u.mgrB, cv.cB2, m.masked);
    expect(content(manager.text).text).toBe(`${SECRET} goi em ${PHONE}`);
    expect(await phoneViewed(cv.cB2)).toHaveLength(phoneBefore + 1);
    // Owner: the original text and exactly one more conversation.phone_viewed.
    const full = await reveal(u.owner, cv.cB2, m.masked);
    expect(content(full.text).text).toBe(`${SECRET} goi em ${PHONE}`);
    expect(await phoneViewed(cv.cB2)).toHaveLength(phoneBefore + 2);
    // No phone in the content: no conversation.phone_viewed.
    const quiet = (await phoneViewed(cv.cB3)).length;
    const plain = await reveal(u.owner, cv.cB3, m.noPhone);
    expect(content(plain.text).text).toBe(`${SECRET} khong so`);
    expect(await phoneViewed(cv.cB3)).toHaveLength(quiet);
  });

  it('signs a stored file; a file never stored has no link', async () => {
    const photo = content((await reveal(u.owner, cv.cB, m.photo)).text);
    expect(photo.contentKind).toBe('photo');
    expect(photo.attachments).toHaveLength(1);
    const [stored] = photo.attachments;
    expect(stored).toMatchObject({ id: storedAttachment, status: 'stored', fileName: FILE_NAME });
    expect(new URL(stored!.url!).pathname).toContain(`tenants/${ta}/media/`);
    expect(stored!.url).not.toContain('zdn.vn');
    const failed = content((await reveal(u.owner, cv.cB, m.photoFailed)).text);
    expect(failed.attachments[0]).toMatchObject({
      status: 'failed',
      errorCode: 'recalled',
      url: null,
      thumbnailUrl: null,
    });
  });

  it('an outbound message recalled by the spa is revealed too', async () => {
    const reply = await reveal(u.owner, cv.cB, m.outbound);
    expect(reply.status).toBe(200);
    expect(content(reply.text)).toMatchObject({
      direction: 'outbound',
      origin: 'staff',
      text: `${SECRET} tu spa`,
    });
  });

  it('one message.recalled_viewed row per reveal (ids only); none on 403/404', async () => {
    const before = (await viewed(m.recalled)).length;
    expect((await reveal(u.owner, cv.cB, m.recalled)).status).toBe(200);
    expect((await reveal(u.owner, cv.cB, m.recalled)).status).toBe(200);
    const rows = await viewed(m.recalled);
    expect(rows).toHaveLength(before + 2);
    expect(rows.at(-1)).toEqual({
      actorId: u.owner.userId,
      objectType: 'message',
      after: { conversationId: cv.cB },
    });
    expect((await reveal(u.saleB, cv.cB, m.recalled)).status).toBe(403);
    expect((await reveal(u.owner, cv.cB3, m.recalled)).status).toBe(404);
    expect(await viewed(m.recalled)).toHaveLength(before + 2);
    // Only ever refused (404): never a row.
    for (const id of [m.plain, m.merged, m.other, m.inT2]) {
      expect(await viewed(id)).toHaveLength(0);
    }
  });

  it('an audit failure rolls back and returns no content', async () => {
    const before = {
      viewed: (await viewed(m.recalled)).length,
      phone: (await phoneViewed(cv.cB)).length,
    };
    const original = AuditWriter.prototype.record;
    const spy = vi.spyOn(AuditWriter.prototype, 'record').mockImplementation(function (
      this: AuditWriter,
      ...args: Parameters<AuditWriter['record']>
    ) {
      if (args[1].action === 'message.recalled_viewed') throw new Error('AUDIT_DOWN');
      return original.apply(this, args);
    });
    try {
      const reply = await reveal(u.owner, cv.cB, m.recalled);
      expect(reply.status).toBe(500);
      expect(reply.text).not.toContain('SECRET');
      expect(spy).toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
    expect(await viewed(m.recalled)).toHaveLength(before.viewed);
    expect(await phoneViewed(cv.cB)).toHaveLength(before.phone);
  });

  it('no-store on 200, 403 and 404; an unknown body field is 400; no GET route', async () => {
    const replies = [
      await reveal(u.owner, cv.cB, m.recalled),
      await reveal(u.saleB, cv.cB, m.recalled),
      await reveal(u.owner, cv.cB, m.plain),
    ];
    expect(replies.map((r) => r.status)).toEqual([200, 403, 404]);
    for (const reply of replies) expect(reply.headers['cache-control']).toBe('no-store');
    const bad = await call(u.owner, pathOf(cv.cB, m.recalled), { body: { x: 1 } });
    expect(codeOf(bad)).toBe('400 BAD_REQUEST');
    const get = await call(u.owner, pathOf(cv.cB, m.recalled), { method: 'GET' });
    expect([404, 405]).toContain(get.status);
    expect(get.text).not.toContain('SECRET');
  });

  it('the content is never in audit_logs, an outbox payload or the API log', async () => {
    const stored = await withTenant(ta, async (tx) => {
      const { rows } = await tx.execute<{ t: string }>(sql`SELECT concat_ws(' ', a.action,
          a.object_type, a.object_id::text, a.before::text, a.after::text, a.ip::text,
          a.device, o.payload::text) AS "t"
        FROM audit_logs a LEFT JOIN outbox_events o
          ON o.tenant_id = a.tenant_id AND o.id = a.outbox_event_id`);
      const { rows: outbox } = await tx.execute<{ t: string }>(
        sql`SELECT payload::text AS "t" FROM outbox_events`,
      );
      return [...rows, ...outbox].map((r) => r.t ?? '').join('\n');
    });
    expect(stored).toContain('message.recalled_viewed');
    const log = logs.join('\n');
    expect(log.length).toBeGreaterThan(0);
    for (const secret of [SECRET, PHONE, SENDER, FILE_NAME]) {
      expect(stored).not.toContain(secret);
      expect(log).not.toContain(secret);
    }
    // No provider id or media source link in any response.
    for (const text of texts) {
      for (const leak of ['zdn.vn', 'storageKey', 'zaloMsgId', 'senderUid', 'cliMsgId']) {
        expect(text).not.toContain(leak);
      }
    }
  });
});
