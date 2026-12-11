// S7-20c: real HTTP/RLS/outbox/BullMQ; only the gateway boundary is FakeChannel.
// Assert counts with surface names, never private rows or response bodies. Negative proof:
// logger.debug(LOG.requestFailed, { birthDate }) in a tick/send/notify handler makes the tee
// assertion red; copying that value into any persisted payload makes that surface's count red.
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  CAMPAIGN_PUSH_KINDS,
  JOB_CATALOGUE,
  QUEUE_PREFIX,
  jobEnvelopeSchema,
  sendQueueName,
} from '@spamkt/shared';
import { FakeChannel } from '@spamkt/shared/testing';
import { Queue } from 'bullmq';
import { sql } from 'drizzle-orm';
import { Redis } from 'ioredis';
import { v7 as uuid } from 'uuid';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { createCampaignNotifyHandlers } from '../../src/modules/campaign/campaign-notify.js';
import { customerCreatedSubscription } from '../../src/modules/campaign/campaign-trigger.consumer.js';
import { accountOfTenant } from '../../src/modules/channel/channel-account.repository.js';
import {
  buildCampaignPayload,
  buildNotificationPayload,
} from '../../src/modules/push/push-payload.js';
import { redisOptions } from '../../src/platform/config/config.module.js';
import { type OutboxEvent, withTenant } from '../../src/platform/db/index.js';
import {
  createRelayLogger,
  OutboxPublisher,
  relayJobId,
  relayOwnership,
} from '../../src/platform/outbox/relay.js';
import type { JobRunner } from '../../src/platform/queue/index.js';
import {
  createContinuous,
  registerHarness,
  runSlot,
  seedTick,
  shiftSource,
} from '../support/campaign-e2e-continuous.js';
import {
  at,
  buildCampaignE2eWorld,
  startHarness,
  type CampaignE2eHarness,
  type CampaignE2eWorld,
} from '../support/campaign-e2e-world.js';
import { harness as ingestHarness, message, type IngestFixture } from '../support/core-ingest.js';
import { config } from '../support/session-http.js';
import { createTestStreams } from '../support/zalo-stream.js';
import { asOwnerTenant } from '../support/bare-tenant-fixture.js';

const R = randomBytes(6)
  .toString('hex')
  .toUpperCase()
  .replace(/[0-9]/g, (digit) => String.fromCharCode(65 + Number(digit)));
const name = `S7SWEEP-NAME-${R}`;
const template = `S7SWEEP-TPL-${R} {ten_khach}`;
const tagName = `S7SWEEP-TAG-${R}`;
const customerName = `S7SWEEP-CUST-${R}`;
const markers = [name, template, tagName, customerName, '1987-06-15', '912345678', 'S7SWEEP-'];
const leaked = (text: string) => markers.filter((marker) => text.includes(marker)).length;
const clean = (surface: string, values: unknown[]) =>
  expect(values.filter((value) => leaked(JSON.stringify(value)) > 0).length, surface).toBe(0);
const iso = (ms: number) => new Date(ms).toISOString();
const LONG = 120_000;
let w: CampaignE2eWorld;
let b: CampaignE2eWorld;
let h: CampaignE2eHarness | undefined;
let tag: string;
let segment: string;
const campaignIds: string[] = [];

beforeEach(async () => {
  w = await buildCampaignE2eWorld();
  b = await buildCampaignE2eWorld();
  const call = w.call;
  w.call = async (actor, method, path, body) => {
    const reply = await call(
      actor,
      method,
      path,
      path === '/campaigns' ? { ...(body as Record<string, unknown>), name } : body,
    );
    const expected =
      method === 'POST' && ['/customers', '/campaigns', '/segments'].includes(path) ? 201 : 200;
    if (reply.status !== expected) {
      const diagnostic =
        reply.status === 422
          ? ` ${JSON.stringify({ code: (JSON.parse(reply.text) as { code?: unknown }).code })}`
          : '';
      throw new Error(`HTTP ${method} ${path}: ${reply.status}${diagnostic}`);
    }
    return reply;
  };
  tag = uuid();
  await w.rows(sql`INSERT INTO customer_tag_defs (id, tenant_id, name, color)
    VALUES (${tag}, ${w.tenant}, ${tagName}, 'teal')`);
  const response = await w.call(w.owner, 'POST', '/segments', {
    name: tagName,
    branchId: w.branchQ1,
    filterVersion: 1,
    filter: { tagIdsAny: [tag] },
  });
  segment = (JSON.parse(response.text) as { id: string }).id;
}, LONG);

afterEach(async () => {
  try {
    await h?.stop();
  } finally {
    h = undefined;
    campaignIds.length = 0;
    await b?.close();
    await w?.close();
  }
}, LONG);

async function campaign(input: Parameters<typeof createContinuous>[1]) {
  const row = await createContinuous(w, { ...input, segmentId: segment });
  campaignIds.push(row.id);
  return row.id;
}
async function start() {
  h = await startHarness(w);
  registerHarness(w, h);
  return h;
}
async function customer(phone = false) {
  const reply = await w.call(w.owner, 'POST', '/customers', {
    fullName: customerName,
    birthDate: '1987-06-15',
    ...(phone ? { phone: '+84912345678' } : {}),
  });
  const id = (JSON.parse(reply.text) as { id: string }).id;
  // S15-06e: POST /customers stores no primary branch (ADR 0003 M19); new_customer still reads it
  // until S15-08, so the fixture places the customer at the campaign's branch.
  await w.rows(
    sql`UPDATE customers SET primary_branch_id = ${w.branchQ1}::uuid WHERE id = ${id}::uuid`,
  );
  await w.rows(sql`INSERT INTO customer_tags (tenant_id, customer_id, tag_id, created_by)
    VALUES (${w.tenant}, ${id}, ${tag}, ${w.owner.userId})`);
  await w.rows(sql`INSERT INTO conversations (id, tenant_id, branch_id, channel_account_id,
    customer_id, thread_type, thread_id, status, status_at, last_message_at, last_inbound_at)
    VALUES (gen_random_uuid(), ${w.tenant}, ${w.branchQ1}, ${w.account}, ${id}, 'user',
      ${`thread-${id}`}, 'done', now() - interval '3 days', now() - interval '3 days', now() - interval '3 days')`);
  return id;
}
async function enroll(id: string, campaignId: string, anchorAt: number) {
  const [event] = await w.rows<{ id: string; payload: unknown }>(sql`SELECT id::text AS id, payload
    FROM outbox_events WHERE event_type = 'customer.created' AND payload->>'customerId' = ${id}`);
  expect(Number(event !== undefined), 'customer.created').toBe(1);
  await customerCreatedSubscription.handle({
    tenantId: w.tenant,
    eventId: event!.id,
    data: customerCreatedSubscription.schema.parse(event!.payload),
  });
  const rows = await w.rows(sql`SELECT 1 FROM campaign_enrollments
    WHERE campaign_id = ${campaignId}::uuid AND customer_id = ${id}::uuid`);
  expect(rows.length, 'campaign_enrollments').toBe(1);
  await shiftSource(w, campaignId, { anchorAt });
}
const notified = new Set<string>();
async function notify() {
  const jobs = await w.rows<{ id: string; data: Record<string, unknown> }>(sql`
    SELECT id::text AS id, payload->'data' AS data FROM outbox_events
    WHERE event_type = 'queue.job' AND payload->>'type' = 'campaign.notify' ORDER BY created_at, id`);
  const runner = createCampaignNotifyHandlers()['campaign.notify']![1] as JobRunner;
  for (const job of jobs.filter((row) => !notified.has(row.id))) {
    await runner.run(job.data, {
      tenantId: w.tenant,
      jobId: job.id,
      inTenant: (fn) => withTenant(w.tenant, fn),
      delay: async () => {
        throw new Error('UNEXPECTED_DELAY');
      },
      rateLimit: async () => {
        throw new Error('UNEXPECTED_RATE_LIMIT');
      },
    });
    notified.add(job.id);
  }
}

async function scan() {
  await notify();
  const surfaces = await w.rows<{ surface: string; value: unknown }>(sql`
    SELECT 'audit_logs' AS surface, to_jsonb(a) AS value FROM audit_logs a
    UNION ALL SELECT 'outbox_events', payload FROM outbox_events
    UNION ALL SELECT 'campaign_status_history', to_jsonb(s) FROM campaign_status_history s
    UNION ALL SELECT 'campaign_recipients', to_jsonb(r) FROM campaign_recipients r
    UNION ALL SELECT 'campaign_enrollments', to_jsonb(e) FROM campaign_enrollments e
    UNION ALL SELECT 'notifications', to_jsonb(n) FROM notifications n`);
  for (const surface of [
    'audit_logs',
    'outbox_events',
    'campaign_status_history',
    'campaign_recipients',
    'campaign_enrollments',
    'notifications',
  ]) {
    const values = surfaces.filter((row) => row.surface === surface).map((row) => row.value);
    expect(values.length, surface).toBeGreaterThan(0);
    clean(surface, values);
  }
  for (const event of ['campaign.progress', 'campaign.status_changed']) {
    const values = await w.rows(sql`SELECT payload FROM outbox_events WHERE event_type = ${event}`);
    expect(values.length, event).toBeGreaterThan(0);
    clean(event, values);
  }
  const notifications = await w.rows<{ kind: string; ref: string }>(sql`
    SELECT kind, ref_id::text AS ref FROM notifications WHERE kind LIKE 'campaign_%'`);
  for (const row of notifications) {
    const kind = CAMPAIGN_PUSH_KINDS.find((kind) => kind === row.kind);
    expect(Number(kind !== undefined), 'push kind').toBe(1);
    for (const privacy of [true, false])
      clean('campaign push', [buildCampaignPayload({ kind: kind!, id: row.ref, privacy })]);
  }
  for (const privacy of [true, false]) {
    const payload = JSON.parse(
      buildNotificationPayload({
        kind: 'message',
        conversationId: w.owner.userId,
        customerName,
        privacy,
      }),
    ) as { body: string };
    clean('notification body', [payload.body]);
  }
  const ids = [w.tenant, w.account, w.branchQ1, tag, ...campaignIds];
  const foreign = await b.rows<{ value: unknown }>(sql`
    SELECT to_jsonb(c) AS value FROM campaigns c
    UNION ALL SELECT to_jsonb(c) FROM customers c
    UNION ALL SELECT to_jsonb(e) FROM campaign_enrollments e
    UNION ALL SELECT to_jsonb(r) FROM campaign_recipients r
    UNION ALL SELECT to_jsonb(s) FROM campaign_status_history s
    UNION ALL SELECT to_jsonb(a) FROM audit_logs a
    UNION ALL SELECT to_jsonb(o) FROM outbox_events o
    UNION ALL SELECT to_jsonb(n) FROM notifications n
    UNION ALL SELECT to_jsonb(s) FROM segments s`);
  expect(foreign.length, 'tenant B').toBeGreaterThan(0);
  clean('tenant B', foreign);
  expect(
    foreign.filter((row) => ids.some((id) => JSON.stringify(row).includes(id))).length,
    'tenant B ids',
  ).toBe(0);

  // Materialize every durable job type, including tick/notify/push jobs the send harness leaves
  // untouched. Scan actual Redis data, and remove only these rows from shared queues afterwards.
  const events = await w.rows<
    OutboxEvent & Record<string, unknown>
  >(sql`SELECT id::text AS id, tenant_id::text AS "tenantId", event_type AS "eventType",
    payload_version AS "payloadVersion", payload, created_at::text AS "createdAt" FROM outbox_events WHERE event_type = 'queue.job'`);
  const publisher = new OutboxPublisher(
    () => new Redis({ ...redisOptions(config.redis), maxRetriesPerRequest: 1 }),
    createRelayLogger('silent'),
    relayOwnership(accountOfTenant),
  );
  const queues = new Map<string, Queue>();
  try {
    const published = await publisher.publish(events);
    expect(Number(published.failed), 'BullMQ publication').toBe(0);
    expect(published.published.length, 'BullMQ publication').toBe(events.length);
    const names = new Set([
      ...Object.values(JOB_CATALOGUE).map((job) => job.queue),
      sendQueueName(w.account),
      sendQueueName(w.accountQ3),
    ]);
    let sends = 0;
    for (const name of names) {
      const queue = new Queue(name, {
        prefix: QUEUE_PREFIX,
        connection: redisOptions(config.redis),
      });
      queues.set(name, queue);
      const jobs = (
        await queue.getJobs([
          'waiting',
          'prioritized',
          'delayed',
          'active',
          'completed',
          'failed',
          'waiting-children',
        ])
      ).filter((job) => job.data.tenantId === w.tenant);
      clean(
        'BullMQ job data',
        jobs.map((job) => job.data),
      );
      expect(
        jobs.filter((job) => !jobEnvelopeSchema.safeParse(job.data).success).length,
        'BullMQ envelope',
      ).toBe(0);
      const sendJobs = jobs.filter((job) => job.data.type === 'campaign.send');
      sends += sendJobs.length;
      expect(
        sendJobs.filter((job) => Object.keys(job.data.data).join(',') !== 'recipientId').length,
        'BullMQ campaign.send keys',
      ).toBe(0);
      expect(
        sendJobs.filter(
          (job) => !JOB_CATALOGUE['campaign.send'].data[1].safeParse(job.data.data).success,
        ).length,
        'BullMQ campaign.send data',
      ).toBe(0);
    }
    expect(sends, 'BullMQ campaign.send').toBeGreaterThan(0);
  } finally {
    for (const event of events) {
      const envelope = jobEnvelopeSchema.parse(event.payload);
      const name =
        envelope.type === 'campaign.send' || envelope.type === 'message.send'
          ? sendQueueName(w.account)
          : JOB_CATALOGUE[envelope.type].queue;
      await queues.get(name)?.remove(relayJobId(event));
    }
    for (const queue of queues.values()) await queue.close();
    await publisher.close();
  }
  const dir = process.env.TEST_LOG_DIR;
  if (dir) {
    const hash = createHash('sha1').update(expect.getState().testPath!).digest('hex').slice(0, 12);
    const file = join(dir, `${process.pid}-${hash}.ndjson`);
    expect(Number(existsSync(file)), 'log tee').toBe(1);
    clean('log tee', readFileSync(file, 'utf8').split('\n').filter(Boolean));
  }
}

it(
  'sweeps event enrollment, sends, ending and ended notifications',
  async () => {
    const id = await campaign({
      kind: 'event',
      trigger: { type: 'new_customer', delayMinutes: 60 },
      steps: [{ delayDays: 0, template }],
      endsAtDays: 4,
    });
    const person = await customer(true);
    await enroll(person, id, at('09:00'));
    await w.rows(
      sql`UPDATE campaigns SET ends_at = ${iso(at('10:00', 2))}::timestamptz WHERE id = ${id}::uuid`,
    );
    const harness = await start();
    expect((await runSlot(w, id, at('10:00'))).length, 'event send').toBe(1);
    await notify();
    expect(
      (await w.rows(sql`SELECT 1 FROM notifications WHERE kind = 'campaign_ending'`)).length,
      'campaign_ending',
    ).toBeGreaterThan(0);
    await runSlot(w, id, at('10:00', 2));
    await notify();
    expect(
      (await w.rows(sql`SELECT 1 FROM notifications WHERE kind = 'campaign_ended'`)).length,
      'campaign_ended',
    ).toBeGreaterThan(0);
    expect(harness.commands.length, 'gateway commands').toBe(1);
    await scan();
  },
  LONG,
);

it(
  'sweeps birthday enrollment and its first step',
  async () => {
    const id = await campaign({
      kind: 'event',
      trigger: { type: 'birthday' },
      steps: [{ delayDays: 0, template }],
    });
    await customer(true);
    const year = new Date().getUTCFullYear() + 1;
    const birthday = Date.parse(`${year}-06-15T10:00:00+07:00`);
    await w.rows(
      sql`UPDATE campaigns SET ends_at = ${iso(birthday + 86_400_000)}::timestamptz WHERE id = ${id}::uuid`,
    );
    await seedTick(w, id);
    await start();
    expect((await runSlot(w, id, birthday)).length, 'birthday send').toBe(1);
    await scan();
  },
  LONG,
);

it(
  'sweeps drip sends, reply and booking stops',
  async () => {
    const id = await campaign({
      kind: 'drip',
      trigger: { type: 'new_customer', delayMinutes: 60 },
      steps: [
        { delayDays: 0, template },
        { delayDays: 3, template },
      ],
    });
    const replying = await customer(true),
      booking = await customer();
    await enroll(replying, id, at('09:00'));
    await enroll(booking, id, at('09:00'));
    await start();
    expect((await runSlot(w, id, at('10:00'))).length, 'drip send').toBe(2);
    const ingest = ingestHarness(),
      streams = createTestStreams(ingest.redis);
    const fake = new FakeChannel({ echo: 'none' });
    const scope = {
      tenantId: w.tenant,
      channelAccountId: w.account,
      kind: 'zalo_personal' as const,
    };
    const fixture: IngestFixture = { ...scope, fake, streams };
    try {
      await streams.register(w.account);
      await fake.start(scope);
      fake.onEvent(async (event) => {
        await streams.appendEvent(scope, event, null);
      });
      const outcomes = ingest.consume(fixture);
      await fake.inject(
        message(fixture, {
          threadId: `thread-${replying}`,
          senderUid: `thread-${replying}`,
          text: customerName,
        }),
      );
      await ingest.drained(fixture, outcomes, 1);
    } finally {
      await ingest.stop();
      await fake.stop();
      await streams.cleanup();
      await ingest.cleanup();
    }
    const service = uuid(),
      link = uuid();
    await w.rows(
      sql`INSERT INTO services (id, tenant_id, name, duration_minutes) VALUES (${service}, ${w.tenant}, 'Sweep service', 60)`,
    );
    await w.rows(
      sql`INSERT INTO branch_services (tenant_id, branch_id, service_id) VALUES (${w.tenant}, ${w.branchQ1}, ${service})`,
    );
    await w.rows(
      sql`INSERT INTO branch_performers (tenant_id, branch_id, user_id) VALUES (${w.tenant}, ${w.branchQ1}, ${w.owner.userId})`,
    );
    await w.rows(sql`INSERT INTO booking_links (id, tenant_id, customer_id, branch_id, conversation_id, purpose, token_digest, expires_at, created_by, campaign_id)
    SELECT ${link}, ${w.tenant}, ${booking}, ${w.branchQ1}, id, 'booking', sha256(convert_to(random()::text, 'UTF8')),
      now() + interval '6 days', ${w.owner.userId}, ${id} FROM conversations WHERE customer_id = ${booking}::uuid`);
    await w.rows(sql`INSERT INTO appointments (id, tenant_id, customer_id, branch_id, service_id, performer_user_id,
    starts_at, ends_at, blocked_until, status, source, booking_link_id, consent_text_version, consented_at)
    VALUES (${uuid()}, ${w.tenant}, ${booking}, ${w.branchQ1}, ${service}, ${w.owner.userId},
      ${iso(at('10:00', 1))}::timestamptz, ${iso(at('11:00', 1))}::timestamptz, ${iso(at('11:00', 1))}::timestamptz,
      'pending', 'booking_link', ${link}, 'v1', now())`);
    await runSlot(w, id, at('12:00', 3));
    await runSlot(w, id, at('13:00', 3));
    const stopped = await w.rows<{ reason: string }>(
      sql`SELECT stop_reason AS reason FROM campaign_enrollments WHERE campaign_id = ${id}::uuid`,
    );
    expect(stopped.filter((row) => row.reason === 'replied').length, 'reply stop').toBe(1);
    expect(stopped.filter((row) => row.reason === 'booked').length, 'booking stop').toBe(1);
    await scan();
  },
  LONG,
);

it(
  'sweeps three failures of twenty outcomes, auto-pause and channel down',
  async () => {
    const id = await campaign({
      kind: 'event',
      trigger: { type: 'new_customer', delayMinutes: 60 },
      steps: [{ delayDays: 0, template }],
    });
    for (let n = 0; n < 21; n++) await enroll(await customer(n === 0), id, at('09:00'));
    await asOwnerTenant(w.tenant, (client) =>
      client.query(
        `UPDATE campaign_recipients SET due_at = $2::timestamptz
        WHERE id IN (
          SELECT id FROM campaign_recipients WHERE campaign_id = $1::uuid AND status = 'pending'
          ORDER BY customer_id DESC, id DESC LIMIT 3
        )`,
        [id, iso(at('16:00'))],
      ),
    );
    const harness = await start();
    // Hold three recipients until 16:00, after six hourly slots of three successes. This leaves
    // 3 failures among the newest 20 outcomes without crossing the 10% threshold on the second failure.
    for (const hm of ['10:00', '11:00', '12:00', '13:00', '14:00', '15:00'])
      await runSlot(w, id, at(hm));
    expect(
      (
        await w.rows(
          sql`SELECT 1 FROM campaign_recipients WHERE campaign_id = ${id}::uuid AND status = 'sent'`,
        )
      ).length,
      'sent outcomes before failures',
    ).toBe(18);
    harness.gatewayFailing(3);
    for (const hm of ['16:00', '17:00']) {
      await runSlot(w, id, at(hm));
      const [row] = await w.rows<{ status: string }>(
        sql`SELECT status FROM campaigns WHERE id = ${id}::uuid`,
      );
      if (row?.status === 'auto_paused') break;
    }
    const outcomes = await w.rows<{ status: string }>(
      sql`SELECT status FROM campaign_recipients WHERE campaign_id = ${id}::uuid`,
    );
    expect(outcomes.filter((row) => row.status === 'sent').length, 'sent outcomes').toBe(18);
    expect(outcomes.filter((row) => row.status === 'failed').length, 'failed outcomes').toBe(3);
    const recent = await w.rows<{ status: string }>(sql`
      SELECT status FROM campaign_recipients
      WHERE campaign_id = ${id}::uuid AND status IN ('sent', 'failed')
      ORDER BY decided_at DESC, id DESC LIMIT 20`);
    expect(recent.length, 'auto-pause outcome window').toBe(20);
    expect(
      recent.filter((row) => row.status === 'failed').length,
      'failed outcomes in newest twenty',
    ).toBe(3);
    expect(
      (
        await w.rows(
          sql`SELECT 1 FROM campaigns WHERE id = ${id}::uuid AND status = 'auto_paused' AND pause_reason = 'error_rate'`,
        )
      ).length,
      'auto-pause',
    ).toBe(1);
    await notify();
    const down = await campaign({
      kind: 'event',
      trigger: { type: 'new_customer', delayMinutes: 60 },
      steps: [{ delayDays: 0, template }],
    });
    await harness.emitChannelDown(w.account);
    expect(
      (
        await w.rows(
          sql`SELECT 1 FROM campaigns WHERE id = ${down}::uuid AND pause_reason = 'channel_down'`,
        )
      ).length,
      'channel down',
    ).toBe(1);
    await scan();
  },
  LONG,
);
