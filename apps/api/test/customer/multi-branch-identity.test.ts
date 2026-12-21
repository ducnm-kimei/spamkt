// S15-12c (ADR 0003 M13, M17; A15, A17; invariants 1, 4, 5, 7): accounts A (Q.1) and B (Q.3) of one
// tenant, real ingest and sweep (Redis stream, spa_app under RLS, FakeChannel; only the profile reply
// is supplied). UIDs never match across accounts; phone or g join within the tenant; else conflicts.
import { Writable } from 'node:stream';
import { randomBytes, randomInt } from 'node:crypto';
import { Redis } from 'ioredis';
import { type SQL, sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import {
  inboundMessageSchema,
  type InboundMessage,
  zaloEventsStreamKey,
  zaloProfileCommandKey,
  zaloProfileReplyKey,
  zaloProfileRequestSchema,
  type ZaloProfileReply,
} from '@spamkt/shared';
import { FakeChannel } from '@spamkt/shared/testing';
import { withTenant, closeDatabase } from '../../src/platform/db/index.js';
import { createChannelAccount } from '../../src/modules/channel/channel-account.repository.js';
import {
  createIngestProcessor,
  type ProfileHint,
} from '../../src/modules/channel/inbound/ingest.js';
import { createIngestLogger } from '../../src/modules/channel/inbound/core-consumer.js';
import {
  createMessageHandler,
  createProfileLogger,
} from '../../src/modules/chat/inbound/message-ingest.js';
import { processDueProfileLookups } from '../../src/modules/channel/inbound/profile-sweep.js';
import {
  parseStreamRecord,
  type StreamRecord,
} from '../../src/modules/channel/inbound/stream-record.js';
import { phoneBlindIndex } from '../../src/modules/customer/customer-write.service.js';
import { insertProfilePhone } from '../../src/modules/customer/zalo-profile-link.js';
import { CryptoService } from '../../src/platform/crypto/crypto.service.js';
import { keyCheckValue } from '../../src/platform/crypto/key-provider.js';
import { TenantKeyRepository } from '../../src/platform/crypto/tenant-key.repository.js';
import { createTestTenant } from '../support/tenant-fixture.js';
import { createTestStreams } from '../support/zalo-stream.js';

const redis = new Redis({
  host: process.env.REDIS_HOST ?? 'redis',
  port: Number(process.env.REDIS_PORT ?? 6379),
  db: Number(process.env.REDIS_DB ?? 0),
  ...(process.env.REDIS_PASSWORD ? { password: process.env.REDIS_PASSWORD } : {}),
});
redis.on('error', () => {
  /* Awaited commands report failures. */
});
const streamsList: ReturnType<typeof createTestStreams>[] = [];
const logs: string[] = [];
/** Synthetic g strings and phone digits that must never appear in a log line. */
const secrets: string[] = [];
const destination = new Writable({
  write(chunk: Buffer, _encoding, done) {
    logs.push(chunk.toString());
    done();
  },
});
const logger = createIngestLogger('debug', destination);
const profileLogger = createProfileLogger('debug', destination);
const master = randomBytes(32);
const crypto = new CryptoService(
  {
    currentVersion: () => 1,
    masterKey: async () => Buffer.from(master),
    fingerprint: async () => keyCheckValue(master),
  },
  new TenantKeyRepository(),
);
const handler = createMessageHandler(logger, {
  phoneIndex: (tx, tenant, phone) => phoneBlindIndex(crypto, tx, tenant, phone),
  profileLogger,
});
const uid = () => `uid-${uuidv7()}`;
const gid = () => {
  const g = `g-${uuidv7()}`;
  secrets.push(g);
  return g;
};
const phone = () => {
  const p = `+8490000${String(randomInt(10_000)).padStart(4, '0')}`;
  secrets.push(p.slice(1), `0${p.slice(3)}`);
  return p;
};
const found = (globalId: string | null, p: string | null = null): ProfileHint => ({
  reply: { status: 'found', phone: p, globalId, avatarUrl: null, displayName: null },
});

/** One tenant, branches Q.1 and Q.3, one owner, account A on Q.1 and account B on Q.3. */
async function twoBranchFixture() {
  const tenantId = await createTestTenant(`Two-branch identity ${uuidv7()}`);
  const userId = uuidv7();
  const q1 = uuidv7();
  const q3 = uuidv7();
  await withTenant(tenantId, async (tx) => {
    await tx.execute(sql`INSERT INTO branches (id, tenant_id, name)
      VALUES (${q1}, ${tenantId}, ${`Q.1 ${q1}`}), (${q3}, ${tenantId}, ${`Q.3 ${q3}`})`);
    await tx.execute(sql`INSERT INTO users (id, tenant_id, full_name, email, status)
      VALUES (${userId}, ${tenantId}, 'Owner', ${`${userId}@example.test`}, 'active')`);
  });
  const account = async (branchId: string) => {
    const kind = 'zalo_personal' as const;
    const result = await withTenant(tenantId, (tx) =>
      createChannelAccount(tx, { tenantId, branchId, createdBy: userId, kind }, 1),
    );
    if (!result.ok) throw new Error('FIXTURE_ACCOUNT_REFUSED');
    const scope = { tenantId, channelAccountId: result.id, kind };
    const streams = createTestStreams(redis);
    streamsList.push(streams);
    await streams.register(result.id);
    const fake = new FakeChannel();
    await fake.start(scope);
    fake.onEvent(async (e) => {
      if (e.type !== 'message') return;
      const raw = await streams.appendRaw(scope, {
        listener: 'message',
        payload: { data: { msgId: e.externalEventId } },
      });
      await streams.appendEvent(scope, e, raw);
    });
    return { ...scope, branchId, userId, fake };
  };
  return { tenantId, userId, a: await account(q1), b: await account(q3) };
}
type Account = Awaited<ReturnType<typeof twoBranchFixture>>['a'];

function event(f: Account, threadUid = uid()): InboundMessage {
  return inboundMessageSchema.parse({
    type: 'message',
    tenantId: f.tenantId,
    channelAccountId: f.channelAccountId,
    externalEventId: uuidv7(),
    cliMsgId: null,
    threadType: 'user',
    threadId: threadUid,
    senderUid: threadUid,
    senderName: `name-${uuidv7()}`,
    direction: 'inbound',
    origin: 'customer',
    msgType: 'webchat',
    text: `text-${uuidv7()}`,
    ts: new Date().toISOString(),
    receivedAt: new Date().toISOString(),
    quoteMsgId: null,
    attachment: null,
    externalMessageId: null,
  });
}
async function messageRecord(f: Account, m: InboundMessage): Promise<StreamRecord> {
  await f.fake.inject(m);
  const key = zaloEventsStreamKey(f.channelAccountId);
  const [row] = await redis.xrevrange(key, '+', '-', 'COUNT', 1);
  const parsed = parseStreamRecord(key, row![0], row![1]);
  if (!parsed.ok) throw new Error('FIXTURE_RECORD_INVALID');
  return parsed.record;
}
/** One message from `threadUid` through the real ingest processor with a fixed inline reply. */
async function ingest(f: Account, threadUid: string, hint: ProfileHint | null) {
  const record = await messageRecord(f, event(f, threadUid));
  const process = createIngestProcessor({ message: handler }, { profileHint: async () => hint });
  expect(await process(record)).toEqual({ kind: 'ack' });
  return { record, process };
}
/** The tenant's profile sweep, answered through the real Redis profile protocol for `f`. */
async function sweep(f: Account, reply: ZaloProfileReply) {
  const reader = redis.duplicate({ maxRetriesPerRequest: 1 });
  reader.on('error', () => undefined);
  let replyKey: string | undefined;
  try {
    const answer = (async () => {
      const item = await reader.brpop(zaloProfileCommandKey(f.channelAccountId), 3);
      if (!item) throw new Error('PROFILE_COMMAND_NOT_RECEIVED');
      const request = zaloProfileRequestSchema.parse(JSON.parse(item[1]));
      replyKey = zaloProfileReplyKey(f.channelAccountId, request.requestId);
      await redis.set(replyKey, JSON.stringify(reply), 'EX', 120);
    })();
    await Promise.all([
      processDueProfileLookups(f.tenantId, { redis, crypto, waitMs: 1000 }),
      answer,
    ]);
  } finally {
    reader.disconnect();
    await redis.del(zaloProfileCommandKey(f.channelAccountId), ...(replyKey ? [replyKey] : []));
  }
}

const rows = <T extends Record<string, unknown>>(tenantId: string, query: SQL) =>
  withTenant(tenantId, async (tx) => (await tx.execute<T>(query)).rows);
/** coalesce(merged_into_id, id) of one customer. */
async function effective(tenantId: string, customerId: string) {
  const [row] = await rows<{ id: string }>(
    tenantId,
    sql`SELECT coalesce(merged_into_id, id) AS id FROM customers WHERE id = ${customerId}`,
  );
  return row!.id;
}
/** The effective customer of the 1-1 conversation of `threadUid` on account `f`. */
async function conversationCustomer(f: Account, threadUid: string) {
  const owners = await rows<{ id: string }>(
    f.tenantId,
    sql`SELECT coalesce(c.merged_into_id, c.id) AS id FROM conversations v JOIN customers c
      ON c.tenant_id = v.tenant_id AND c.id = v.customer_id
      WHERE v.channel_account_id = ${f.channelAccountId} AND v.thread_id = ${threadUid}`,
  );
  expect(owners).toHaveLength(1);
  return owners[0]!.id;
}
async function openConflicts(tenantId: string) {
  const [row] = await rows<{ n: number }>(
    tenantId,
    sql`SELECT count(*)::int AS n FROM customer_identity_conflicts WHERE status = 'open'`,
  );
  return row!.n;
}
const snapshot = async (tenantId: string) => ({
  customers: await rows<{ id: string; merged: string | null; provisional: boolean }>(
    tenantId,
    sql`SELECT id, merged_into_id AS merged, provisional FROM customers ORDER BY id`,
  ),
  identities: await rows<{
    customer_id: string;
    kind: string;
    channel_account_id: string | null;
    value: string;
  }>(
    tenantId,
    sql`SELECT customer_id, kind, channel_account_id, value FROM customer_identities
    ORDER BY id`,
  ),
  conversations: await rows<{ customer_id: string; channel_account_id: string }>(
    tenantId,
    sql`SELECT customer_id, channel_account_id FROM conversations ORDER BY id`,
  ),
  messages: await rows<{ id: string }>(tenantId, sql`SELECT id FROM messages ORDER BY id`),
  globalIds: await rows<{ global_id: string; customer_id: string }>(
    tenantId,
    sql`SELECT global_id, customer_id FROM customer_global_ids ORDER BY global_id`,
  ),
  lookups: await rows<{ channel_account_id: string; uid: string; status: string }>(
    tenantId,
    sql`SELECT channel_account_id, uid, status FROM zalo_profile_lookups ORDER BY uid`,
  ),
});
/** A non-provisional customer holding phone `p` (blind index like the ingest), no UID, no g. */
async function phoneProfile(tenantId: string, p: string) {
  const id = uuidv7();
  await withTenant(tenantId, async (tx) => {
    await tx.execute(sql`INSERT INTO customers (id, tenant_id, source)
      VALUES (${id}, ${tenantId}, 'zalo')`);
    const bidx = await phoneBlindIndex(crypto, tx, tenantId, p);
    await insertProfilePhone(tx, id, { phone: p, bidx });
  });
  return id;
}
async function appointmentOf(f: Account, customerId: string, days: number) {
  const serviceId = uuidv7();
  const at = (minutes: number) => `${days} days ${minutes} minutes`;
  await withTenant(f.tenantId, async (tx) => {
    await tx.execute(sql`INSERT INTO services (id, tenant_id, name, duration_minutes, cleanup_minutes, resource_kind)
      VALUES (${serviceId}, ${f.tenantId}, ${`Service ${serviceId}`}, 30, 15, 'room')`);
    await tx.execute(sql`INSERT INTO branch_services (tenant_id, branch_id, service_id)
      VALUES (${f.tenantId}, ${f.branchId}, ${serviceId})`);
    await tx.execute(sql`INSERT INTO branch_performers (tenant_id, branch_id, user_id)
      VALUES (${f.tenantId}, ${f.branchId}, ${f.userId}) ON CONFLICT DO NOTHING`);
    await tx.execute(sql`INSERT INTO staff_skills (tenant_id, branch_id, user_id, service_id)
      VALUES (${f.tenantId}, ${f.branchId}, ${f.userId}, ${serviceId})`);
    await tx.execute(sql`INSERT INTO appointments (id, tenant_id, customer_id, branch_id, service_id,
      performer_user_id, starts_at, ends_at, blocked_until, status, source, created_by)
      VALUES (${uuidv7()}, ${f.tenantId}, ${customerId}, ${f.branchId}, ${serviceId}, ${f.userId},
        now() + ${at(0)}::interval, now() + ${at(30)}::interval,
        now() + ${at(45)}::interval, 'pending', 'staff', ${f.userId})`);
  });
}

afterEach(() => {
  const all = logs.join('');
  for (const secret of secrets) expect(all).not.toContain(secret);
});
afterAll(async () => {
  try {
    for (const streams of streamsList) await streams.cleanup();
  } finally {
    try {
      await redis.quit();
    } finally {
      await closeDatabase();
    }
  }
});

describe('one customer with two UIDs on two branch accounts (S15-12c)', () => {
  it('1: uA on A and uB on B with the same g share one effective customer, UIDs stay per account', async () => {
    const w = await twoBranchFixture();
    const [uA, uB, g] = [uid(), uid(), gid()];
    await ingest(w.a, uA, found(g));
    await ingest(w.b, uB, found(g));
    const customer = await conversationCustomer(w.a, uA);
    expect(await conversationCustomer(w.b, uB)).toBe(customer);
    const s = await snapshot(w.tenantId);
    const uids = s.identities.filter((i) => i.kind === 'zalo_uid');
    expect(uids).toHaveLength(2);
    expect(uids.find((u) => u.value === uA)!.channel_account_id).toBe(w.a.channelAccountId);
    expect(uids.find((u) => u.value === uB)!.channel_account_id).toBe(w.b.channelAccountId);
    for (const u of uids) expect(await effective(w.tenantId, u.customer_id)).toBe(customer);
    expect(s.conversations.map((c) => c.channel_account_id).sort()).toEqual(
      [w.a.channelAccountId, w.b.channelAccountId].sort(),
    );
    expect(await openConflicts(w.tenantId)).toBe(0);
  });

  it('2: a new UID on B with the phone of the uA customer joins it, no conflict', async () => {
    const w = await twoBranchFixture();
    const [uA, uB, p] = [uid(), uid(), phone()];
    await ingest(w.a, uA, found(null, p));
    await ingest(w.b, uB, found(null, p));
    expect(await conversationCustomer(w.b, uB)).toBe(await conversationCustomer(w.a, uA));
    expect(await openConflicts(w.tenantId)).toBe(0);
    const s = await snapshot(w.tenantId);
    expect(s.identities.filter((i) => i.kind === 'phone')).toHaveLength(1);
    expect(s.conversations).toHaveLength(2);
  });

  it('3: uA joined by phone and uB by the g of the same profile land on one customer', async () => {
    const w = await twoBranchFixture();
    const [uA, uB, p, g] = [uid(), uid(), phone(), gid()];
    const x = await phoneProfile(w.tenantId, p);
    await ingest(w.a, uA, found(g, p)); // the phone of x; g has no owner yet
    expect(await conversationCustomer(w.a, uA)).toBe(x);
    await ingest(w.b, uB, found(g)); // only g
    expect(await conversationCustomer(w.b, uB)).toBe(x);
    const s = await snapshot(w.tenantId);
    expect(s.customers.filter((c) => !c.merged).map((c) => c.id)).toEqual([x]);
    expect(s.globalIds).toEqual([{ global_id: g, customer_id: x }]);
    expect(await openConflicts(w.tenantId)).toBe(0);
  });

  it('4-5: phone and g on two profiles with appointments: a conflict, no merge; a re-lookup changes nothing', async () => {
    const w = await twoBranchFixture();
    const [uX, uY, uC, p, g] = [uid(), uid(), uid(), phone(), gid()];
    await ingest(w.a, uX, found(null, p));
    await ingest(w.a, uY, found(g));
    const x = await conversationCustomer(w.a, uX);
    const y = await conversationCustomer(w.a, uY);
    expect(x).not.toBe(y);
    await appointmentOf(w.a, x, 1);
    await appointmentOf(w.a, y, 2);
    const conflictsBefore = await openConflicts(w.tenantId);
    // Case 4: a new UID on B whose reply carries both the phone of x and the g of y.
    const replay = await ingest(w.b, uC, found(g, p));
    expect(await openConflicts(w.tenantId)).toBeGreaterThanOrEqual(conflictsBefore + 1);
    const s = await snapshot(w.tenantId);
    for (const id of [x, y])
      expect(s.customers.find((c) => c.id === id)).toMatchObject({ merged: null });
    expect([x, y]).toContain(await conversationCustomer(w.b, uC));
    expect(s.globalIds).toEqual([{ global_id: g, customer_id: y }]);
    // Case 5: the same zalo_msg_id again, then a profile sweep of uC with the same reply.
    const conflicts = await openConflicts(w.tenantId);
    expect(await replay.process(replay.record)).toEqual({ kind: 'ack' });
    await withTenant(w.tenantId, (tx) =>
      tx.execute(sql`UPDATE zalo_profile_lookups SET status = 'pending', attempts = 0,
        next_attempt_at = now() WHERE channel_account_id = ${w.b.channelAccountId} AND uid = ${uC}`),
    );
    await sweep(w.b, {
      status: 'found',
      phone: p,
      globalId: g,
      avatarUrl: null,
      displayName: null,
    });
    const after = await snapshot(w.tenantId);
    expect(after.messages).toEqual(s.messages);
    expect(after.identities).toEqual(s.identities);
    expect(after.customers).toEqual(s.customers);
    expect(after.globalIds).toEqual(s.globalIds);
    expect(await openConflicts(w.tenantId)).toBe(conflicts);
    expect(after.lookups.find((l) => l.uid === uC)!.status).not.toBe('pending');
  });

  it('6: the same UID string on A and on B never matches', async () => {
    const w = await twoBranchFixture();
    const u = uid();
    await ingest(w.a, u, null);
    await ingest(w.b, u, null);
    expect(await conversationCustomer(w.a, u)).not.toBe(await conversationCustomer(w.b, u));
    const s = await snapshot(w.tenantId);
    expect(s.customers.filter((c) => !c.merged)).toHaveLength(2);
    const uids = s.identities.filter((i) => i.kind === 'zalo_uid');
    expect(uids.map((i) => i.channel_account_id).sort()).toEqual(
      [w.a.channelAccountId, w.b.channelAccountId].sort(),
    );
  });

  it('7: the phone and g of a profile in another tenant never match', async () => {
    const w = await twoBranchFixture();
    const other = await twoBranchFixture();
    const [p, g] = [phone(), gid()];
    await ingest(other.a, uid(), found(g, p));
    const before = await snapshot(other.tenantId);
    expect(before.customers).toHaveLength(1);
    const uA = uid();
    await ingest(w.a, uA, found(g, p));
    const customer = await conversationCustomer(w.a, uA);
    expect(before.customers.map((c) => c.id)).not.toContain(customer);
    const s = await snapshot(w.tenantId);
    expect(s.customers.map((c) => c.id)).toEqual([customer]);
    expect(s.globalIds).toEqual([{ global_id: g, customer_id: customer }]);
    expect(await openConflicts(w.tenantId)).toBe(0);
    expect(await snapshot(other.tenantId)).toEqual(before);
  });

  it('8: no reply or an error reply (neither phone nor g): provisional profile, one pending lookup', async () => {
    for (const hint of [null, { reply: { status: 'error', code: 'timeout' } } as ProfileHint]) {
      const w = await twoBranchFixture();
      const u = uid();
      await ingest(w.b, u, hint);
      const s = await snapshot(w.tenantId);
      expect(s.customers).toMatchObject([{ provisional: true, merged: null }]);
      expect(s.lookups).toEqual([
        { channel_account_id: w.b.channelAccountId, uid: u, status: 'pending' },
      ]);
      expect(s.globalIds).toEqual([]);
      expect(s.identities.map((i) => i.kind)).toEqual(['zalo_uid']);
    }
  });
});
