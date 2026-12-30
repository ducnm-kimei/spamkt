// TEST-ONLY (S6-15c). No production rule/limiter is replaced: real Postgres, Redis, outbox relay
// and BullMQ, with FakeChannel at the gateway boundary. Every Redis key belongs to these accounts.
import type { AddressInfo } from 'node:net';
import { createLogger } from '@spamkt/logger';
import {
  QUEUE_PREFIX,
  sendQueueName,
  sendResultSchema,
  ZALO_SEND_CLAIM_GATEWAY,
  ZALO_SEND_MAX_ATTEMPT,
  zaloSendClaimKey,
  zaloSendCommandKey,
  zaloSendReplyKey,
  zaloSendRequestSchema,
  type ZaloSendRequest,
} from '@spamkt/shared';
import { FakeChannel } from '@spamkt/shared/testing';
import { Queue, Worker } from 'bullmq';
import { type SQL, sql } from 'drizzle-orm';
import { Redis } from 'ioredis';
import { v5 as uuidv5, v7 as uuidv7 } from 'uuid';
import { expect, vi } from 'vitest';
import { createApp } from '../../src/app.module.js';
import { branches, userBranchRoles } from '../../src/db/schema/index.js';
import { AuditWriter } from '../../src/modules/audit/audit-writer.js';
import {
  createCampaignDispatchHandlers,
  FEED_TICK_MS,
} from '../../src/modules/campaign/campaign-dispatch.job.js';
import { channelDownSubscription } from '../../src/modules/campaign/campaign-stop.consumer.js';
import { accountOfTenant } from '../../src/modules/channel/channel-account.repository.js';
import {
  queueOutboundMessage,
  type SendAccess,
} from '../../src/modules/chat/send/outbound.repository.js';
import { createSendHandlers } from '../../src/modules/chat/send/send.processor.js';
import { OPT_OUT_DETECT_HANDLERS } from '../../src/modules/customer/opt-out-detect.job.js';
import { applyOptOutChange } from '../../src/modules/customer/opt-out-write.repository.js';
import { verifiedScope } from '../../src/modules/rbac/scope-sql.js';
import { seedSystemRoles } from '../../src/modules/rbac/seed-system-roles.js';
import { redisOptions } from '../../src/platform/config/config.module.js';
import {
  closeDatabase,
  closeOutboxRelay,
  openDatabase,
  openOutboxRelay,
  relayBatch,
  withTenant,
} from '../../src/platform/db/index.js';
import {
  createRelayLogger,
  OutboxPublisher,
  relayOwnership,
  SEND_QUEUES_KEY,
} from '../../src/platform/outbox/relay.js';
import {
  createJobLogger,
  jobProcessor,
  type JobHandler,
  type JobRunner,
} from '../../src/platform/queue/index.js';
import { asOwnerTenant } from './bare-tenant-fixture.js';
import { giveCampaignPlan } from './campaign-plan.js';
import {
  harness as ingestHarness,
  message as inboundMessage,
  type IngestFixture,
} from './core-ingest.js';
import { send } from './http.js';
import { config, json, signedIn } from './session-http.js';
import { createTestTenant } from './tenant-fixture.js';
import { createTestStreams } from './zalo-stream.js';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const LOCAL_DAY = new Date(Date.now() + 7 * HOUR + 2 * DAY).toISOString().slice(0, 10);
export const at = (hm: string, day = 0) => Date.parse(`${LOCAL_DAY}T${hm}:00+07:00`) + day * DAY;
const iso = (ms: number) => new Date(ms).toISOString();
const connection = () => ({ ...redisOptions(config.redis), maxRetriesPerRequest: 1 });
const connect = () => new Redis(connection()).on('error', () => undefined);
const rateKey = (account: string, set: string) => `spamkt:send-rate:${account}:${set}`;
const rateSets = ['all', 'bulk', 'all:campaign', 'all:campaign:stranger'] as const;
const limiterKeys = (account: string) => [...rateSets, 'next'].map((set) => rateKey(account, set));

export type CustomerKind =
  'eligible' | 'noThread' | 'otherAccount' | 'optedOut' | 'open' | 'recent' | 'capped' | 'merged';
export type E2eCustomer = {
  id: string;
  conversation: string | null;
  threadId: string | null;
  kind: CustomerKind;
};
export type RecipientRow = {
  id: string;
  customer: string;
  status: string;
  reason: string | null;
  messageId: string | null;
};
type Campaign = { id: string; status: string; version: number };
type CampaignMessage = { id: string; customer: string; ext: string; status: string };
type ObservedJob = { queue: string; priority: number; type: string; recipientId?: string };
class Delayed extends Error {
  constructor(readonly ms: number) {
    super('TEST_DELAYED');
  }
}

/** A reachable 1-1 thread on the given account, with contact older than campaign safety windows. */
export async function linkCustomerToCampaignAccount(
  tenantId: string,
  customerIds: string | readonly string[],
  channelAccountId: string,
): Promise<void> {
  const ids = typeof customerIds === 'string' ? [customerIds] : [...customerIds];
  await withTenant(tenantId, (tx) =>
    tx.execute(sql`INSERT INTO conversations (id, tenant_id, branch_id, channel_account_id,
        customer_id, thread_type, thread_id, status, status_at, last_message_at, last_inbound_at, last_message_id)
      SELECT link.id, a.tenant_id, a.branch_id, a.id, link.customer, 'user',
        'thread-' || link.customer::text, 'done', now() - interval '3 days',
        now() - interval '3 days', now() - interval '3 days', gen_random_uuid()
      FROM channel_accounts a CROSS JOIN unnest(${sql.param(ids)}::uuid[],
        ${sql.param(ids.map(() => uuidv7()))}::uuid[]) AS link(customer, id)
      WHERE a.id = ${channelAccountId}::uuid`),
  );
}

export async function buildCampaignE2eWorld() {
  // Reopen before seeding: the previous world's app.close() closes the shared pool.
  openDatabase();
  const tenant = await createTestTenant();
  await giveCampaignPlan(tenant);
  const host = `campaign-e2e-${uuidv7()}.spa.localhost`;
  const [branchQ1, branchQ3, account, accountQ3] = [uuidv7(), uuidv7(), uuidv7(), uuidv7()];
  const owner = await signedIn(tenant, 'Campaign owner');
  const creator = await signedIn(tenant, 'Campaign creator');
  await withTenant(tenant, async (tx) => {
    await tx.insert(branches).values([
      { id: branchQ1, tenantId: tenant, name: 'Quận 1' },
      { id: branchQ3, tenantId: tenant, name: 'Quận 3' },
    ]);
    const roles = await seedSystemRoles(tx, tenant);
    await tx.insert(userBranchRoles).values([
      { tenantId: tenant, userId: owner.userId, roleId: roles.owner, branchId: null },
      { tenantId: tenant, userId: creator.userId, roleId: roles.manager, branchId: branchQ1 },
    ]);
  });
  await asOwnerTenant(tenant, (c) =>
    c.query(
      `INSERT INTO channel_accounts (id, tenant_id, branch_id, kind, session_state)
     VALUES ($1, $3, $4, 'zalo_personal', 'connected'), ($2, $3, $5, 'zalo_personal', 'connected')`,
      [account, accountQ3, tenant, branchQ1, branchQ3],
    ),
  );
  const app = await createApp(config, createLogger('silent'), [], {
    tenantResolver: { resolve: async () => tenant },
  });
  await app.listen(0, '127.0.0.1');
  const port = (app.getHttpServer().address() as AddressInfo).port;
  const call = (actor: typeof owner, method: string, path: string, body: unknown) =>
    send(port, method, `${host}:${port}`, path, {
      lines: [['authorization', `Bearer ${actor.token}`]],
      body: JSON.stringify(body),
    });
  const segmentResponse = await call(owner, 'POST', '/segments', {
    name: 'Mọi khách',
    branchId: branchQ1,
    filterVersion: 1,
    filter: {},
  });
  expect(segmentResponse.status, segmentResponse.text).toBe(201);
  const segmentId = (json(segmentResponse.text) as { id: string }).id;
  const rows = <T extends Record<string, unknown>>(query: SQL) =>
    withTenant(tenant, async (tx) => (await tx.execute<T>(query)).rows);
  let now = at('10:00');
  const people: E2eCustomer[] = [];
  const historyCampaigns: string[] = [];

  async function approvedCampaign(name: string): Promise<Campaign> {
    const created = await call(creator, 'POST', '/campaigns', {
      name,
      branchId: branchQ1,
      channelAccountId: account,
      segmentId,
      template: 'Chào {ten_khach}, {co_so} có ưu đãi mới.',
      startsAt: iso(at('10:00')),
    });
    expect(created.status, created.text).toBe(201);
    const draft = json(created.text) as Campaign;
    const submitted = await call(creator, 'POST', `/campaigns/${draft.id}/submit`, {
      version: draft.version,
    });
    expect(submitted.status, submitted.text).toBe(200);
    const pending = json(submitted.text) as Campaign;
    const approved = await call(owner, 'POST', `/campaigns/${draft.id}/approve`, {
      version: pending.version,
    });
    expect(approved.status, approved.text).toBe(200);
    const campaign = json(approved.text) as Campaign;
    expect(campaign.status).toBe('scheduled');
    return campaign;
  }

  async function addCustomers(kind: CustomerKind, n: number): Promise<E2eCustomer[]> {
    if (kind === 'capped' && historyCampaigns.length === 0) {
      // Copy queuedEarlier: a cancelled campaign still contributes its queued_at to the weekly cap.
      // Four/five logical days ago is also older than the real 24h waiting-slot freshness bound.
      for (let i = 0; i < 2; i++) {
        const id = uuidv7();
        await withTenant(tenant, (tx) =>
          tx.execute(sql`INSERT INTO campaigns
          (id, tenant_id, branch_id, channel_account_id, name, segment_id, template, created_by,
           status, cancelled_at, starts_at, filter_snapshot, filter_version, rules_snapshot,
           approved_by, approved_at)
          VALUES (${id}, ${tenant}, ${branchQ1}, ${account}, 'Earlier', ${segmentId},
            'Earlier', ${creator.userId}, 'cancelled', now(), ${iso(at('10:00') - 6 * DAY)}::timestamptz,
            '{}'::jsonb, 1, '{}'::jsonb, ${owner.userId}, now())`),
        );
        historyCampaigns.push(id);
      }
    }
    const made: E2eCustomer[] = [];
    const eligible = people.filter((p) => p.kind === 'eligible');
    await withTenant(tenant, async (tx) => {
      for (let i = 0; i < n; i++) {
        const id = uuidv7();
        const conversation = kind === 'noThread' ? null : uuidv7();
        const threadId =
          conversation === null
            ? null
            : kind === 'otherAccount'
              ? (eligible[i]?.threadId ?? `thr-${uuidv7()}`)
              : `thr-${uuidv7()}`;
        const channel = kind === 'otherAccount' ? accountQ3 : account;
        const branch = kind === 'otherAccount' ? branchQ3 : branchQ1;
        await tx.execute(sql`INSERT INTO customers (id, tenant_id, source, full_name, provisional)
          VALUES (${id}, ${tenant}, 'manual', ${`Khách ${kind} ${i}`}, false)`);
        if (conversation !== null) {
          await tx.execute(sql`INSERT INTO conversations (id, tenant_id, branch_id, channel_account_id,
              customer_id, thread_type, thread_id, status, status_at, last_message_at, last_inbound_at, last_message_id)
            VALUES (${conversation}, ${tenant}, ${branch}, ${channel}, ${id}, 'user', ${threadId},
              ${kind === 'open' ? 'open' : 'done'}, ${iso(at('10:00') - 3 * DAY)}::timestamptz,
              ${iso(at('10:00') - 3 * DAY)}::timestamptz, ${iso(at('10:00') - 3 * DAY)}::timestamptz, ${uuidv7()})`);
          await tx.execute(sql`INSERT INTO customer_identities
            (id, tenant_id, customer_id, channel_account_id, kind, value)
            VALUES (${uuidv7()}, ${tenant}, ${id}, ${channel}, 'zalo_uid', ${threadId})`);
        }
        if (kind === 'optedOut')
          await applyOptOutChange(tx, new AuditWriter(), id, {
            action: 'opted_out',
            source: 'staff',
            reasonCode: 'customer_request',
            actorUserId: owner.userId,
          });
        if (kind === 'recent') {
          const sentAt = iso(at('10:00') - 2 * HOUR);
          await tx.execute(sql`INSERT INTO messages (id, tenant_id, sent_at, conversation_id,
              channel_account_id, direction, origin, msg_type, content_kind, text, external_message_id,
              send_status, sent_by_user_id, received_at)
            VALUES (${uuidv7()}, ${tenant}, ${sentAt}::timestamptz, ${conversation}, ${account},
              'outbound', 'staff', 'webchat', 'text', 'Xin chào', ${uuidv7()}, 'sent', ${owner.userId},
              ${sentAt}::timestamptz)`);
        }
        if (kind === 'capped')
          for (const [i, days] of [5, 4].entries()) {
            await tx.execute(sql`INSERT INTO campaign_recipients (id, tenant_id, campaign_id,
              channel_account_id, customer_id, conversation_id, status, queued_at)
            VALUES (${uuidv7()}, ${tenant}, ${historyCampaigns[i]}::uuid, ${account}, ${id}, ${conversation},
              'queued', ${iso(at('10:00') - days * DAY)}::timestamptz)`);
          }
        made.push({ id, conversation, threadId, kind });
      }
    });
    people.push(...made);
    return made;
  }

  const recipients = (campaignId: string) =>
    rows<RecipientRow>(sql`SELECT id::text AS id,
      customer_id::text AS customer, status, reason_code AS reason, message_id::text AS "messageId"
    FROM campaign_recipients WHERE campaign_id = ${campaignId}::uuid ORDER BY id`);
  async function dispatch(campaignId: string, clock = now): Promise<number | null> {
    const runner = createCampaignDispatchHandlers({ now: () => clock })[
      'campaign.dispatch'
    ]![1] as JobRunner;
    try {
      await runner.run(
        { campaignId },
        {
          tenantId: tenant,
          jobId: uuidv7(),
          inTenant: (fn) =>
            withTenant(tenant, async (tx) => {
              const result = await fn(tx);
              // The production writer uses clock_timestamp(), not the injected rules clock. Translate
              // ONLY newly queued rows of this campaign before the next feed transaction observes them.
              // No state/count/rule is manufactured; the hourly, daily and weekly histories stay intact.
              if (result === 'queued')
                await tx.execute(sql`UPDATE campaign_recipients SET queued_at = ${iso(clock)}::timestamptz
              WHERE campaign_id = ${campaignId}::uuid AND status = 'queued' AND message_id IS NULL
                AND queued_at < ${iso(at('00:00'))}::timestamptz`);
              return result;
            }),
          delay: async (ms) => {
            throw new Delayed(ms);
          },
          rateLimit: async () => {
            throw new Error('UNEXPECTED_DISPATCH_RATE_LIMIT');
          },
        },
      );
    } catch (error) {
      if (error instanceof Delayed) return error.ms;
      throw error;
    }
    return null;
  }
  return {
    tenant,
    host,
    branchQ1,
    branchQ3,
    account,
    accountQ3,
    owner,
    creator,
    call,
    rows,
    addCustomers,
    approvedCampaign,
    recipients,
    dispatch,
    now: () => now,
    setNow: (value: number) => {
      now = value;
    },
    snapshot: (campaignId: string) => dispatch(campaignId, at('21:00')),
    async mergeAfterSnapshot(merged: E2eCustomer[], kept: E2eCustomer) {
      for (const customer of merged)
        await withTenant(tenant, (tx) =>
          tx.execute(sql`UPDATE customers
        SET merged_into_id = ${kept.id}::uuid, merged_at = now() WHERE id = ${customer.id}::uuid`),
        );
    },
    async campaignMessages(campaignId: string) {
      const ext = (await recipients(campaignId)).map((r) =>
        uuidv5(`${campaignId}/${r.customer}`, uuidv5.URL),
      );
      return rows<CampaignMessage>(sql`SELECT m.id::text AS id,
        c.customer_id::text AS customer, m.external_message_id::text AS ext, m.send_status AS status
      FROM messages m JOIN conversations c ON c.id = m.conversation_id AND c.tenant_id = m.tenant_id
      WHERE m.origin = 'campaign' AND m.external_message_id = ANY(${sql.param(ext)}::uuid[])`);
    },
    async setWeeklyCap(cap: 1) {
      const response = await call(owner, 'PATCH', '/tenant/campaign', { maxPerCustomer7d: cap });
      expect(response.status, response.text).toBe(200);
      expect(json(response.text)).toMatchObject({ maxPerCustomer7d: cap });
    },
    async manualMessage(customer: E2eCustomer) {
      if (customer.conversation === null) throw new Error('MANUAL_THREAD_REQUIRED');
      const scope = verifiedScope({ all: true, branchIds: [], assigned: false, own: false });
      const access: SendAccess = { userId: owner.userId, send: scope, queueReach: undefined };
      const ext = uuidv7();
      const { row } = await withTenant(tenant, (tx) =>
        queueOutboundMessage(
          tx,
          access,
          {
            tenantId: tenant,
            userId: owner.userId,
            conversationId: customer.conversation!,
            externalMessageId: ext,
            text: 'Tin nhắn chăm sóc từ nhân viên',
          },
          new AuditWriter(),
        ),
      );
      return { id: row.message.id, ext };
    },
    async close() {
      await app.close();
      await closeDatabase();
    },
  };
}
export type CampaignE2eWorld = Awaited<ReturnType<typeof buildCampaignE2eWorld>>;

/** Same pop/NX-claim/reply protocol as campaign-send.serial.test.ts, backed by FakeChannel. */
async function gateway(w: CampaignE2eWorld, account: string, redis: Redis) {
  const conn = new Redis({ ...connection(), maxRetriesPerRequest: null }).on(
    'error',
    () => undefined,
  );
  const fake = new FakeChannel({ echo: 'none', now: () => new Date() });
  await fake.start({ tenantId: w.tenant, channelAccountId: account, kind: 'zalo_personal' });
  const commands: ZaloSendRequest[] = [];
  let failNext = 0;
  let failed = 0;
  let beforeFailureReply: ((failure: number) => Promise<void>) | undefined;
  let onCommand: (() => Promise<void>) | undefined;
  let stopped = false;
  let failure: unknown;
  const loop = (async () => {
    while (!stopped) {
      const popped = await conn.brpop(zaloSendCommandKey(account), 1);
      if (!popped) continue;
      const request = zaloSendRequestSchema.parse(JSON.parse(popped[1]));
      const { command, attempt } = request;
      const claim = zaloSendClaimKey(account, command.externalMessageId, attempt);
      if ((await redis.set(claim, ZALO_SEND_CLAIM_GATEWAY, 'EX', 600, 'NX')) !== 'OK') continue;
      commands.push(request);
      await onCommand?.();
      let result: unknown;
      if (failNext > 0) {
        failNext--;
        await beforeFailureReply?.(++failed);
        result = {
          tenantId: command.tenantId,
          channelAccountId: account,
          externalMessageId: command.externalMessageId,
          status: 'failed',
          error: 'invalid_command',
          retryable: false,
        };
      } else result = await fake.send(command);
      const reply = sendResultSchema.parse(result);
      await redis.set(
        zaloSendReplyKey(account, command.externalMessageId, attempt),
        JSON.stringify(reply),
        'EX',
        600,
      );
    }
  })().catch((error: unknown) => {
    failure = error;
  });
  return {
    commands,
    failing(n: number, beforeReply?: (failure: number) => Promise<void>) {
      if (!Number.isInteger(n) || n < 0) throw new Error('E2E_INVALID_FAILURE_COUNT');
      failNext = n;
      failed = 0;
      beforeFailureReply = beforeReply;
    },
    beforeReply(callback?: () => Promise<void>) {
      onCommand = callback;
    },
    check() {
      if (failure) throw failure;
    },
    async stop() {
      stopped = true;
      await loop;
      conn.disconnect();
      await fake.stop();
    },
  };
}

export async function startHarness(
  w: CampaignE2eWorld,
  options: { resultMs?: number; restartLockDurationMs?: number } = {},
) {
  const resultMs = options.resultMs ?? 900;
  // Held gateway replies need their full result budget plus time for the queue to settle.
  const drainTimeoutMs = Math.max(10_000, resultMs + 5_000);
  openOutboxRelay();
  // The file is serial: discard unrelated setup/domain events as the existing serial harness does.
  // From here on, every send event of this world goes through the production OutboxPublisher.
  for (;;) {
    const { claimed } = await relayBatch(100, async (events) => ({
      published: events.map((e) => e.id),
    }));
    if (claimed === 0) break;
  }
  const redis = connect();
  const publisher = new OutboxPublisher(
    connect,
    createRelayLogger('silent'),
    relayOwnership(accountOfTenant),
  );
  const queue = new Queue(sendQueueName(w.account), {
    connection: redisOptions(config.redis),
    prefix: QUEUE_PREFIX,
  });
  await queue.pause();
  await queue.setGlobalConcurrency(1);
  const gw = await gateway(w, w.account, redis);
  const other = await gateway(w, w.accountQ3, redis);
  const queues = new Map([[w.account, queue]]);
  const jobs: ObservedJob[] = [];
  const errors: unknown[] = [];
  let maxWaiting = 0;
  const pauseAfter = new Map<string, number>();
  const workers: { worker: Worker; kill(): Promise<void>; close(): Promise<void> }[] = [];
  let ingest: ReturnType<typeof ingestHarness> | undefined;
  let inbound: IngestFixture | undefined;
  let outcomes: string[] = [];
  let inboundCount = 0;

  const commandsFor = (account: string) => (account === w.account ? gw.commands : other.commands);
  async function startSendWorker(account = w.account, lockDuration?: number) {
    if (account !== w.account && account !== w.accountQ3) throw new Error('E2E_UNKNOWN_ACCOUNT');
    let owned = queues.get(account);
    if (!owned) {
      owned = new Queue(sendQueueName(account), {
        connection: redisOptions(config.redis),
        prefix: QUEUE_PREFIX,
      });
      queues.set(account, owned);
      await owned.pause();
      await owned.setGlobalConcurrency(1);
    }
    const currentQueue = owned;
    const handlers = createSendHandlers({
      connect,
      timing: { acceptMs: 300, resultMs },
      campaignNow: w.now,
    });
    let dead = false;
    let death: Promise<void> | undefined;
    // BullMQ close(true) stops the Worker but cannot terminate a JavaScript function already
    // awaiting Redis. Fence that dead process's *future* contexts too: otherwise its zombie
    // processor could commit the reply after the forced close and make the restart test vacuous.
    // These abandoned promises have no timers/sockets; the replacement runs the original handlers.
    const abandoned = () => new Promise<never>(() => undefined);
    const guarded = (runner: JobRunner): JobRunner => ({
      run: (data, context) =>
        runner.run(data, {
          ...context,
          inTenant: (fn) => (dead ? abandoned() : context.inTenant(fn)),
          delay: (ms) => (dead ? abandoned() : context.delay(ms)),
          rateLimit: (ms) => (dead ? abandoned() : context.rateLimit(ms)),
        }),
    });
    const processor = jobProcessor(
      sendQueueName(account),
      {
        'campaign.send': { 1: guarded(handlers.handlers['campaign.send']![1] as JobRunner) },
        'message.send': { 1: guarded(handlers.handlers['message.send']![1] as JobRunner) },
      },
      createJobLogger('silent'),
      {
        accountBelongsToTenant: accountOfTenant,
        rateLimit: (ms) => worker.rateLimit(ms),
      },
    );
    const worker: Worker = new Worker(
      sendQueueName(account),
      async (job, token) => {
        // Fast-forward only the 5–10 s inter-message gap. Keep all hour/day quota reservations.
        await redis.del(rateKey(account, 'next'));
        jobs.push({
          queue: job.queueName,
          priority: job.opts.priority ?? 0,
          type: String(job.data.type),
          recipientId: job.data.data.recipientId as string | undefined,
        });
        await processor(job, token);
        const target = pauseAfter.get(account);
        if (target !== undefined && commandsFor(account).length >= target)
          await currentQueue.pause();
      },
      {
        connection: { ...redisOptions(config.redis), maxRetriesPerRequest: null },
        prefix: QUEUE_PREFIX,
        concurrency: 1,
        // Only the worker killed by the restart scenario gets a shorter lock. Its replacement
        // keeps the default lock but must check promptly for the abandoned job.
        ...(lockDuration === undefined ? {} : { lockDuration }),
        ...(options.restartLockDurationMs === undefined ? {} : { stalledInterval: 500 }),
      },
    );
    worker.on('error', (error) => errors.push(error));
    worker.on('failed', (_job, error) => errors.push(error));
    workers.push({
      worker,
      kill() {
        if (!death) {
          dead = true;
          death = (async () => {
            await worker.close(true);
            await handlers.close();
          })();
        }
        return death;
      },
      async close() {
        if (death) await death;
        else await worker.close();
        await handlers.close();
      },
    });
    await worker.waitUntilReady();
  }
  await startSendWorker(w.account, options.restartLockDurationMs);

  async function relay() {
    for (;;) {
      const result = await relayBatch(100, async (events) => {
        const sends = events.filter(
          (e) =>
            e.tenantId === w.tenant &&
            e.eventType === 'queue.job' &&
            (e.payload.type === 'campaign.send' || e.payload.type === 'message.send'),
        );
        const selected = new Set(sends.map((e) => e.id));
        const delivered = await publisher.publish(sends);
        if (delivered.failed) throw new Error('E2E_RELAY_FAILED');
        return {
          published: [
            ...delivered.published,
            ...events.filter((e) => !selected.has(e.id)).map((e) => e.id),
          ],
        };
      });
      if (result.claimed === 0) return;
    }
  }
  async function drain(maxSends?: number, account = w.account) {
    const owned = queues.get(account);
    if (!owned) throw new Error('E2E_WORKER_REQUIRED');
    const commands = commandsFor(account);
    const [waiting] = await w.rows<{
      n: number;
    }>(sql`SELECT count(*)::int AS n FROM campaign_recipients
      WHERE channel_account_id = ${account}::uuid AND status = 'queued' AND message_id IS NULL
        AND queued_at >= clock_timestamp() - interval '24 hours'`);
    maxWaiting = Math.max(maxWaiting, waiting!.n);
    expect(waiting!.n).toBeLessThanOrEqual(20);
    await relay();
    if (maxSends === undefined) pauseAfter.delete(account);
    else pauseAfter.set(account, commands.length + maxSends);
    await owned.resume();
    try {
      await vi.waitFor(
        async () => {
          gw.check();
          other.check();
          expect(errors).toEqual([]);
          const counts = await owned.getJobCounts(
            'wait',
            'prioritized',
            'active',
            'delayed',
            'failed',
          );
          expect(counts.active).toBe(0);
          expect(counts.failed).toBe(0);
          expect(counts.delayed).toBe(0);
          const target = pauseAfter.get(account);
          if (target === undefined) expect((counts.wait ?? 0) + (counts.prioritized ?? 0)).toBe(0);
          else {
            expect(commands).toHaveLength(target);
            expect(await owned.isPaused()).toBe(true);
          }
        },
        { timeout: drainTimeoutMs, interval: 10 },
      );
    } finally {
      await owned.pause();
      pauseAfter.delete(account);
    }
  }
  async function waitingJobs(account = w.account): Promise<ObservedJob[]> {
    const owned = queues.get(account);
    if (!owned) throw new Error('E2E_WORKER_REQUIRED');
    return (await owned.getJobs(['wait', 'prioritized'])).map((job) => ({
      queue: job.queueName,
      priority: job.opts.priority ?? 0,
      type: String(job.data.type),
      recipientId: job.data.data.recipientId as string | undefined,
    }));
  }
  return {
    commands: gw.commands,
    otherCommands: other.commands,
    jobs,
    relay,
    drain: (maxSends?: number) => drain(maxSends),
    async startSecondWorker(account = w.account) {
      await startSendWorker(account);
      return {
        drain: (maxSends?: number) => drain(maxSends, account),
        waitingJobs: () => waitingJobs(account),
      };
    },
    async killWorker(afterCommands?: number) {
      const first = workers[0];
      if (!first) throw new Error('E2E_WORKER_REQUIRED');
      if (afterCommands === undefined) return first.kill();
      if (!Number.isInteger(afterCommands) || afterCommands <= gw.commands.length)
        throw new Error('E2E_ARM_KILL_BEFORE_COMMAND');
      let killed = false;
      gw.beforeReply(async () => {
        if (gw.commands.length !== afterCommands) return;
        gw.beforeReply();
        await first.kill();
        killed = true;
      });
      await vi.waitFor(
        () => {
          gw.check();
          expect(killed).toBe(true);
        },
        { timeout: drainTimeoutMs, interval: 10 },
      );
    },
    gatewayFailing: (n: number, beforeReply?: (failure: number) => Promise<void>) =>
      gw.failing(n, beforeReply),
    async emitChannelDown(account: string) {
      if (account !== w.account && account !== w.accountQ3) throw new Error('E2E_UNKNOWN_ACCOUNT');
      await w.rows(sql`UPDATE channel_accounts SET session_state = 'qr_required'
        WHERE id = ${account}::uuid`);
      await channelDownSubscription.handle({
        eventId: uuidv7(),
        tenantId: w.tenant,
        data: {
          channelAccountId: account,
          state: 'qr_required',
          reason: null,
          at: new Date().toISOString(),
        },
      });
    },
    get maxWaiting() {
      return maxWaiting;
    },
    waitingJobs: () => waitingJobs(),
    async advanceTo(now: number) {
      const elapsed = now - w.now();
      if (elapsed < 0) throw new Error('E2E_CLOCK_CANNOT_GO_BACKWARDS');
      // Redis scripts intentionally use TIME. Age the fixture's existing reservations by the
      // elapsed logical time, retaining every member (especially the day's first 24 sends).
      if (elapsed > 0)
        for (const set of rateSets) {
          const key = rateKey(w.account, set);
          const entries = await redis.zrange(key, '0', '-1', 'WITHSCORES');
          if (entries.length) {
            const args: (string | number)[] = [];
            for (let i = 0; i < entries.length; i += 2)
              args.push(Number(entries[i + 1]) - elapsed, entries[i]!);
            await redis.zadd(key, ...args);
          }
        }
      w.setNow(now);
    },
    async pump(campaignId: string) {
      for (let tick = 0; tick < 30; tick++) {
        const before = await w.recipients(campaignId);
        const delay = await w.dispatch(campaignId);
        if (delay === null && before.every((r) => r.status !== 'pending' && r.status !== 'queued'))
          return before;
        await drain();
        const after = await w.recipients(campaignId);
        // A quota/window/full deferral needs time to advance. Replaying it immediately at the
        // same rules clock only repeats DB work; a normal feed tick may still have another batch.
        if (delay !== FEED_TICK_MS || JSON.stringify(after) === JSON.stringify(before))
          return after;
      }
      throw new Error('E2E_FEED_DID_NOT_DRAIN');
    },
    async receiveStop(customer: E2eCustomer) {
      if (customer.conversation === null || customer.threadId === null)
        throw new Error('STOP_THREAD_REQUIRED');
      if (!ingest) {
        ingest = ingestHarness();
        const streams = createTestStreams(ingest.redis);
        await streams.register(w.account);
        const fake = new FakeChannel({ echo: 'none', now: () => new Date() });
        const scope = {
          tenantId: w.tenant,
          channelAccountId: w.account,
          kind: 'zalo_personal' as const,
        };
        await fake.start(scope);
        fake.onEvent(async (event) => {
          await streams.appendEvent(scope, event, null);
        });
        inbound = { ...scope, streams, fake };
        outcomes = ingest.consume(inbound);
      }
      const event = inboundMessage(inbound!, {
        threadId: customer.threadId,
        senderUid: customer.threadId,
        text: 'dừng',
      });
      await inbound!.fake.inject(event);
      await ingest.drained(inbound!, outcomes, ++inboundCount);
      const [stored] = await w.rows<{ id: string }>(sql`SELECT id::text AS id FROM messages
        WHERE channel_account_id = ${w.account}::uuid AND zalo_msg_id = ${event.externalEventId}`);
      if (!stored) throw new Error('STOP_MESSAGE_NOT_INGESTED');
      const [queued] = await w.rows<{
        id: string;
        data: Record<string, unknown>;
      }>(sql`SELECT id::text AS id, payload->'data' AS data
        FROM outbox_events WHERE event_type = 'queue.job' AND payload->>'type' = 'customer.opt_out_detect'
          AND payload->'data'->>'messageId' = ${stored.id}`);
      if (!queued) throw new Error('STOP_DETECTION_NOT_ENQUEUED');
      const handler = OPT_OUT_DETECT_HANDLERS['customer.opt_out_detect']![1] as JobHandler;
      await withTenant(w.tenant, (tx) =>
        handler.handle(tx, queued.data, { tenantId: w.tenant, jobId: queued.id }),
      );
      return stored;
    },
    async stop() {
      for (const owned of queues.values()) await owned.pause();
      for (const worker of workers) await worker.close();
      await publisher.close();
      await Promise.all([gw.stop(), other.stop()]);
      if (ingest && inbound) {
        await ingest.stop();
        await inbound.fake.stop();
        await inbound.streams.cleanup();
        await ingest.cleanup();
      }
      const messages = await w.rows<{
        ext: string;
        account: string;
      }>(sql`SELECT external_message_id::text AS ext,
        channel_account_id::text AS account FROM messages WHERE external_message_id IS NOT NULL`);
      const keys = new Set<string>();
      for (const m of messages)
        for (let attempt = 0; attempt <= ZALO_SEND_MAX_ATTEMPT; attempt++) {
          keys.add(zaloSendClaimKey(m.account, m.ext, attempt));
          keys.add(zaloSendReplyKey(m.account, m.ext, attempt));
        }
      for (const account of [w.account, w.accountQ3]) {
        const owned =
          queues.get(account) ??
          new Queue(sendQueueName(account), {
            connection: redisOptions(config.redis),
            prefix: QUEUE_PREFIX,
          });
        await owned.obliterate({ force: true });
        await owned.close();
        await redis.srem(SEND_QUEUES_KEY, sendQueueName(account));
        keys.add(`${QUEUE_PREFIX}:${sendQueueName(account)}:limiter`);
        keys.add(zaloSendCommandKey(account));
        for (const key of limiterKeys(account)) keys.add(key);
      }
      if (keys.size) await redis.del(...keys);
      redis.disconnect();
      await closeOutboxRelay();
    },
  };
}
export type CampaignE2eHarness = Awaited<ReturnType<typeof startHarness>>;
export const stopHarness = (h: CampaignE2eHarness) => h.stop();
