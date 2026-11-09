// S3-07a: internal notes over HTTP (Compose only; US-INB-11; permissions.md §5, §7.1 items 2d, 2g,
// §8; erd.md decision 26; CLAUDE.md invariants 2, 6, 7, 8). Four permission cases per route (real
// system roles plus two custom roles), a note in the queue never assigns, locks, queues or touches
// the conversation row, body validation, keyset pages with tied instants, delete by the author
// within 15 minutes (DB clock) audited once, phones masked without customer.phone.full (one
// conversation.phone_viewed per unmasked page with a phone), and the body never in the API log,
// an audit row or an outbox payload.
import type { AddressInfo } from 'node:net';
import { createLogger } from '@spamkt/logger';
import { internalNoteSchema, notePageSchema } from '@spamkt/shared';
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

const hostA = `notes-a-${uuidv7()}.spa.localhost`;
const MARKER = `Ghi chu bi mat ${uuidv7()}`;
const logs: string[] = [];
let server: Server;
let ta: string;
let tb: string;
let B: string;
let C: string;
let accB: string;
type Key =
  'owner' | 'mgrB' | 'saleB1' | 'saleB2' | 'saleC' | 'viewOnly' | 'noQueue' | 'noRole' | 'ownerT2';
let u: Record<Key, SignedIn>;
const names: Partial<Record<Key, string>> = {};
let foreign: { id: string; noteId: string };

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
/** A 1-1 conversation of a new customer, `sale` assigned when given (as the schema owner). */
async function conversation(tenantId: string, branchId: string, accountId: string, sale?: string) {
  const [id, customerId] = [uuidv7(), uuidv7()];
  await withTenant(tenantId, async (tx) => {
    await tx.execute(sql`INSERT INTO customers (id, tenant_id, primary_branch_id, source)
      VALUES (${customerId}, ${tenantId}, ${branchId}, 'zalo')`);
    await tx.execute(sql`INSERT INTO conversations (id, tenant_id, branch_id, channel_account_id,
        customer_id, thread_type, thread_id, status, status_at, last_message_at,
        awaiting_reply_since)
      VALUES (${id}, ${tenantId}, ${branchId}, ${accountId}, ${customerId}, 'user',
        ${`thr-${uuidv7()}`}, 'new', now(), now() - interval '1 hour', now() - interval '1 hour')`);
  });
  if (sale !== undefined) {
    await asOwnerTenant(tenantId, (client) =>
      client.query(
        "INSERT INTO customer_assignees (tenant_id, customer_id, user_id, kind) VALUES ($1, $2, $3, 'sale')",
        [tenantId, customerId, sale],
      ),
    );
  }
  return { id, customerId };
}
/** A note written as the schema owner (fixtures: tied instants, another tenant). */
async function fixtureNote(tenantId: string, conversationId: string, author: string, at?: string) {
  const id = uuidv7();
  await asOwnerTenant(tenantId, (client) =>
    client.query(
      `INSERT INTO internal_notes (id, tenant_id, conversation_id, branch_id, author_user_id, body,
          created_at)
        SELECT $1, tenant_id, id, branch_id, $3, 'Ghi chu mau', COALESCE($4::timestamptz, now())
        FROM conversations WHERE id = $2`,
      [id, conversationId, author, at ?? null],
    ),
  );
  return id;
}

async function call(method: string, path: string, actor: SignedIn, body?: unknown) {
  return send(server.port, method, `${hostA}:${server.port}`, path, {
    lines: [['authorization', `Bearer ${actor.token}`]],
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}
const base = (conv: string) => `/conversations/${conv}/notes`;
const create = (conv: string, actor: SignedIn, body: unknown) =>
  call('POST', base(conv), actor, body);
const page = (conv: string, actor: SignedIn, query = '') =>
  call('GET', `${base(conv)}${query}`, actor);
const remove = (conv: string, actor: SignedIn, noteId: string) =>
  call('DELETE', `${base(conv)}/${noteId}`, actor);
async function created(conv: string, actor: SignedIn, body = 'Khach thich phong rieng') {
  const reply = await create(conv, actor, { body });
  expect(reply.status).toBe(201);
  return internalNoteSchema.parse(json(reply.text));
}
async function itemsOf(conv: string, actor: SignedIn) {
  const reply = await page(conv, actor, '?limit=50');
  expect(reply.status).toBe(200);
  return notePageSchema.parse(json(reply.text)).items;
}

function problemOf(text: string) {
  const problem = json(text);
  delete problem.requestId;
  delete problem.instance;
  return problem;
}
function sameMisses(replies: { status: number; text: string; headers: object }[]) {
  for (const reply of replies) expect(codeOf(reply)).toBe('404 NOT_FOUND');
  const first = problemOf(replies[0]!.text);
  for (const reply of replies) expect(problemOf(reply.text)).toEqual(first);
}

const tenantRows = <T extends Record<string, unknown>>(
  tenantId: string,
  query: ReturnType<typeof sql>,
) => withTenant(tenantId, async (tx) => (await tx.execute<T>(query)).rows);
const auditsOf = (objectId: string, action: string) =>
  tenantRows<{ before: unknown; after: unknown; actorId: string }>(
    ta,
    sql`SELECT before, after, actor_id AS "actorId" FROM audit_logs
      WHERE object_id = ${objectId} AND action = ${action}`,
  );

beforeAll(async () => {
  ta = await createTestTenant(`Notes A ${uuidv7()}`);
  tb = await createTestTenant(`Notes B ${uuidv7()}`);
  const keys: Key[] = [
    'owner',
    'mgrB',
    'saleB1',
    'saleB2',
    'saleC',
    'viewOnly',
    'noQueue',
    'noRole',
    'ownerT2',
  ];
  const entries: [Key, SignedIn][] = [];
  for (const key of keys) {
    names[key] = `Nhan Vien ${key} ${uuidv7()}`;
    entries.push([key, await signedIn(key === 'ownerT2' ? tb : ta, names[key]!)]);
  }
  u = Object.fromEntries(entries) as Record<Key, SignedIn>;
  [B, C] = [await branch(ta, 'Notes B'), await branch(ta, 'Notes C')];
  const T2 = await branch(tb, 'Notes T2');
  await withTenant(ta, async (tx) => {
    const ids = await seedSystemRoles(tx, ta);
    const custom = async (
      name: string,
      grants: [string, 'all' | 'branch' | 'assigned' | 'own'][],
    ) => {
      const id = uuidv7();
      await tx.insert(roles).values({ id, tenantId: ta, name: `${name} ${id}` });
      for (const [permissionKey, scope] of grants) {
        await tx.insert(rolePermissions).values({ tenantId: ta, roleId: id, permissionKey, scope });
      }
      return id;
    };
    const viewRole = await custom('View only', [['chat.view', 'branch']]);
    const noQueueRole = await custom('Sale no queue', [
      ['chat.view', 'assigned'],
      ['chat.send', 'assigned'],
    ]);
    const plan: [Key, string, string | null][] = [
      ['owner', ids.owner, null],
      ['mgrB', ids.manager, B],
      ['saleB1', ids.sale, B],
      ['saleB2', ids.sale, B],
      ['saleC', ids.sale, C],
      ['viewOnly', viewRole, B],
      ['noQueue', noQueueRole, B],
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
  const conv = await conversation(tb, T2, accT2, u.ownerT2.userId);
  foreign = { id: conv.id, noteId: await fixtureNote(tb, conv.id, u.ownerT2.userId) };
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

describe('POST /conversations/:id/notes', () => {
  it('four cases: 201 in scope, 403 without chat.send, 404 out of scope / other tenant', async () => {
    const conv = await conversation(ta, B, accB, u.saleB1.userId);
    const reply = await create(conv.id, u.saleB1, { body: 'Khach thich phong rieng' });
    expect(reply.status).toBe(201);
    expect(reply.headers['cache-control']).toBe('no-store');
    expect(internalNoteSchema.parse(json(reply.text))).toEqual({
      id: expect.any(String),
      conversationId: conv.id,
      createdAt: expect.any(String),
      author: { id: u.saleB1.userId, name: names.saleB1 },
      body: 'Khach thich phong rieng',
      deleted: false,
      canDelete: true,
      mentions: [],
    });
    expect((await create(conv.id, u.mgrB, { body: 'Quan ly ghi' })).status).toBe(201);
    const denied = await create(conv.id, u.viewOnly, { body: 'x' });
    expect(codeOf(denied)).toBe('403 PERMISSION_DENIED');
    const misses = [
      await create(conv.id, u.saleB2, { body: 'x' }),
      await create(conv.id, u.saleC, { body: 'x' }),
      await create(foreign.id, u.owner, { body: 'x' }),
      await create(uuidv7(), u.owner, { body: 'x' }),
      await create('not-a-uuid', u.owner, { body: 'x' }),
    ];
    sameMisses(misses);
    for (const miss of misses) expect(miss.headers['cache-control']).toBe('no-store');
    expect(await itemsOf(conv.id, u.mgrB)).toHaveLength(2);
  });

  it('into the queue: 201, no assignee, no message, no job, the conversation row unchanged', async () => {
    const queue = await conversation(ta, B, accB);
    const rowOf = () =>
      tenantRows<Record<string, unknown>>(
        ta,
        sql`SELECT status, last_message_at::text AS "lastMessageAt",
            awaiting_reply_since::text AS "awaitingReplySince", updated_at::text AS "updatedAt",
            (SELECT count(*)::int FROM messages m WHERE m.conversation_id = c.id) AS "messages",
            (SELECT count(*)::int FROM customer_assignees a
              WHERE a.customer_id = c.customer_id) AS "assignees",
            (SELECT count(*)::int FROM customer_assignee_events e
              WHERE e.customer_id = c.customer_id) AS "assigneeEvents"
          FROM conversations c WHERE c.id = ${queue.id}`,
      );
    const before = await rowOf();
    const note = await created(queue.id, u.saleB2, 'Ghi chu hang cho');
    expect(await rowOf()).toEqual(before);
    expect(before[0]).toMatchObject({ messages: 0, assignees: 0, assigneeEvents: 0 });
    // Only note.created was written in that transaction (same now(): same created_at).
    const events = await tenantRows<{ eventType: string; payload: Record<string, unknown> }>(
      ta,
      sql`SELECT event_type AS "eventType", payload FROM outbox_events
        WHERE created_at = (SELECT created_at FROM outbox_events
          WHERE payload->>'noteId' = ${note.id})`,
    );
    expect(events).toEqual([
      {
        eventType: 'note.created',
        payload: {
          conversationId: queue.id,
          noteId: note.id,
          authorUserId: u.saleB2.userId,
          mentionedUserIds: [],
        },
      },
    ]);
    // A Sale without chat.queue does not reach the queue.
    sameMisses([
      await create(queue.id, u.noQueue, { body: 'x' }),
      await create(uuidv7(), u.owner, { body: 'x' }),
    ]);
  });

  it('validates the body: 400 for empty, blank, 4001 code points, NUL, an extra key', async () => {
    const conv = await conversation(ta, B, accB, u.saleB1.userId);
    const bodies: unknown[] = [
      {},
      { body: '' },
      { body: '   ' },
      { body: 'a'.repeat(4001) },
      { body: 'Ghi\u0000chu' },
      { body: 'x', mentionUserIds: [] },
    ];
    for (const body of bodies) {
      expect(codeOf(await create(conv.id, u.saleB1, body))).toBe('400 BAD_REQUEST');
    }
    const emojis = await created(conv.id, u.saleB1, '😀'.repeat(4000));
    expect([...emojis.body!].length).toBe(4000);
    expect(await itemsOf(conv.id, u.saleB1)).toHaveLength(1);
  });
});

describe('GET /conversations/:id/notes', () => {
  it('four cases: 200 in scope (also through the queue), 403 without chat.view, 404 otherwise', async () => {
    const conv = await conversation(ta, B, accB, u.saleB1.userId);
    await created(conv.id, u.saleB1);
    const ok = await page(conv.id, u.mgrB);
    expect(ok.status).toBe(200);
    expect(ok.headers['cache-control']).toBe('no-store');
    expect(notePageSchema.parse(json(ok.text)).items).toHaveLength(1);
    const queue = await conversation(ta, B, accB);
    expect((await page(queue.id, u.saleB2)).status).toBe(200);
    expect(codeOf(await page(conv.id, u.noRole))).toBe('403 PERMISSION_DENIED');
    const misses = [
      await page(conv.id, u.saleB2),
      await page(conv.id, u.saleC),
      await page(foreign.id, u.owner),
      await page(uuidv7(), u.owner),
      await page('not-a-uuid', u.owner),
    ];
    sameMisses(misses);
  });

  it('pages newest first, two at a time, without a repeat or a gap across tied instants', async () => {
    const conv = await conversation(ta, B, accB, u.saleB1.userId);
    const tied = '2026-11-01T00:00:00.123456Z';
    await fixtureNote(ta, conv.id, u.saleB1.userId, tied);
    await fixtureNote(ta, conv.id, u.saleB1.userId, tied);
    for (const body of ['Mot', 'Hai', 'Ba']) await created(conv.id, u.saleB1, body);
    const expected = (
      await tenantRows<{ id: string }>(
        ta,
        sql`SELECT id::text AS "id" FROM internal_notes WHERE conversation_id = ${conv.id}
          ORDER BY created_at DESC, id DESC`,
      )
    ).map((r) => r.id);
    expect(expected).toHaveLength(5);
    expect((await itemsOf(conv.id, u.saleB1)).map((n) => n.id)).toEqual(expected);
    const seen: string[] = [];
    let cursor: string | null = null;
    for (let i = 0; i < 5; i++) {
      const query = `?limit=2${cursor === null ? '' : `&cursor=${encodeURIComponent(cursor)}`}`;
      const reply = await page(conv.id, u.saleB1, query);
      expect(reply.status).toBe(200);
      const body = notePageSchema.parse(json(reply.text));
      seen.push(...body.items.map((n) => n.id));
      cursor = body.nextCursor;
      if (cursor === null) break;
    }
    expect(seen).toEqual(expected);
    for (const bad of ['?cursor=abc', '?cursor=', '?limit=0', '?limit=51', '?before=x']) {
      expect(codeOf(await page(conv.id, u.saleB1, bad))).toBe('400 BAD_REQUEST');
    }
  });

  it('masks phones without customer.phone.full; an unmasked page with a phone is audited once', async () => {
    const conv = await conversation(ta, B, accB, u.saleB1.userId);
    await created(conv.id, u.saleB1, 'goi 0901234567');
    const masked = await itemsOf(conv.id, u.saleB1);
    expect(masked[0]!.body).not.toContain('0901234567');
    expect(masked[0]!.body).toMatch(/^goi .*567$/);
    expect(await auditsOf(conv.id, 'conversation.phone_viewed')).toHaveLength(0);
    const full = await itemsOf(conv.id, u.mgrB);
    expect(full[0]!.body).toBe('goi 0901234567');
    const audits = await auditsOf(conv.id, 'conversation.phone_viewed');
    expect(audits).toHaveLength(1);
    expect(audits[0]!.actorId).toBe(u.mgrB.userId);
    // No phone in any body: no audit for the unmasked page.
    const plain = await conversation(ta, B, accB, u.saleB1.userId);
    await created(plain.id, u.saleB1, 'khong co so');
    await itemsOf(plain.id, u.mgrB);
    expect(await auditsOf(plain.id, 'conversation.phone_viewed')).toHaveLength(0);
  });
});

describe('DELETE /conversations/:id/notes/:noteId', () => {
  it('four cases: 204 by the author, 403 without chat.send, 404 out of scope / other tenant', async () => {
    const conv = await conversation(ta, B, accB, u.saleB1.userId);
    const note = await created(conv.id, u.saleB1);
    expect(codeOf(await remove(conv.id, u.viewOnly, note.id))).toBe('403 PERMISSION_DENIED');
    const misses = [
      await remove(conv.id, u.saleC, note.id),
      await remove(conv.id, u.saleB2, note.id),
      await remove(conv.id, u.mgrB, note.id),
      await remove(foreign.id, u.owner, foreign.noteId),
      await remove(conv.id, u.saleB1, foreign.noteId),
      await remove(conv.id, u.saleB1, uuidv7()),
      await remove(conv.id, u.saleB1, 'not-a-uuid'),
    ];
    sameMisses(misses);
    const ok = await remove(conv.id, u.saleB1, note.id);
    expect(ok.status).toBe(204);
    expect(ok.headers['cache-control']).toBe('no-store');
  });

  it('soft deletes once: the page shows it deleted, a repeat is 204 with one audit row', async () => {
    const conv = await conversation(ta, B, accB, u.saleB1.userId);
    const note = await created(conv.id, u.saleB1);
    expect((await remove(conv.id, u.saleB1, note.id)).status).toBe(204);
    const [shown] = await itemsOf(conv.id, u.saleB1);
    expect(shown).toMatchObject({ id: note.id, deleted: true, body: null, canDelete: false });
    expect((await remove(conv.id, u.saleB1, note.id)).status).toBe(204);
    const audits = await auditsOf(note.id, 'internal_note.deleted');
    expect(audits).toHaveLength(1);
    expect(audits[0]!.actorId).toBe(u.saleB1.userId);
    expect([audits[0]!.before, audits[0]!.after].filter((v) => v !== null)).toEqual([
      { conversationId: conv.id },
    ]);
    const events = await tenantRows<{ payload: unknown }>(
      ta,
      sql`SELECT payload FROM outbox_events WHERE event_type = 'note.deleted'
        AND payload->>'noteId' = ${note.id}`,
    );
    expect(events.map((e) => e.payload)).toEqual([{ conversationId: conv.id, noteId: note.id }]);
  });

  it('409 NOTE_DELETE_EXPIRED after 15 minutes (DB clock)', async () => {
    const conv = await conversation(ta, B, accB, u.saleB1.userId);
    const note = await created(conv.id, u.saleB1);
    await asOwnerTenant(ta, (client) =>
      client.query(
        "UPDATE internal_notes SET created_at = created_at - interval '16 minutes' WHERE id = $1",
        [note.id],
      ),
    );
    expect((await itemsOf(conv.id, u.saleB1))[0]!.canDelete).toBe(false);
    expect(codeOf(await remove(conv.id, u.saleB1, note.id))).toBe('409 NOTE_DELETE_EXPIRED');
    expect(await auditsOf(note.id, 'internal_note.deleted')).toHaveLength(0);
  });
});

describe('leaks', () => {
  it('the body is in no log line, audit row or outbox payload', async () => {
    const conv = await conversation(ta, B, accB, u.saleB1.userId);
    const note = await created(conv.id, u.saleB1, MARKER);
    await itemsOf(conv.id, u.mgrB);
    expect((await remove(conv.id, u.saleB1, note.id)).status).toBe(204);
    expect(logs.length).toBeGreaterThan(0);
    expect(logs.join('\n')).not.toContain(MARKER);
    const audits = await tenantRows<{ row: string }>(
      ta,
      sql`SELECT concat(before::text, after::text) AS "row" FROM audit_logs`,
    );
    expect(audits.length).toBeGreaterThan(0);
    for (const row of audits) expect(row.row).not.toContain(MARKER);
    const payloads = await tenantRows<{ row: string }>(
      ta,
      sql`SELECT payload::text AS "row" FROM outbox_events`,
    );
    expect(payloads.length).toBeGreaterThan(0);
    for (const row of payloads) expect(row.row).not.toContain(MARKER);
  });
});
