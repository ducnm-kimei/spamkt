// S3-07b: @mention in internal notes over HTTP (Compose only; US-INB-12; permissions.md §5, §7.1
// item 2g, §8; erd.md internal_note_mentions, notifications; CLAUDE.md invariants 2, 3, 7). Four
// permission cases of the suggestion route; only active staff whose OWN permissions see the
// conversation are suggested or accepted; any other id is one 422 MENTION_NOT_ALLOWED that rolls
// the whole note back; a mention notifies (ids only) everyone but the author, in the same
// transaction, with the outbox events note.created and notifications.changed; the note page lists
// mentions by name, none once deleted; the latency of the suggestion route with 50 candidates.
import type { AddressInfo } from 'node:net';
import { createLogger } from '@spamkt/logger';
import { internalNoteSchema, mentionableListSchema, notePageSchema } from '@spamkt/shared';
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
import { saveMentions } from '../../src/modules/chat/notes/mentions.js';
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

const hostA = `mentions-a-${uuidv7()}.spa.localhost`;
const logs: string[] = [];
let server: Server;
let ta: string;
let tb: string;
let B: string;
let C: string;
let P: string;
let accB: string;
let accP: string;
type Key =
  | 'owner'
  | 'mgrB'
  | 'saleB1'
  | 'coSale'
  | 'saleB3'
  | 'noQueue'
  | 'techC'
  | 'ktvNoSend'
  | 'saleC'
  | 'ownerT2';
let u: Record<Key, SignedIn>;
const names: Partial<Record<Key, string>> = {};
let disabledId: string;
let invitedId: string;
let foreignConv: string;
let convB: { id: string; customerId: string };
let convP: string;
let pManagers: string[];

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
/** A 1-1 conversation of a new customer, assignees written as the schema owner. */
async function conversation(
  tenantId: string,
  branchId: string,
  accountId: string,
  assignees: [string, string][] = [],
) {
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
  for (const [userId, kind] of assignees) {
    await asOwnerTenant(tenantId, (client) =>
      client.query(
        'INSERT INTO customer_assignees (tenant_id, customer_id, user_id, kind) VALUES ($1, $2, $3, $4)',
        [tenantId, customerId, userId, kind],
      ),
    );
  }
  return { id, customerId };
}
/** A staff member without a session (status as given), with one role at `branchId`. */
async function staff(name: string, roleId: string, branchId: string, status = 'active') {
  const id = uuidv7();
  await withTenant(ta, async (tx) => {
    await tx.insert(users).values({
      id,
      tenantId: ta,
      fullName: name,
      email: `${id}@spa.vn`,
      status: status === 'invited' ? 'invited' : 'active',
    });
    await tx.insert(userBranchRoles).values({ tenantId: ta, userId: id, roleId, branchId });
  });
  if (status === 'disabled') {
    await asOwnerTenant(ta, (client) =>
      client.query(
        "UPDATE users SET status = 'disabled', disabled_at = now() WHERE tenant_id = $1 AND id = $2",
        [ta, id],
      ),
    );
  }
  return id;
}

async function call(method: string, path: string, actor: SignedIn, body?: unknown) {
  return send(server.port, method, `${hostA}:${server.port}`, path, {
    lines: [['authorization', `Bearer ${actor.token}`]],
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}
const mentionable = (conv: string, actor: SignedIn, q?: string) =>
  call(
    'GET',
    `/conversations/${conv}/mentionable${q === undefined ? '' : `?q=${encodeURIComponent(q)}`}`,
    actor,
  );
async function suggested(conv: string, actor: SignedIn, q?: string) {
  const reply = await mentionable(conv, actor, q);
  expect(reply.status).toBe(200);
  return mentionableListSchema.parse(json(reply.text)).items;
}
const create = (conv: string, actor: SignedIn, mentionUserIds: unknown) =>
  call('POST', `/conversations/${conv}/notes`, actor, { body: 'Nho goi lai', mentionUserIds });

function problemOf(text: string) {
  const problem = json(text);
  delete problem.requestId;
  delete problem.instance;
  return problem;
}

const rowsOf = <T extends Record<string, unknown>>(query: ReturnType<typeof sql>) =>
  withTenant(ta, async (tx) => (await tx.execute<T>(query)).rows);
async function counts() {
  const [row] = await rowsOf<Record<string, number>>(sql`SELECT
      (SELECT count(*)::int FROM internal_notes) AS "notes",
      (SELECT count(*)::int FROM internal_note_mentions) AS "mentions",
      (SELECT count(*)::int FROM notifications) AS "notifications",
      (SELECT count(*)::int FROM outbox_events) AS "outbox"`);
  return row!;
}
const changedEvents = async () =>
  (
    await rowsOf<{ payload: { userIds: string[] } }>(sql`SELECT payload FROM outbox_events
      WHERE event_type = 'notifications.changed' ORDER BY created_at, id`)
  ).map((r) => r.payload);
const createdEventOf = async (noteId: string) =>
  (
    await rowsOf<{ payload: Record<string, unknown> }>(sql`SELECT payload FROM outbox_events
      WHERE event_type = 'note.created' AND payload->>'noteId' = ${noteId}`)
  ).map((r) => r.payload);
const mentionRowsOf = (noteId: string) =>
  rowsOf<{ userId: string }>(sql`SELECT user_id::text AS "userId" FROM internal_note_mentions
    WHERE note_id = ${noteId} ORDER BY user_id`);
const notificationsOf = (noteId: string) =>
  rowsOf<Record<string, unknown>>(sql`SELECT * FROM notifications WHERE ref_id = ${noteId}`);

beforeAll(async () => {
  ta = await createTestTenant(`Mentions A ${uuidv7()}`);
  tb = await createTestTenant(`Mentions B ${uuidv7()}`);
  const keys: Key[] = [
    'owner',
    'mgrB',
    'saleB1',
    'coSale',
    'saleB3',
    'noQueue',
    'techC',
    'ktvNoSend',
    'saleC',
    'ownerT2',
  ];
  const entries: [Key, SignedIn][] = [];
  for (const key of keys) {
    names[key] = key === 'mgrB' ? `Hương Quản Lý ${uuidv7()}` : `Nhan Vien ${key} ${uuidv7()}`;
    entries.push([key, await signedIn(key === 'ownerT2' ? tb : ta, names[key])]);
  }
  u = Object.fromEntries(entries) as Record<Key, SignedIn>;
  [B, C, P] = [
    await branch(ta, 'Mentions B'),
    await branch(ta, 'Mentions C'),
    await branch(ta, 'Mentions P'),
  ];
  const T2 = await branch(tb, 'Mentions T2');
  let ids!: Awaited<ReturnType<typeof seedSystemRoles>>;
  await withTenant(ta, async (tx) => {
    ids = await seedSystemRoles(tx, ta);
    const custom = async (name: string, grants: [string, 'branch' | 'assigned'][]) => {
      const id = uuidv7();
      await tx.insert(roles).values({ id, tenantId: ta, name: `${name} ${id}` });
      for (const [permissionKey, scope] of grants) {
        await tx.insert(rolePermissions).values({ tenantId: ta, roleId: id, permissionKey, scope });
      }
      return id;
    };
    const noQueueRole = await custom('Sale no queue', [
      ['chat.view', 'assigned'],
      ['chat.send', 'assigned'],
    ]);
    const ktvRole = await custom('KTV no send', [['chat.view', 'assigned']]);
    const plan: [Key, string, string | null][] = [
      ['owner', ids.owner, null],
      ['mgrB', ids.manager, B],
      ['saleB1', ids.sale, B],
      ['coSale', ids.sale, B],
      ['saleB3', ids.sale, B],
      ['noQueue', noQueueRole, B],
      ['techC', ids.technician, C],
      ['ktvNoSend', ktvRole, B],
      ['saleC', ids.sale, C],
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
  disabledId = await staff(`Nhan Vien disabled ${uuidv7()}`, ids.manager, B, 'disabled');
  invitedId = await staff(`Nhan Vien invited ${uuidv7()}`, ids.manager, B, 'invited');
  accB = await account(ta, B, u.owner.userId);
  accP = await account(ta, P, u.owner.userId);
  const accT2 = await account(tb, T2, u.ownerT2.userId);
  foreignConv = (await conversation(tb, T2, accT2, [[u.ownerT2.userId, 'sale']])).id;
  convB = await conversation(ta, B, accB, [
    [u.saleB1.userId, 'sale'],
    [u.coSale.userId, 'technician'],
    [u.ktvNoSend.userId, 'technician'],
  ]);
  // Branch P: 30 Sales who do not see the thread (assigned to nobody of them), then 25 managers
  // who do; candidates by name: the 30 Sales, then 20 managers (the 50-candidate window).
  for (let i = 0; i < 30; i++) await staff(`A Sale P ${String(i).padStart(2, '0')}`, ids.sale, P);
  pManagers = [];
  for (let i = 0; i < 25; i++) {
    pManagers.push(await staff(`M Manager P ${String(i).padStart(2, '0')}`, ids.manager, P));
  }
  convP = (await conversation(ta, P, accP, [[u.owner.userId, 'sale']])).id;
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
}, 120_000);
afterAll(async () => {
  await server?.app.close();
  await closeDatabase();
});

describe('GET /conversations/:id/mentionable', () => {
  it('four cases: 200 in scope, 403 without chat.send, 404 out of scope / other tenant', async () => {
    const reply = await mentionable(convB.id, u.saleB1);
    expect(reply.status).toBe(200);
    expect(reply.headers['cache-control']).toBe('no-store');
    expect(codeOf(await mentionable(convB.id, u.ktvNoSend))).toBe('403 PERMISSION_DENIED');
    const misses = [
      await mentionable(convB.id, u.saleC),
      await mentionable(convB.id, u.noQueue),
      await mentionable(foreignConv, u.owner),
      await mentionable(uuidv7(), u.owner),
      await mentionable('not-a-uuid', u.owner),
    ];
    for (const miss of misses) expect(codeOf(miss)).toBe('404 NOT_FOUND');
    const first = problemOf(misses[0]!.text);
    for (const miss of misses) expect(problemOf(miss.text)).toEqual(first);
  });

  it('only active staff who see the conversation, never the caller', async () => {
    const items = await suggested(convB.id, u.saleB1);
    const ids = items.map((i) => i.userId);
    expect(ids).toEqual(expect.arrayContaining([u.mgrB.userId, u.owner.userId, u.coSale.userId]));
    for (const out of [
      u.saleB1.userId,
      u.techC.userId,
      u.saleC.userId,
      u.saleB3.userId,
      u.noQueue.userId,
      disabledId,
      invitedId,
      u.ownerT2.userId,
    ]) {
      expect(ids).not.toContain(out);
    }
    // ktvNoSend sees the thread (assigned technician, chat.view): a valid mention target.
    expect(ids.sort()).toEqual(
      [u.mgrB.userId, u.owner.userId, u.coSale.userId, u.ktvNoSend.userId].sort(),
    );
    expect(items.find((i) => i.userId === u.mgrB.userId)).toEqual({
      userId: u.mgrB.userId,
      name: names.mgrB,
    });
    expect(Object.keys(json((await mentionable(convB.id, u.saleB1)).text))).toEqual(['items']);
  });

  it('q filters by name; LIKE wildcards match literally; 400 past 100 chars', async () => {
    expect(await suggested(convB.id, u.saleB1, 'Hư')).toEqual([
      { userId: u.mgrB.userId, name: names.mgrB },
    ]);
    expect(await suggested(convB.id, u.saleB1, 'hương quản')).toHaveLength(1);
    expect(await suggested(convB.id, u.saleB1, '%')).toEqual([]);
    expect(await suggested(convB.id, u.saleB1, '_')).toEqual([]);
    expect(await suggested(convB.id, u.saleB1, '\\')).toEqual([]);
    expect(await suggested(convB.id, u.saleB1, '')).toHaveLength(4);
    expect(codeOf(await mentionable(convB.id, u.saleB1, 'a'.repeat(101)))).toBe('400 BAD_REQUEST');
  });

  it('at most 20, ordered by name, among the first 50 candidates', async () => {
    const items = await suggested(convP, u.owner);
    expect(items.map((i) => i.userId)).toEqual(pManagers.slice(0, 20));
  });

  it('latency with 50 candidates (p95 reported, target < 300 ms)', async () => {
    const times: number[] = [];
    for (let i = 0; i < 20; i++) {
      const start = performance.now();
      const reply = await mentionable(convP, u.owner);
      times.push(performance.now() - start);
      expect(reply.status).toBe(200);
    }
    times.sort((a, b) => a - b);
    const p95 = times[Math.ceil(0.95 * times.length) - 1]!;
    console.info(`S3-07b mentionable p95 = ${p95.toFixed(1)} ms over 20 calls, 50 candidates`);
    expect(p95).toBeGreaterThan(0);
  });
});

describe('POST /conversations/:id/notes with mentionUserIds', () => {
  it('a valid mention: 201, one mention row, one notification, both outbox events', async () => {
    const before = await changedEvents();
    const reply = await create(convB.id, u.saleB1, [u.mgrB.userId]);
    expect(reply.status).toBe(201);
    const note = internalNoteSchema.parse(json(reply.text));
    expect(note.mentions).toEqual([{ userId: u.mgrB.userId, name: names.mgrB }]);
    expect(await mentionRowsOf(note.id)).toEqual([{ userId: u.mgrB.userId }]);
    const notes = await notificationsOf(note.id);
    expect(notes).toHaveLength(1);
    expect(Object.keys(notes[0]!).sort()).toEqual(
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
    expect(notes[0]).toMatchObject({
      tenant_id: ta,
      user_id: u.mgrB.userId,
      kind: 'mention',
      conversation_id: convB.id,
      ref_id: note.id,
      dedupe_key: `mention:${note.id}`,
      read_at: null,
    });
    expect(await createdEventOf(note.id)).toEqual([
      {
        conversationId: convB.id,
        noteId: note.id,
        authorUserId: u.saleB1.userId,
        mentionedUserIds: [u.mgrB.userId],
      },
    ]);
    expect((await changedEvents()).slice(before.length)).toEqual([{ userIds: [u.mgrB.userId] }]);
  });

  it('one id out of scope among valid ones: 422 MENTION_NOT_ALLOWED, nothing written', async () => {
    const before = await counts();
    const reply = await create(convB.id, u.saleB1, [u.mgrB.userId, u.techC.userId]);
    expect(codeOf(reply)).toBe('422 MENTION_NOT_ALLOWED');
    expect(await counts()).toEqual(before);
    const body = problemOf(reply.text);
    const others = [
      [u.ownerT2.userId],
      [uuidv7()],
      [disabledId],
      [invitedId],
      [u.saleB3.userId, u.owner.userId],
      [u.noQueue.userId],
    ];
    for (const ids of others) {
      const refused = await create(convB.id, u.saleB1, ids);
      expect(codeOf(refused)).toBe('422 MENTION_NOT_ALLOWED');
      expect(problemOf(refused.text)).toEqual(body);
    }
    expect(await counts()).toEqual(before);
  });

  it('400 on 11 ids or a non-uuid id; nothing written', async () => {
    const before = await counts();
    const eleven = Array.from({ length: 11 }, () => uuidv7());
    expect(codeOf(await create(convB.id, u.saleB1, eleven))).toBe('400 BAD_REQUEST');
    expect(codeOf(await create(convB.id, u.saleB1, ['sale-1']))).toBe('400 BAD_REQUEST');
    expect(await counts()).toEqual(before);
  });

  it('the same id twice (any case) is one mention and one notification', async () => {
    const reply = await create(convB.id, u.saleB1, [u.mgrB.userId, u.mgrB.userId.toUpperCase()]);
    expect(reply.status).toBe(201);
    const note = internalNoteSchema.parse(json(reply.text));
    expect(note.mentions).toEqual([{ userId: u.mgrB.userId, name: names.mgrB }]);
    expect(await mentionRowsOf(note.id)).toHaveLength(1);
    expect(await notificationsOf(note.id)).toHaveLength(1);
  });

  it('mentioning oneself: a mention row, no notification, no notifications.changed', async () => {
    const before = await changedEvents();
    const reply = await create(convB.id, u.saleB1, [u.saleB1.userId]);
    expect(reply.status).toBe(201);
    const note = internalNoteSchema.parse(json(reply.text));
    expect(note.mentions).toEqual([{ userId: u.saleB1.userId, name: names.saleB1 }]);
    expect(await mentionRowsOf(note.id)).toEqual([{ userId: u.saleB1.userId }]);
    expect(await notificationsOf(note.id)).toEqual([]);
    expect((await createdEventOf(note.id))[0]?.mentionedUserIds).toEqual([]);
    expect(await changedEvents()).toEqual(before);
  });

  it('no mentionUserIds keeps the phase a behaviour: no mention, no notification', async () => {
    const before = await changedEvents();
    const reply = await call('POST', `/conversations/${convB.id}/notes`, u.saleB1, { body: 'x' });
    expect(reply.status).toBe(201);
    const note = internalNoteSchema.parse(json(reply.text));
    expect(note.mentions).toEqual([]);
    expect(await notificationsOf(note.id)).toEqual([]);
    expect(await changedEvents()).toEqual(before);
  });
});

describe('GET /conversations/:id/notes mentions', () => {
  it('lists mentions by name; a deleted note lists none', async () => {
    const reply = await create(convB.id, u.saleB1, [u.owner.userId, u.mgrB.userId]);
    expect(reply.status).toBe(201);
    const note = internalNoteSchema.parse(json(reply.text));
    const byName = [
      { userId: u.mgrB.userId, name: names.mgrB! },
      { userId: u.owner.userId, name: names.owner! },
    ];
    expect(note.mentions).toEqual(byName);
    const pageOf = async () => {
      const page = await call('GET', `/conversations/${convB.id}/notes?limit=50`, u.mgrB);
      expect(page.status).toBe(200);
      return notePageSchema.parse(json(page.text)).items.find((n) => n.id === note.id)!;
    };
    expect((await pageOf()).mentions).toEqual(byName);
    const gone = await call('DELETE', `/conversations/${convB.id}/notes/${note.id}`, u.saleB1);
    expect(gone.status).toBe(204);
    expect(await pageOf()).toMatchObject({ deleted: true, body: null, mentions: [] });
  });
});

describe('leaks', () => {
  it('no note body or staff name in notifications, outbox or the API log', async () => {
    const reply = await create(convB.id, u.saleB1, [u.mgrB.userId]);
    expect(reply.status).toBe(201);
    const stored = (
      await rowsOf<{ stored: string }>(sql`SELECT row_to_json(n)::text AS "stored"
        FROM notifications n UNION ALL SELECT payload::text FROM outbox_events`)
    )
      .map((r) => r.stored)
      .join('\n');
    const logged = logs.join('\n');
    for (const text of [stored, logged]) {
      expect(text).not.toContain('Nho goi lai');
      for (const name of Object.values(names)) expect(text).not.toContain(name);
    }
  });
});

// S3-15e1 (US-PUSH-03; brainstorm §3.7; invariants 1, 2): only newly inserted rows enqueue.
it('enqueues one push.notify for an HTTP mention; replay and self mention enqueue none', async () => {
  const jobs = () =>
    rowsOf<{ id: string }>(sql`SELECT id FROM outbox_events
    WHERE event_type = 'queue.job' AND payload->>'type' = 'push.notify' ORDER BY id`);
  const before = await jobs();
  const reply = await create(convB.id, u.saleB1, [u.mgrB.userId]);
  expect(reply.status).toBe(201);
  const note = internalNoteSchema.parse(json(reply.text));
  const notifications = await notificationsOf(note.id);
  expect(notifications).toHaveLength(1);
  const pushed = await rowsOf<{ data: unknown }>(sql`SELECT payload->'data' AS data
    FROM outbox_events WHERE event_type = 'queue.job' AND payload->>'type' = 'push.notify'
      AND payload->'data'->>'notificationId' = ${String(notifications[0]!.id)}`);
  expect(pushed).toEqual([{ data: { notificationId: notifications[0]!.id } }]);
  const after = await jobs();
  expect(after).toHaveLength(before.length + 1);
  // Re-enter saveMentions with the notification already present. Mention rows are append-only,
  // so use a fresh HTTP note and seed only its prior notification to exercise ON CONFLICT.
  const replay = await create(convB.id, u.saleB1, []);
  expect(replay.status).toBe(201);
  const replayId = internalNoteSchema.parse(json(replay.text)).id;
  await withTenant(ta, async (tx) => {
    await tx.execute(sql`INSERT INTO notifications
      (id, tenant_id, user_id, kind, conversation_id, ref_id, dedupe_key)
      VALUES (${uuidv7()}, ${ta}, ${u.mgrB.userId}, 'mention', ${convB.id}, ${replayId},
        ${`mention:${replayId}`})`);
    expect(
      await saveMentions(
        tx,
        { id: convB.id, branchId: B },
        { noteId: replayId, authorUserId: u.saleB1.userId, userIds: [u.mgrB.userId] },
      ),
    ).toEqual([]);
  });
  expect(await jobs()).toEqual(after);
  const self = await create(convB.id, u.saleB1, [u.saleB1.userId]);
  expect(self.status).toBe(201);
  expect(await notificationsOf(internalNoteSchema.parse(json(self.text)).id)).toEqual([]);
  expect(await jobs()).toEqual(after);
});
