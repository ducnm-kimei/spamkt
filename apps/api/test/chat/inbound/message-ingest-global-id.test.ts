// S15-14c (ADR 0003 M13, M17, M18; A17; CLAUDE.md invariants 1, 4, 5, 8): inbound messages use the
// globalId (g) of the inline profile reply. A new UID whose g already has an owner in the tenant
// joins that owner; no g, an error or a timeout keeps a provisional profile with a durable pending
// lookup. Real spa_app transactions, RLS, Redis streams and FakeChannel; only the provider reply is
// supplied by the test. Synthetic g and UIDs; g never reaches logs, outbox or audit.
import { Writable } from 'node:stream';
import { randomBytes } from 'node:crypto';
import { Redis } from 'ioredis';
import { type SQL, sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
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
import { withTenant, closeDatabase } from '../../../src/platform/db/index.js';
import { createChannelAccount } from '../../../src/modules/channel/channel-account.repository.js';
import {
  createIngestProcessor,
  type ProfileHint,
} from '../../../src/modules/channel/inbound/ingest.js';
import { createIngestLogger } from '../../../src/modules/channel/inbound/core-consumer.js';
import {
  createMessageHandler,
  createProfileLogger,
} from '../../../src/modules/chat/inbound/message-ingest.js';
import { createProfileHint } from '../../../src/modules/channel/inbound/profile-client.js';
import { processDueProfileLookups } from '../../../src/modules/channel/inbound/profile-sweep.js';
import {
  parseStreamRecord,
  type StreamRecord,
} from '../../../src/modules/channel/inbound/stream-record.js';
import { phoneBlindIndex } from '../../../src/modules/customer/customer-write.service.js';
import { CryptoService } from '../../../src/platform/crypto/crypto.service.js';
import { keyCheckValue } from '../../../src/platform/crypto/key-provider.js';
import { TenantKeyRepository } from '../../../src/platform/crypto/tenant-key.repository.js';
import { createTestTenant } from '../../support/tenant-fixture.js';
import { createTestStreams } from '../../support/zalo-stream.js';

// A real SQL error (division by zero, 22012) inside the g branch, switched on per test.
const failure = vi.hoisted(() => ({ insertGlobalId: false }));
vi.mock('../../../src/modules/customer/customer-global-id.js', async (importOriginal) => {
  const real =
    await importOriginal<typeof import('../../../src/modules/customer/customer-global-id.js')>();
  const { sql: q } = await import('drizzle-orm');
  return {
    ...real,
    insertGlobalId: async (...args: Parameters<typeof real.insertGlobalId>) => {
      if (failure.insertGlobalId) await args[0].execute(q`SELECT 1 / 0`);
      return real.insertGlobalId(...args);
    },
  };
});

const connection = {
  host: process.env.REDIS_HOST ?? 'redis',
  port: Number(process.env.REDIS_PORT ?? 6379),
  db: Number(process.env.REDIS_DB ?? 0),
  ...(process.env.REDIS_PASSWORD ? { password: process.env.REDIS_PASSWORD } : {}),
};
const redis = new Redis(connection);
redis.on('error', () => {
  /* Awaited commands report failures. */
});
const streamsList: ReturnType<typeof createTestStreams>[] = [];
const logs: string[] = [];
const globalIds: string[] = [];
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
const gid = () => {
  const g = `synthetic-gid-${uuidv7().replaceAll('-', '')}`;
  globalIds.push(g);
  return g;
};
const found = (globalId: string | null, phone: string | null = null): ProfileHint => ({
  reply: { status: 'found', phone, globalId, avatarUrl: null, displayName: null },
});

async function fixture(tenantId = '') {
  tenantId ||= await createTestTenant(`Global id ingest ${uuidv7()}`);
  const branchId = uuidv7();
  const userId = uuidv7();
  await withTenant(tenantId, async (tx) => {
    await tx.execute(sql`INSERT INTO branches (id, tenant_id, name)
      VALUES (${branchId}, ${tenantId}, ${`Branch ${branchId}`})`);
    await tx.execute(sql`INSERT INTO users (id, tenant_id, full_name, email, status)
      VALUES (${userId}, ${tenantId}, 'Owner', ${`${userId}@example.test`}, 'active')`);
  });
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
  fake.onEvent(async (event) => {
    if (event.type !== 'message') return;
    const raw = await streams.appendRaw(scope, {
      listener: 'message',
      payload: { data: { msgId: event.externalEventId } },
    });
    await streams.appendEvent(scope, event, raw);
  });
  return { ...scope, branchId, userId, fake };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;

function event(f: Fixture, uid = `uid-${uuidv7()}`): InboundMessage {
  return inboundMessageSchema.parse({
    type: 'message',
    tenantId: f.tenantId,
    channelAccountId: f.channelAccountId,
    externalEventId: uuidv7(),
    cliMsgId: null,
    threadType: 'user',
    threadId: uid,
    senderUid: uid,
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
async function messageRecord(f: Fixture, m: InboundMessage): Promise<StreamRecord> {
  await f.fake.inject(m);
  const [row] = await redis.xrevrange(
    zaloEventsStreamKey(f.channelAccountId),
    '+',
    '-',
    'COUNT',
    1,
  );
  const parsed = parseStreamRecord(zaloEventsStreamKey(f.channelAccountId), row![0], row![1]);
  if (!parsed.ok) throw new Error('FIXTURE_RECORD_INVALID');
  return parsed.record;
}
/** One message through the real ingest processor with a fixed inline profile reply. */
async function ingest(f: Fixture, hint: ProfileHint | null, m = event(f)) {
  const record = await messageRecord(f, m);
  const process = createIngestProcessor({ message: handler }, { profileHint: async () => hint });
  expect(await process(record)).toEqual({ kind: 'ack' });
  return { m, record, process };
}
/** The sweep of one account, answered through the real Redis profile protocol. */
async function sweep(f: Fixture, reply: ZaloProfileReply) {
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
const state = (tenantId: string) =>
  withTenant(tenantId, async (tx) => {
    const rows = async <T extends Record<string, unknown>>(query: SQL) =>
      (await tx.execute<T>(query)).rows;
    return {
      customers: await rows<{ id: string; merged: string | null; provisional: boolean }>(sql`
        SELECT id, merged_into_id AS merged, provisional FROM customers ORDER BY id`),
      uids: await rows<{ customer_id: string; channel_account_id: string; value: string }>(sql`
        SELECT customer_id, channel_account_id, value FROM customer_identities
        WHERE kind = 'zalo_uid'`),
      conversations: await rows<{ id: string; customer_id: string; channel_account_id: string }>(
        sql`SELECT id, customer_id, channel_account_id FROM conversations`,
      ),
      messages: await rows<{ conversation_id: string }>(sql`SELECT conversation_id FROM messages`),
      globalIds: await rows<{ global_id: string; customer_id: string }>(
        sql`SELECT global_id, customer_id FROM customer_global_ids`,
      ),
      lookups: await rows<{
        channel_account_id: string;
        uid: string;
        status: string;
        attempts: number;
        last_error: string | null;
        updated_at: string;
      }>(sql`SELECT channel_account_id, uid, status, attempts, last_error, updated_at::text
        FROM zalo_profile_lookups`),
      conflicts: await rows<{
        kind: string;
        customer_id: string;
        other_customer_id: string;
        status: string;
      }>(sql`SELECT kind, customer_id, other_customer_id, status FROM customer_identity_conflicts`),
      jobs: await rows<{ id: string }>(sql`SELECT id FROM outbox_events
        WHERE event_type = 'queue.job' AND payload->>'type' = 'channel.profile_sweep'`),
    };
  });
const live = (s: Awaited<ReturnType<typeof state>>) => s.customers.filter((c) => !c.merged);
/** A UID known before S15-09: customer + identity, no lookup row. */
async function knownUid(f: Fixture, uid: string) {
  const id = uuidv7();
  await withTenant(f.tenantId, async (tx) => {
    await tx.execute(sql`INSERT INTO customers (id, tenant_id, source)
      VALUES (${id}, ${f.tenantId}, 'zalo')`);
    await tx.execute(sql`INSERT INTO customer_identities
      (id, tenant_id, customer_id, kind, channel_account_id, value)
      VALUES (${uuidv7()}, ${f.tenantId}, ${id}, 'zalo_uid', ${f.channelAccountId}, ${uid})`);
  });
  return id;
}
async function appointmentOf(f: Fixture, customerId: string) {
  const serviceId = uuidv7();
  await withTenant(f.tenantId, async (tx) => {
    await tx.execute(sql`INSERT INTO services (id, tenant_id, name, duration_minutes, cleanup_minutes, resource_kind)
      VALUES (${serviceId}, ${f.tenantId}, 'Service', 30, 15, 'room')`);
    await tx.execute(sql`INSERT INTO branch_services (tenant_id, branch_id, service_id)
      VALUES (${f.tenantId}, ${f.branchId}, ${serviceId})`);
    await tx.execute(sql`INSERT INTO branch_performers (tenant_id, branch_id, user_id)
      VALUES (${f.tenantId}, ${f.branchId}, ${f.userId}) ON CONFLICT DO NOTHING`);
    await tx.execute(sql`INSERT INTO staff_skills (tenant_id, branch_id, user_id, service_id)
      VALUES (${f.tenantId}, ${f.branchId}, ${f.userId}, ${serviceId})`);
    await tx.execute(sql`INSERT INTO appointments (id, tenant_id, customer_id, branch_id, service_id,
      performer_user_id, starts_at, ends_at, blocked_until, status, source, created_by)
      VALUES (${uuidv7()}, ${f.tenantId}, ${customerId}, ${f.branchId}, ${serviceId}, ${f.userId},
        now() + interval '1 day', now() + interval '1 day 30 minutes',
        now() + interval '1 day 45 minutes', 'pending', 'staff', ${f.userId})`);
  });
}

afterEach(() => {
  failure.insertGlobalId = false;
  for (const g of globalIds) expect(logs.join('')).not.toContain(g);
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

describe('inbound globalId (S15-14c)', () => {
  it('two accounts receiving two UIDs with the same g concurrently share one profile', async () => {
    const a = await fixture();
    const b = await fixture(a.tenantId);
    const g = gid();
    await Promise.all([ingest(a, found(g)), ingest(b, found(g))]);
    const s = await state(a.tenantId);
    expect(s.customers).toHaveLength(1);
    expect(s.customers[0]!.provisional).toBe(true);
    expect(s.uids).toHaveLength(2);
    expect(new Set(s.uids.map((u) => u.channel_account_id))).toEqual(
      new Set([a.channelAccountId, b.channelAccountId]),
    );
    expect(s.uids.every((u) => u.customer_id === s.customers[0]!.id)).toBe(true);
    expect(s.conversations).toHaveLength(2);
    expect(s.conversations.every((c) => c.customer_id === s.customers[0]!.id)).toBe(true);
    expect(s.globalIds).toEqual([{ global_id: g, customer_id: s.customers[0]!.id }]);
    expect(s.messages).toHaveLength(2);
    expect(s.lookups.map((l) => l.status)).toEqual(['done', 'done']);
    expect(s.conflicts).toEqual([]);
  });

  it('different g values keep two profiles', async () => {
    const a = await fixture();
    const b = await fixture(a.tenantId);
    await ingest(a, found(gid()));
    await ingest(b, found(gid()));
    const s = await state(a.tenantId);
    expect(s.customers).toHaveLength(2);
    expect(s.globalIds).toHaveLength(2);
    expect(s.conflicts).toEqual([]);
  });

  it('the same g in another tenant never matches', async () => {
    const a = await fixture();
    const b = await fixture();
    const g = gid();
    await ingest(a, found(g));
    await ingest(b, found(g));
    for (const tenantId of [a.tenantId, b.tenantId]) {
      const s = await state(tenantId);
      expect(s.customers).toHaveLength(1);
      expect(s.globalIds).toEqual([{ global_id: g, customer_id: s.customers[0]!.id }]);
    }
    expect((await state(a.tenantId)).customers[0]!.id).not.toBe(
      (await state(b.tenantId)).customers[0]!.id,
    );
  });

  it('a replay of the same zalo_msg_id writes one message and one profile', async () => {
    const f = await fixture();
    const g = gid();
    const { record, process } = await ingest(f, found(g));
    expect(await process(record)).toEqual({ kind: 'ack' });
    const s = await state(f.tenantId);
    expect(s.messages).toHaveLength(1);
    expect(s.customers).toHaveLength(1);
    expect(s.globalIds).toHaveLength(1);
  });

  it.each([
    ['error', { reply: { status: 'error', code: 'timeout' } } as ProfileHint],
    ['no reply', null],
  ] as const)(
    'a %s hint keeps a provisional profile that the sweep merges into the g owner',
    async (_label, hint) => {
      const a = await fixture();
      const b = await fixture(a.tenantId);
      const g = gid();
      await ingest(a, hint);
      let s = await state(a.tenantId);
      expect(s.customers).toMatchObject([{ provisional: true, merged: null }]);
      expect(s.lookups).toMatchObject([{ status: 'pending', attempts: 0 }]);
      expect(s.jobs).toHaveLength(1);
      const temp = s.customers[0]!.id;
      await ingest(b, found(g));
      s = await state(a.tenantId);
      const owner = s.globalIds[0]!.customer_id;
      expect(owner).not.toBe(temp);
      await sweep(a, {
        status: 'found',
        phone: null,
        globalId: g,
        avatarUrl: null,
        displayName: null,
      });
      s = await state(a.tenantId);
      expect(s.customers).toEqual(
        expect.arrayContaining([expect.objectContaining({ id: temp, merged: owner })]),
      );
      expect(live(s).map((c) => c.id)).toEqual([owner]);
      expect(s.conversations).toHaveLength(2);
      expect(s.conversations.every((c) => c.customer_id === owner)).toBe(true);
      expect(s.messages).toHaveLength(2);
      expect(new Set(s.messages.map((m) => m.conversation_id))).toEqual(
        new Set(s.conversations.map((c) => c.id)),
      );
      expect(s.conflicts).toEqual([]);
      // g never reaches the outbox or the audit log (ids only), even after a system merge.
      const leaks = await withTenant(a.tenantId, (tx) =>
        tx.execute<{ n: number }>(sql`SELECT
          (SELECT count(*) FROM outbox_events o WHERE to_jsonb(o)::text LIKE ${`%${g}%`})::int
          + (SELECT count(*) FROM audit_logs l WHERE to_jsonb(l)::text LIKE ${`%${g}%`})::int AS n`),
      );
      expect(leaks.rows).toEqual([{ n: 0 }]);
      const merged = await withTenant(a.tenantId, (tx) =>
        tx.execute(sql`SELECT 1 FROM audit_logs WHERE action = 'customer.merged'`),
      );
      expect(merged.rows).toHaveLength(1);
    },
  );

  it('a provisional profile with an appointment is not merged: one open global_id conflict', async () => {
    const a = await fixture();
    const b = await fixture(a.tenantId);
    const g = gid();
    await ingest(a, { reply: { status: 'error', code: 'timeout' } });
    const temp = (await state(a.tenantId)).customers[0]!.id;
    await appointmentOf(a, temp);
    await ingest(b, found(g));
    const owner = (await state(a.tenantId)).globalIds[0]!.customer_id;
    await sweep(a, {
      status: 'found',
      phone: null,
      globalId: g,
      avatarUrl: null,
      displayName: null,
    });
    const s = await state(a.tenantId);
    expect(
      live(s)
        .map((c) => c.id)
        .sort(),
    ).toEqual([owner, temp].sort());
    expect(s.conflicts).toEqual([
      { kind: 'global_id', customer_id: temp, other_customer_id: owner, status: 'open' },
    ]);
    const conversation = s.conversations.find((c) => c.channel_account_id === a.channelAccountId);
    expect(conversation!.customer_id).toBe(temp);
  });

  it('a new UID on an account that already addresses the g owner gets its own profile and a conflict', async () => {
    const f = await fixture();
    const g = gid();
    await ingest(f, found(g));
    const owner = (await state(f.tenantId)).customers[0]!.id;
    await ingest(f, found(g));
    const s = await state(f.tenantId);
    expect(s.customers).toHaveLength(2);
    const other = s.customers.find((c) => c.id !== owner)!;
    expect(other.provisional).toBe(true);
    expect(s.globalIds).toEqual([{ global_id: g, customer_id: owner }]);
    expect(s.conflicts).toEqual([
      { kind: 'global_id', customer_id: other.id, other_customer_id: owner, status: 'open' },
    ]);
  });

  it('a known UID keeps its owner when the phone and g point at two other profiles', async () => {
    const a = await fixture();
    const b = await fixture(a.tenantId);
    const c = await fixture(a.tenantId);
    const phone = '+84912345678';
    const g = gid();
    const first = await ingest(a, { reply: { status: 'missing' } });
    const uidOwner = (await state(a.tenantId)).customers[0]!.id;
    await ingest(b, found(null, phone)); // the phone owner
    await ingest(c, found(g)); // the g owner
    let s = await state(a.tenantId);
    const phoneOwner = s.conversations.find(
      (x) => x.channel_account_id === b.channelAccountId,
    )!.customer_id;
    const gOwner = s.globalIds[0]!.customer_id;
    expect(new Set([uidOwner, phoneOwner, gOwner]).size).toBe(3);
    const lookupsBefore = s.lookups;
    await ingest(a, found(g, phone), { ...first.m, externalEventId: uuidv7() });
    s = await state(a.tenantId);
    expect(live(s)).toHaveLength(3);
    const conversation = s.conversations.find((x) => x.channel_account_id === a.channelAccountId)!;
    expect(conversation.customer_id).toBe(uidOwner);
    expect(s.uids.find((u) => u.channel_account_id === a.channelAccountId)!.customer_id).toBe(
      uidOwner,
    );
    expect(s.globalIds).toEqual([{ global_id: g, customer_id: gOwner }]);
    expect(s.conflicts).toEqual([
      { kind: 'phone', customer_id: uidOwner, other_customer_id: phoneOwner, status: 'open' },
    ]);
    expect(s.lookups).toEqual(lookupsBefore);
    expect(s.messages).toHaveLength(4);
  });

  it('a SQL error in the g branch still commits the message on a provisional profile', async () => {
    const f = await fixture();
    failure.insertGlobalId = true;
    await ingest(f, found(gid()));
    const s = await state(f.tenantId);
    expect(s.messages).toHaveLength(1);
    expect(s.customers).toMatchObject([{ provisional: true, merged: null }]);
    expect(s.uids).toHaveLength(1);
    expect(s.globalIds).toEqual([]);
    expect(s.lookups).toMatchObject([{ status: 'pending', attempts: 0 }]);
    expect(s.jobs).toHaveLength(1);
  });

  it('a known UID with a done lookup sends no profile request for three messages', async () => {
    const f = await fixture();
    const uid = `uid-${uuidv7()}`;
    await knownUid(f, uid);
    await withTenant(f.tenantId, (tx) =>
      tx.execute(sql`INSERT INTO zalo_profile_lookups (tenant_id, channel_account_id, uid, status)
        VALUES (${f.tenantId}, ${f.channelAccountId}, ${uid}, 'done')`),
    );
    const before = await state(f.tenantId);
    const process = createIngestProcessor(
      { message: handler },
      { profileHint: createProfileHint(redis, 1000) },
    );
    for (let i = 0; i < 3; i++)
      expect(await process(await messageRecord(f, event(f, uid)))).toEqual({ kind: 'ack' });
    expect(await redis.llen(zaloProfileCommandKey(f.channelAccountId))).toBe(0);
    const s = await state(f.tenantId);
    expect(s.lookups).toEqual(before.lookups);
    expect(s.jobs).toEqual([]);
    expect(s.messages).toHaveLength(3);
  });

  it('a UID known before S15-09 gets one pending lookup and one job, not one per message', async () => {
    const f = await fixture();
    const uid = `uid-${uuidv7()}`;
    const owner = await knownUid(f, uid);
    await ingest(f, null, event(f, uid));
    let s = await state(f.tenantId);
    expect(s.lookups).toMatchObject([{ uid, status: 'pending', attempts: 0 }]);
    expect(s.jobs).toHaveLength(1);
    const lookups = s.lookups;
    await ingest(f, null, event(f, uid));
    s = await state(f.tenantId);
    expect(s.lookups).toEqual(lookups);
    expect(s.jobs).toHaveLength(1);
    expect(s.customers.map((c) => c.id)).toEqual([owner]);
    expect(s.messages).toHaveLength(2);
  });

  it('a stranger lookup waiting for its slot runs now when they write, a claimed one is left alone', async () => {
    const f = await fixture();
    const waits = async (interval: string) => {
      const m = event(f);
      await ingest(f, null, m);
      await withTenant(f.tenantId, (tx) =>
        tx.execute(sql`UPDATE zalo_profile_lookups
          SET next_attempt_at = now() + ${interval}::interval WHERE uid = ${m.threadId}`),
      );
      await ingest(f, null, event(f, m.threadId));
      return withTenant(
        f.tenantId,
        async (tx) =>
          (
            await tx.execute<{ due: boolean }>(sql`SELECT next_attempt_at <= now() AS due
              FROM zalo_profile_lookups WHERE uid = ${m.threadId}`)
          ).rows[0]!.due,
      );
    };
    expect(await waits('5 hours')).toBe(true);
    expect(await waits('200 seconds')).toBe(false);
  });

  it('a looked-up phone of a CRM customer takes in the untouched zalo_sync stranger', async () => {
    const f = await fixture();
    const phone = `+8490${String(Math.floor(Math.random() * 1e7)).padStart(7, '0')}`;
    const known = uuidv7();
    const stranger = await withTenant(f.tenantId, async (tx) => {
      const id = uuidv7();
      const uid = `uid-${uuidv7()}`;
      await tx.execute(sql`INSERT INTO customers (id, tenant_id, source, provisional)
        VALUES (${id}, ${f.tenantId}, 'zalo_sync', true)`);
      await tx.execute(sql`INSERT INTO customer_identities
        (id, tenant_id, customer_id, kind, channel_account_id, value)
        VALUES (${uuidv7()}, ${f.tenantId}, ${id}, 'zalo_uid', ${f.channelAccountId}, ${uid})`);
      await tx.execute(sql`INSERT INTO zalo_profile_lookups
        (tenant_id, channel_account_id, uid, status)
        VALUES (${f.tenantId}, ${f.channelAccountId}, ${uid}, 'pending')`);
      await tx.execute(sql`INSERT INTO customers (id, tenant_id, source, full_name)
        VALUES (${known}, ${f.tenantId}, 'import', 'Known')`);
      await tx.execute(sql`INSERT INTO customer_identities
        (id, tenant_id, customer_id, kind, value, value_bidx) VALUES (${uuidv7()}, ${f.tenantId},
          ${known}, 'phone', ${phone}, ${await phoneBlindIndex(crypto, tx, f.tenantId, phone)})`);
      return id;
    });
    await sweep(f, found(gid(), phone)!.reply!);
    const state = await withTenant(
      f.tenantId,
      async (tx) =>
        (
          await tx.execute(sql`SELECT merged_into_id AS merged,
            (SELECT count(*)::int FROM customer_identity_conflicts) AS conflicts
            FROM customers WHERE id = ${stranger}`)
        ).rows,
    );
    expect(state).toEqual([{ merged: known, conflicts: 0 }]);
  });

  it('a failed backfill lookup returns to pending with attempts 0 on a new message', async () => {
    const f = await fixture();
    const uid = `uid-${uuidv7()}`;
    await knownUid(f, uid);
    await withTenant(f.tenantId, (tx) =>
      tx.execute(sql`INSERT INTO zalo_profile_lookups
        (tenant_id, channel_account_id, uid, status, attempts, last_error)
        VALUES (${f.tenantId}, ${f.channelAccountId}, ${uid}, 'failed', 10, 'global_id_backfill')`),
    );
    await ingest(f, null, event(f, uid));
    const s = await state(f.tenantId);
    expect(s.lookups).toMatchObject([{ status: 'pending', attempts: 0, last_error: null }]);
    expect(s.jobs).toHaveLength(1);
  });
});
