// S2-14a: send and retry repository as spa_app with RLS underneath: one `queued` row, one key, the
// conversation state, outbox events and exactly one send job (ids only, never the text) per new
// message; replays and concurrent duplicates give one message and one job; removed account; scope
// (chat.send, or the queue with chat.queue / chat.view branch-all: S3-06a, the first sender becomes
// the sale; auto-assign.serial.test.ts covers that path in depth); retry only of a failed staff message with a retryable error and no delivery
// evidence (a late echo's zalo_msg_id / cli_msg_id).
import { CHAT_SEND_ERROR_CODES, JOB_EVENT_TYPE, type Scope } from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { branches, userBranchRoles, users } from '../../src/db/schema/index.js';
import { AuditWriter } from '../../src/modules/audit/audit-writer.js';
import { createChannelAccount } from '../../src/modules/channel/channel-account.repository.js';
import {
  queueOutboundMessage,
  retryFailedMessage,
} from '../../src/modules/chat/send/outbound.repository.js';
import { OutboundService } from '../../src/modules/chat/send/outbound.service.js';
import { seedSystemRoles } from '../../src/modules/rbac/seed-system-roles.js';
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

const scope = (p: { all?: boolean; branches?: string[]; assigned?: boolean }): Scope =>
  verifiedScope({
    all: p.all ?? false,
    branchIds: [...(p.branches ?? [])].sort(),
    assigned: p.assigned ?? false,
    own: false,
  });
const access = (userId: string, s: Scope): ScopeAccess => ({ userId, scope: s });
const TEXT = `Chao chi ${uuidv7()}`;

const U = ['owner', 'sale', 'otherSale', 'manager2'] as const;
let A: string;
let B: string;
const user = {} as Record<(typeof U)[number], string>;
const q1 = uuidv7();
const q2 = uuidv7();
// a1: active; aR: removed in beforeAll; a3: removed by a test after a first send.
const acct = {} as Record<'a1' | 'aR' | 'a3', string>;
// cv: Sale = sale; cOther: Sale = otherSale; cq: unassigned (queue); cR: on aR; c3: on a3; cb: B.
const conv = {} as Record<'cv' | 'cOther' | 'cq' | 'cR' | 'c3' | 'cb', string>;
let removedFailed: string;
const customers: Record<string, string> = {};

async function conversation(tx: Tx, tenantId: string, branchId: string, accountId: string) {
  const [id, customerId] = [uuidv7(), uuidv7()];
  await tx.execute(sql`INSERT INTO customers (id, tenant_id, source)
    VALUES (${customerId}, ${tenantId}, 'zalo')`);
  await tx.execute(sql`INSERT INTO conversations (id, tenant_id, branch_id, channel_account_id,
      customer_id, thread_type, thread_id, status, status_at, last_message_at)
    VALUES (${id}, ${tenantId}, ${branchId}, ${accountId}, ${customerId}, 'user',
      ${`thr-${uuidv7()}`}, 'new', now() - interval '1 hour', now() - interval '1 hour')`);
  return { id, customerId };
}
async function account(tx: Tx, tenantId: string, branchId: string, createdBy: string) {
  const made = await createChannelAccount(
    tx,
    { tenantId, branchId, kind: 'zalo_personal', createdBy },
    10,
  );
  if (!made.ok) throw new Error('FIXTURE_ACCOUNT_REFUSED');
  await tx.execute(
    sql`UPDATE channel_accounts SET session_state = 'connected' WHERE id = ${made.id}`,
  );
  return made.id;
}
const removeAccount = (accountId: string) =>
  withTenant(A, (tx) =>
    tx.execute(sql`UPDATE channel_accounts SET lifecycle = 'removed', desired_state = 'stopped',
      removed_at = now() WHERE id = ${accountId}`),
  );

type Seeded = {
  origin?: 'staff' | 'campaign' | 'customer';
  status?: string;
  error?: string | null;
  attempts?: number;
  /** Delivery evidence a late echo leaves on a `failed` row. */
  zaloMsgId?: string;
  cliMsgId?: string;
};
/** A message of `conversationId` (default: failed temporary staff message of the owner). */
async function seeded(conversationId: string, accountId: string, s: Seeded = {}) {
  const id = uuidv7();
  const origin = s.origin ?? 'staff';
  const customer = origin === 'customer';
  await withTenant(A, (tx) =>
    tx.execute(sql`INSERT INTO messages (id, tenant_id, sent_at, conversation_id,
        channel_account_id, direction, origin, msg_type, content_kind, text, zalo_msg_id,
        cli_msg_id, external_message_id, send_status, send_error, send_attempts, sent_by_user_id,
        received_at)
      VALUES (${id}, current_setting('app.tenant_id')::uuid, now(), ${conversationId},
        ${accountId}, ${customer ? 'inbound' : 'outbound'}, ${origin}, 'webchat', 'text',
        'hello', ${customer ? `z-${uuidv7()}` : (s.zaloMsgId ?? null)}, ${s.cliMsgId ?? null},
        ${customer ? null : uuidv7()}::uuid,
        ${customer ? null : (s.status ?? 'failed')},
        ${customer ? null : s.error === undefined ? 'temporary' : s.error}, ${s.attempts ?? 0},
        ${origin === 'staff' ? user.owner : null}::uuid, now())`),
  );
  return id;
}

beforeAll(async () => {
  A = await createTestTenant(`Outbound A ${uuidv7()}`);
  B = await createTestTenant(`Outbound B ${uuidv7()}`);
  for (const u of U) user[u] = uuidv7();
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
    const roleIds = await seedSystemRoles(tx, A);
    for (const [u, role, branchId] of [
      ['owner', 'owner', null],
      ['sale', 'sale', q1],
      ['manager2', 'manager', q2],
    ] as const) {
      const row = { tenantId: A, userId: user[u], roleId: roleIds[role], branchId };
      await tx.insert(userBranchRoles).values(row);
    }
    acct.a1 = await account(tx, A, q1, user.owner);
    acct.aR = await account(tx, A, q1, user.owner);
    acct.a3 = await account(tx, A, q1, user.owner);
    const cv = await conversation(tx, A, q1, acct.a1);
    const cOther = await conversation(tx, A, q1, acct.a1);
    conv.cv = cv.id;
    conv.cOther = cOther.id;
    customers.cv = cv.customerId;
    customers.cOther = cOther.customerId;
    const cq = await conversation(tx, A, q1, acct.a1);
    conv.cq = cq.id;
    customers.cq = cq.customerId;
    conv.cR = (await conversation(tx, A, q1, acct.aR)).id;
    conv.c3 = (await conversation(tx, A, q1, acct.a3)).id;
  });
  removedFailed = await seeded(conv.cR, acct.aR);
  await removeAccount(acct.aR);
  await asOwnerTenant(A, async (client) => {
    for (const [customerId, userId] of [
      [customers.cv, user.sale],
      [customers.cOther, user.otherSale],
    ] as const) {
      await client.query(
        "INSERT INTO customer_assignees (tenant_id, customer_id, user_id, kind) VALUES ($1, $2, $3, 'sale')",
        [A, customerId, userId],
      );
    }
  });
  await withTenant(B, async (tx) => {
    const [branchId, ownerB] = [uuidv7(), uuidv7()];
    await tx.insert(users).values({
      id: ownerB,
      tenantId: B,
      fullName: 'Owner B',
      email: `${uuidv7()}@spa.vn`,
      status: 'active',
    });
    await tx.insert(branches).values({ id: branchId, tenantId: B, name: 'B' });
    conv.cb = (await conversation(tx, B, branchId, await account(tx, B, branchId, ownerB))).id;
  });
}, 60_000);

const owner = () => access(user.owner, scope({ all: true }));
const input = (conversationId: string, key = uuidv7(), text = TEXT) => ({
  tenantId: A,
  userId: user.owner,
  conversationId,
  externalMessageId: key,
  text,
});
const audit = new AuditWriter();
// The repository's own access: chat.send, and no queue reach (what a caller without chat.queue and
// without chat.view branch/all passes).
const sendAs = (a: ScopeAccess, i: ReturnType<typeof input>) =>
  withTenant(A, (tx) =>
    queueOutboundMessage(
      tx,
      { userId: a.userId, send: a.scope!, queueReach: undefined },
      { ...i, userId: a.userId },
      audit,
    ),
  );
const retryAs = (a: ScopeAccess, messageId: string) =>
  withTenant(A, (tx) => retryFailedMessage(tx, a, { tenantId: A, messageId }));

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
  expect(error.getResponse()).toEqual(scopedNotFound().getResponse());
}
async function conflict(work: Promise<unknown>, code: keyof typeof CHAT_SEND_ERROR_CODES) {
  const error = await failure(work);
  expect(error.getStatus()).toBe(409);
  expect(error.code).toBe(code);
}

/** Messages, keys and send jobs of one idempotency key / message (never counting whole tables). */
const rowsOfKey = (key: string) =>
  withTenant(A, async (tx) => {
    const { rows } = await tx.execute<{ id: string }>(sql`SELECT id::text AS "id" FROM messages
      WHERE external_message_id = ${key}::uuid`);
    const keys = await tx.execute(sql`SELECT 1 FROM message_keys
      WHERE kind = 'external_message_id' AND key = ${key}`);
    return { ids: rows.map((r) => r.id), keys: keys.rows.length };
  });
const jobsOf = (messageId: string) =>
  withTenant(A, async (tx) => {
    const { rows } = await tx.execute<{ payload: Record<string, unknown> }>(sql`SELECT payload
      FROM outbox_events WHERE event_type = ${JOB_EVENT_TYPE}
        AND payload->'data'->>'messageId' = ${messageId}`);
    return rows.map((r) => r.payload);
  });
const statusOf = (messageId: string) =>
  withTenant(A, async (tx) => {
    const { rows } = await tx.execute(sql`SELECT send_status AS "sendStatus",
        send_error AS "sendError" FROM messages WHERE id = ${messageId}`);
    return rows[0];
  });
const eventsOf = (type: string, field: string, value: string) =>
  withTenant(A, async (tx) => {
    const { rows } = await tx.execute<{ payload: Record<string, unknown> }>(sql`SELECT payload
      FROM outbox_events WHERE event_type = ${type} AND payload->>${field} = ${value}`);
    return rows.map((r) => r.payload);
  });

describe('queueOutboundMessage', () => {
  it('writes one queued staff row, one key, the conversation state, events and one job', async () => {
    const key = uuidv7();
    const { replayed, row } = await sendAs(owner(), input(conv.cv, key));
    expect(replayed).toBe(false);
    expect(row.message).toMatchObject({
      direction: 'outbound',
      origin: 'staff',
      contentKind: 'text',
      text: TEXT,
      recalled: false,
      sendStatus: 'queued',
      sendError: null,
      externalMessageId: key,
      sentBy: { id: user.owner, name: 'Staff owner' },
      senderName: null,
      attachments: [],
    });
    const id = row.message.id;
    const stored = await withTenant(A, async (tx) => {
      const { rows } = await tx.execute(sql`SELECT direction, origin, msg_type AS "msgType",
          content_kind AS "contentKind", send_status AS "sendStatus",
          sent_by_user_id::text AS "sentBy", external_message_id::text AS "key", text
        FROM messages WHERE id = ${id}`);
      const c = await tx.execute(sql`SELECT status, last_message_direction AS "direction",
          last_message_id::text AS "lastId" FROM conversations WHERE id = ${conv.cv}`);
      return { message: rows, conversation: c.rows[0] };
    });
    expect(stored.message).toEqual([
      {
        direction: 'outbound',
        origin: 'staff',
        msgType: 'webchat',
        contentKind: 'text',
        sendStatus: 'queued',
        sentBy: user.owner,
        key,
        text: TEXT,
      },
    ]);
    expect(stored.conversation).toEqual({ status: 'waiting', direction: 'outbound', lastId: id });
    expect(await rowsOfKey(key)).toEqual({ ids: [id], keys: 1 });
    expect(await eventsOf('message.received', 'messageId', id)).toEqual([
      // S3-15a: a staff message from the API is never live (default false, brainstorm §3.1).
      expect.objectContaining({
        direction: 'outbound',
        origin: 'staff',
        contentKind: 'text',
        live: false,
      }),
    ]);
    const updated = await eventsOf('conversation.updated', 'conversationId', conv.cv);
    expect(updated.some((e) => e.status === 'waiting')).toBe(true);
    const jobs = await jobsOf(id);
    expect(jobs).toEqual([
      expect.objectContaining({
        tenantId: A,
        type: 'message.send',
        version: 1,
        channelAccountId: acct.a1,
        data: { messageId: id, priority: 'manual' },
      }),
    ]);
    expect(JSON.stringify(jobs)).not.toContain(TEXT);
  });

  it('replays the same key; another text or conversation is IDEMPOTENCY_KEY_REUSED', async () => {
    const key = uuidv7();
    const first = await sendAs(owner(), input(conv.cv, key));
    const again = await sendAs(owner(), input(conv.cv, key));
    expect(again.replayed).toBe(true);
    expect(again.row.message).toEqual(first.row.message);
    expect(await rowsOfKey(key)).toEqual({ ids: [first.row.message.id], keys: 1 });
    expect(await jobsOf(first.row.message.id)).toHaveLength(1);
    await conflict(sendAs(owner(), input(conv.cv, key, `${TEXT}!`)), 'IDEMPOTENCY_KEY_REUSED');
    await conflict(sendAs(owner(), input(conv.cOther, key)), 'IDEMPOTENCY_KEY_REUSED');
    // Another sender (the Sale of cv) with the same key and text is not a replay either.
    const sale = access(user.sale, scope({ assigned: true }));
    await conflict(sendAs(sale, input(conv.cv, key)), 'IDEMPOTENCY_KEY_REUSED');
    expect(await rowsOfKey(key)).toEqual({ ids: [first.row.message.id], keys: 1 });
  });

  it('two concurrent sends of one key through the service: one message, one job', async () => {
    const service = new OutboundService(audit);
    const actor = { tenantId: A, userId: user.owner };
    const key = uuidv7();
    const body = { externalMessageId: key, text: TEXT };
    const [a, b] = await Promise.all([
      service.send(actor, conv.cv, body),
      service.send(actor, conv.cv, body),
    ]);
    expect(a.id).toBe(b.id);
    expect(await rowsOfKey(key)).toEqual({ ids: [a.id], keys: 1 });
    expect(await jobsOf(a.id)).toHaveLength(1);
  });

  it('removed account: CHANNEL_ACCOUNT_REMOVED, no row, no job; an old key still replays', async () => {
    const key = uuidv7();
    await conflict(sendAs(owner(), input(conv.cR, key)), 'CHANNEL_ACCOUNT_REMOVED');
    expect(await rowsOfKey(key)).toEqual({ ids: [], keys: 0 });
    const old = uuidv7();
    const first = await sendAs(owner(), input(conv.c3, old));
    await removeAccount(acct.a3);
    const replay = await sendAs(owner(), input(conv.c3, old));
    expect(replay.replayed).toBe(true);
    expect(replay.row.message.id).toBe(first.row.message.id);
    expect(await jobsOf(first.row.message.id)).toHaveLength(1);
    await conflict(sendAs(owner(), input(conv.c3)), 'CHANNEL_ACCOUNT_REMOVED');
  });

  it('scope: owner all; other branch, other Sale, queue without reach, tenant B, malformed: 404', async () => {
    expect((await sendAs(owner(), input(conv.cOther))).replayed).toBe(false);
    const sale = access(user.sale, scope({ assigned: true }));
    expect((await sendAs(sale, input(conv.cv))).row.message.sentBy?.id).toBe(user.sale);
    const keys = [uuidv7(), uuidv7(), uuidv7(), uuidv7(), uuidv7()];
    await miss(sendAs(access(user.manager2, scope({ branches: [q2] })), input(conv.cv, keys[0])));
    await miss(sendAs(sale, input(conv.cOther, keys[1])));
    await miss(sendAs(sale, input(conv.cq, keys[2])));
    await miss(sendAs(owner(), input(conv.cb, keys[3])));
    await miss(sendAs(owner(), input('not-a-uuid', keys[4])));
    for (const key of keys) expect(await rowsOfKey(key)).toEqual({ ids: [], keys: 0 });
    // S3-06a: the real Sale role holds chat.queue at q1: it replies into cq (the queue) and, as the
    // first sender, becomes the customer's sale in the same transaction.
    const service = new OutboundService(audit);
    const body = { externalMessageId: uuidv7(), text: TEXT };
    const sent = await service.send({ tenantId: A, userId: user.sale }, conv.cq, body);
    expect(sent.sentBy?.id).toBe(user.sale);
    const sales = await withTenant(A, async (tx) => {
      const { rows } = await tx.execute<{ userId: string }>(sql`SELECT user_id::text AS "userId"
        FROM customer_assignees WHERE customer_id = ${customers.cq} AND kind = 'sale'`);
      return rows.map((r) => r.userId);
    });
    expect(sales).toEqual([user.sale]);
  });
});

describe('retryFailedMessage', () => {
  it('failed temporary: queued, no error, one status event and one new job', async () => {
    const id = await seeded(conv.cv, acct.a1);
    const row = await retryAs(owner(), id);
    expect(row.message).toMatchObject({ id, sendStatus: 'queued', sendError: null });
    const events = await eventsOf('message.status_changed', 'messageId', id);
    const { sentAt } = row.message;
    expect(events).toEqual([
      { conversationId: conv.cv, messageId: id, sentAt, status: 'queued', error: null },
    ]);
    const data = { messageId: id, priority: 'manual' };
    const jobs = await jobsOf(id);
    expect(jobs).toEqual([expect.objectContaining({ channelAccountId: acct.a1, data })]);
    // A second retry finds it queued.
    await conflict(retryAs(owner(), id), 'MESSAGE_NOT_RETRYABLE');
    expect(await jobsOf(id)).toHaveLength(1);
  });

  it('clears the SDK code of the failed attempt, never in the reply (S35-02)', async () => {
    const id = await seeded(conv.cv, acct.a1);
    const codeOf = () =>
      withTenant(A, async (tx) => {
        const { rows } = await tx.execute<{ code: number | null }>(
          sql`SELECT send_sdk_code AS code FROM messages WHERE id = ${id}`,
        );
        return rows[0]!.code;
      });
    await withTenant(A, (tx) =>
      tx.execute(sql`UPDATE messages SET send_sdk_code = 216 WHERE id = ${id}`),
    );
    expect(await codeOf()).toBe(216);
    const row = await retryAs(owner(), id);
    expect(row.message).not.toHaveProperty('sendSdkCode');
    expect(await codeOf()).toBeNull();
  });

  it.each([
    ['failed blocked', { error: 'blocked' }],
    ['failed unknown', { error: 'unknown' }],
    ['sent', { status: 'sent', error: null }],
    ['queued', { status: 'queued', error: null }],
    ['unknown', { status: 'unknown', error: 'unknown' }],
    ['10 attempts', { attempts: 10 }],
    ['customer origin', { origin: 'customer' }],
    ['campaign origin', { origin: 'campaign' }],
  ] as const)('%s: MESSAGE_NOT_RETRYABLE, no job', async (_name, s: Seeded) => {
    const id = await seeded(conv.cv, acct.a1, s);
    await conflict(retryAs(owner(), id), 'MESSAGE_NOT_RETRYABLE');
    expect(await jobsOf(id)).toEqual([]);
    expect(await eventsOf('message.status_changed', 'messageId', id)).toEqual([]);
  });

  it.each([
    ['zalo_msg_id', { zaloMsgId: `z-${uuidv7()}` }],
    ['cli_msg_id', { cliMsgId: `c-${uuidv7()}` }],
    ['both ids', { zaloMsgId: `z-${uuidv7()}`, cliMsgId: `c-${uuidv7()}` }],
  ] as const)('failed temporary with %s (late echo): never resent', async (_name, s: Seeded) => {
    const id = await seeded(conv.cv, acct.a1, s);
    await conflict(retryAs(owner(), id), 'MESSAGE_NOT_RETRYABLE');
    expect(await statusOf(id)).toEqual({ sendStatus: 'failed', sendError: 'temporary' });
    expect(await jobsOf(id)).toEqual([]);
    expect(await eventsOf('message.status_changed', 'messageId', id)).toEqual([]);
  });

  it('removed account: CHANNEL_ACCOUNT_REMOVED, still failed', async () => {
    await conflict(retryAs(owner(), removedFailed), 'CHANNEL_ACCOUNT_REMOVED');
    expect(await statusOf(removedFailed)).toEqual({ sendStatus: 'failed', sendError: 'temporary' });
    expect(await jobsOf(removedFailed)).toEqual([]);
  });

  it('scope: other branch, other Sale, tenant B, unknown and malformed ids: 404', async () => {
    const id = await seeded(conv.cOther, acct.a1);
    await miss(retryAs(access(user.manager2, scope({ branches: [q2] })), id));
    await miss(retryAs(access(user.sale, scope({ assigned: true })), id));
    const foreign = { tenantId: B, messageId: id };
    await miss(withTenant(B, (tx) => retryFailedMessage(tx, owner(), foreign)));
    await miss(retryAs(owner(), uuidv7()));
    await miss(retryAs(owner(), 'not-a-uuid'));
    expect(await jobsOf(id)).toEqual([]);
    // A branch scope on q1 reaches it.
    const ok = await retryAs(access(user.manager2, scope({ branches: [q1] })), id);
    expect(ok.message.sendStatus).toBe('queued');
  });
});
