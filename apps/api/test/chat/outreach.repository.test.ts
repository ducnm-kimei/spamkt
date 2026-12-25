// S34-01a (US-CUS-21; permissions.md §7.1 items 2b-2e; ADR 0003 M3, M4; CLAUDE.md invariants 1, 2,
// 3, 5, 6, 8): listing the Zalo accounts a customer can be messaged from and opening the 1-1
// thread, as spa_app with RLS underneath. The opener reaches exactly what they could send into,
// opening sends nothing and the first opener of an unassigned customer becomes the `sale`. World:
// P and S on Q.1, R on Q.3 (multi-branch-world); a fresh customer per case; tests that change an
// account take a world of their own. No Zalo call: the reply goes through the core message handler.
import {
  JOB_EVENT_TYPE,
  maskPhonesInText,
  type Permission,
  PLATFORM_BLOCKED_GLOBAL_IDS,
  scopeOf,
} from '@spamkt/shared';
import { type SQL, sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { AuditWriter } from '../../src/modules/audit/audit-writer.js';
import { lockAccount } from '../../src/modules/channel/inbound/ingest.js';
import { conversationAccessOf, queueReachOf } from '../../src/modules/chat/conversation-scope.js';
import { messageHandler } from '../../src/modules/chat/inbound/message-ingest.js';
import { listConversations } from '../../src/modules/chat/inbox.repository.js';
import { markRead } from '../../src/modules/chat/message-page.repository.js';
import {
  listCustomerZaloAccounts,
  openCustomerConversation,
} from '../../src/modules/chat/outreach/outreach.repository.js';
import { queueOutboundMessage } from '../../src/modules/chat/send/outbound.repository.js';
import { loadEffectivePermissions } from '../../src/modules/rbac/permissions.repository.js';
import { verifiedScope } from '../../src/modules/rbac/scope-sql.js';
import { closeDatabase, type Tx, withTenant } from '../../src/platform/db/index.js';
import { AppException } from '../../src/platform/errors/problem.filter.js';
import { type IngestFixture, message } from '../support/core-ingest.js';
import { onGatewayConnection } from '../support/db.js';
import { linkQ3, type MbWorld, mbWorld, unlinkQ3 } from '../support/multi-branch-world.js';
import {
  addRoleHolder,
  addRoleWithGrants,
  addStaff,
  type Scope,
} from '../support/permission-world.js';

const audit = new AuditWriter();
const BLOCKED = PLATFORM_BLOCKED_GLOBAL_IDS[0]!;
type Kind = 'sale' | 'technician';

let w: MbWorld;
let foreign: MbWorld;
let owner: string, managerQ1: string, otherManagerQ1: string, saleQ1: string, technicianQ1: string;
let picker: string, otherPicker: string, noQueue: string;

const role = (t: MbWorld, grants: Partial<Record<Permission, Scope>>) =>
  addRoleWithGrants(
    t,
    Object.entries(grants).map(([permission, scope]) => ({
      permission: permission as Permission,
      scope,
    })),
  );
const ownerOf = (t: MbWorld) => addStaff(t, [{ loc: 'chain', role: 'owner' }]);
const managerOf = (t: MbWorld, loc: 'q1' | 'q3') => addStaff(t, [{ loc, role: 'manager' }]);

beforeAll(async () => {
  w = await mbWorld('outreach');
  foreign = await mbWorld('outreach-b');
  owner = await ownerOf(w);
  managerQ1 = await managerOf(w, 'q1');
  otherManagerQ1 = await managerOf(w, 'q1');
  saleQ1 = await addStaff(w, [{ loc: 'q1', role: 'sale' }]);
  technicianQ1 = await addStaff(w, [{ loc: 'q1', role: 'technician' }]);
  const assigned = {
    'customer.view': 'all',
    'chat.view': 'assigned',
    'chat.send': 'assigned',
  } as const;
  const pickerRole = await role(w, { ...assigned, 'chat.queue': 'branch' });
  picker = await addRoleHolder(w, pickerRole, 'q1');
  otherPicker = await addRoleHolder(w, pickerRole, 'q1');
  noQueue = await addRoleHolder(w, await role(w, assigned), 'q1');
}, 60_000);
afterAll(closeDatabase);

const read = async <R extends Record<string, unknown>>(t: MbWorld, query: SQL) =>
  withTenant(t.tenantId, async (tx) => (await tx.execute<R>(query)).rows);

async function customer(t: MbWorld, mergedInto: string | null = null): Promise<string> {
  const id = uuidv7();
  await read(
    t,
    sql`INSERT INTO customers (id, tenant_id, source, full_name, merged_into_id, merged_at)
      VALUES (${id}, ${t.tenantId}, 'manual', 'Khach mo hoi thoai', ${mergedInto},
        ${mergedInto === null ? null : new Date()})`,
  );
  return id;
}
/** The customer's zalo_uid identity on `account`; returns the uid. */
async function identity(t: MbWorld, account: string, customerId: string): Promise<string> {
  const uid = `uid-${uuidv7()}`;
  await read(
    t,
    sql`INSERT INTO customer_identities (id, tenant_id, customer_id, kind, channel_account_id, value)
      VALUES (${uuidv7()}, ${t.tenantId}, ${customerId}, 'zalo_uid', ${account}, ${uid})`,
  );
  return uid;
}
/** A 1-1 thread of the customer on `account` (branch: the account's creating branch). */
async function thread(t: MbWorld, account: string, customerId: string): Promise<string> {
  const id = uuidv7();
  await read(
    t,
    sql`INSERT INTO conversations (id, tenant_id, branch_id, channel_account_id, customer_id,
        thread_type, thread_id, status, status_at, last_message_at)
      SELECT ${id}, ca.tenant_id, ca.branch_id, ca.id, ${customerId}, 'user', ${`thr-${uuidv7()}`},
        'new', now(), now() FROM channel_accounts ca WHERE ca.id = ${account}`,
  );
  return id;
}
const assign = (customerId: string, userId: string, kind: Kind) =>
  read(
    w,
    sql`INSERT INTO customer_assignees (tenant_id, customer_id, user_id, kind)
      VALUES (${w.tenantId}, ${customerId}, ${userId}, ${kind})`,
  );
const removeAccount = (t: MbWorld, account: string) =>
  read(
    t,
    sql`UPDATE channel_accounts SET lifecycle = 'removed', desired_state = 'stopped',
      removed_at = now() WHERE id = ${account}`,
  );
/** One statement as spa_gateway in the tenant (the only writer of contacts and account names). */
const asGateway = (t: MbWorld, text: string, params: unknown[]) =>
  onGatewayConnection(async (query) => {
    await query('BEGIN');
    await query("SELECT set_config('app.tenant_id', $1, true)", [t.tenantId]);
    await query(text, params);
    await query('COMMIT');
  });

async function callerOf(tx: Tx, userId: string) {
  const loaded = await loadEffectivePermissions(tx, userId);
  if (loaded === undefined) throw new Error('FIXTURE_USER_MISSING');
  return { userId, effective: loaded.effective };
}
const list = (t: MbWorld, userId: string, customerId: string) =>
  withTenant(t.tenantId, async (tx) =>
    listCustomerZaloAccounts(tx, await callerOf(tx, userId), customerId),
  );
const open = (t: MbWorld, userId: string, customerId: string, account: string) =>
  withTenant(t.tenantId, async (tx) =>
    openCustomerConversation(tx, audit, await callerOf(tx, userId), customerId, account),
  );

async function refused(work: Promise<unknown>, status: number, code: string) {
  const error = await work.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(AppException);
  expect([(error as AppException).getStatus(), (error as AppException).code]).toEqual([
    status,
    code,
  ]);
}
const missed = (work: Promise<unknown>) => refused(work, 404, 'NOT_FOUND');

const threadsOf = (t: MbWorld, customerId: string) =>
  read<{ id: string }>(
    t,
    sql`SELECT id::text, channel_account_id::text AS "accountId", thread_id AS "threadId",
        branch_id::text AS "branchId", status, last_message_id::text AS "lastMessageId"
      FROM conversations WHERE customer_id = ${customerId}`,
  );
const threadCount = async (t: MbWorld) =>
  (await read<{ n: number }>(t, sql`SELECT count(*)::int AS n FROM conversations`))[0]!.n;
const assigneesOf = (customerId: string) =>
  read<{ userId: string; kind: string }>(
    w,
    sql`SELECT user_id::text AS "userId", kind FROM customer_assignees
      WHERE customer_id = ${customerId} ORDER BY kind, user_id`,
  );
const eventsOf = (t: MbWorld, type: string, conversationId: string) =>
  read<{ payload: Record<string, unknown> }>(
    t,
    sql`SELECT payload FROM outbox_events
      WHERE event_type = ${type} AND payload->>'conversationId' = ${conversationId}`,
  );
/** Every message.send job of the tenant (its message ids). */
const sendJobs = async (t: MbWorld) =>
  (
    await read<{ id: string }>(
      t,
      sql`SELECT payload->'data'->>'messageId' AS id FROM outbox_events
        WHERE event_type = ${JOB_EVENT_TYPE} AND payload->>'type' = 'message.send'`,
    )
  ).map((row) => row.id);
/** History rows, audit rows and outbox events written for the customer's assignees. */
const trailOf = async (customerId: string) => ({
  history: await read(
    w,
    sql`SELECT user_id::text AS "userId", kind, action, source,
        conversation_id::text AS "conversationId"
      FROM customer_assignee_events WHERE customer_id = ${customerId}`,
  ),
  audit: await read(
    w,
    sql`SELECT action, actor_id::text AS "actorId" FROM audit_logs
      WHERE object_id = ${customerId} AND action LIKE 'customer.assignee_%'`,
  ),
  outbox: await read(
    w,
    sql`SELECT payload->'addedUserIds' AS "added" FROM outbox_events
      WHERE event_type = 'customer.assignees_changed' AND payload->>'customerId' = ${customerId}`,
  ),
});

describe('listCustomerZaloAccounts', () => {
  it('tells the owner a thread, a known identity and nothing apart, without the uid', async () => {
    const id = await customer(w);
    const conversationId = await thread(w, w.accountQ1, id);
    const uid = await identity(w, w.accountS, id);
    const items = await list(w, owner, id.toUpperCase());
    const byAccount = Object.fromEntries(items.map((item) => [item.channelAccountId, item]));
    const base = { displayName: null, needsReconnect: false };
    expect(byAccount).toEqual({
      [w.accountQ1]: {
        ...base,
        channelAccountId: w.accountQ1,
        reach: 'conversation',
        conversationId,
      },
      [w.accountS]: {
        ...base,
        channelAccountId: w.accountS,
        reach: 'known',
        conversationId: null,
      },
      [w.accountR]: {
        ...base,
        channelAccountId: w.accountR,
        reach: 'unknown',
        conversationId: null,
      },
    });
    expect(JSON.stringify(items)).not.toContain(uid);
  });

  it('follows the branch list of each account for managers', async () => {
    const t = await mbWorld('outreach-links');
    const [q1, q3] = [await managerOf(t, 'q1'), await managerOf(t, 'q3')];
    const id = await customer(t);
    const accounts = async (userId: string) =>
      (await list(t, userId, id)).map((item) => item.channelAccountId).sort();
    expect(await accounts(q1)).toEqual([t.accountQ1, t.accountS].sort());
    expect(await accounts(q3)).toEqual([t.accountR]);
    await linkQ3(t);
    expect(await accounts(q3)).toEqual([t.accountR, t.accountS].sort());
    await unlinkQ3(t);
    expect(await accounts(q3)).toEqual([t.accountR]);
  }, 30_000);

  it('hides a removed account, masks a phone in a name and ignores a blocked uid', async () => {
    const t = await mbWorld('outreach-names');
    const boss = await ownerOf(t);
    const id = await customer(t);
    const uid = await identity(t, t.accountS, id);
    const name = 'Spa Hoa 0901234567';
    await removeAccount(t, t.accountQ1);
    await asGateway(t, 'UPDATE channel_accounts SET display_name = $2 WHERE id = $1', [
      t.accountS,
      name,
    ]);
    await asGateway(
      t,
      `INSERT INTO channel_contacts (id, tenant_id, channel_account_id, kind, external_id,
         global_id, is_friend, last_synced_at)
       VALUES ($1, $2, $3, 'user', $4, $5, true, now())`,
      [uuidv7(), t.tenantId, t.accountS, uid, BLOCKED],
    );
    const items = await list(t, boss, id);
    expect(items.map((item) => item.channelAccountId)).toEqual([t.accountS, t.accountR]);
    expect(items[0]).toMatchObject({ displayName: maskPhonesInText(name), reach: 'unknown' });
    expect(JSON.stringify(items)).not.toContain('0901234567');
  }, 30_000);
});

describe('openCustomerConversation', () => {
  it('returns the existing thread and announces nothing', async () => {
    const id = await customer(w);
    const conversationId = await thread(w, w.accountQ1, id);
    expect(await open(w, owner, id.toUpperCase(), w.accountQ1.toUpperCase())).toBe(conversationId);
    expect(await threadsOf(w, id)).toHaveLength(1);
    expect(await eventsOf(w, 'conversation.updated', conversationId)).toEqual([]);
  });

  it('creates one empty waiting thread for a known uid, on the creating branch', async () => {
    const t = await mbWorld('outreach-create');
    await linkQ3(t);
    for (const userId of [await ownerOf(t), await managerOf(t, 'q3')]) {
      const id = await customer(t);
      const uid = await identity(t, t.accountS, id);
      const conversationId = await open(t, userId, id, t.accountS);
      expect(await threadsOf(t, id)).toEqual([
        {
          id: conversationId,
          accountId: t.accountS,
          threadId: uid,
          branchId: t.q1,
          status: 'waiting',
          lastMessageId: null,
        },
      ]);
      const events = await eventsOf(t, 'conversation.updated', conversationId);
      expect(events.map((event) => event.payload.status)).toEqual(['waiting']);
    }
    expect(await sendJobs(t)).toEqual([]);
  }, 30_000);

  it('never uses a uid of another account', async () => {
    const id = await customer(w);
    await identity(w, w.accountQ1, id);
    await refused(open(w, owner, id, w.accountS), 409, 'ZALO_IDENTITY_UNKNOWN');
    expect(await threadsOf(w, id)).toEqual([]);
    expect(await assigneesOf(id)).toEqual([]);
  });

  it('needs a usable session for a new thread only', async () => {
    const t = await mbWorld('outreach-session');
    const boss = await ownerOf(t);
    const [fresh, known] = [await customer(t), await customer(t)];
    await identity(t, t.accountS, fresh);
    const conversationId = await thread(t, t.accountS, known);
    const session = (state: string) =>
      read(
        t,
        sql`UPDATE channel_accounts SET session_state = ${state}, status_reason = NULL
          WHERE id = ${t.accountS}`,
      );
    await session('qr_required');
    await refused(open(t, boss, fresh, t.accountS), 409, 'CHANNEL_ACCOUNT_DISCONNECTED');
    expect(await threadsOf(t, fresh)).toEqual([]);
    expect(await open(t, boss, known, t.accountS)).toBe(conversationId);
    await session('disconnected');
    const opened = await open(t, boss, fresh, t.accountS);
    expect((await threadsOf(t, fresh)).map((row) => row.id)).toEqual([opened]);
  }, 30_000);

  it('refuses a removed account: 409 in scope, 404 outside', async () => {
    const t = await mbWorld('outreach-removed');
    const [boss, q3] = [await ownerOf(t), await managerOf(t, 'q3')];
    const [fresh, known] = [await customer(t), await customer(t)];
    await identity(t, t.accountQ1, fresh);
    await thread(t, t.accountQ1, known);
    await removeAccount(t, t.accountQ1);
    for (const id of [fresh, known]) {
      await refused(open(t, boss, id, t.accountQ1), 409, 'CHANNEL_ACCOUNT_REMOVED');
      await missed(open(t, q3, id, t.accountQ1));
    }
    expect(await threadsOf(t, fresh)).toEqual([]);
  }, 30_000);

  it('answers 404 for a merged, blocked or foreign customer, a foreign account and a bad id', async () => {
    const id = await customer(w);
    await identity(w, w.accountS, id);
    const merged = await customer(w, id);
    const blocked = await customer(w);
    await identity(w, w.accountS, blocked);
    await read(w, sql`UPDATE customers SET provisional = true WHERE id = ${blocked}`);
    await read(
      w,
      sql`INSERT INTO customer_global_ids (tenant_id, global_id, customer_id,
          source_channel_account_id)
        VALUES (${w.tenantId}, ${BLOCKED}, ${blocked}, ${w.accountS})`,
    );
    const before = [await threadCount(w), await threadCount(foreign)];
    for (const target of [merged, blocked, foreign.customerIds.S, 'not-a-uuid']) {
      await missed(open(w, owner, target, w.accountS));
      await missed(list(w, owner, target));
    }
    for (const account of [foreign.accountS, 'not-a-uuid']) {
      await missed(open(w, owner, id, account));
    }
    expect([await threadCount(w), await threadCount(foreign)]).toEqual(before);
  });

  it('answers 403 without chat.send or without customer.view', async () => {
    const id = await customer(w);
    await identity(w, w.accountS, id);
    const noSend = await role(w, { 'customer.view': 'all', 'chat.view': 'all' });
    const noView = await role(w, { 'chat.view': 'all', 'chat.send': 'all' });
    for (const roleId of [noSend, noView]) {
      const userId = await addRoleHolder(w, roleId, 'chain');
      await refused(open(w, userId, id, w.accountS), 403, 'PERMISSION_DENIED');
      await refused(list(w, userId, id), 403, 'PERMISSION_DENIED');
    }
    expect(await threadsOf(w, id)).toEqual([]);
  });
});

describe('the opener and the assignees', () => {
  it('makes a queue member the `sale` once, with its history, audit and event', async () => {
    const id = await customer(w);
    await identity(w, w.accountS, id);
    const conversationId = await open(w, picker, id, w.accountS);
    const expected = {
      history: [
        {
          userId: picker,
          kind: 'sale',
          action: 'assigned',
          source: 'self_first_reply',
          conversationId,
        },
      ],
      audit: [{ action: 'customer.assignee_added', actorId: picker }],
      outbox: [{ added: [picker] }],
    };
    expect(await assigneesOf(id)).toEqual([{ userId: picker, kind: 'sale' }]);
    expect(await trailOf(id)).toEqual(expected);
    expect(await open(w, picker, id, w.accountS)).toBe(conversationId);
    expect(await trailOf(id)).toEqual(expected);
    expect(await eventsOf(w, 'conversation.updated', conversationId)).toHaveLength(1);
  });

  it("refuses another sale's customer, and an unassigned one without the queue", async () => {
    const [taken, free] = [await customer(w), await customer(w)];
    for (const id of [taken, free]) await identity(w, w.accountS, id);
    await assign(taken, saleQ1, 'sale');
    await missed(open(w, picker, taken, w.accountS));
    await missed(open(w, noQueue, free, w.accountS));
    expect(await assigneesOf(taken)).toEqual([{ userId: saleQ1, kind: 'sale' }]);
    expect(await assigneesOf(free)).toEqual([]);
    expect([...(await threadsOf(w, taken)), ...(await threadsOf(w, free))]).toEqual([]);
  });

  it('lets an assigned technician open without becoming the sale', async () => {
    const id = await customer(w);
    await identity(w, w.accountS, id);
    await assign(id, technicianQ1, 'technician');
    await open(w, technicianQ1, id, w.accountS);
    expect(await threadsOf(w, id)).toHaveLength(1);
    expect(await assigneesOf(id)).toEqual([{ userId: technicianQ1, kind: 'technician' }]);
  });

  it('keeps the sale out of an account of another branch, unless a thread exists there', async () => {
    const id = await customer(w);
    await identity(w, w.accountR, id);
    await assign(id, saleQ1, 'sale');
    await missed(open(w, saleQ1, id, w.accountR));
    expect(await threadsOf(w, id)).toEqual([]);
    const conversationId = await thread(w, w.accountR, id);
    expect(await open(w, saleQ1, id, w.accountR)).toBe(conversationId);
  });

  it('lets a manager open without touching the existing sale', async () => {
    const id = await customer(w);
    await identity(w, w.accountS, id);
    await assign(id, saleQ1, 'sale');
    await open(w, managerQ1, id, w.accountS);
    expect(await threadsOf(w, id)).toHaveLength(1);
    expect(await assigneesOf(id)).toEqual([{ userId: saleQ1, kind: 'sale' }]);
  });

  it('gives two managers opening at once the same thread and one sale', async () => {
    const id = await customer(w);
    await identity(w, w.accountS, id);
    const [a, b] = await Promise.all([
      open(w, managerQ1, id, w.accountS),
      open(w, otherManagerQ1, id, w.accountS),
    ]);
    expect(a).toBe(b);
    expect((await threadsOf(w, id)).map((row) => row.id)).toEqual([a]);
    expect((await assigneesOf(id)).map((row) => row.kind)).toEqual(['sale']);
  });

  it('lets one of two queue members opening at once win, the other gets 404', async () => {
    const id = await customer(w);
    await identity(w, w.accountS, id);
    const users = [picker, otherPicker];
    const results = await Promise.allSettled(users.map((user) => open(w, user, id, w.accountS)));
    const winner = results.findIndex((result) => result.status === 'fulfilled');
    const loser = results.find((result) => result.status === 'rejected');
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    await missed(Promise.reject(loser?.reason as Error));
    expect(await assigneesOf(id)).toEqual([{ userId: users[winner], kind: 'sale' }]);
    expect(await threadsOf(w, id)).toHaveLength(1);
  });

  it('answers 404 to a sale unassigned while the open waits for the customer lock', async () => {
    // customer.view `assigned`: only the check after the lock sees the loss; the queue part alone
    // would give the now unassigned customer back.
    const roleId = await role(w, {
      'customer.view': 'assigned',
      'chat.view': 'assigned',
      'chat.send': 'assigned',
      'chat.queue': 'branch',
    });
    const sale = await addRoleHolder(w, roleId, 'q1');
    const id = await customer(w);
    await identity(w, w.accountS, id);
    await assign(id, sale, 'sale');

    let ready!: (pid: number) => void;
    let release!: () => void;
    const held = new Promise<number>((resolve) => (ready = resolve));
    const released = new Promise<void>((resolve) => (release = resolve));
    const unassign = withTenant(w.tenantId, async (tx) => {
      await tx.execute(sql`SELECT id FROM customers WHERE id = ${id} FOR NO KEY UPDATE`);
      await tx.execute(sql`DELETE FROM customer_assignees
        WHERE customer_id = ${id} AND user_id = ${sale}`);
      const { rows } = await tx.execute<{ pid: number }>(sql`SELECT pg_backend_pid() AS pid`);
      ready(rows[0]!.pid);
      await released;
    });
    const pid = await Promise.race([
      held,
      unassign.then(() => {
        throw new Error('The unassignment did not hold its lock');
      }),
    ]);
    const opening = Promise.allSettled([open(w, sale, id, w.accountS)]);
    try {
      await vi.waitFor(
        async () => {
          const [waiting] = await read<{ n: number }>(
            w,
            sql`SELECT count(*)::int AS n FROM pg_stat_activity
              WHERE usename = current_user AND wait_event_type = 'Lock'
                AND ${pid}::int = ANY(pg_blocking_pids(pid))`,
          );
          expect(waiting!.n).toBeGreaterThan(0);
        },
        { timeout: 5000, interval: 20 },
      );
    } finally {
      release();
      await unassign;
      await opening;
    }
    const [result] = await opening;
    expect(result.status).toBe('rejected');
    await missed(Promise.reject((result as PromiseRejectedResult).reason as Error));
    expect(await assigneesOf(id)).toEqual([]);
    expect(await threadsOf(w, id)).toEqual([]);
  });
});

describe('the opened thread in the inbox', () => {
  it('is listed empty, takes the first message and receives the reply', async () => {
    const id = await customer(w);
    const uid = await identity(w, w.accountS, id);
    const conversationId = await open(w, picker, id, w.accountS);

    const listed = await withTenant(w.tenantId, async (tx) => {
      const { effective } = await callerOf(tx, picker);
      const options = { slaMinutes: null, filters: {}, limit: 20 };
      return listConversations(tx, conversationAccessOf(effective, picker), undefined, options);
    });
    expect(listed.rows[0]).toMatchObject({
      id: conversationId,
      customerId: id,
      lastMessagePreview: null,
    });

    const queued = await withTenant(w.tenantId, async (tx) => {
      const { effective } = await callerOf(tx, picker);
      const send = verifiedScope(scopeOf(effective, 'chat.send')!);
      return queueOutboundMessage(
        tx,
        { userId: picker, send, queueReach: queueReachOf(effective) },
        {
          tenantId: w.tenantId,
          userId: picker,
          conversationId,
          externalMessageId: uuidv7(),
          text: 'Chao chi, spa xin tu van',
        },
        audit,
      );
    });
    const messageId = queued.row.message.id;
    const messages = () =>
      read(
        w,
        sql`SELECT direction, send_status AS "sendStatus" FROM messages
          WHERE conversation_id = ${conversationId} ORDER BY direction DESC`,
      );
    expect(await messages()).toEqual([{ direction: 'outbound', sendStatus: 'queued' }]);
    expect((await sendJobs(w)).filter((job) => job === messageId)).toHaveLength(1);
    expect(await threadsOf(w, id)).toMatchObject([
      { id: conversationId, lastMessageId: messageId },
    ]);

    const customers = () => read(w, sql`SELECT count(*)::int AS n FROM customers`);
    const before = await customers();
    // The message fixture reads only the scope fields; its streams and FakeChannel are unused.
    const scope = { tenantId: w.tenantId, channelAccountId: w.accountS, kind: 'zalo_personal' };
    const event = message(scope as IngestFixture, { threadId: uid, senderUid: uid });
    await withTenant(w.tenantId, async (tx) =>
      messageHandler(tx, await lockAccount(tx, w.accountS, 'event'), event, {} as never, null),
    );
    expect(await messages()).toEqual([
      { direction: 'outbound', sendStatus: 'queued' },
      { direction: 'inbound', sendStatus: null },
    ]);
    expect((await threadsOf(w, id)).map((row) => row.id)).toEqual([conversationId]);
    expect(await customers()).toEqual(before);
  });

  it('keeps a message older than the opening unread after the empty thread was read', async () => {
    const id = await customer(w);
    const uid = await identity(w, w.accountS, id);
    const conversationId = await open(w, picker, id, w.accountS);
    const readIt = () =>
      withTenant(w.tenantId, async (tx) => {
        const { effective } = await callerOf(tx, picker);
        return markRead(tx, conversationAccessOf(effective, picker), conversationId, picker);
      });
    const empty = await readIt();
    expect([Date.parse(empty.lastReadAt), empty.unreadCount]).toEqual([0, 0]);

    // Backfilled after a reconnect: sent a minute before staff opened the thread.
    const scope = { tenantId: w.tenantId, channelAccountId: w.accountS, kind: 'zalo_personal' };
    const ts = new Date(Date.now() - 60_000).toISOString();
    const event = message(scope as IngestFixture, { threadId: uid, senderUid: uid, ts });
    await withTenant(w.tenantId, async (tx) =>
      messageHandler(tx, await lockAccount(tx, w.accountS, 'event'), event, {} as never, null),
    );
    const [last] = await read<{ id: string }>(
      w,
      sql`SELECT id::text AS id FROM messages WHERE conversation_id = ${conversationId}`,
    );
    expect(await threadsOf(w, id)).toMatchObject([{ status: 'open', lastMessageId: last!.id }]);
    const listed = await withTenant(w.tenantId, async (tx) => {
      const { effective } = await callerOf(tx, picker);
      const options = { slaMinutes: null, filters: { unread: true as const }, limit: 50 };
      return listConversations(tx, conversationAccessOf(effective, picker), undefined, options);
    });
    expect(listed.rows.map((row) => row.id)).toContain(conversationId);
    const after = await readIt();
    expect([Date.parse(after.lastReadAt), after.unreadCount]).toEqual([Date.parse(ts), 0]);
  });
});
