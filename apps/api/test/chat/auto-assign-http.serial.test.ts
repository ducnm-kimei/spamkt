// S3-20f (US-INB-09, US-INB-10; permissions.md §7.1 items 2b, 2d, 6; erd.md decisions 21, 22;
// CLAUDE.md invariants 1, 2, 3, 6, 8): the first-reply self-assignment race over real HTTP (a real
// Nest server from support/session-http.ts: AuthGuard, PermissionGuard and the service's scope
// check at the start of each request), as spa_app with RLS underneath. 20 Sales of Q.1 (default
// Sale role: chat.queue `branch`, chat.send `assigned`). A blocking transaction holds the customer
// row until every request waits on it, then lets go.
//
// 1. Sales race (no Manager), on its own queue conversation: the 20 replies fired together; one
//    of them self-assigns (NOT EXISTS under the customer lock, decision 21), every loser still
//    sends (§7.1 items 2b, 2d). Exactly one `sale`, one `self_first_reply` trail.
// 2. The Manager assigns while the Sales wait on the lock, on another queue conversation: the
//    Manager of Q.1 assigns Sale #7 as `sale` with the 20 replies waiting behind it.
//
// Order of case 2 (why the Manager's request enters the lock queue first): erd.md decision 21
// lets a Manager assign SEVERAL sales to one customer (no one-`sale` unique), and the manager path
// (assignTarget -> changeAssignees) adds Sale #7 even when another Sale self-assigned first. With
// a random order, a Sale other than #7 winning the customer lock first would end with two `sale`
// rows, which the documents allow (decision 21; §7.1 item 6) but this phase's plan does not
// expect. Postgres hands a row lock to its waiters in arrival order (the tuple lock queue), so the
// Manager's request is sent first and seen waiting before the 20 sends are fired together: the
// Manager wins (201, `manager` audit), then every send, whose scope was checked before the wait
// while the thread was still in the queue (§7.1 item 2d), is queued (202) and none self-assigns
// (NOT EXISTS under the customer lock, decision 21). Exactly one `sale`: Sale #7.
// Serial: a pool of 40 connections and pg_stat_activity. AUTO_ASSIGN_RACE_OUT=<file> writes the
// ledger (counts, one status code, a duration: no id, no text).
import { vi } from 'vitest';

vi.hoisted(() => {
  // Before the first use of the spa_app pool: 21 waiting requests, their guards, the blocker and
  // the probe.
  process.env.DB_POOL_MAX = '40';
});

import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { JOB_EVENT_TYPE, queueOfJob, sendQueueName, type JobType } from '@spamkt/shared';
import { eventually } from '@spamkt/shared/testing/eventually';
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closeDatabase, poolMax, withTenant } from '../../src/platform/db/index.js';
import { send, type Reply } from '../support/http.js';
import { addStaff } from '../support/permission-world.js';
import { addInbound, addThread, pushTenant, type PushTenant } from '../support/push-world.js';
import {
  bindHost,
  codeOf,
  json,
  openSession,
  type Server,
  startServer,
} from '../support/session-http.js';

const SALES = 20;
const SALE_7 = 6; // index of Sale #7, the Manager's choice
const TEXT = `Chao chi, em tu van nhe ${uuidv7()}`;
const NAME = `Khach dua ${uuidv7()}`;

let server: Server;
let t: PushTenant;
type Conv = { conversationId: string; customerId: string };
let conv: Conv; // case 2 (Manager first) and the follow-ups
let salesConv: Conv; // case 1 (Sales only)
let manager: { userId: string; token: string };
const sales: { userId: string; token: string }[] = [];
let other: { userId: string; token: string }; // a 21st Sale of Q.1, outside the race

const post = (who: { token: string }, path: string, body: unknown) =>
  send(server.port, 'POST', `${t.host}:${server.port}`, path, {
    headers: { authorization: `Bearer ${who.token}` },
    body: JSON.stringify(body),
  });
const reply = (who: { token: string }, key: string, c: Conv = conv) =>
  post(who, `/conversations/${c.conversationId}/messages`, {
    externalMessageId: key,
    text: TEXT,
  });

const read = <R extends Record<string, unknown>>(query: ReturnType<typeof sql>) =>
  withTenant(t.tenantId, async (tx) => (await tx.execute<R>(query)).rows);
const lockWaiters = async () => {
  const [row] = await read<{ n: number }>(sql`SELECT count(*)::int AS n FROM pg_stat_activity
    WHERE usename = current_user AND wait_event_type = 'Lock' AND pid <> pg_backend_pid()`);
  return row!.n;
};
const assignees = (c: Conv = conv) =>
  read<{ userId: string; kind: string; assignedBy: string | null }>(sql`SELECT
      user_id::text AS "userId", kind, assigned_by::text AS "assignedBy"
    FROM customer_assignees WHERE customer_id = ${c.customerId} ORDER BY kind, user_id`);
const staffMessages = (c: Conv = conv) =>
  read<{ id: string; key: string; sentBy: string; sendStatus: string }>(sql`SELECT id::text AS "id",
      external_message_id AS "key", sent_by_user_id::text AS "sentBy", send_status AS "sendStatus"
    FROM messages WHERE conversation_id = ${c.conversationId} AND direction = 'outbound'`);
/** The send jobs (outbox envelopes the relay routes by queueOfJob) of this conversation. */
const sendJobs = (c: Conv = conv) =>
  read<{ messageId: string; payload: { type: JobType; channelAccountId?: string } }>(sql`SELECT
      payload->'data'->>'messageId' AS "messageId", payload FROM outbox_events
    WHERE event_type = ${JOB_EVENT_TYPE} AND payload->>'type' = 'message.send'
      AND payload->'data'->>'messageId' IN (SELECT id::text FROM messages
        WHERE conversation_id = ${c.conversationId})`);
const assigneeEvents = (c: Conv = conv) =>
  read(sql`SELECT user_id::text AS "userId", kind, action, source,
      actor_user_id::text AS "actorUserId", conversation_id::text AS "conversationId"
    FROM customer_assignee_events WHERE customer_id = ${c.customerId}`);
const assigneeAudit = (c: Conv = conv) =>
  read(sql`SELECT action, actor_kind AS "actorKind", actor_id::text AS "actorId", before, after
    FROM audit_logs WHERE object_id = ${c.customerId} AND action LIKE 'customer.assignee_%'`);

/** Every staff message has exactly one send job, on the send queue of the conversation's account. */
async function oneJobPerMessage(count: number, c: Conv = conv) {
  const rows = await staffMessages(c);
  expect(rows).toHaveLength(count);
  const jobs = await sendJobs(c);
  expect(jobs).toHaveLength(count);
  for (const m of rows) {
    const own = jobs.filter((j) => j.messageId === m.id);
    expect(own).toHaveLength(1);
    expect(queueOfJob(own[0]!.payload)).toBe(sendQueueName(t.accountQ1));
  }
  return rows;
}

/** Holds the customer row of `c` (FOR NO KEY UPDATE, as lockCustomer) until `release()`. */
async function holdCustomer(c: Conv) {
  let free!: () => void;
  const released = new Promise<void>((resolve) => (free = resolve));
  let holding!: () => void;
  const held = new Promise<void>((resolve) => (holding = resolve));
  const blocker = withTenant(t.tenantId, async (tx) => {
    await tx.execute(sql`SELECT 1 FROM customers WHERE id = ${c.customerId} FOR NO KEY UPDATE`);
    holding();
    await released;
  });
  await held;
  return {
    async release() {
      free();
      await blocker;
    },
  };
}

/** Each 202 of `sendOut` (in `sales` order) is exactly one queued message of its own key. */
function ownRows(
  rows: Awaited<ReturnType<typeof staffMessages>>,
  sendOut: readonly Reply[],
  keys: ReadonlyMap<string, string>,
) {
  for (const [i, s] of sales.entries()) {
    expect(rows.filter((m) => m.key === keys.get(s.userId))).toEqual([
      {
        id: String(json(sendOut[i]!.text).id),
        key: keys.get(s.userId),
        sentBy: s.userId,
        sendStatus: 'queued',
      },
    ]);
  }
}

// AUTO_ASSIGN_RACE_OUT: case 2's fields at the top level (the S3-20f ledger), case 1 in salesRace.
const ledger: Record<string, unknown> = {};

const signedInStaff = async (role: 'sale' | 'manager') => {
  const userId = await addStaff(t, [{ loc: 'q1', role }]);
  return { userId, token: (await openSession(t.tenantId, userId)).token };
};

beforeAll(async () => {
  t = await pushTenant(`race-${Date.now()}`);
  bindHost(t.host, t.tenantId);
  for (let i = 0; i < SALES; i++) sales.push(await signedInStaff('sale'));
  other = await signedInStaff('sale');
  manager = await signedInStaff('manager');
  conv = await addThread(t, { name: NAME });
  await addInbound(t, conv.conversationId, { text: `Cho em hoi gia ${uuidv7()}` });
  salesConv = await addThread(t, { name: NAME });
  await addInbound(t, salesConv.conversationId, { text: `Cho em hoi lich ${uuidv7()}` });
  server = await startServer();
}, 120_000);

afterAll(async () => {
  const file = process.env.AUTO_ASSIGN_RACE_OUT;
  if (file && Object.keys(ledger).length > 0) {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, `${JSON.stringify(ledger)}\n`);
  }
  console.log(`auto-assign-race: ${JSON.stringify(ledger)}`);
  await server?.app.close();
  await closeDatabase();
});

describe('first reply race over HTTP (S3-20f)', () => {
  it('20 Sales reply at once into a queue conversation: 20 x 202, one job each, one sale', async () => {
    expect(poolMax()).toBeGreaterThanOrEqual(SALES + 4);
    const c = salesConv;
    expect(await assignees(c)).toEqual([]);
    const keys = new Map(sales.map((s) => [s.userId, uuidv7()] as const));
    const lock = await holdCustomer(c);
    let replies!: Promise<Reply>[];
    let begun!: number;
    try {
      replies = sales.map((s) => reply(s, keys.get(s.userId)!, c));
      // Every send has passed its (unlocked) scope check and waits on the customer row: counted as
      // the sessions of spa_app waiting on a lock (pg_stat_activity, Lock).
      await eventually(async () => expect(await lockWaiters()).toBeGreaterThanOrEqual(SALES));
    } finally {
      begun = Date.now();
      await lock.release();
    }
    const all = await Promise.allSettled(replies);
    const ms = Date.now() - begun;
    expect(all.map((r) => r.status)).toEqual(Array(SALES).fill('fulfilled'));
    const sendOut = await Promise.all(replies);
    // No 500: every Sale, the winner and the 19 losers, is queued (§7.1 items 2b, 2d).
    expect(sendOut.map(codeOf)).toEqual(Array(SALES).fill('202'));
    ownRows(await oneJobPerMessage(SALES, c), sendOut, keys);

    // Exactly ONE `sale`: one of the 20, self-assigned (assigned_by null), one trail of its own.
    const rows = await assignees(c);
    expect(rows).toHaveLength(1);
    const [winner] = rows;
    expect(winner).toMatchObject({ kind: 'sale', assignedBy: null });
    expect(sales.map((s) => s.userId)).toContain(winner!.userId);
    expect(await assigneeEvents(c)).toEqual([
      {
        userId: winner!.userId,
        kind: 'sale',
        action: 'assigned',
        source: 'self_first_reply',
        actorUserId: winner!.userId,
        conversationId: c.conversationId,
      },
    ]);
    expect(await assigneeAudit(c)).toEqual([
      {
        action: 'customer.assignee_added',
        actorKind: 'user',
        actorId: winner!.userId,
        before: null,
        after: {
          userId: winner!.userId,
          kind: 'sale',
          mode: 'auto',
          conversationId: c.conversationId,
        },
      },
    ]);
    ledger.salesRace = {
      senders: SALES,
      accepted: sendOut.filter((r) => r.status === 202).length,
      winners: rows.filter((a) => a.kind === 'sale').length,
      ms,
    };
  }, 90_000);

  it('the Manager assigns Sale #7 while 20 Sales wait on the lock: 201, 20 x 202, one sale', async () => {
    expect(await assignees()).toEqual([]);
    const keys = new Map<string, string>(); // userId -> externalMessageId of its race reply
    const lock = await holdCustomer(conv);
    const target = sales[SALE_7]!;
    let managerReply: Promise<Reply> | undefined;
    let replies!: Promise<Reply>[];
    let begun!: number;
    try {
      // The Manager's request passes its guard and scope check and waits on the customer row
      // (assignTarget -> lockCustomer): the first waiter in the lock queue.
      managerReply = post(manager, `/conversations/${conv.conversationId}/assignees`, {
        userId: target.userId,
        kind: 'sale',
      });
      await eventually(async () => expect(await lockWaiters()).toBeGreaterThanOrEqual(1));
      for (const s of sales) keys.set(s.userId, uuidv7());
      replies = sales.map((s) => reply(s, keys.get(s.userId)!));
      // Counted as the sessions of spa_app waiting on a lock (pg_stat_activity, Lock): the Manager
      // plus every send, each of which has passed its (unlocked) scope check (outbound.repository
      // queueOutboundMessage: the scope read comes before lockCustomer, nothing else waits).
      await eventually(async () => expect(await lockWaiters()).toBeGreaterThanOrEqual(SALES + 1));
    } finally {
      begun = Date.now();
      await lock.release();
    }
    const all = await Promise.allSettled([managerReply!, ...replies]);
    const ms = Date.now() - begun;
    expect(all.map((r) => r.status)).toEqual(Array(SALES + 1).fill('fulfilled'));
    const managerOut = await managerReply!;
    const sendOut = await Promise.all(replies);
    // No 500 anywhere; the Manager won the lock (first waiter): 201, Sale #7 as `sale`, manual.
    expect(codeOf(managerOut)).toBe('201');
    expect(json(managerOut.text)).toMatchObject({
      userId: target.userId,
      kind: 'sale',
      mode: 'manual',
    });
    expect(sendOut.map(codeOf)).toEqual(Array(SALES).fill('202'));

    // Each 202: exactly one message row (by its key), from its sender, with one send job.
    ownRows(await oneJobPerMessage(SALES), sendOut, keys);

    // Exactly one `sale`: Sale #7, assigned by the Manager; no self-assignment row.
    expect(await assignees()).toEqual([
      { userId: target.userId, kind: 'sale', assignedBy: manager.userId },
    ]);
    expect(await assigneeEvents()).toEqual([
      {
        userId: target.userId,
        kind: 'sale',
        action: 'assigned',
        source: 'manager',
        actorUserId: manager.userId,
        conversationId: conv.conversationId,
      },
    ]);
    expect(await assigneeAudit()).toEqual([
      {
        action: 'customer.assignee_added',
        actorKind: 'user',
        actorId: manager.userId,
        before: null,
        after: {
          userId: target.userId,
          kind: 'sale',
          mode: 'manual',
          conversationId: conv.conversationId,
        },
      },
    ]);

    Object.assign(ledger, {
      senders: SALES,
      accepted: sendOut.filter((r) => r.status === 202).length,
      winners: (await assignees()).filter((a) => a.kind === 'sale').length,
      managerAssign: String(managerOut.status),
      ms,
    });
  }, 90_000);

  it('once there is a sale, another Sale (assigned + chat.queue) gets 404: no row, no job', async () => {
    const before = await staffMessages();
    for (const who of [other, sales[0]!]) {
      const key = uuidv7();
      const out = await reply(who, key);
      expect(codeOf(out)).toBe('404 NOT_FOUND');
      const after = await staffMessages();
      expect(after.filter((m) => m.key === key)).toEqual([]);
      expect(after).toHaveLength(before.length);
    }
    await oneJobPerMessage(SALES);
    expect((await assignees()).map((a) => a.userId)).toEqual([sales[SALE_7]!.userId]);
  });

  it('the new sale (Sale #7) sends again: 202, one more job, no other assignee', async () => {
    const key = uuidv7();
    const out = await reply(sales[SALE_7]!, key);
    expect(codeOf(out)).toBe('202');
    const rows = await oneJobPerMessage(SALES + 1);
    expect(rows.filter((m) => m.key === key)).toEqual([
      { id: String(json(out.text).id), key, sentBy: sales[SALE_7]!.userId, sendStatus: 'queued' },
    ]);
    expect(await assignees()).toEqual([
      { userId: sales[SALE_7]!.userId, kind: 'sale', assignedBy: manager.userId },
    ]);
    expect(await assigneeEvents()).toHaveLength(1);
  });

  it('audit and outbox rows of the tenant hold neither the message text nor the customer name', async () => {
    const stored = await read<{ stored: string }>(sql`SELECT concat_ws(' ', a.action,
        a.before::text, a.after::text) AS "stored" FROM audit_logs a
      UNION ALL SELECT payload::text FROM outbox_events`);
    expect(stored.length).toBeGreaterThan(0);
    for (const { stored: text } of stored) {
      expect(text).not.toContain(TEXT);
      expect(text).not.toContain(NAME);
    }
  });
});
