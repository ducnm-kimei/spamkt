// S7-07a: campaign.send for continuous campaign steps. Real Postgres/RLS, Redis and relay; only
// the gateway is fake. The rules clock is fixed at 10:00 VN two local days ahead, as in S6-09c.
import { createHash } from 'node:crypto';
import { Writable } from 'node:stream';
import type { INestApplicationContext } from '@nestjs/common';
import { createLogger } from '@spamkt/logger';
import {
  QUEUE_PREFIX,
  sendQueueName,
  sendResultSchema,
  ZALO_SEND_CLAIM_GATEWAY,
  effectiveCampaignSettings,
  zaloSendClaimKey,
  zaloSendCommandKey,
  zaloSendReplyKey,
  type ZaloSendRequest,
  zaloSendRequestSchema,
} from '@spamkt/shared';
import { eventually } from '@spamkt/shared/testing/eventually';
import { Queue } from 'bullmq';
import { sql } from 'drizzle-orm';
import { Redis } from 'ioredis';
import { v5 as uuidv5, v7 as uuidv7 } from 'uuid';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from 'vitest';
import { AuditWriter } from '../../src/modules/audit/audit-writer.js';
import { findLinkByDigest } from '../../src/modules/booking/public/public-booking.repository.js';
import { accountOfTenant } from '../../src/modules/channel/channel-account.repository.js';
import { evaluateCampaign } from '../../src/modules/campaign/campaign-outcome.repository.js';
import { advanceEnrollment } from '../../src/modules/campaign/campaign-step-feed.repository.js';
import {
  queueOutboundMessage,
  type SendAccess,
} from '../../src/modules/chat/send/outbound.repository.js';
import { createSendHandlers } from '../../src/modules/chat/send/send.processor.js';
import { verifiedScope } from '../../src/modules/rbac/scope-sql.js';
import {
  type ApiConfig,
  loadApiConfig,
  redisOptions,
} from '../../src/platform/config/config.module.js';
import {
  closeOutboxRelay,
  openDatabase,
  openOutboxRelay,
  relayBatch,
  withTenant,
} from '../../src/platform/db/index.js';
import { enqueue, type JobRunner, verifyAccount } from '../../src/platform/queue/index.js';
import {
  createWorker,
  SEND_QUEUES_KEY,
  startWorker,
} from '../../src/platform/queue/worker.module.js';
import { transitionWorld } from './campaign-transitions.fixture.js';

const env = { ...process.env, NODE_ENV: 'test', APP_ROLE: 'worker', LOG_LEVEL: 'debug' };
const config: ApiConfig = loadApiConfig(env);
const redis = new Redis({ ...redisOptions(config.redis), maxRetriesPerRequest: 1 });
redis.on('error', () => undefined);
const TIMING = { acceptMs: 300, resultMs: 900 };
const LONG = 60_000;
const MIN = 60_000;
const LOCAL_DAY = new Date(Date.now() + 7 * 3_600_000 + 2 * 86_400_000).toISOString().slice(0, 10);
const at = (hm: string) => Date.parse(`${LOCAL_DAY}T${hm}:00+07:00`);
const dayAt = (offset: number, hm: string) => at(hm) + offset * 86_400_000;
const NOW = at('10:00');
const NIGHT = at('21:00');
const DAY_MS = 86_400_000;
const CANARY = `STEP-${uuidv7().replace(/[0-9a-f]/gi, (digit) =>
  String.fromCharCode(97 + Number.parseInt(digit, 16)),
)}`;

let raw = '';
const destination = new Writable({
  write(chunk: Buffer, _encoding, done) {
    raw += chunk.toString();
    done();
  },
});
const secrets: string[] = [];
let w: Awaited<ReturnType<typeof transitionWorld>>;
let app: INestApplicationContext | undefined;
const gateways: { stop(): Promise<void> }[] = [];
const keys = new Set<string>();

const rateKey = (account: string, set: string) => `spamkt:send-rate:${account}:${set}`;
const campaignKey = (account: string) => rateKey(account, 'all:campaign:stranger');
const limiterKeys = (account: string) => [
  rateKey(account, 'all'),
  rateKey(account, 'bulk'),
  rateKey(account, 'next'),
  campaignKey(account),
];
const ownKeys = (account: string, ext: string) => {
  for (let attempt = 0; attempt < 10; attempt += 1) {
    keys.add(zaloSendClaimKey(account, ext, attempt));
    keys.add(zaloSendReplyKey(account, ext, attempt));
  }
};

async function drain(): Promise<void> {
  for (;;) {
    const { claimed } = await relayBatch(100, async (events) => ({
      published: events.map((e) => e.id),
    }));
    if (claimed === 0) return;
  }
}
// A test that outlives its timeout keeps running; `epoch` ends its worker starts at the next
// afterEach so it cannot start a worker (and send commands) inside a later test.
let epoch = 0;
let closing: Promise<void> = Promise.resolve();
function stopWorker(): Promise<void> {
  const current = app;
  app = undefined;
  // Chain on the close in flight: a second caller waits for the teardown instead of racing it.
  closing = closing
    .catch(() => undefined)
    .then(async () => {
      if (!current) return;
      await current.close();
      openDatabase();
      openOutboxRelay();
    });
  return closing;
}
async function startSendWorker() {
  const mine = epoch;
  await stopWorker();
  const created = await createWorker(config, createLogger('debug', destination), {
    ingest: false,
    registrations: [],
    send: { limits: {}, timing: TIMING },
    relay: { idleMs: 50, backoffMs: [50, 200] },
    destination,
  });
  if (mine !== epoch) {
    // Stale: close only this worker (never `app`, which a later test may own).
    closing = closing
      .catch(() => undefined)
      .then(async () => {
        await created.close();
        openDatabase();
        openOutboxRelay();
      });
    await closing;
    throw new Error('the test ended before its worker started');
  }
  app = created;
  await startWorker(created);
  if (mine !== epoch) {
    await stopWorker();
    throw new Error('the test ended while its worker started');
  }
}

beforeAll(async () => {
  w = await transitionWorld();
  openOutboxRelay();
  await w.exec(
    `UPDATE tenants SET settings = jsonb_set(COALESCE(settings, '{}'::jsonb), '{booking}',
       COALESCE(settings->'booking', '{}'::jsonb) || '{"publicEnabled": true}'::jsonb)
     WHERE id = $1`,
    [w.tenant],
  );
  await w.exec(
    `UPDATE tenants SET settings = jsonb_set(COALESCE(settings, '{}'::jsonb), '{campaign}',
       COALESCE(settings->'campaign', '{}'::jsonb) ||
       '{"sendWindowStart":"08:00","sendWindowEnd":"20:00","maxPerCustomer7d":2}'::jsonb)
     WHERE id = $1`,
    [w.tenant],
  );
}, LONG);
beforeEach(async () => {
  await redis.del(...limiterKeys(w.accA));
});
afterEach(async () => {
  epoch += 1;
  await stopWorker();
  for (const gateway of gateways.splice(0)) await gateway.stop();
  await redis.del(...limiterKeys(w.accA), zaloSendCommandKey(w.accA));
  if (keys.size) await redis.del(...keys);
  keys.clear();
  for (const secret of secrets) expect(raw).not.toContain(secret);
});
afterAll(async () => {
  await stopWorker();
  redis.disconnect();
  await closeOutboxRelay();
  await w?.close();
});

function gateway() {
  const conn = new Redis({ ...redisOptions(config.redis), maxRetriesPerRequest: null });
  conn.on('error', () => undefined);
  const commands: ZaloSendRequest[] = [];
  let stopped = false;
  const loop = (async () => {
    while (!stopped) {
      const popped = await conn.brpop(zaloSendCommandKey(w.accA), 1).catch(() => null);
      if (!popped) continue;
      const request = zaloSendRequestSchema.parse(JSON.parse(popped[1]));
      const { command, attempt } = request;
      const claim = zaloSendClaimKey(w.accA, command.externalMessageId, attempt);
      if ((await redis.set(claim, ZALO_SEND_CLAIM_GATEWAY, 'EX', 600, 'NX')) !== 'OK') continue;
      commands.push(request);
      const sent = sendResultSchema.parse({
        status: 'sent',
        tenantId: command.tenantId,
        channelAccountId: command.channelAccountId,
        externalMessageId: command.externalMessageId,
        externalEventId: uuidv7(),
        cliMsgId: null,
        sentAt: new Date().toISOString(),
      });
      await redis.set(
        zaloSendReplyKey(w.accA, command.externalMessageId, attempt),
        JSON.stringify(sent),
        'EX',
        600,
      );
    }
  })();
  const handle = {
    commands,
    async stop() {
      stopped = true;
      await loop;
      conn.disconnect();
    },
  };
  gateways.push(handle);
  return handle;
}

async function run(
  recipientId: string,
  opts: { now?: number; tenantId?: string; addedAt?: number; failFirst?: boolean } = {},
): Promise<{ delay: number } | null> {
  const handlers = createSendHandlers({
    connect: () => new Redis({ ...redisOptions(config.redis), maxRetriesPerRequest: 1 }),
    timing: TIMING,
    campaignNow: () => opts.now ?? NOW,
  });
  const runner = handlers.handlers['campaign.send']?.[1] as JobRunner;
  let fail = opts.failFirst === true;
  try {
    await runner.run(
      { recipientId },
      {
        tenantId: opts.tenantId ?? w.tenant,
        jobId: uuidv7(),
        channelAccountId: w.accA,
        addedAt: opts.addedAt ?? Date.now(),
        inTenant: (fn) => {
          if (!fail) return withTenant(opts.tenantId ?? w.tenant, fn);
          fail = false;
          return Promise.reject(new Error('TEST_DB_DOWN'));
        },
        delay: async (ms) => {
          throw Object.assign(new Error('TEST_DELAYED'), { ms });
        },
        rateLimit: async (ms) => {
          throw Object.assign(new Error('TEST_RATE_LIMITED'), { ms });
        },
      },
    );
  } catch (error) {
    if (error instanceof Error && 'ms' in error && typeof error.ms === 'number')
      return { delay: error.ms };
    throw error;
  } finally {
    await handlers.close();
  }
  return null;
}

type Fixture = {
  campaignId: string;
  customerId: string;
  conversationId: string;
  enrollmentId: string;
  recipientId: string;
  externalMessageId: string;
};
type FixtureOptions = {
  steps?: { delayDays: number; template: string }[];
  stepNo?: number;
  dueAt?: number;
  now?: number;
  endsAt?: number | null;
  status?: string;
  enrollmentStatus?: string;
  stopReason?: string | null;
  triggerType?: string;
  sourceKey?: string;
};

async function target(options: FixtureOptions = {}): Promise<Fixture> {
  const campaignId = uuidv7();
  const enrollmentId = uuidv7();
  const customerId = uuidv7();
  const conversationId = uuidv7();
  const recipientId = uuidv7();
  const stepNo = options.stepNo ?? 2;
  const sourceKey = options.sourceKey ?? 'customer';
  const triggerType = options.triggerType ?? 'new_customer';
  const dueAt = options.dueAt ?? (options.now ?? NOW) - 60 * MIN;
  const steps = options.steps ?? [
    { delayDays: 0, template: `Step 1 ${CANARY} {ten_khach}` },
    { delayDays: 1, template: `Step 2 ${CANARY} {co_so}` },
    { delayDays: 2, template: `Step 3 ${CANARY} {link_dat_lich}` },
  ];
  const templateCanaries = steps.map((step) => step.template.replace(/\{[a-z_]+\}/g, '').trim());
  secrets.push(...templateCanaries);
  const customerName = `Canary ${customerId}`;
  secrets.push(customerName);
  // This fixture exercises send rules unrelated to segment membership. An empty snapshot matches
  // every active profile; enrollment-stop tests provide restrictive snapshots for left_segment.
  const filter = {};
  const tenantSettings = await w.rows<{ campaignRules: unknown }>(sql`SELECT
    settings->'campaign' AS "campaignRules" FROM tenants WHERE id = ${w.tenant}::uuid`);
  const rules = effectiveCampaignSettings(tenantSettings[0]?.campaignRules);
  const endsAt =
    options.endsAt === undefined
      ? new Date(NOW + 30 * DAY_MS).toISOString()
      : new Date(options.endsAt ?? NOW + 30 * DAY_MS).toISOString();
  await w.exec(
    `INSERT INTO campaigns (id, tenant_id, branch_id, channel_account_id, kind, name, status,
       segment_id, template, trigger, steps, starts_at, ends_at, link_origin, created_by,
       filter_snapshot, filter_version, rules_snapshot, approved_by, approved_at,
       edited_since_approval)
     VALUES ($1, $2, $3, $4, $17, $5, $6, $7, NULL, $8::jsonb, $9::jsonb,
       $10::timestamptz, $11::timestamptz, $12, $13, $14::jsonb, 1, $15::jsonb, $16,
       $10::timestamptz, false)`,
    [
      campaignId,
      w.tenant,
      w.A,
      w.accA,
      `Continuous ${campaignId}`,
      'running',
      w.segA,
      JSON.stringify(
        triggerType === 'birthday'
          ? { type: triggerType }
          : triggerType === 'reactivation'
            ? { type: triggerType, inactiveDays: 60 }
            : { type: triggerType, delayMinutes: 60 },
      ),
      JSON.stringify(steps),
      new Date(NOW - 30 * DAY_MS).toISOString(),
      endsAt,
      'https://demo.spa.localhost',
      w.actors.ma.userId,
      JSON.stringify(filter),
      JSON.stringify(rules),
      w.actors.owner.userId,
      triggerType === 'reactivation' ? 'reactivation' : 'drip',
    ],
  );
  if (options.status !== undefined && options.status !== 'running')
    await w.force(campaignId, options.status);
  // A running campaign must have an end date (campaigns_ends_at), so clear it after the status moves.
  if (options.endsAt === null)
    await w.exec('UPDATE campaigns SET ends_at = NULL WHERE id = $1', [campaignId]);
  await withTenant(w.tenant, async (tx) => {
    await tx.execute(sql`INSERT INTO customers (id, tenant_id, source, full_name)
      VALUES (${customerId}, ${w.tenant}, 'manual', ${customerName})`);
    await tx.execute(sql`INSERT INTO conversations (id, tenant_id, branch_id, channel_account_id,
        customer_id, thread_type, thread_id, status, status_at, last_message_at, last_message_id)
      VALUES (${conversationId}, ${w.tenant}, ${w.A}, ${w.accA}, ${customerId}, 'user',
        ${`thr-${uuidv7()}`}, 'done', now() - interval '3 days', now() - interval '3 days', ${uuidv7()})`);
    await tx.execute(sql`INSERT INTO campaign_enrollments (id, tenant_id, campaign_id, customer_id,
        source_key, trigger_type, anchor_at, status, stop_reason, current_step, ended_at)
      VALUES (${enrollmentId}, ${w.tenant}, ${campaignId}, ${customerId}, ${sourceKey},
        ${triggerType}, ${new Date(dueAt).toISOString()}::timestamptz,
        ${options.enrollmentStatus ?? 'active'}, ${options.stopReason ?? null},
        ${Math.max(1, stepNo - 1)},
        CASE WHEN ${options.enrollmentStatus ?? 'active'} <> 'active' THEN clock_timestamp() END)`);
    await tx.execute(sql`INSERT INTO campaign_recipients (id, tenant_id, campaign_id,
        channel_account_id, customer_id, conversation_id, status, enrollment_id, step_no, due_at,
        queued_at)
      VALUES (${recipientId}, ${w.tenant}, ${campaignId}, ${w.accA}, ${customerId},
        ${conversationId}, 'queued', ${enrollmentId}, ${stepNo},
        ${new Date(dueAt).toISOString()}::timestamptz, now())`);
  });
  const externalMessageId = uuidv5(
    `${campaignId.toLowerCase()}/${enrollmentId.toLowerCase()}/${stepNo}`,
    uuidv5.URL,
  ).toLowerCase();
  ownKeys(w.accA, externalMessageId);
  return { campaignId, customerId, conversationId, enrollmentId, recipientId, externalMessageId };
}

const recipient = async (id: string, tenant = w.tenant) =>
  withTenant(tenant, async (tx) => {
    const { rows } = await tx.execute<{
      status: string;
      reason: string | null;
      messageId: string | null;
      queuedAt: string | null;
    }>(sql`SELECT status, reason_code AS reason, message_id::text AS "messageId",
        queued_at::text AS "queuedAt" FROM campaign_recipients WHERE id = ${id}::uuid`);
    return rows[0];
  });
const messagesOf = (conversationId: string) =>
  w.rows<{
    id: string;
    text: string;
    ext: string;
    status: string;
  }>(sql`SELECT id::text AS id, text, external_message_id::text AS ext, send_status AS status
    FROM messages WHERE conversation_id = ${conversationId}::uuid AND direction = 'outbound'`);

it('sends step 2 with its template and deterministic enrollment-step key', async () => {
  const gw = gateway();
  const t = await target();
  expect(await run(t.recipientId)).toBeNull();
  expect(gw.commands).toHaveLength(1);
  expect(gw.commands[0]!.command.externalMessageId).toBe(t.externalMessageId);
  expect((await messagesOf(t.conversationId))[0]).toMatchObject({
    ext: t.externalMessageId,
    status: 'sent',
  });
  expect((await messagesOf(t.conversationId))[0]!.text).toContain(`Step 2 ${CANARY}`);
  expect(await recipient(t.recipientId)).toMatchObject({
    status: 'sent',
    messageId: expect.any(String),
  });
});

it('keeps the broadcast UUID key unchanged', async () => {
  const gw = gateway();
  const c = await w.create('ma');
  await w.force(c.id, 'running');
  const customerId = uuidv7();
  const conversationId = uuidv7();
  const recipientId = uuidv7();
  secrets.push('Broadcast canary');
  await withTenant(w.tenant, async (tx) => {
    await tx.execute(sql`INSERT INTO customers (id, tenant_id, source, full_name)
      VALUES (${customerId}, ${w.tenant}, 'manual', 'Broadcast canary')`);
    await tx.execute(sql`INSERT INTO conversations (id, tenant_id, branch_id, channel_account_id,
        customer_id, thread_type, thread_id, status, status_at, last_message_at, last_message_id)
      VALUES (${conversationId}, ${w.tenant}, ${w.A}, ${w.accA}, ${customerId}, 'user',
        ${`thr-${uuidv7()}`}, 'done', now() - interval '3 days', now() - interval '3 days', ${uuidv7()})`);
    await tx.execute(sql`INSERT INTO campaign_recipients (id, tenant_id, campaign_id,
        channel_account_id, customer_id, conversation_id, status, queued_at)
      VALUES (${recipientId}, ${w.tenant}, ${c.id}, ${w.accA}, ${customerId}, ${conversationId},
        'queued', now())`);
  });
  const ext = uuidv5(`${c.id}/${customerId}`, uuidv5.URL).toLowerCase();
  ownKeys(w.accA, ext);
  expect(await run(recipientId)).toBeNull();
  expect(gw.commands[0]!.command.externalMessageId).toBe(ext);
});

it('creates a campaign booking link for a step and public lookup rejects revoked or expired links', async () => {
  const gw = gateway();
  const t = await target({ stepNo: 3 });
  await w.exec(`UPDATE campaigns SET link_origin = $2 WHERE id = $1`, [
    t.campaignId,
    'https://demo.spa.localhost',
  ]);
  expect(await run(t.recipientId)).toBeNull();
  expect(gw.commands).toHaveLength(1);
  const [message] = await messagesOf(t.conversationId);
  const token = message!.text.match(/\/dat-lich\/([A-Za-z0-9_-]{43})/)?.[1];
  expect(token).toBeDefined();
  const digest = createHash('sha256').update(Buffer.from(token!, 'base64url')).digest();
  const links = await w.rows<{ id: string; campaign: string; createdBy: string }>(sql`
    SELECT id::text AS id, campaign_id::text AS campaign, created_by::text AS "createdBy"
    FROM booking_links WHERE customer_id = ${t.customerId}::uuid`);
  expect(links).toEqual([
    { id: expect.any(String), campaign: t.campaignId, createdBy: w.actors.ma.userId },
  ]);
  expect(await withTenant(w.tenant, (tx) => findLinkByDigest(tx, digest))).toBeDefined();
  await w.exec(`UPDATE booking_links SET revoked_at = now() WHERE id = $1`, [links[0]!.id]);
  expect(await withTenant(w.tenant, (tx) => findLinkByDigest(tx, digest))).toBeUndefined();
  await w.exec(
    `UPDATE booking_links SET revoked_at = NULL, expires_at = now() - interval '1 ms'
    WHERE id = $1`,
    [links[0]!.id],
  );
  expect(await withTenant(w.tenant, (tx) => findLinkByDigest(tx, digest))).toBeUndefined();
});

it.each([
  ['completed', 'campaign_ended'],
  ['cancelled', 'campaign_cancelled'],
] as const)('a continuous campaign %s result is skipped as %s', async (status, reason) => {
  const gw = gateway();
  const t = await target({ status });
  expect(await run(t.recipientId)).toBeNull();
  expect(await recipient(t.recipientId)).toMatchObject({
    status: 'skipped',
    reason,
    messageId: null,
  });
  expect(gw.commands).toHaveLength(0);
});

it('broadcast completed retains campaign_completed', async () => {
  const gw = gateway();
  const c = await w.create('ma');
  await w.force(c.id, 'completed');
  const customerId = uuidv7();
  const conversationId = uuidv7();
  const recipientId = uuidv7();
  await withTenant(w.tenant, async (tx) => {
    await tx.execute(sql`INSERT INTO customers (id, tenant_id, source, full_name)
      VALUES (${customerId}, ${w.tenant}, 'manual', 'Broadcast complete canary')`);
    await tx.execute(sql`INSERT INTO conversations (id, tenant_id, branch_id, channel_account_id,
        customer_id, thread_type, thread_id, status, status_at, last_message_at, last_message_id)
      VALUES (${conversationId}, ${w.tenant}, ${w.A}, ${w.accA}, ${customerId}, 'user',
        ${`thr-${uuidv7()}`}, 'done', now() - interval '3 days', now() - interval '3 days', ${uuidv7()})`);
    await tx.execute(sql`INSERT INTO campaign_recipients (id, tenant_id, campaign_id,
        channel_account_id, customer_id, conversation_id, status, queued_at)
      VALUES (${recipientId}, ${w.tenant}, ${c.id}, ${w.accA}, ${customerId}, ${conversationId},
        'queued', now())`);
  });
  expect(await run(recipientId)).toBeNull();
  expect(await recipient(recipientId)).toMatchObject({
    status: 'skipped',
    reason: 'campaign_completed',
  });
  expect(gw.commands).toHaveLength(0);
});

it.each(['paused', 'auto_paused', 'pending_approval'] as const)(
  'returns queued step to pending when campaign is %s',
  async (status) => {
    const gw = gateway();
    const t = await target({ status });
    expect(await run(t.recipientId)).toBeNull();
    expect(await recipient(t.recipientId)).toMatchObject({ status: 'pending', queuedAt: null });
    expect(gw.commands).toHaveLength(0);
  },
);

it.each([
  [NOW, 'campaign_ended', false],
  [NOW + 1, null, true],
] as const)('honors the campaign end boundary at %s', async (endsAt, reason, sends) => {
  const gw = gateway();
  const t = await target({ endsAt });
  expect(await run(t.recipientId)).toBeNull();
  if (sends) {
    expect(gw.commands).toHaveLength(1);
    expect(await recipient(t.recipientId)).toMatchObject({ status: 'sent' });
  } else {
    expect(gw.commands).toHaveLength(0);
    expect(await recipient(t.recipientId)).toMatchObject({ status: 'skipped', reason });
  }
});

it('uses an enrollment stop reason instead of sending', async () => {
  const gw = gateway();
  const t = await target({ enrollmentStatus: 'stopped', stopReason: 'replied' });
  expect(await run(t.recipientId)).toBeNull();
  expect(await recipient(t.recipientId)).toMatchObject({ status: 'skipped', reason: 'replied' });
  expect(gw.commands).toHaveLength(0);
});

it('a customer reply after queueing stops the enrollment before the fake gateway sees a command', async () => {
  const gw = gateway();
  const t = await target({ stepNo: 2 });
  const messageId = uuidv7();
  const repliedAt = NOW + 1;
  await withTenant(w.tenant, async (tx) => {
    await tx.execute(sql`UPDATE campaign_enrollments SET current_step = 2
      WHERE id = ${t.enrollmentId}::uuid`);
    await tx.execute(sql`INSERT INTO campaign_recipients (id, tenant_id, campaign_id,
      channel_account_id, customer_id, conversation_id, status, enrollment_id, step_no, due_at,
      queued_at, decided_at, message_id, message_sent_at)
      VALUES (${uuidv7()}, ${w.tenant}, ${t.campaignId}, ${w.accA}, ${t.customerId},
        ${t.conversationId}, 'sent', ${t.enrollmentId}, 1,
        ${new Date(NOW - MIN).toISOString()}::timestamptz,
        ${new Date(NOW - MIN).toISOString()}::timestamptz,
        ${new Date(NOW - MIN).toISOString()}::timestamptz, ${uuidv7()},
        ${new Date(NOW - MIN).toISOString()}::timestamptz)`);
    await tx.execute(sql`INSERT INTO messages (id, tenant_id, sent_at, conversation_id,
      channel_account_id, direction, origin, msg_type, content_kind, text, zalo_msg_id, received_at)
      VALUES (${messageId}, ${w.tenant}, ${new Date(repliedAt).toISOString()}::timestamptz,
        ${t.conversationId}, ${w.accA}, 'inbound', 'customer', 'webchat', 'text', 'Reply',
        ${uuidv7()}, ${new Date(repliedAt).toISOString()}::timestamptz)`);
  });
  expect(await run(t.recipientId, { now: repliedAt + 1 })).toBeNull();
  expect(await recipient(t.recipientId)).toMatchObject({ status: 'skipped', reason: 'replied' });
  expect(
    await w.rows(sql`SELECT status, stop_reason AS reason FROM campaign_enrollments
      WHERE id = ${t.enrollmentId}::uuid`),
  ).toEqual([{ status: 'stopped', reason: 'replied' }]);
  expect(await messagesOf(t.conversationId)).toEqual([]);
  expect(gw.commands).toHaveLength(0);
});

it('skips a completed enrollment as campaign_ended', async () => {
  const gw = gateway();
  const t = await target({ enrollmentStatus: 'completed' });
  expect(await run(t.recipientId)).toBeNull();
  expect(await recipient(t.recipientId)).toMatchObject({
    status: 'skipped',
    reason: 'campaign_ended',
  });
  expect(gw.commands).toHaveLength(0);
});

it('defers a draft continuous campaign with no end date', async () => {
  const gw = gateway();
  const t = await target({ status: 'draft', endsAt: null });
  expect(await run(t.recipientId)).toBeNull();
  const r = await recipient(t.recipientId);
  expect(r).toMatchObject({ status: 'pending', queuedAt: null });
  expect(r?.reason).not.toBe('campaign_ended');
  expect(gw.commands).toHaveLength(0);
});

it('skips a step removed by campaign edits', async () => {
  const gw = gateway();
  const t = await target({
    stepNo: 3,
    steps: [
      { delayDays: 0, template: 'First' },
      { delayDays: 1, template: 'Second' },
    ],
  });
  expect(await run(t.recipientId)).toBeNull();
  expect(await recipient(t.recipientId)).toMatchObject({
    status: 'skipped',
    reason: 'steps_changed',
  });
  expect(gw.commands).toHaveLength(0);
});

it.each([
  [NOW - DAY_MS, 'sent'],
  [NOW - DAY_MS - 1, 'expired'],
] as const)('applies the 24-hour step lateness boundary for dueAt %s', async (dueAt, result) => {
  const gw = gateway();
  const t = await target({ dueAt });
  expect(await run(t.recipientId)).toBeNull();
  if (result === 'sent') {
    expect(gw.commands).toHaveLength(1);
    expect(await recipient(t.recipientId)).toMatchObject({ status: 'sent' });
  } else {
    expect(gw.commands).toHaveLength(0);
    expect(await recipient(t.recipientId)).toMatchObject({ status: 'skipped', reason: 'expired' });
  }
});

it('send_expired wins when the queued job has exceeded its own 24-hour limit', async () => {
  const gw = gateway();
  const t = await target({ dueAt: NOW - 30 * 60 * MIN });
  await w.exec(
    `UPDATE campaign_recipients SET queued_at = now() - interval '25 hours' WHERE id = $1`,
    [t.recipientId],
  );
  expect(await run(t.recipientId)).toBeNull();
  expect(await recipient(t.recipientId)).toMatchObject({
    status: 'skipped',
    reason: 'send_expired',
  });
  expect(gw.commands).toHaveLength(0);
});

it('defers a due step outside the VN send window without making a message', async () => {
  const gw = gateway();
  const t = await target({ dueAt: at('20:30') });
  expect(await run(t.recipientId, { now: NIGHT })).toBeNull();
  expect(await recipient(t.recipientId)).toMatchObject({ status: 'pending', messageId: null });
  expect(gw.commands).toHaveLength(0);
});

it('does not send a birthday first step on the day after its due date', async () => {
  const gw = gateway();
  const dueAt = dayAt(-1, '23:30');
  const now = dayAt(0, '08:00');
  const t = await target({
    stepNo: 1,
    dueAt,
    now,
    triggerType: 'birthday',
    sourceKey: 'birthday:2026',
  });
  expect(await run(t.recipientId, { now })).toBeNull();
  expect(await recipient(t.recipientId)).toMatchObject({ status: 'skipped', reason: 'expired' });
  expect(gw.commands).toHaveLength(0);
});

it('skips a kept profile step already sent in a merged lineage and sends its later step', async () => {
  const gw = gateway();
  const first = await target({
    stepNo: 1,
    steps: [
      { delayDays: 0, template: `Step 1 ${CANARY} {ten_khach}` },
      { delayDays: 0, template: `Step 2 ${CANARY} {co_so}` },
      { delayDays: 0, template: `Step 3 ${CANARY} {link_dat_lich}` },
    ],
  });
  const child = uuidv7();
  await withTenant(w.tenant, async (tx) => {
    await tx.execute(sql`INSERT INTO customers (id, tenant_id, source, full_name,
        merged_into_id, merged_at)
      VALUES (${child}, ${w.tenant}, 'manual', 'Prior child', ${first.customerId}, now())`);
    const childEnrollment = uuidv7();
    await tx.execute(sql`INSERT INTO campaign_enrollments (id, tenant_id, campaign_id, customer_id,
        source_key, trigger_type, anchor_at, status, current_step)
      VALUES (${childEnrollment}, ${w.tenant}, ${first.campaignId}, ${child}, 'customer',
        'new_customer', now() - interval '2 days', 'active', 1)`);
    await tx.execute(sql`INSERT INTO campaign_recipients (id, tenant_id, campaign_id,
        channel_account_id, customer_id, conversation_id, status, enrollment_id, step_no,
        due_at, queued_at, message_id, message_sent_at, decided_at)
      VALUES (${uuidv7()}, ${w.tenant}, ${first.campaignId}, ${w.accA}, ${child},
        ${first.conversationId}, 'sent', ${childEnrollment}, 1, now(), now(), ${uuidv7()}, now(), now())`);
  });
  expect(await run(first.recipientId)).toBeNull();
  expect(await recipient(first.recipientId)).toMatchObject({
    status: 'skipped',
    reason: 'merged',
    messageId: null,
  });
  // The duplicate step is skipped, but the kept enrollment remains active.
  expect(
    await w.rows(sql`SELECT status, stop_reason AS reason FROM campaign_enrollments
      WHERE id = ${first.enrollmentId}::uuid`),
  ).toEqual([{ status: 'active', reason: null }]);
  expect(gw.commands).toHaveLength(0);

  expect(
    await withTenant(w.tenant, (tx) =>
      advanceEnrollment(tx, {
        campaignId: first.campaignId,
        enrollmentId: first.enrollmentId,
        now: NOW,
      }),
    ),
  ).toBe('created');
  const next = (
    await w.rows<{ id: string }>(sql`SELECT id::text AS id FROM campaign_recipients
      WHERE enrollment_id = ${first.enrollmentId}::uuid AND step_no = 2`)
  )[0]!.id;
  const nextExternalMessageId = uuidv5(
    `${first.campaignId.toLowerCase()}/${first.enrollmentId.toLowerCase()}/2`,
    uuidv5.URL,
  ).toLowerCase();
  ownKeys(w.accA, nextExternalMessageId);
  await w.exec(
    `UPDATE campaign_recipients SET conversation_id = $2, status = 'queued', queued_at = now()
     WHERE id = $1`,
    [next, first.conversationId],
  );
  expect(await run(next)).toBeNull();
  expect(await recipient(next)).toMatchObject({ status: 'sent' });
  expect(gw.commands).toHaveLength(1);
  expect(gw.commands[0]!.command.externalMessageId).toBe(nextExternalMessageId);
});

it('sends a birthday enrollment after a prior year reached a merged profile outside seven days', async () => {
  const birthday = await target({ stepNo: 1, sourceKey: 'birthday:2026', triggerType: 'birthday' });
  const oldBirthdayCustomer = uuidv7();
  const oldBirthday = uuidv7();
  const oldSentAt = new Date(NOW - 365 * DAY_MS).toISOString();
  await withTenant(w.tenant, async (tx) => {
    await tx.execute(sql`INSERT INTO customers (id, tenant_id, source, full_name,
        merged_into_id, merged_at)
      VALUES (${oldBirthdayCustomer}, ${w.tenant}, 'manual', 'Prior birthday profile',
        ${birthday.customerId}, now())`);
    await tx.execute(sql`INSERT INTO campaign_enrollments (id, tenant_id, campaign_id,
        customer_id, source_key, trigger_type, anchor_at, status, current_step)
      VALUES (${oldBirthday}, ${w.tenant}, ${birthday.campaignId}, ${oldBirthdayCustomer},
        'birthday:2025', 'birthday', now() - interval '1 year', 'active', 1)`);
    await tx.execute(sql`INSERT INTO campaign_recipients (id, tenant_id, campaign_id,
        channel_account_id, customer_id, conversation_id, status, enrollment_id, step_no, due_at,
        queued_at, message_id, message_sent_at, decided_at)
      VALUES (${uuidv7()}, ${w.tenant}, ${birthday.campaignId}, ${w.accA}, ${oldBirthdayCustomer},
        ${birthday.conversationId}, 'sent', ${oldBirthday}, 1, ${oldSentAt}::timestamptz,
        ${oldSentAt}::timestamptz, ${uuidv7()}, ${oldSentAt}::timestamptz, ${oldSentAt}::timestamptz)`);
  });
  const birthdayGateway = gateway();
  expect(await run(birthday.recipientId)).toBeNull();
  expect(await recipient(birthday.recipientId)).toMatchObject({
    status: 'sent',
    reason: null,
    messageId: expect.any(String),
  });
  expect(birthdayGateway.commands).toHaveLength(1);
  expect(await messagesOf(birthday.conversationId)).toHaveLength(1);
});

it.each([
  ['recent send', NOW - MIN],
  ['prior-year send', NOW - 365 * DAY_MS],
] as const)(
  'sends birthday:2027 after the same customer sent birthday:2026 (%s)',
  async (_name, sentAt) => {
    const birthday = await target({
      stepNo: 1,
      sourceKey: 'birthday:2027',
      triggerType: 'birthday',
    });
    const oldBirthday = uuidv7();
    const oldRecipient = uuidv7();
    const oldSentAt = new Date(sentAt).toISOString();
    await withTenant(w.tenant, async (tx) => {
      await tx.execute(sql`INSERT INTO campaign_enrollments (id, tenant_id, campaign_id,
        customer_id, source_key, trigger_type, anchor_at, status, current_step, ended_at)
      VALUES (${oldBirthday}, ${w.tenant}, ${birthday.campaignId}, ${birthday.customerId},
        'birthday:2026', 'birthday', ${oldSentAt}::timestamptz, 'completed', 1,
        ${oldSentAt}::timestamptz)`);
      await tx.execute(sql`INSERT INTO campaign_recipients (id, tenant_id, campaign_id,
        channel_account_id, customer_id, conversation_id, status, enrollment_id, step_no, due_at,
        queued_at, message_id, message_sent_at, decided_at)
      VALUES (${oldRecipient}, ${w.tenant}, ${birthday.campaignId}, ${w.accA}, ${birthday.customerId},
        ${birthday.conversationId}, 'sent', ${oldBirthday}, 1, ${oldSentAt}::timestamptz,
        ${oldSentAt}::timestamptz, ${uuidv7()}, ${oldSentAt}::timestamptz, ${oldSentAt}::timestamptz)`);
    });

    const gw = gateway();
    expect(await run(birthday.recipientId)).toBeNull();
    expect(await recipient(birthday.recipientId)).toMatchObject({
      status: 'sent',
      reason: null,
      messageId: expect.any(String),
    });
    expect(await recipient(oldRecipient)).toMatchObject({ status: 'sent', reason: null });
    expect(gw.commands).toHaveLength(1);
    expect(gw.commands[0]!.command.externalMessageId).toBe(birthday.externalMessageId);
    expect(await messagesOf(birthday.conversationId)).toEqual([
      expect.objectContaining({ ext: birthday.externalMessageId, status: 'sent' }),
    ]);
  },
);

it('a continuous final result does not complete its campaign', async () => {
  const gw = gateway();
  const t = await target({ stepNo: 3 });
  expect(await run(t.recipientId)).toBeNull();
  expect(gw.commands).toHaveLength(1);
  expect(await withTenant(w.tenant, (tx) => evaluateCampaign(tx, t.campaignId))).toBe('none');
  const status = await w.rows<{ status: string }>(sql`SELECT status FROM campaigns
    WHERE id = ${t.campaignId}::uuid`);
  expect(status[0]?.status).toBe('running');
});

it('two concurrent jobs for the same step create one message and one gateway command', async () => {
  const gw = gateway();
  const t = await target();
  await Promise.all([run(t.recipientId), run(t.recipientId)]);
  expect(gw.commands).toHaveLength(1);
  expect(await messagesOf(t.conversationId)).toHaveLength(1);
  expect(await recipient(t.recipientId)).toMatchObject({
    status: 'sent',
    messageId: expect.any(String),
  });
});

it('a recipient of tenant B is unchanged by a job scoped to tenant A', async () => {
  const gw = gateway();
  const foreignCanary = `FOREIGN-${uuidv7()}`;
  secrets.push(foreignCanary);
  const foreignCampaign = await w.create('foreign');
  await w.force(foreignCampaign.id, 'running', w.otherTenant);
  const foreign = uuidv7();
  const customerId = uuidv7();
  const conversationId = uuidv7();
  const enrollmentId = uuidv7();
  const campaignId = uuidv7();
  await withTenant(w.otherTenant, async (tx) => {
    const { rows } = await tx.execute<{
      account: string;
      branch: string;
      segment: string;
      creator: string;
      approver: string;
    }>(sql`
      SELECT channel_account_id::text AS account, branch_id::text AS branch,
        segment_id::text AS segment, created_by::text AS creator,
        approved_by::text AS approver FROM campaigns
      WHERE id = ${foreignCampaign.id}::uuid`);
    const c = rows[0]!;
    await tx.execute(sql`INSERT INTO customers (id, tenant_id, source, full_name)
      VALUES (${customerId}, ${w.otherTenant}, 'manual', 'Foreign canary')`);
    await tx.execute(sql`INSERT INTO conversations (id, tenant_id, branch_id, channel_account_id,
        customer_id, thread_type, thread_id, status, status_at, last_message_at, last_message_id)
      VALUES (${conversationId}, ${w.otherTenant}, ${c.branch}, ${c.account}, ${customerId}, 'user',
        ${`thr-${uuidv7()}`}, 'done', now() - interval '3 days', now() - interval '3 days', ${uuidv7()})`);
    await tx.execute(sql`INSERT INTO campaigns (id, tenant_id, branch_id, channel_account_id, kind,
        name, status, segment_id, template, trigger, steps, starts_at, ends_at, created_by,
        filter_snapshot, filter_version, rules_snapshot, approved_by, approved_at)
      VALUES (${campaignId}, ${w.otherTenant}, ${c.branch}, ${c.account}, 'drip', 'Foreign',
        'running', ${c.segment}, NULL, '{"type":"new_customer","delayMinutes":0}'::jsonb,
        ${JSON.stringify([
          { delayDays: 0, template: foreignCanary },
          { delayDays: 1, template: `${foreignCanary} second step` },
          { delayDays: 2, template: `${foreignCanary} third step` },
        ])}::jsonb,
        now() - interval '1 day',
        now() + interval '30 days', ${c.creator},
        '{"createdFrom":"2011-03-11","createdTo":"2011-03-11"}'::jsonb, 1,
        '{"sendWindowStart":"08:00","sendWindowEnd":"20:00","maxPerCustomer7d":2,"autoPauseErrorPct":10}'::jsonb,
        ${c.approver}, now())`);
    await tx.execute(sql`INSERT INTO campaign_enrollments (id, tenant_id, campaign_id, customer_id,
        source_key, trigger_type, anchor_at) VALUES (${enrollmentId}, ${w.otherTenant}, ${campaignId},
        ${customerId}, 'customer', 'new_customer', now() - interval '1 day')`);
    await tx.execute(sql`INSERT INTO campaign_recipients (id, tenant_id, campaign_id,
        channel_account_id, customer_id, conversation_id, status, enrollment_id, step_no, due_at,
        queued_at) VALUES (${foreign}, ${w.otherTenant}, ${campaignId}, ${c.account}, ${customerId},
        ${conversationId}, 'queued', ${enrollmentId}, 1, now() - interval '1 hour', now())`);
  });
  const before = await recipient(foreign, w.otherTenant);
  expect(await run(foreign, { tenantId: w.tenant })).toBeNull();
  expect(await recipient(foreign, w.otherTenant)).toEqual(before);
  expect(gw.commands).toHaveLength(0);
  const sweep = await withTenant(w.otherTenant, async (tx) =>
    tx.execute<{ n: number }>(sql`SELECT
      (SELECT count(*)::int FROM outbox_events WHERE payload::text LIKE '%' || ${foreignCanary} || '%') +
      (SELECT count(*)::int FROM audit_logs WHERE to_jsonb(audit_logs)::text LIKE '%' || ${foreignCanary} || '%') +
      (SELECT count(*)::int FROM messages WHERE text LIKE '%' || ${foreignCanary} || '%') AS n`),
  );
  expect(sweep.rows[0]?.n).toBe(0);
});

it('a queued staff message reaches the real worker gateway before three continuous jobs', async () => {
  await drain();
  const gw = gateway();
  const fixtures = await Promise.all([target(), target(), target()]);
  const owner = w.actors.owner.userId;
  const scope = verifiedScope({ all: true, branchIds: [], assigned: false, own: false });
  const access: SendAccess = { userId: owner, send: scope, queueReach: undefined };
  // The three campaign jobs are queued FIRST, so only priority can put the staff message ahead.
  await withTenant(w.tenant, async (tx) => {
    const ref = await verifyAccount(tx, w.accA, accountOfTenant);
    for (const fixture of fixtures)
      await enqueue(
        tx,
        {
          tenantId: w.tenant,
          type: 'campaign.send',
          version: 1,
          data: { recipientId: fixture.recipientId },
        },
        ref,
      );
  });
  const manualExt = uuidv7();
  ownKeys(w.accA, manualExt);
  const staffText = `staff-${uuidv7()}`;
  secrets.push(staffText);
  await withTenant(w.tenant, (tx) =>
    queueOutboundMessage(
      tx,
      access,
      {
        tenantId: w.tenant,
        userId: owner,
        conversationId: fixtures[0]!.conversationId,
        externalMessageId: manualExt,
        text: staffText,
      },
      new AuditWriter(),
    ),
  );
  const queue = new Queue(sendQueueName(w.accA), {
    connection: redisOptions(config.redis),
    prefix: QUEUE_PREFIX,
  });
  try {
    // Hold the queue so no worker takes a job until all four are in it; the staff message must
    // then win by priority, not by the order the relay happened to publish them.
    await queue.pause();
    await startSendWorker();
    await eventually(async () => {
      const counts = await queue.getJobCounts('waiting', 'prioritized', 'delayed');
      expect(Object.values(counts).reduce((sum, n) => sum + n, 0)).toBe(4);
    });
    expect(gw.commands).toHaveLength(0);
    await queue.resume();
    await eventually(() => expect(gw.commands.length).toBeGreaterThanOrEqual(1));
    expect(gw.commands[0]!.command).toMatchObject({
      externalMessageId: manualExt,
      origin: 'staff',
    });
  } finally {
    await stopWorker();
    await queue.resume().catch(() => undefined);
    await queue.obliterate({ force: true }).catch(() => undefined);
    await queue.close();
    await redis.srem(SEND_QUEUES_KEY, sendQueueName(w.accA));
    await redis.del(`${QUEUE_PREFIX}:${sendQueueName(w.accA)}:limiter`);
  }
});

it('skips a reactivation step rebooked after it was queued', async () => {
  const gw = gateway();
  const t = await target({
    stepNo: 1,
    triggerType: 'reactivation',
    steps: [{ delayDays: 0, template: `Step 1 ${CANARY} {ten_khach}` }],
  });
  const service = uuidv7();
  await w.exec(
    `INSERT INTO services (id, tenant_id, name, duration_minutes)
      VALUES ($1, $2, 'Tái kích hoạt', 60)`,
    [service, w.tenant],
  );
  await w.exec(
    `INSERT INTO branch_services (tenant_id, branch_id, service_id) VALUES ($1, $2, $3)`,
    [w.tenant, w.A, service],
  );
  await w.exec(
    `INSERT INTO branch_performers (tenant_id, branch_id, user_id) VALUES ($1, $2, $3)
    ON CONFLICT DO NOTHING`,
    [w.tenant, w.A, w.actors.sa.userId],
  );
  await w.exec(
    `INSERT INTO appointments (id, tenant_id, customer_id, branch_id, service_id,
      performer_user_id, starts_at, ends_at, blocked_until, status, source, created_by)
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $8, 'cancelled', 'staff', $9)`,
    [
      uuidv7(),
      w.tenant,
      t.customerId,
      w.A,
      service,
      w.actors.sa.userId,
      new Date(NOW + DAY_MS).toISOString(),
      new Date(NOW + DAY_MS + 60 * MIN).toISOString(),
      w.actors.owner.userId,
    ],
  );
  expect(await run(t.recipientId)).toBeNull();
  expect(await recipient(t.recipientId)).toMatchObject({
    status: 'skipped',
    reason: 'rebooked',
    messageId: null,
  });
  expect(
    await w.rows(sql`SELECT status, stop_reason AS reason FROM campaign_enrollments
    WHERE id = ${t.enrollmentId}::uuid`),
  ).toEqual([{ status: 'stopped', reason: 'rebooked' }]);
  expect(await messagesOf(t.conversationId)).toEqual([]);
  expect(gw.commands).toHaveLength(0);
});
