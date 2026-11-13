// S3-20f (US-INB-09, US-INB-10; permissions.md §7.1 items 2b, 2d, 6; erd.md decisions 21, 22;
// CLAUDE.md invariants 1, 2, 3, 6, 8): the first-reply self-assignment race over real HTTP (a real
// Nest server from support/session-http.ts: AuthGuard, PermissionGuard and the service's scope
// check at the start of each request), as spa_app with RLS underneath. 20 Sales of Q.1 (default
// Sale role: chat.queue `branch`, chat.send `assigned`) reply into one queue conversation while
// the Manager of Q.1 assigns Sale #7 as `sale`; a blocking transaction holds the customer row
// until all 21 requests wait on it.
//
// Order of the race (why the Manager's request enters the lock queue first): erd.md decision 21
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
let conv: { conversationId: string; customerId: string };
let manager: { userId: string; token: string };
const sales: { userId: string; token: string }[] = [];
let other: { userId: string; token: string }; // a 21st Sale of Q.1, outside the race

const post = (who: { token: string }, path: string, body: unknown) =>
  send(server.port, 'POST', `${t.host}:${server.port}`, path, {
    headers: { authorization: `Bearer ${who.token}` },
    body: JSON.stringify(body),
  });
const reply = (who: { token: string }, key: string) =>
  post(who, `/conversations/${conv.conversationId}/messages`, {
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
const assignees = () =>
  read<{ userId: string; kind: string; assignedBy: string | null }>(sql`SELECT
      user_id::text AS "userId", kind, assigned_by::text AS "assignedBy"
    FROM customer_assignees WHERE customer_id = ${conv.customerId} ORDER BY kind, user_id`);
const staffMessages = () =>
  read<{ id: string; key: string; sentBy: string; sendStatus: string }>(sql`SELECT id::text AS "id",
      external_message_id AS "key", sent_by_user_id::text AS "sentBy", send_status AS "sendStatus"
    FROM messages WHERE conversation_id = ${conv.conversationId} AND direction = 'outbound'`);
/** The send jobs (outbox envelopes the relay routes by queueOfJob) of this conversation. */
const sendJobs = () =>
  read<{ messageId: string; payload: { type: JobType; channelAccountId?: string } }>(sql`SELECT
      payload->'data'->>'messageId' AS "messageId", payload FROM outbox_events
    WHERE event_type = ${JOB_EVENT_TYPE} AND payload->>'type' = 'message.send'
      AND payload->'data'->>'messageId' IN (SELECT id::text FROM messages
        WHERE conversation_id = ${conv.conversationId})`);
const assigneeEvents = () =>
  read(sql`SELECT user_id::text AS "userId", kind, action, source,
      actor_user_id::text AS "actorUserId", conversation_id::text AS "conversationId"
    FROM customer_assignee_events WHERE customer_id = ${conv.customerId}`);
const assigneeAudit = () =>
  read(sql`SELECT action, actor_kind AS "actorKind", actor_id::text AS "actorId", before, after
    FROM audit_logs WHERE object_id = ${conv.customerId} AND action LIKE 'customer.assignee_%'`);

/** Every staff message has exactly one send job, on the send queue of the conversation's account. */
async function oneJobPerMessage(count: number) {
  const rows = await staffMessages();
  expect(rows).toHaveLength(count);
  const jobs = await sendJobs();
  expect(jobs).toHaveLength(count);
  for (const m of rows) {
    const own = jobs.filter((j) => j.messageId === m.id);
    expect(own).toHaveLength(1);
    expect(queueOfJob(own[0]!.payload)).toBe(sendQueueName(t.accountQ1));
  }
  return rows;
}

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
  server = await startServer();
}, 120_000);

afterAll(async () => {
  await server?.app.close();
  await closeDatabase();
});

describe('first reply race over HTTP (S3-20f)', () => {
  const keys = new Map<string, string>(); // userId -> externalMessageId of its race reply
  let statuses: number[] = [];
  let managerStatus = 0;

  it('20 Sales reply while the Manager assigns Sale #7: 20 x 202, one job each, one sale', async () => {
    expect(poolMax()).toBeGreaterThanOrEqual(SALES + 4);
    expect(await assignees()).toEqual([]);
    let release!: () => void;
    const released = new Promise<void>((resolve) => (release = resolve));
    let holding!: () => void;
    const held = new Promise<void>((resolve) => (holding = resolve));
    const blocker = withTenant(t.tenantId, async (tx) => {
      await tx.execute(
        sql`SELECT 1 FROM customers WHERE id = ${conv.customerId} FOR NO KEY UPDATE`,
      );
      holding();
      await released;
    });
    await held;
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
      release();
      await blocker;
    }
    const all = await Promise.allSettled([managerReply!, ...replies]);
    const ms = Date.now() - begun;
    expect(all.map((r) => r.status)).toEqual(Array(SALES + 1).fill('fulfilled'));
    const managerOut = await managerReply!;
    const sendOut = await Promise.all(replies);
    managerStatus = managerOut.status;
    statuses = sendOut.map((r) => r.status);
    // No 500 anywhere; the Manager won the lock (first waiter): 201, Sale #7 as `sale`, manual.
    expect(codeOf(managerOut)).toBe('201');
    expect(json(managerOut.text)).toMatchObject({
      userId: target.userId,
      kind: 'sale',
      mode: 'manual',
    });
    expect(sendOut.map(codeOf)).toEqual(Array(SALES).fill('202'));

    // Each 202: exactly one message row (by its key), from its sender, with one send job.
    const rows = await oneJobPerMessage(SALES);
    for (const [i, s] of sales.entries()) {
      const own = rows.filter((m) => m.key === keys.get(s.userId));
      expect(own).toEqual([
        {
          id: String(json(sendOut[i]!.text).id),
          key: keys.get(s.userId),
          sentBy: s.userId,
          sendStatus: 'queued',
        },
      ]);
    }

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

    const result = {
      senders: SALES,
      accepted: statuses.filter((s) => s === 202).length,
      winners: (await assignees()).filter((a) => a.kind === 'sale').length,
      managerAssign: String(managerStatus),
      ms,
    };
    if (process.env.AUTO_ASSIGN_RACE_OUT) {
      mkdirSync(dirname(process.env.AUTO_ASSIGN_RACE_OUT), { recursive: true });
      writeFileSync(process.env.AUTO_ASSIGN_RACE_OUT, `${JSON.stringify(result)}\n`);
    }
    console.log(`auto-assign-race: ${JSON.stringify(result)}`);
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
