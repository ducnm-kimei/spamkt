// S6-15e (permissions.md §7.7, CLAUDE.md invariants 7 and 8): every S6 write route over real
// HTTP/Compose DB, then real campaign notification and dispatch handlers and outbox publication
// to BullMQ. Scan whole audit/outbox/notification rows, job data and the sweep's logger tee.
// Failures assert counts and store names only: never print a canary, phone or response body.
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  JOB_CATALOGUE,
  type JobEnvelope,
  jobEnvelopeSchema,
  QUEUE_PREFIX,
  sendQueueName,
} from '@spamkt/shared';
import { Queue } from 'bullmq';
import { sql } from 'drizzle-orm';
import { Redis } from 'ioredis';
import { v7 as uuid } from 'uuid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  branches,
  customerTagDefs,
  customerTags,
  userBranchRoles,
} from '../../src/db/schema/index.js';
import { createCampaignDispatchHandlers } from '../../src/modules/campaign/campaign-dispatch.job.js';
import { createCampaignNotifyHandlers } from '../../src/modules/campaign/campaign-notify.js';
import { accountOfTenant } from '../../src/modules/channel/channel-account.repository.js';
import { seedSystemRoles } from '../../src/modules/rbac/seed-system-roles.js';
import { redisOptions } from '../../src/platform/config/config.module.js';
import { closeDatabase, type OutboxEvent, withTenant } from '../../src/platform/db/index.js';
import {
  createRelayLogger,
  OutboxPublisher,
  relayJobId,
  relayOwnership,
  SEND_QUEUES_KEY,
} from '../../src/platform/outbox/relay.js';
import { asOwnerTenant } from '../support/bare-tenant-fixture.js';
import { giveCampaignPlan } from '../support/campaign-plan.js';
import { send } from '../support/http.js';
import {
  bindHost,
  config,
  json,
  type Server,
  type SignedIn,
  signedIn,
  startServer,
} from '../support/session-http.js';
import { createTestTenant } from '../support/tenant-fixture.js';

type Key = 'owner' | 'mgrQ1';
type Entity = { id: string; version: number; status: string };
interface World {
  tenant: string;
  host: string;
  branch: string;
  account: string;
  customer: string;
  tag: string;
  actors: Record<Key, SignedIn>;
  campaignIds: string[];
  rejectionStored: number;
}

// UUID v7 tails are random; their timestamp heads are not.
const RAND = uuid().replaceAll('-', '').slice(-8).toUpperCase();
const CAMPAIGN_NAME = `CAMPAIGNSWEEP-NAME-${RAND}`;
const SEGMENT_NAME = `CAMPAIGNSWEEP-SEG-${RAND}`;
const TEMPLATE = `private-note-campaign-sweep ${RAND} {ten_khach}`;
const REJECT_REASON = `private-note-campaign-sweep reject ${RAND}`;
const CUSTOMER_NAME = `CAMPAIGNSWEEP-CUST-${RAND}`;
const TAG_NAME = `CAMPAIGNSWEEP-TAG-${RAND}`;
const PHONE = '+84912345678';
const PHONE_DIGITS = '912345678';
const CANARIES = [
  CAMPAIGN_NAME,
  SEGMENT_NAME,
  TEMPLATE,
  REJECT_REASON,
  CUSTOMER_NAME,
  TAG_NAME,
  'CAMPAIGNSWEEP-',
  'private-note-campaign-sweep',
  PHONE_DIGITS,
  'birthday:2026',
  '1990-03-11',
  '{"type":"new_customer","delayMinutes":10079}',
  '{"type": "new_customer", "delayMinutes": 10079}',
];
/** Only the count is asserted, so a failure cannot print private text. */
const leaks = (text: string) => CANARIES.filter((canary) => text.includes(canary)).length;
const LOCAL_DAY = new Date(Date.now() + 7 * 3_600_000 + 2 * 86_400_000).toISOString().slice(0, 10);
const STARTS_AT = `${LOCAL_DAY}T09:00:00+07:00`;
const NOW = Date.parse(`${LOCAL_DAY}T10:00:00+07:00`);

let server: Server;
let A: World;
let B: World;
let publisher: OutboxPublisher | undefined;
let redis: Redis | undefined;
const connection = redisOptions(config.redis);
const queues = new Map<string, Queue<JobEnvelope>>();
const relayedJobIds = new Set<string>();
const notified = new Set<string>();

/** Never attach the response body to a failed assertion: it can contain private text. */
async function call(
  w: World,
  key: Key,
  method: string,
  url: string,
  body?: unknown,
  status = method === 'POST' && (url === '/segments' || url === '/campaigns') ? 201 : 200,
): Promise<Entity> {
  const reply = await send(server.port, method, `${w.host}:${server.port}`, url, {
    lines: [['authorization', `Bearer ${w.actors[key].token}`]],
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  if (reply.status !== status)
    throw new Error(`${method} ${url}: status ${reply.status}, expected ${status}`);
  return json(reply.text) as unknown as Entity;
}

async function world(label: string): Promise<World> {
  const tenant = await createTestTenant();
  await giveCampaignPlan(tenant);
  const w: World = {
    tenant,
    host: `campaign-sweep-${label}-${RAND.toLowerCase()}.spa.localhost`,
    branch: uuid(),
    account: uuid(),
    customer: uuid(),
    tag: uuid(),
    actors: {
      owner: await signedIn(tenant, 'Sweep owner'),
      mgrQ1: await signedIn(tenant, 'Sweep manager'),
    },
    campaignIds: [],
    rejectionStored: 0,
  };
  bindHost(w.host, tenant);
  await withTenant(tenant, async (tx) => {
    await tx.insert(branches).values({ id: w.branch, tenantId: tenant, name: 'Q1' });
    const ids = await seedSystemRoles(tx, tenant);
    await tx.insert(userBranchRoles).values([
      { tenantId: tenant, userId: w.actors.owner.userId, roleId: ids.owner, branchId: null },
      { tenantId: tenant, userId: w.actors.mgrQ1.userId, roleId: ids.manager, branchId: w.branch },
    ]);
    await tx.execute(sql`INSERT INTO customers (id, tenant_id, primary_branch_id, source, full_name)
      VALUES (${w.customer}::uuid, ${tenant}::uuid, ${w.branch}::uuid, 'manual', ${CUSTOMER_NAME})`);
    await tx.execute(sql`INSERT INTO customer_identities
      (id, tenant_id, customer_id, kind, value, value_bidx)
      VALUES (${uuid()}::uuid, ${tenant}::uuid, ${w.customer}::uuid, 'phone', ${PHONE},
        decode(md5(${w.customer}) || md5(${PHONE}), 'hex'))`);
    await tx.insert(customerTagDefs).values({
      id: w.tag,
      tenantId: tenant,
      name: TAG_NAME,
      color: 'teal',
    });
    await tx.insert(customerTags).values({
      tenantId: tenant,
      customerId: w.customer,
      tagId: w.tag,
      createdBy: w.actors.owner.userId,
    });
  });
  // Same table-owner fixture as campaign-transitions.fixture.ts: spa_app cannot set session_state.
  await asOwnerTenant(tenant, (c) =>
    c.query(
      `INSERT INTO channel_accounts (id, tenant_id, branch_id, kind, session_state)
       VALUES ($1, $2, $3, 'zalo_personal', 'connected')`,
      [w.account, tenant, w.branch],
    ),
  );
  await withTenant(tenant, (tx) =>
    tx.execute(sql`INSERT INTO conversations
      (id, tenant_id, branch_id, channel_account_id, customer_id, thread_type, thread_id,
       status, status_at, last_message_at, last_inbound_at)
      VALUES (${uuid()}::uuid, ${tenant}::uuid, ${w.branch}::uuid, ${w.account}::uuid,
        ${w.customer}::uuid, 'user', ${`thr-${uuid()}`}, 'done', now() - interval '3 days',
        now() - interval '3 days', now() - interval '3 days')`),
  );
  return w;
}

/** Run queued notify events while their campaign is still in the matching state. */
async function notify(w: World) {
  const rows = await withTenant(w.tenant, async (tx) =>
    (
      await tx.execute<{ id: string; payload: { data: Record<string, unknown> } }>(sql`
        SELECT id::text AS id, payload FROM outbox_events
        WHERE event_type = 'queue.job' AND payload->>'type' = 'campaign.notify' ORDER BY id`)
    ).rows.filter((row) => !notified.has(row.id)),
  );
  const runner = createCampaignNotifyHandlers()['campaign.notify']?.[1];
  if (!runner || !('run' in runner)) throw new Error('CAMPAIGN_NOTIFY_RUNNER_MISSING');
  for (const row of rows) {
    await runner.run(JOB_CATALOGUE['campaign.notify'].data[1].parse(row.payload.data), {
      tenantId: w.tenant,
      jobId: row.id,
      inTenant: (fn) => withTenant(w.tenant, fn),
      delay: async () => {
        throw new Error('UNEXPECTED_DELAY');
      },
      rateLimit: async () => {
        throw new Error('UNEXPECTED_RATE_LIMIT');
      },
    });
    notified.add(row.id);
  }
}

class Delayed extends Error {}
async function dispatch(w: World, campaignId: string) {
  const runner = createCampaignDispatchHandlers({ now: () => NOW })['campaign.dispatch']?.[1];
  if (!runner || !('run' in runner)) throw new Error('CAMPAIGN_DISPATCH_RUNNER_MISSING');
  try {
    await runner.run(
      { campaignId },
      {
        tenantId: w.tenant,
        jobId: uuid(),
        inTenant: (fn) => withTenant(w.tenant, fn),
        delay: async () => {
          throw new Delayed('TEST_DELAYED');
        },
        rateLimit: async () => {
          throw new Error('UNEXPECTED_RATE_LIMIT');
        },
      },
    );
  } catch (error) {
    if (!(error instanceof Delayed)) throw error;
  }
}

/** Every S6 write route; the manager creates, the owner decides. Both tenants use the canaries. */
async function drive(w: World) {
  const filter = { tagIdsAny: [w.tag] };
  let segment = await call(w, 'mgrQ1', 'POST', '/segments', {
    name: SEGMENT_NAME,
    branchId: w.branch,
    filterVersion: 1,
    filter,
  });
  segment = await call(w, 'mgrQ1', 'PATCH', `/segments/${segment.id}`, {
    version: segment.version,
    name: `${SEGMENT_NAME} edited`,
    filterVersion: 1,
    filter: { ...filter, sources: ['manual'] },
  });
  const archived = await call(w, 'mgrQ1', 'POST', '/segments', {
    name: `${SEGMENT_NAME} archived`,
    branchId: w.branch,
    filterVersion: 1,
    filter,
  });
  await call(w, 'mgrQ1', 'PATCH', `/segments/${archived.id}`, {
    version: archived.version,
    status: 'archived',
  });
  await call(w, 'mgrQ1', 'POST', '/segments/preview', {
    channelAccountId: w.account,
    filterVersion: 1,
    filter: { ...filter, sources: ['manual'] },
  });
  const content = {
    name: CAMPAIGN_NAME,
    branchId: w.branch,
    channelAccountId: w.account,
    segmentId: segment.id,
    template: TEMPLATE,
    startsAt: STARTS_AT,
  };
  let campaign = await call(w, 'mgrQ1', 'POST', '/campaigns', content);
  w.campaignIds.push(campaign.id);
  const edit = (body: Record<string, unknown>) =>
    call(w, 'mgrQ1', 'PATCH', `/campaigns/${campaign.id}`, { version: campaign.version, ...body });
  const act = (action: string, key: Key = 'mgrQ1', extra: Record<string, unknown> = {}) =>
    call(w, key, 'POST', `/campaigns/${campaign.id}/${action}`, {
      version: campaign.version,
      ...extra,
    });
  campaign = await edit({ template: `${TEMPLATE} edited` });
  campaign = await act('submit');
  await notify(w);
  campaign = await act('reject', 'owner', { reason: REJECT_REASON });
  w.rejectionStored = await withTenant(w.tenant, async (tx) =>
    Number(
      (
        await tx.execute<{ n: number }>(sql`SELECT count(*)::int AS n FROM campaigns
          WHERE id = ${campaign.id}::uuid AND status = 'rejected'
            AND rejection_reason = ${REJECT_REASON}`)
      ).rows[0]?.n ?? 0,
    ),
  );
  await notify(w);
  campaign = await edit({ name: `${CAMPAIGN_NAME} revised`, template: `${TEMPLATE} revised` });
  campaign = await act('submit');
  await notify(w);
  campaign = await act('approve', 'owner');
  await notify(w);
  await dispatch(w, campaign.id);
  campaign = await call(w, 'mgrQ1', 'GET', `/campaigns/${campaign.id}`);
  expect(Number(campaign.status === 'running'), 'campaigns: dispatch running count').toBe(1);
  campaign = await act('pause');
  campaign = await act('resume');
  campaign = await act('cancel');

  const direct = await call(w, 'owner', 'POST', '/campaigns', {
    ...content,
    name: `${CAMPAIGN_NAME} direct`,
  });
  w.campaignIds.push(direct.id);
  await call(w, 'owner', 'POST', `/campaigns/${direct.id}/schedule`, { version: direct.version });
  await call(w, 'owner', 'PATCH', '/tenant/campaign', {
    maxPerCustomer7d: 1,
    autoPauseErrorPct: 5,
  });
  await call(w, 'owner', 'POST', `/customers/${w.customer}/opt-out`, {
    reasonCode: 'customer_request',
  });
  await call(w, 'owner', 'POST', `/customers/${w.customer}/opt-in`, {
    reasonCode: 'entered_by_mistake',
  });
  await continuousReads(w, segment.id);
}

/** S7-06g: stored config/enrollment canaries through both real read routes; no jobs or audits. */
async function continuousReads(w: World, segment: string) {
  const campaign = uuid();
  const enrollment = uuid();
  await withTenant(w.tenant, async (tx) => {
    await tx.execute(sql`INSERT INTO campaigns
      (id, tenant_id, branch_id, channel_account_id, kind, name, segment_id, trigger, steps, ends_at, created_by)
      VALUES (${campaign}, ${w.tenant}, ${w.branch}, ${w.account}, 'drip', ${CAMPAIGN_NAME}, ${segment},
        '{"type":"new_customer","delayMinutes":10079}'::jsonb,
        ${JSON.stringify([
          { delayDays: 0, template: TEMPLATE },
          { delayDays: 1, template: TEMPLATE },
        ])}::jsonb,
        now() + interval '30 days', ${w.actors.mgrQ1.userId})`);
    await tx.execute(sql`UPDATE customers SET full_name = ${`Call ${PHONE}`}, birth_date = '1990-03-11'
      WHERE id = ${w.customer}::uuid`);
    await tx.execute(sql`INSERT INTO campaign_enrollments
      (id, tenant_id, campaign_id, customer_id, source_key, trigger_type, anchor_at, current_step)
      VALUES (${enrollment}, ${w.tenant}, ${campaign}, ${w.customer}, 'birthday:2026', 'birthday',
        '2026-11-01T02:00:00Z', 2)`);
    await tx.execute(sql`INSERT INTO campaign_enrollments
      (id, tenant_id, campaign_id, customer_id, source_key, trigger_type, anchor_at,
        status, stop_reason, ended_at, current_step)
      VALUES (${uuid()}, ${w.tenant}, ${campaign}, ${w.customer}, 'birthday:2025', 'birthday',
        '2025-11-01T02:00:00Z', 'excluded', 'baseline', '2025-11-01T02:00:00Z', 1)`);
  });
  w.campaignIds.push(campaign);
  const snapshot = () =>
    withTenant(w.tenant, async (tx) => {
      const counts = [];
      for (const table of [
        'campaigns',
        'segments',
        'customers',
        'campaign_enrollments',
        'campaign_recipients',
        'campaign_status_history',
        'messages',
        'outbox_events',
        'audit_logs',
        'notifications',
      ])
        counts.push({
          table,
          ...(
            await tx.execute<{ n: number; digest: string }>(sql`
      SELECT count(*)::int AS n,
        md5(coalesce(string_agg(to_jsonb(r)::text, '' ORDER BY to_jsonb(r)::text), '')) AS digest
      FROM ${sql.raw(table)} r`)
          ).rows[0]!,
        });
      return counts;
    });
  const before = await snapshot();
  try {
    for (const key of ['owner', 'mgrQ1'] as const) {
      const previewBody = {
        branchId: w.branch,
        channelAccountId: w.account,
        segmentId: segment,
        kind: 'drip',
        trigger: { type: 'segment_entry' },
      };
      for (const [method, url, body] of [
        ['POST', '/campaigns/eligibility-preview', previewBody],
        [
          'POST',
          '/campaigns/eligibility-preview',
          { ...previewBody, kind: 'reactivation', trigger: { type: 'reactivation' } },
        ],
        ['GET', `/campaigns/${campaign}/enrollments`, undefined],
      ] as const) {
        const response = (await call(w, key, method, url, body)) as unknown as {
          total?: number;
          items?: { id: string; name: string | null; phone: string | null }[];
        };
        expect(leaks(JSON.stringify(response)), 'continuous read: payload leak count').toBe(0);
        if (method === 'GET') {
          expect(response.items?.length, 'continuous read: visible enrollment count').toBe(1);
          const row = response.items![0]!;
          expect(Number(row.id === enrollment), 'continuous read: positive row count').toBe(1);
          expect(
            Number(row.name === 'Call 09xx xxx 678'),
            'continuous read: sanitized name count',
          ).toBe(1);
          expect(Number(row.phone === '09xx xxx 678'), 'continuous read: masked phone count').toBe(
            1,
          );
        } else if (body?.kind === 'drip') {
          expect(response.total, 'continuous read: real candidate count').toBe(1);
        }
      }
      await call(
        w,
        key,
        'POST',
        '/campaigns/eligibility-preview',
        {
          ...previewBody,
          importBatchId: uuid(),
          phones: [PHONE],
        },
        400,
      );
    }
    expect(
      Number(JSON.stringify(await snapshot()) !== JSON.stringify(before)),
      'continuous read: changed store count',
    ).toBe(0);
    for (const [name, rows] of Object.entries(await stores(w)))
      expect(
        rows.filter((text) => leaks(text) > 0).length,
        `${name}: continuous read leak count`,
      ).toBe(0);
  } finally {
    await withTenant(w.tenant, (tx) =>
      tx.execute(sql`UPDATE customers
      SET full_name = ${CUSTOMER_NAME}, birth_date = NULL WHERE id = ${w.customer}::uuid`),
    );
  }
}

/** Whole rows, including outbox payloads. Tenant B is never read through A's context. */
const stores = (w: World) =>
  withTenant(w.tenant, async (tx) => {
    const text = async (query: ReturnType<typeof sql>) =>
      (await tx.execute<{ t: string }>(query)).rows.map((row) => row.t);
    return {
      audit_logs: await text(sql`SELECT to_jsonb(a)::text AS t FROM audit_logs a`),
      outbox_events: await text(sql`SELECT to_jsonb(o)::text AS t FROM outbox_events o`),
      notifications: await text(sql`SELECT to_jsonb(n)::text AS t FROM notifications n`),
    };
  });

/** Publish only this sweep's dispatch/send rows, without claiming another suite's outbox. */
async function publishJobs() {
  redis = new Redis({ ...connection, maxRetriesPerRequest: 1 });
  const client = redis;
  publisher = new OutboxPublisher(
    () => client,
    createRelayLogger('silent'),
    relayOwnership(accountOfTenant),
  );
  for (const w of [A, B]) {
    for (const name of [JOB_CATALOGUE['campaign.dispatch'].queue, sendQueueName(w.account)]) {
      if (!queues.has(name))
        queues.set(name, new Queue<JobEnvelope>(name, { connection, prefix: QUEUE_PREFIX }));
    }
    const events = await withTenant(
      w.tenant,
      async (tx) =>
        (
          await tx.execute<OutboxEvent & Record<string, unknown>>(sql`SELECT id::text AS id,
          tenant_id::text AS "tenantId", event_type AS "eventType", payload_version AS "payloadVersion",
          payload, created_at::text AS "createdAt" FROM outbox_events
          WHERE event_type = 'queue.job' AND payload->>'type' IN ('campaign.dispatch', 'campaign.send')`)
        ).rows,
    );
    expect(events.length, 'outbox_events: jobs to publish').toBeGreaterThan(0);
    for (const event of events) relayedJobIds.add(relayJobId(event));
    const result = await publisher.publish(events);
    expect(Number(result.failed), 'BullMQ: publication failure count').toBe(0);
    expect(result.published.length, 'BullMQ: published count').toBe(events.length);
  }
}

beforeAll(async () => {
  server = await startServer();
  [A, B] = [await world('a'), await world('b')];
  await drive(A);
  await drive(B);
  await publishJobs();
}, 120_000);
afterAll(async () => {
  try {
    // Shared dispatch queue: remove only this sweep's ids, never obliterate or flush it.
    for (const queue of queues.values()) {
      for (const id of relayedJobIds) await (await queue.getJob(id))?.remove();
    }
    if (redis && A && B)
      await redis.srem(SEND_QUEUES_KEY, sendQueueName(A.account), sendQueueName(B.account));
  } finally {
    await Promise.all([
      ...[...queues.values()].map((queue) => queue.close()),
      publisher?.close(),
      server?.app.close(),
    ]);
    await closeDatabase();
  }
});

describe('S6 campaign privacy sweep', () => {
  it('keeps every canary and full phone out of audit, outbox payloads and notifications', async () => {
    for (const w of [A, B]) {
      for (const [name, rows] of Object.entries(await stores(w))) {
        expect(rows.length, name).toBeGreaterThan(0);
        expect([name, rows.filter((text) => leaks(text) > 0).length]).toEqual([name, 0]);
        expect([name, rows.filter((text) => text.includes(PHONE_DIGITS)).length]).toEqual([
          name,
          0,
        ]);
      }
    }
  });

  it('stores the rejection reason on the campaign while rejected, with no copy in other stores', async () => {
    for (const w of [A, B]) {
      expect(w.rejectionStored, 'campaigns: stored rejection count').toBe(1);
      for (const [name, rows] of Object.entries(await stores(w)))
        expect([name, rows.filter((text) => text.includes(REJECT_REASON)).length]).toEqual([
          name,
          0,
        ]);
    }
  });

  it('audits segment field codes and template changed codes without their values', async () => {
    for (const w of [A, B]) {
      const rows = await withTenant(
        w.tenant,
        async (tx) =>
          (
            await tx.execute<{ action: string; after: Record<string, unknown>; t: string }>(sql`
            SELECT action, after, to_jsonb(a)::text AS t FROM audit_logs a
            WHERE action IN ('segment.changed', 'campaign.config_changed')`)
          ).rows,
      );
      const segments = rows.filter((row) => row.action === 'segment.changed');
      expect(segments.length, 'segment.changed: audit count').toBeGreaterThanOrEqual(4);
      expect(
        segments.filter(
          (row) =>
            JSON.stringify(Object.keys(row.after).sort()) !==
            JSON.stringify(['branchId', 'change', 'fieldCodes']),
        ).length,
        'segment.changed: unexpected field count',
      ).toBe(0);
      expect(
        segments.filter(
          (row) =>
            Array.isArray(row.after.fieldCodes) && row.after.fieldCodes.includes('tagIdsAny'),
        ).length,
        'segment.changed: tag field code count',
      ).toBeGreaterThan(0);
      expect(
        segments.filter(
          (row) =>
            !Array.isArray(row.after.fieldCodes) ||
            row.after.fieldCodes.some(
              (code) => !['name', 'status', 'tagIdsAny', 'sources'].includes(code),
            ),
        ).length,
        'segment.changed: invalid field code count',
      ).toBe(0);
      expect(
        segments.filter((row) => row.t.includes(w.tag) || leaks(row.t) > 0).length,
        'segment.changed: value leak count',
      ).toBe(0);
      const templates = rows.filter(
        (row) => row.action === 'campaign.config_changed' && Object.hasOwn(row.after, 'template'),
      );
      expect(templates.length, 'campaign.config_changed: template audit count').toBeGreaterThan(0);
      expect(
        templates.filter((row) => row.after.template !== 'changed').length,
        'campaign.config_changed: invalid code count',
      ).toBe(0);
    }
  });

  it('keeps tenant A campaign ids out of every store of tenant B', async () => {
    for (const [name, rows] of Object.entries(await stores(B)))
      expect([
        name,
        rows.filter((text) => A.campaignIds.some((id) => text.includes(id))).length,
      ]).toEqual([name, 0]);
    const count = await withTenant(
      B.tenant,
      async (tx) =>
        (
          await tx.execute<{ n: number }>(sql`SELECT count(*)::int AS n FROM campaigns
          WHERE id = ANY(${sql.param(A.campaignIds)}::uuid[])`)
        ).rows[0]?.n ?? 0,
    );
    expect(count, 'campaigns: foreign campaign count').toBe(0);
  });

  it('keeps BullMQ job data private and campaign.send data limited to recipientId', async () => {
    for (const w of [A, B]) {
      for (const name of [JOB_CATALOGUE['campaign.dispatch'].queue, sendQueueName(w.account)]) {
        const queue = queues.get(name)!;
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
        const store =
          name === JOB_CATALOGUE['campaign.dispatch'].queue ? 'BullMQ dispatch' : 'BullMQ send';
        expect(jobs.length, store).toBeGreaterThan(0);
        expect([store, jobs.filter((job) => leaks(JSON.stringify(job.data)) > 0).length]).toEqual([
          store,
          0,
        ]);
        expect(
          jobs.filter((job) => !jobEnvelopeSchema.safeParse(job.data).success).length,
          `${store}: invalid envelope count`,
        ).toBe(0);
        const sendJobs = jobs.filter((job) => job.data.type === 'campaign.send');
        if (name === sendQueueName(w.account)) expect(sendJobs.length, store).toBeGreaterThan(0);
        expect(
          sendJobs.filter(
            (job) => !Object.hasOwn(JOB_CATALOGUE['campaign.send'].data, job.data.version),
          ).length,
          'BullMQ send: unknown version count',
        ).toBe(0);
        expect(
          sendJobs.filter((job) => Object.keys(job.data.data).sort().join(',') !== 'recipientId')
            .length,
          'BullMQ send: invalid data key count',
        ).toBe(0);
        expect(
          sendJobs.filter(
            (job) => !JOB_CATALOGUE['campaign.send'].data[1].safeParse(job.data.data).success,
          ).length,
          'BullMQ send: invalid recipient count',
        ).toBe(0);
      }
    }
  });

  it('keeps the canaries and full phone out of the sweep log tee', ({ skip }) => {
    const dir = process.env.TEST_LOG_DIR;
    if (!dir) return skip(true, 'TEST_LOG_DIR is unset; run with the API log tee enabled');
    const hash = createHash('sha1').update(expect.getState().testPath!).digest('hex').slice(0, 12);
    const file = join(dir, `${process.pid}-${hash}.ndjson`);
    if (!existsSync(file)) return skip(true, 'the tee wrote no line for this file');
    const lines = readFileSync(file, 'utf8').split('\n').filter(Boolean);
    expect(lines.filter((line) => leaks(line) > 0).length, 'tee: leaked line count').toBe(0);
  });
});
