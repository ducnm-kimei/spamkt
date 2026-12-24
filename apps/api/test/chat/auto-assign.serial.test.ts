// S3-06a (US-INB-09; permissions.md §7.1 items 2b-2e; erd.md decisions 11, 21, 22; CLAUDE.md
// invariants 1, 2, 3, 6, 7, 8): sending into the branch queue and the first replier's atomic
// self-assignment, as spa_app with RLS underneath, through OutboundService (the route's service).
// The race holds the customer row from a blocking transaction until all 20 sends wait on it, so
// every one has passed its scope check: 20 messages, exactly one `sale`. Inbound ingest is the real
// one (core stream consumer, FakeChannel; no Zalo). Serial: it needs a pool of 21+ connections and
// reads pg_stat_activity. Outbox and audit rows carry ids and codes only (scanned at the end).
import { vi } from 'vitest';

vi.hoisted(() => {
  // Before the first use of the spa_app pool: 20 sends + the blocker + the probe.
  process.env.DB_POOL_MAX = '30';
});

import { CHAT_SEND_ERROR_CODES, JOB_EVENT_TYPE, type Permission } from '@spamkt/shared';
import { eventually } from '@spamkt/shared/testing/eventually';
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { rolePermissions, roles, userBranchRoles, users } from '../../src/db/schema/index.js';
import { AuditWriter } from '../../src/modules/audit/audit-writer.js';
import { createChannelAccount } from '../../src/modules/channel/channel-account.repository.js';
import { OutboundService } from '../../src/modules/chat/send/outbound.service.js';
import { seedSystemRoles } from '../../src/modules/rbac/seed-system-roles.js';
import { closeDatabase, poolMax, withTenant } from '../../src/platform/db/index.js';
import { AppException } from '../../src/platform/errors/problem.filter.js';
import { asOwnerTenant } from '../support/bare-tenant-fixture.js';
import { harness, type IngestFixture, message } from '../support/core-ingest.js';

const TEXT = `Hen chi 15h nhe ${uuidv7()}`;
const SALES = 20;
const ingest = harness();
const service = new OutboundService(new AuditWriter());
const names: string[] = []; // every customer display name the suite stores (leak scan)

let f: IngestFixture;
let T: string;
let B: string; // the account's branch
let removedAccount: string;
const sales: string[] = [];
const staff = {} as Record<'owner' | 'manager' | 'noQueue' | 'tech', string>;
let outcomes: string[] = [];
let acks = 0;

type Conv = { id: string; customerId: string | null };

/** A 1-1 conversation of a new customer on `accountId` (default: the fixture account), in B. */
async function conversation(
  opts: { accountId?: string; thread?: 'user' | 'group' } = {},
): Promise<Conv> {
  const [id, customerId] = [uuidv7(), uuidv7()];
  const group = opts.thread === 'group';
  const name = `Khach ${uuidv7()}`;
  names.push(name);
  await withTenant(T, async (tx) => {
    if (!group) {
      await tx.execute(sql`INSERT INTO customers (id, tenant_id, display_name,
          source) VALUES (${customerId}, ${T}, ${name}, 'zalo')`);
    }
    await tx.execute(sql`INSERT INTO conversations (id, tenant_id, branch_id, channel_account_id,
        customer_id, thread_type, thread_id, status, status_at, last_message_at)
      VALUES (${id}, ${T}, ${B}, ${opts.accountId ?? f.channelAccountId},
        ${group ? null : customerId}, ${group ? 'group' : 'user'}, ${`thr-${uuidv7()}`}, 'new',
        now() - interval '1 hour', now() - interval '1 hour')`);
  });
  return { id, customerId: group ? null : customerId };
}

/** Fixture assignees, written as the schema owner (as the other chat suites do). */
const assign = (customerId: string, userId: string, kind: 'sale' | 'technician') =>
  asOwnerTenant(T, (client) =>
    client.query(
      'INSERT INTO customer_assignees (tenant_id, customer_id, user_id, kind) VALUES ($1, $2, $3, $4)',
      [T, customerId, userId, kind],
    ),
  );

const sendAs = (userId: string, conversationId: string, key = uuidv7(), text = TEXT) =>
  service.send({ tenantId: T, userId }, conversationId, { externalMessageId: key, text });

async function failure(work: Promise<unknown>) {
  const error = await work.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(AppException);
  return error as AppException;
}
async function miss(work: Promise<unknown>) {
  const error = await failure(work);
  expect(error.getStatus()).toBe(404);
  expect(error.code).toBe('NOT_FOUND');
}

const read = <R extends Record<string, unknown>>(query: ReturnType<typeof sql>) =>
  withTenant(T, async (tx) => (await tx.execute<R>(query)).rows);

const assigneesOf = (customerId: string) =>
  read<{ userId: string; kind: string; assignedBy: string | null }>(sql`SELECT
      user_id::text AS "userId", kind, assigned_by::text AS "assignedBy"
    FROM customer_assignees WHERE customer_id = ${customerId} ORDER BY kind, user_id`);
const salesOf = async (customerId: string) =>
  (await assigneesOf(customerId)).filter((a) => a.kind === 'sale').map((a) => a.userId);
const assigneeEventsOf = (customerId: string) =>
  read(sql`SELECT user_id::text AS "userId", kind, action, source,
      actor_user_id::text AS "actorUserId", conversation_id::text AS "conversationId"
    FROM customer_assignee_events WHERE customer_id = ${customerId}`);
const auditOf = (customerId: string) =>
  read(sql`SELECT action, actor_kind AS "actorKind", actor_id::text AS "actorId",
      object_type AS "objectType", before, after
    FROM audit_logs WHERE object_id = ${customerId} AND action LIKE 'customer.assignee_%'`);
const changedEventsOf = (conversationId: string) =>
  read<{ payload: Record<string, unknown> }>(sql`SELECT payload FROM outbox_events
    WHERE event_type = 'customer.assignees_changed'
      AND payload->>'conversationId' = ${conversationId}`);
const messagesOf = (conversationId: string) =>
  read<{ id: string; sentBy: string | null; sendStatus: string | null; origin: string }>(sql`SELECT
      id::text AS "id", sent_by_user_id::text AS "sentBy", send_status AS "sendStatus", origin
    FROM messages WHERE conversation_id = ${conversationId}`);
const jobsOf = (conversationId: string) =>
  read(sql`SELECT 1 FROM outbox_events WHERE event_type = ${JOB_EVENT_TYPE}
      AND payload->>'type' = 'message.send' AND payload->'data'->>'messageId' IN
        (SELECT id::text FROM messages WHERE conversation_id = ${conversationId})`);

/** Nothing of the assignee trail for this customer / conversation. */
async function noTrail(customerId: string | null, conversationId: string) {
  if (customerId !== null) {
    expect(await assigneeEventsOf(customerId)).toEqual([]);
    expect(await auditOf(customerId)).toEqual([]);
  }
  expect(await changedEventsOf(conversationId)).toEqual([]);
}

/** A Sale-like user with one role assignment at B (or chain-wide). */
async function staffMember(roleId: string, branchId: string | null) {
  const id = uuidv7();
  await withTenant(T, async (tx) => {
    await tx.insert(users).values({
      id,
      tenantId: T,
      fullName: `Staff ${id}`,
      email: `${id}@spa.vn`,
      status: 'active',
    });
    await tx.insert(userBranchRoles).values({ tenantId: T, userId: id, roleId, branchId });
  });
  return id;
}

beforeAll(async () => {
  f = await ingest.fixture();
  T = f.tenantId;
  const [branch] = await read<{ id: string }>(sql`SELECT id::text AS "id" FROM branches`);
  B = branch!.id;
  const sys = await withTenant(T, (tx) => seedSystemRoles(tx, T));
  // A custom role that sends to its own customers only: no chat.queue, chat.view `assigned`.
  const noQueueRole = uuidv7();
  await withTenant(T, async (tx) => {
    await tx.insert(roles).values({
      id: noQueueRole,
      tenantId: T,
      name: 'Sale khong hang cho',
      basedOnRoleId: sys.sale,
    });
    for (const permissionKey of ['chat.view', 'chat.send'] as Permission[]) {
      await tx
        .insert(rolePermissions)
        .values({ tenantId: T, roleId: noQueueRole, permissionKey, scope: 'assigned' });
    }
  });
  for (let i = 0; i < SALES; i++) sales.push(await staffMember(sys.sale, B));
  staff.owner = await staffMember(sys.owner, null);
  staff.manager = await staffMember(sys.manager, B);
  staff.noQueue = await staffMember(noQueueRole, B);
  staff.tech = await staffMember(sys.technician, B);
  const owner = staff.owner;
  removedAccount = await withTenant(T, async (tx) => {
    const made = await createChannelAccount(
      tx,
      { tenantId: T, branchId: B, kind: 'zalo_personal', createdBy: owner },
      10,
    );
    if (!made.ok) throw new Error('FIXTURE_ACCOUNT_REFUSED');
    await tx.execute(
      sql`UPDATE channel_accounts SET session_state = 'connected' WHERE id = ${made.id}`,
    );
    return made.id;
  });
  // Staff may only send from a connected account.
  await withTenant(T, (tx) =>
    tx.execute(
      sql`UPDATE channel_accounts SET session_state = 'connected' WHERE id = ${f.channelAccountId}`,
    ),
  );
  outcomes = ingest.consume(f);
}, 120_000);

afterAll(async () => {
  await ingest.stop();
  await ingest.cleanup();
  await closeDatabase();
});

describe('first reply into the queue (S3-06a)', () => {
  it('20 Sales send at once: 20 queued messages and jobs, exactly one sale, one trail', async () => {
    expect(poolMax()).toBeGreaterThanOrEqual(SALES + 1);
    const c = await conversation();
    let release!: () => void;
    const released = new Promise<void>((resolve) => (release = resolve));
    let holding!: () => void;
    const held = new Promise<void>((resolve) => (holding = resolve));
    const blocker = withTenant(T, async (tx) => {
      await tx.execute(sql`SELECT 1 FROM customers WHERE id = ${c.customerId} FOR NO KEY UPDATE`);
      holding();
      await released;
    });
    await held;
    const sends = sales.map((u) => sendAs(u, c.id));
    const settled = Promise.allSettled(sends);
    try {
      // Every send passed its (unlocked) scope check and now waits on the customer row.
      await eventually(async () => {
        const [row] = await read<{ n: number }>(sql`SELECT count(*)::int AS n
          FROM pg_stat_activity WHERE usename = current_user AND wait_event_type = 'Lock'
            AND pid <> pg_backend_pid()`);
        expect(row!.n).toBeGreaterThanOrEqual(SALES);
      });
    } finally {
      release();
      await blocker;
    }
    const results = await settled;
    expect(results.map((r) => r.status)).toEqual(Array(SALES).fill('fulfilled'));

    const rows = await messagesOf(c.id);
    expect(rows).toHaveLength(SALES);
    expect(rows.every((r) => r.sendStatus === 'queued' && r.origin === 'staff')).toBe(true);
    expect(new Set(rows.map((r) => r.sentBy))).toEqual(new Set(sales));
    expect(await jobsOf(c.id)).toHaveLength(SALES);

    const assignees = await assigneesOf(c.customerId!);
    expect(assignees).toHaveLength(1);
    const [winner] = assignees;
    expect(winner).toMatchObject({ kind: 'sale', assignedBy: null });
    expect(sales).toContain(winner!.userId);
    expect(await assigneeEventsOf(c.customerId!)).toEqual([
      {
        userId: winner!.userId,
        kind: 'sale',
        action: 'assigned',
        source: 'self_first_reply',
        actorUserId: winner!.userId,
        conversationId: c.id,
      },
    ]);
    expect(await auditOf(c.customerId!)).toEqual([
      {
        action: 'customer.assignee_added',
        actorKind: 'user',
        actorId: winner!.userId,
        objectType: 'customer',
        before: null,
        after: { userId: winner!.userId, kind: 'sale', mode: 'auto', conversationId: c.id },
      },
    ]);
    expect((await changedEventsOf(c.id)).map((e) => e.payload)).toEqual([
      {
        customerId: c.customerId,
        conversationId: c.id,
        addedUserIds: [winner!.userId],
        removedUserIds: [],
        queueBefore: true,
        queueAfter: false,
      },
    ]);
  }, 60_000);

  it('the loser of the race replays its own key: the stored message, not a 404', async () => {
    const c = await conversation();
    const [a, b, stranger] = [sales[9]!, sales[10]!, sales[11]!];
    const keys = { [a]: uuidv7(), [b]: uuidv7() };
    let release!: () => void;
    const released = new Promise<void>((resolve) => (release = resolve));
    let holding!: () => void;
    const held = new Promise<void>((resolve) => (holding = resolve));
    const blocker = withTenant(T, async (tx) => {
      await tx.execute(sql`SELECT 1 FROM customers WHERE id = ${c.customerId} FOR NO KEY UPDATE`);
      holding();
      await released;
    });
    await held;
    const settled = Promise.allSettled([a, b].map((u) => sendAs(u, c.id, keys[u])));
    try {
      await eventually(async () => {
        const [row] = await read<{ n: number }>(sql`SELECT count(*)::int AS n
          FROM pg_stat_activity WHERE usename = current_user AND wait_event_type = 'Lock'
            AND pid <> pg_backend_pid()`);
        expect(row!.n).toBeGreaterThanOrEqual(2);
      });
    } finally {
      release();
      await blocker;
    }
    const results = await settled;
    expect(results.map((r) => r.status)).toEqual(['fulfilled', 'fulfilled']);
    const [winner] = await salesOf(c.customerId!);
    const loser = winner === a ? b : a;
    const first = results[winner === a ? 1 : 0] as PromiseFulfilledResult<{ id: string }>;

    // The loser's client retries the same request (same key, text, conversation): replayed.
    const again = await sendAs(loser, c.id, keys[loser]);
    expect(again.id).toBe(first.value.id);
    expect(again.sentBy?.id).toBe(loser);
    expect(await messagesOf(c.id)).toHaveLength(2);
    expect(await jobsOf(c.id)).toHaveLength(2);
    expect(await salesOf(c.customerId!)).toEqual([winner]);
    // Nobody else gains anything from that key: another text, or another sender, is still 404.
    await miss(sendAs(loser, c.id, keys[loser], `${TEXT}!`));
    await miss(sendAs(stranger, c.id, keys[loser]));
    // A new message of the loser is out of scope now (the thread left the queue).
    await miss(sendAs(loser, c.id));
    expect(await messagesOf(c.id)).toHaveLength(2);
  });

  it('chat.view/chat.send `assigned` without chat.queue: 404, no message, no assignee', async () => {
    const c = await conversation();
    await miss(sendAs(staff.noQueue, c.id));
    expect(await messagesOf(c.id)).toEqual([]);
    expect(await assigneesOf(c.customerId!)).toEqual([]);
    await noTrail(c.customerId, c.id);
  });

  it('once a Sale is the sale, another Sale (assigned + chat.queue) gets 404', async () => {
    const c = await conversation();
    await sendAs(sales[0]!, c.id);
    expect(await salesOf(c.customerId!)).toEqual([sales[0]]);
    await miss(sendAs(sales[1]!, c.id));
    expect((await messagesOf(c.id)).map((m) => m.sentBy)).toEqual([sales[0]]);
    // The sale itself still sends (chat.send `assigned`), without a second trail.
    await sendAs(sales[0]!, c.id);
    expect(await assigneeEventsOf(c.customerId!)).toHaveLength(1);
  });

  it('a manager (chat.view branch) or the owner (all) replying first becomes the sale', async () => {
    const m = await conversation();
    await sendAs(staff.manager, m.id);
    expect(await assigneesOf(m.customerId!)).toEqual([
      { userId: staff.manager, kind: 'sale', assignedBy: null },
    ]);
    const o = await conversation();
    await sendAs(staff.owner, o.id);
    expect(await salesOf(o.customerId!)).toEqual([staff.owner]);
    expect(await auditOf(o.customerId!)).toHaveLength(1);
  });

  it('a technician alone keeps the queue open: the Sale becomes the sale, the technician stays', async () => {
    const c = await conversation();
    await assign(c.customerId!, staff.tech, 'technician');
    await sendAs(sales[2]!, c.id);
    const rows = await assigneesOf(c.customerId!);
    expect(rows).toHaveLength(2);
    expect(rows).toContainEqual({ userId: sales[2], kind: 'sale', assignedBy: null });
    expect(rows).toContainEqual({ userId: staff.tech, kind: 'technician', assignedBy: null });
  });

  it('a Sale who already is the technician of the customer: sent, no 23505, not the sale', async () => {
    const c = await conversation();
    await assign(c.customerId!, sales[3]!, 'technician');
    const sent = await sendAs(sales[3]!, c.id);
    expect(sent.sendStatus).toBe('queued');
    expect(await assigneesOf(c.customerId!)).toEqual([
      { userId: sales[3], kind: 'technician', assignedBy: null },
    ]);
    await noTrail(c.customerId, c.id);
  });

  it('a replay assigns nothing more; a removed account is 409 and assigns nobody', async () => {
    const c = await conversation();
    const key = uuidv7();
    const first = await sendAs(sales[4]!, c.id, key);
    const again = await sendAs(sales[4]!, c.id, key);
    expect(again.id).toBe(first.id);
    expect(await messagesOf(c.id)).toHaveLength(1);
    expect(await salesOf(c.customerId!)).toEqual([sales[4]]);
    expect(await assigneeEventsOf(c.customerId!)).toHaveLength(1);
    expect(await auditOf(c.customerId!)).toHaveLength(1);
    expect(await changedEventsOf(c.id)).toHaveLength(1);

    const r = await conversation({ accountId: removedAccount });
    await withTenant(T, (tx) =>
      tx.execute(sql`UPDATE channel_accounts SET lifecycle = 'removed', desired_state = 'stopped',
        removed_at = now() WHERE id = ${removedAccount}`),
    );
    const error = await failure(sendAs(sales[5]!, r.id));
    expect(error.getStatus()).toBe(409);
    expect(error.code).toBe(CHAT_SEND_ERROR_CODES.CHANNEL_ACCOUNT_REMOVED);
    expect(await messagesOf(r.id)).toEqual([]);
    expect(await assigneesOf(r.customerId!)).toEqual([]);
    await noTrail(r.customerId, r.id);
  });

  it('a conversation that already has another sale: the manager sends, nobody is added', async () => {
    const c = await conversation();
    await assign(c.customerId!, sales[6]!, 'sale');
    await sendAs(staff.manager, c.id);
    expect(await assigneesOf(c.customerId!)).toEqual([
      { userId: sales[6], kind: 'sale', assignedBy: null },
    ]);
    await noTrail(c.customerId, c.id);
  });

  it('a group thread: the manager sends (branch scope), nobody is assigned', async () => {
    const g = await conversation({ thread: 'group' });
    const sent = await sendAs(staff.manager, g.id);
    expect(sent.sendStatus).toBe('queued');
    await noTrail(null, g.id);
    expect(
      await read(sql`SELECT 1 FROM customer_assignee_events WHERE conversation_id = ${g.id}`),
    ).toEqual([]);
    // A Sale has no queue on a group: 404.
    await miss(sendAs(sales[7]!, g.id));
  });

  it('an other_device message (real ingest) or a campaign row assigns nobody', async () => {
    const threadId = `uid-${uuidv7()}`;
    const senderName = `Ten ${uuidv7()}`;
    names.push(senderName);
    await f.fake.inject(message(f, { threadId, senderName }));
    await f.fake.inject(message(f, { threadId, origin: 'other_device', senderName: null }));
    acks += 2;
    await ingest.drained(f, outcomes, acks);
    const [conv] = await read<{ id: string; customerId: string }>(sql`SELECT id::text AS "id",
        customer_id::text AS "customerId" FROM conversations WHERE thread_id = ${threadId}`);
    const origins = (await messagesOf(conv!.id)).map((m) => m.origin).sort();
    expect(origins).toEqual(['customer', 'other_device']);
    expect(await assigneesOf(conv!.customerId)).toEqual([]);
    await noTrail(conv!.customerId, conv!.id);

    const c = await conversation();
    await withTenant(T, (tx) =>
      tx.execute(sql`INSERT INTO messages (id, tenant_id, sent_at, conversation_id,
          channel_account_id, direction, origin, msg_type, content_kind, text,
          external_message_id, send_status, received_at)
        VALUES (${uuidv7()}, ${T}, now(), ${c.id}, ${f.channelAccountId}, 'outbound', 'campaign',
          'webchat', 'text', ${TEXT}, ${uuidv7()}, 'queued', now())`),
    );
    expect(await assigneesOf(c.customerId!)).toEqual([]);
    await noTrail(c.customerId, c.id);
  });

  it('lock order: ingest naming a customer and a queue reply in parallel never deadlock', async () => {
    const replier = sales[8]!;
    for (let i = 0; i < 10; i++) {
      const threadId = `uid-${uuidv7()}`;
      // A first message without a sender name: the customer's display_name stays null.
      await f.fake.inject(message(f, { threadId, senderName: null }));
      acks += 1;
      await ingest.drained(f, outcomes, acks);
      const [conv] = await read<{ id: string; customerId: string; name: string | null }>(sql`SELECT
          c.id::text AS "id", c.customer_id::text AS "customerId", k.display_name AS "name"
        FROM conversations c JOIN customers k ON k.id = c.customer_id
        WHERE c.thread_id = ${threadId}`);
      expect(conv!.name).toBeNull();
      const senderName = `Ten ${uuidv7()}`;
      names.push(senderName);
      // (a) UPDATE customers (display_name null) then the conversation lock; (b) the reply locks
      // the customer, then the conversation.
      const [, sent] = await Promise.all([
        f.fake.inject(message(f, { threadId, senderName })),
        sendAs(replier, conv!.id),
      ]);
      expect(sent.sendStatus).toBe('queued');
      acks += 1;
      await ingest.drained(f, outcomes, acks);
      expect(await salesOf(conv!.customerId)).toEqual([replier]);
    }
    // A deadlock (40P01) of the ingest side would show as a retry outcome.
    expect(outcomes.filter((o) => o !== 'ack')).toEqual([]);
  }, 120_000);

  it('audit and outbox rows of the tenant hold neither the message text nor a customer name', async () => {
    const stored = await read<{ stored: string }>(sql`SELECT concat_ws(' ', a.action,
        a.before::text, a.after::text) AS "stored" FROM audit_logs a
      UNION ALL SELECT payload::text FROM outbox_events`);
    expect(stored.length).toBeGreaterThan(0);
    for (const { stored: text } of stored) {
      expect(text).not.toContain(TEXT);
      for (const name of names) expect(text).not.toContain(name);
    }
  });
});

// S3-11c: sending still works through a stale conversation, without self-assignment.
it('queues a first reply for a merged customer without an assignee or trail', async () => {
  const stale = await conversation();
  const kept = await conversation();
  await withTenant(T, (tx) =>
    tx.execute(sql`UPDATE customers
    SET merged_into_id = ${kept.customerId}, merged_at = now() WHERE id = ${stale.customerId}`),
  );
  await sendAs(sales[0]!, stale.id);
  expect(await messagesOf(stale.id)).toMatchObject([{ sendStatus: 'queued', origin: 'staff' }]);
  expect(await messagesOf(stale.id)).toHaveLength(1);
  expect(await jobsOf(stale.id)).toHaveLength(1);
  expect(await assigneesOf(stale.customerId!)).toEqual([]);
  expect(await assigneesOf(kept.customerId!)).toEqual([]);
  await noTrail(stale.customerId, stale.id);
});
