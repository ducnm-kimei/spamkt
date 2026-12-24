// S2-14a: send and retry over HTTP (Compose only): the four permission cases per route (real system
// roles; a custom role with chat.view but no chat.send is 403), body validation, no-store on 202
// and 404, responses parsed by inboxMessageSchema, and the message text never in the API log, in
// a response it does not belong to, or in an audit row.
import type { AddressInfo } from 'node:net';
import { createLogger } from '@spamkt/logger';
import { inboxMessageSchema } from '@spamkt/shared';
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

const hostA = `send-a-${uuidv7()}.spa.localhost`;
const hostB = `send-b-${uuidv7()}.spa.localhost`;
const TEXT = `Da em gui chi bao gia ${uuidv7()}`;
const logs: string[] = [];
const threads: string[] = [];
let server: Server;
let ta: string;
let tb: string;
let actors: Record<string, SignedIn>;
// c1: q1, Sale = sale; c4: q2; foreign: tenant B.
let c: Record<'c1' | 'c4' | 'foreign', string>;
let accounts: Record<'a1' | 'a2' | 'ab', string>;
let auditBefore: number;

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
async function conversation(tenantId: string, branchId: string, accountId: string) {
  const [id, customerId, threadId] = [uuidv7(), uuidv7(), `thr-${uuidv7()}`];
  threads.push(threadId);
  await withTenant(tenantId, async (tx) => {
    await tx.execute(sql`INSERT INTO customers (id, tenant_id, source)
      VALUES (${customerId}, ${tenantId}, 'zalo')`);
    await tx.execute(sql`INSERT INTO conversations (id, tenant_id, branch_id, channel_account_id,
        customer_id, thread_type, thread_id, status, status_at, last_message_at)
      VALUES (${id}, ${tenantId}, ${branchId}, ${accountId}, ${customerId}, 'user', ${threadId},
        'new', now() - interval '1 hour', now() - interval '1 hour')`);
  });
  return { id, customerId };
}
/** A failed (temporary) staff message of `userId` in a conversation: retryable. */
async function failed(tenantId: string, conversationId: string, accountId: string, userId: string) {
  const id = uuidv7();
  await withTenant(tenantId, (tx) =>
    tx.execute(sql`INSERT INTO messages (id, tenant_id, sent_at, conversation_id,
        channel_account_id, direction, origin, msg_type, content_kind, text, external_message_id,
        send_status, send_error, sent_by_user_id, received_at)
      VALUES (${id}, ${tenantId}, now(), ${conversationId}, ${accountId}, 'outbound', 'staff',
        'webchat', 'text', 'goi lai sau', ${uuidv7()}, 'failed', 'temporary', ${userId}, now())`),
  );
  return id;
}
async function call(path: string, actor: SignedIn, body?: unknown) {
  return send(server.port, 'POST', `${hostA}:${server.port}`, path, {
    lines: [['authorization', `Bearer ${actor.token}`]],
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}
const body = (text = TEXT) => ({ externalMessageId: uuidv7(), text });
/** The problem body without its per-request id. */
function problemOf(text: string) {
  const problem = json(text);
  delete problem.requestId;
  return problem;
}
/** Same 404 body for out of scope, another tenant's, unknown and malformed. */
function sameMisses(replies: { status: number; text: string }[]) {
  for (const reply of replies) expect(codeOf(reply)).toBe('404 NOT_FOUND');
  const first = problemOf(replies[0]!.text);
  for (const reply of replies) expect(problemOf(reply.text)).toEqual(first);
}
const auditRows = () =>
  withTenant(ta, async (tx) => {
    const { rows } = await tx.execute<{ stored: string }>(sql`SELECT concat_ws(' ',
        a.action, a.before::text, a.after::text, o.payload::text) AS "stored"
      FROM audit_logs a LEFT JOIN outbox_events o
        ON o.tenant_id = a.tenant_id AND o.id = a.outbox_event_id`);
    return rows.map((r) => r.stored);
  });

beforeAll(async () => {
  ta = await createTestTenant(`Send A ${uuidv7()}`);
  tb = await createTestTenant(`Send B ${uuidv7()}`);
  const names = ['owner', 'manager', 'sale', 'custom', 'ownerB'];
  actors = Object.fromEntries(
    await Promise.all(
      names.map(async (name) => [
        name,
        await signedIn(name === 'ownerB' ? tb : ta, `${name} ${uuidv7()}`),
      ]),
    ),
  );
  const [q1, q2, qb] = await Promise.all([
    branch(ta, 'Send q1'),
    branch(ta, 'Send q2'),
    branch(tb, 'Send foreign'),
  ]);
  for (const [tenantId, roleRows] of [
    [
      ta,
      [
        ['owner', null],
        ['manager', q1],
        ['sale', q1],
        ['custom', q1],
      ],
    ],
    [tb, [['ownerB', null]]],
  ] as const) {
    await withTenant(tenantId, async (tx) => {
      const roleIds = await seedSystemRoles(tx, tenantId);
      const customId = uuidv7();
      if (tenantId === ta) {
        await tx.insert(roles).values({ id: customId, tenantId, name: `Send custom ${customId}` });
        await tx.insert(rolePermissions).values({
          tenantId,
          roleId: customId,
          permissionKey: 'chat.view',
          scope: 'all',
        });
      }
      for (const [key, branchId] of roleRows) {
        const role = key === 'ownerB' ? 'owner' : key;
        await tx.insert(userBranchRoles).values({
          tenantId,
          userId: actors[key]!.userId,
          roleId: role === 'custom' ? customId : roleIds[role as keyof typeof roleIds],
          branchId,
        });
      }
    });
  }
  accounts = {
    a1: await account(ta, q1, actors.owner!.userId),
    a2: await account(ta, q2, actors.owner!.userId),
    ab: await account(tb, qb, actors.ownerB!.userId),
  };
  const c1 = await conversation(ta, q1, accounts.a1);
  c = {
    c1: c1.id,
    c4: (await conversation(ta, q2, accounts.a2)).id,
    foreign: (await conversation(tb, qb, accounts.ab)).id,
  };
  await asOwnerTenant(ta, (client) =>
    client.query(
      "INSERT INTO customer_assignees (tenant_id, customer_id, user_id, kind) VALUES ($1, $2, $3, 'sale')",
      [ta, c1.customerId, actors.sale!.userId],
    ),
  );
  auditBefore = (await auditRows()).length;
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
  await server?.app.close();
  await closeDatabase();
});

describe('POST /conversations/:id/messages', () => {
  it('four cases: 202 in scope, 403 without chat.send, 404 out of scope / other tenant', async () => {
    const sent = body();
    const ok = await call(`/conversations/${c.c1}/messages`, actors.sale!, sent);
    expect(ok.status).toBe(202);
    expect(ok.headers['cache-control']).toBe('no-store');
    const message = inboxMessageSchema.parse(json(ok.text));
    expect(message).toMatchObject({
      origin: 'staff',
      direction: 'outbound',
      text: TEXT,
      sendStatus: 'queued',
      externalMessageId: sent.externalMessageId,
      sentBy: { id: actors.sale!.userId },
    });
    // The same request again (network retry): the same message, 202.
    const again = await call(`/conversations/${c.c1}/messages`, actors.sale!, sent);
    expect(again.status).toBe(202);
    expect(inboxMessageSchema.parse(json(again.text)).id).toBe(message.id);
    const reused = await call(`/conversations/${c.c1}/messages`, actors.sale!, {
      ...sent,
      text: `${TEXT}?`,
    });
    expect(codeOf(reused)).toBe('409 IDEMPOTENCY_KEY_REUSED');
    expect((await call(`/conversations/${c.c1}/messages`, actors.owner!, body())).status).toBe(202);
    const denied = await call(`/conversations/${c.c1}/messages`, actors.custom!, body());
    expect(codeOf(denied)).toBe('403 PERMISSION_DENIED');
    const misses = [
      await call(`/conversations/${c.c4}/messages`, actors.manager!, body()),
      await call(`/conversations/${c.foreign}/messages`, actors.owner!, body()),
      await call(`/conversations/${uuidv7()}/messages`, actors.owner!, body()),
      await call('/conversations/not-a-uuid/messages', actors.owner!, body()),
    ];
    sameMisses(misses);
    for (const miss of misses) expect(miss.headers['cache-control']).toBe('no-store');
  });

  it('400 on an invalid body', async () => {
    const key = uuidv7();
    for (const invalid of [
      {},
      { externalMessageId: key },
      { text: TEXT },
      { externalMessageId: key, text: '   ' },
      { externalMessageId: key, text: 'a'.repeat(4001) },
      { externalMessageId: 'abc', text: TEXT },
      { externalMessageId: key, text: TEXT, quoteMsgId: 'x' },
    ]) {
      const reply = await call(`/conversations/${c.c1}/messages`, actors.owner!, invalid);
      expect(codeOf(reply), JSON.stringify(invalid).slice(0, 80)).toBe('400 BAD_REQUEST');
    }
  });

  it.each([
    ['a NUL character (PostgreSQL text cannot hold it)', 'Chao\u0000chi'],
    ['a lone surrogate (not valid UTF-8)', 'Chao\ud83d'],
  ])('400 on %s, no row written', async (_name, text) => {
    const key = uuidv7();
    const reply = await call(`/conversations/${c.c1}/messages`, actors.owner!, {
      externalMessageId: key,
      text,
    });
    expect(codeOf(reply)).toBe('400 BAD_REQUEST');
    const stored = await withTenant(ta, (tx) =>
      tx.execute(sql`SELECT 1 FROM messages WHERE external_message_id = ${key}::uuid`),
    );
    expect(stored.rows).toEqual([]);
  });
});

describe('removed account', () => {
  it('409 CHANNEL_ACCOUNT_REMOVED on send and on retry; the failed one stays failed', async () => {
    const q = await branch(ta, 'Send removed');
    const removed = await account(ta, q, actors.owner!.userId);
    const conv = (await conversation(ta, q, removed)).id;
    const stuck = await failed(ta, conv, removed, actors.owner!.userId);
    await withTenant(ta, (tx) =>
      tx.execute(sql`UPDATE channel_accounts SET lifecycle = 'removed', desired_state = 'stopped',
        removed_at = now() WHERE id = ${removed}`),
    );
    const sent = await call(`/conversations/${conv}/messages`, actors.owner!, body());
    expect(codeOf(sent)).toBe('409 CHANNEL_ACCOUNT_REMOVED');
    const retried = await call(`/messages/${stuck}/retry`, actors.owner!);
    expect(codeOf(retried)).toBe('409 CHANNEL_ACCOUNT_REMOVED');
    const state = await withTenant(ta, (tx) =>
      tx.execute(sql`SELECT send_status AS "status" FROM messages WHERE id = ${stuck}`),
    );
    expect(state.rows).toEqual([{ status: 'failed' }]);
  });
});

describe('POST /messages/:id/retry', () => {
  it('four cases: 202 in scope, 403 without chat.send, 404 out of scope / other tenant', async () => {
    const mine = await failed(ta, c.c1, accounts.a1, actors.owner!.userId);
    const ok = await call(`/messages/${mine}/retry`, actors.owner!);
    expect(ok.status).toBe(202);
    expect(ok.headers['cache-control']).toBe('no-store');
    expect(inboxMessageSchema.parse(json(ok.text))).toMatchObject({
      id: mine,
      sendStatus: 'queued',
      sendError: null,
    });
    expect(codeOf(await call(`/messages/${mine}/retry`, actors.owner!))).toBe(
      '409 MESSAGE_NOT_RETRYABLE',
    );
    const other = await failed(ta, c.c1, accounts.a1, actors.owner!.userId);
    const denied = await call(`/messages/${other}/retry`, actors.custom!);
    expect(codeOf(denied)).toBe('403 PERMISSION_DENIED');
    const inQ2 = await failed(ta, c.c4, accounts.a2, actors.owner!.userId);
    const inB = await failed(tb, c.foreign, accounts.ab, actors.ownerB!.userId);
    const misses = [
      await call(`/messages/${inQ2}/retry`, actors.manager!),
      await call(`/messages/${inB}/retry`, actors.owner!),
      await call(`/messages/${uuidv7()}/retry`, actors.owner!),
      await call('/messages/not-a-uuid/retry', actors.owner!),
    ];
    sameMisses(misses);
    for (const miss of misses) expect(miss.headers['cache-control']).toBe('no-store');
    // The Sale of c1 retries the owner's message: in scope, 202.
    expect((await call(`/messages/${other}/retry`, actors.sale!)).status).toBe(202);
  });
});

// S3-16b (US-INB-14/15; brainstorm §3.2; invariants 1, 4): a staff reply ends the wait in the
// send transaction; a replay of the same request records nothing more.
describe('SLA response events', () => {
  const iso = (column: string) =>
    sql.raw(`to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`);
  const slaOf = (conversationId: string) =>
    withTenant(ta, async (tx) => {
      const mark = await tx.execute<{ awaiting: string | null }>(sql`SELECT
          ${iso('awaiting_reply_since')} AS "awaiting" FROM conversations WHERE id = ${conversationId}`);
      const events = await tx.execute<Record<string, unknown>>(sql`SELECT origin,
          responder_user_id::text AS "responder", ${iso('inbound_at')} AS "inboundAt",
          ${iso('responded_at')} AS "respondedAt", response_seconds AS "seconds"
        FROM conversation_response_events WHERE conversation_id = ${conversationId}`);
      return { awaiting: mark.rows[0]!.awaiting, events: events.rows };
    });

  it('a reply to a waiting conversation clears the mark and records one staff response', async () => {
    const q = await branch(ta, 'Send SLA');
    const conv = (await conversation(ta, q, await account(ta, q, actors.owner!.userId))).id;
    await withTenant(ta, (tx) =>
      tx.execute(sql`UPDATE conversations
        SET awaiting_reply_since = now() - interval '10 minutes' WHERE id = ${conv}`),
    );
    const waiting = (await slaOf(conv)).awaiting!;
    const sent = body();
    const ok = await call(`/conversations/${conv}/messages`, actors.owner!, sent);
    expect(ok.status).toBe(202);
    const reply = inboxMessageSchema.parse(json(ok.text));
    const after = await slaOf(conv);
    expect(after.awaiting).toBeNull();
    expect(after.events).toEqual([
      {
        origin: 'staff',
        responder: actors.owner!.userId,
        inboundAt: waiting,
        respondedAt: expect.any(String),
        seconds: expect.any(Number),
      },
    ]);
    const [event] = after.events as { respondedAt: string; seconds: number }[];
    expect(Date.parse(event!.respondedAt)).toBe(Date.parse(reply.sentAt));
    // Waiting since 10 minutes before the request: whole seconds, floored.
    expect(event!.seconds).toBeGreaterThanOrEqual(600);
    expect(event!.seconds).toBeLessThan(660);
    // The same request again (replay): the same message, no second response.
    expect((await call(`/conversations/${conv}/messages`, actors.owner!, sent)).status).toBe(202);
    expect(await slaOf(conv)).toEqual(after);
    // Another reply while nothing waits: no response either.
    expect((await call(`/conversations/${conv}/messages`, actors.owner!, body())).status).toBe(202);
    expect(await slaOf(conv)).toEqual(after);
  });
});

describe('leaks', () => {
  it('the API log holds neither the message text nor the thread id; no audit row has it', async () => {
    expect((await call(`/conversations/${c.c1}/messages`, actors.owner!, body())).status).toBe(202);
    expect(logs.length).toBeGreaterThan(0);
    const logged = logs.join('\n');
    expect(logged).not.toContain(TEXT);
    for (const thread of threads) expect(logged).not.toContain(thread);
    const rows = await auditRows();
    expect(rows.length).toBeGreaterThanOrEqual(auditBefore);
    for (const row of rows) expect(row).not.toContain(TEXT);
  });
});

// A session only a person can restore: nothing new is queued; `disconnected` recovers by itself.
describe('account that needs a new QR scan', () => {
  it('409 CHANNEL_ACCOUNT_DISCONNECTED on send and retry; a replay still answers', async () => {
    const q = await branch(ta, 'Send reconnect');
    const down = await account(ta, q, actors.owner!.userId);
    const conv = (await conversation(ta, q, down)).id;
    const stuck = await failed(ta, conv, down, actors.owner!.userId);
    const earlier = body();
    expect((await call(`/conversations/${conv}/messages`, actors.owner!, earlier)).status).toBe(
      202,
    );
    const state = (value: string) =>
      withTenant(ta, (tx) =>
        tx.execute(sql`UPDATE channel_accounts SET session_state = ${value} WHERE id = ${down}`),
      );
    const count = () =>
      withTenant(ta, async (tx) => {
        const { rows } = await tx.execute<{ n: number }>(
          sql`SELECT count(*)::int AS "n" FROM messages WHERE conversation_id = ${conv}`,
        );
        return rows[0]!.n;
      });
    const before = await count();
    for (const value of ['qr_required', 'taken_over', 'blocked']) {
      await state(value);
      const sent = await call(`/conversations/${conv}/messages`, actors.owner!, body());
      expect(codeOf(sent)).toBe('409 CHANNEL_ACCOUNT_DISCONNECTED');
      const retried = await call(`/messages/${stuck}/retry`, actors.owner!);
      expect(codeOf(retried)).toBe('409 CHANNEL_ACCOUNT_DISCONNECTED');
    }
    expect(await count()).toBe(before);
    expect((await call(`/conversations/${conv}/messages`, actors.owner!, earlier)).status).toBe(
      202,
    );
    await state('disconnected');
    expect((await call(`/conversations/${conv}/messages`, actors.owner!, body())).status).toBe(202);
    // Terminal disconnects (the gateway does not come back by itself) are refused too.
    await withTenant(ta, (tx) =>
      tx.execute(sql`UPDATE channel_accounts SET status_reason = 'qr_declined' WHERE id = ${down}`),
    );
    const declined = await call(`/conversations/${conv}/messages`, actors.owner!, body());
    expect(codeOf(declined)).toBe('409 CHANNEL_ACCOUNT_DISCONNECTED');
  });
});
