// S0-08c1: the outbox relay's publisher and loop (platform/outbox/relay.ts) over relayBatch, against
// the real Compose Postgres and Valkey. CLAUDE.md invariants 1, 4, 7 and 8. A serial file
// (vitest.config.ts): relayBatch claims the pending events of every tenant, so every test starts by
// draining the outbox and nothing else runs meanwhile. Redis keys are test-owned: the relayed jobs
// are removed by id after the suite (never a FLUSH or an obliterate).
import { Writable } from 'node:stream';
import { QUEUE_PREFIX } from '@spamkt/shared';
import { Queue, Worker } from 'bullmq';
import { eq, sql } from 'drizzle-orm';
import { Redis } from 'ioredis';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import * as schema from '../../src/db/schema/index.js';
import { AuditWriter } from '../../src/modules/audit/audit-writer.js';
import {
  type ApiConfig,
  loadApiConfig,
  redisOptions,
} from '../../src/platform/config/config.module.js';
import {
  closeDatabase,
  closeOutboxRelay,
  type OutboxEvent,
  openOutboxRelay,
  relayBatch,
  withTenant,
} from '../../src/platform/db/index.js';
import {
  createRelayLogger,
  eventChannel,
  OutboxPublisher,
  OutboxRelayLoop,
  relayJobId,
} from '../../src/platform/outbox/relay.js';
import {
  createJobLogger,
  enqueue,
  type JobContext,
  type JobHandler,
  jobProcessor,
} from '../../src/platform/queue/index.js';

const SECRET = 'PAYLOAD-SENTINEL-0912345678';
const config: ApiConfig = loadApiConfig({ ...process.env, NODE_ENV: 'test' });
const redis = new Redis({ ...redisOptions(config.redis), maxRetriesPerRequest: 1 });
const subscriber = new Redis(redisOptions(config.redis));
const media = new Queue('media', { connection: redisOptions(config.redis), prefix: QUEUE_PREFIX });
const jobIds: string[] = []; // relayed jobs, removed after the suite

/** Captures JSON log lines (raw text too, to prove what never appears). */
function capture() {
  const lines: Record<string, unknown>[] = [];
  let raw = '';
  const destination = new Writable({
    write(chunk: Buffer, _encoding, done) {
      raw += chunk.toString();
      for (const line of chunk.toString().split('\n').filter(Boolean)) {
        lines.push(JSON.parse(line) as Record<string, unknown>);
      }
      done();
    },
  });
  return { destination, lines, raw: () => raw };
}

/** Publishes nothing: marks every pending row of every tenant (this file runs alone). */
async function drain(): Promise<void> {
  for (;;) {
    const { claimed } = await relayBatch(100, async (events) => ({
      published: events.map((e) => e.id),
    }));
    if (claimed === 0) return;
  }
}

beforeAll(() => openOutboxRelay());
beforeEach(drain);
afterAll(async () => {
  await Promise.allSettled(jobIds.map((id) => media.remove(id)));
  await media.close();
  redis.disconnect();
  subscriber.disconnect();
  await closeOutboxRelay();
  await closeDatabase();
});

async function newTenant(): Promise<string> {
  const tenantId = uuidv7();
  await withTenant(tenantId, async (tx) => {
    await tx.insert(schema.tenants).values({ id: tenantId, tenantId, name: 'Spa relay' });
  });
  return tenantId;
}

/** Writes an outbox event as spa_app in the tenant's transaction (any type, version, payload). */
async function insertEvent(
  tenantId: string,
  eventType: string,
  payload: Record<string, unknown>,
  { version = 1, id = uuidv7() } = {},
): Promise<string> {
  await withTenant(tenantId, (tx) =>
    tx.execute(sql`
      INSERT INTO outbox_events (id, tenant_id, event_type, payload_version, payload)
      VALUES (${id}::uuid, ${tenantId}::uuid, ${eventType}, ${version}, ${JSON.stringify(payload)}::jsonb)`),
  );
  return id;
}

const outboxRow = async (tenantId: string, id: string) =>
  (
    await withTenant(tenantId, (tx) =>
      tx.select().from(schema.outboxEvents).where(eq(schema.outboxEvents.id, id)),
    )
  )[0];

/** The event as relayBatch hands it over, read back as spa_app. */
async function eventOf(tenantId: string, id: string): Promise<OutboxEvent> {
  const row = await outboxRow(tenantId, id);
  if (!row) throw new Error('no such event');
  return {
    id,
    tenantId,
    eventType: row.eventType,
    payloadVersion: row.payloadVersion,
    payload: row.payload as Record<string, unknown>,
    createdAt: '2026-10-21T00:00:00.000000Z',
  };
}

async function enqueueMedia(tenantId: string, messageId = uuidv7()): Promise<string> {
  const { jobId } = await withTenant(tenantId, (tx) =>
    enqueue(tx, { tenantId, type: 'media.download', version: 1, data: { messageId } }),
  );
  jobIds.push(relayJobId({ tenantId, id: jobId }));
  return jobId;
}

/** A TEST-ONLY media.download handler: records what it saw, writes one branch per job (its id is the
 * job id, so a second run of the same job is a 23505, i.e. job.duplicate). */
function recordingHandler(gate?: Promise<void>) {
  const seen: { tenant: string; user: string; job: JobContext }[] = [];
  const handler: JobHandler = {
    async handle(tx, _data, job) {
      const { rows } = await tx.execute<{ tenant: string; user: string }>(
        sql`SELECT current_setting('app.tenant_id') AS tenant, current_user AS "user"`,
      );
      seen.push({ ...rows[0]!, job });
      await gate;
      await tx.insert(schema.branches).values({ id: job.jobId, tenantId: job.tenantId, name: 'b' });
    },
  };
  return { seen, handler };
}

const jobState = async (tenantId: string, id: string) =>
  (await media.getJob(relayJobId({ tenantId, id })))?.getState();

describe('relay: committed jobs reach BullMQ', () => {
  it('adds a committed job to its queue under a deterministic id; it runs once as spa_app', async () => {
    const tenantId = await newTenant();
    const { seen, handler } = recordingHandler();
    const processor = jobProcessor(
      'media',
      { 'media.download': { 1: handler } },
      createJobLogger('silent'),
    );
    const worker = new Worker('media', processor, {
      connection: { ...redisOptions(config.redis), maxRetriesPerRequest: null },
      prefix: QUEUE_PREFIX,
    });
    const out = capture();
    const publisher = new OutboxPublisher(redis, createRelayLogger('debug', out.destination));
    try {
      const jobId = await enqueueMedia(tenantId);
      expect(await relayBatch(100, publisher.publish)).toEqual({ claimed: 1, published: 1 });
      await vi.waitFor(async () => expect(await jobState(tenantId, jobId)).toBe('completed'), {
        timeout: 10_000,
      });
      expect(relayJobId({ tenantId, id: jobId })).toBe(`${tenantId}_${jobId}`);
      expect(seen).toEqual([{ tenant: tenantId, user: 'spa_app', job: expect.anything() }]);
      expect(seen[0]?.job).toMatchObject({ tenantId, jobId });
      expect((await outboxRow(tenantId, jobId))?.publishedAt).not.toBeNull();
      const job = await media.getJob(relayJobId({ tenantId, id: jobId }));
      expect(job?.opts).toMatchObject({
        attempts: 8,
        removeOnComplete: false,
        removeOnFail: false,
      });

      // Replay of a completed job (a crash after Redis accepted it, before the mark): the retained
      // job id adds nothing and the handler does not run again.
      expect(await publisher.publish([await eventOf(tenantId, jobId)])).toEqual({
        published: [jobId],
        failed: false,
      });
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect((await media.getJob(relayJobId({ tenantId, id: jobId })))?.timestamp).toBe(
        job?.timestamp,
      );
      expect(await jobState(tenantId, jobId)).toBe('completed');
      expect(seen).toHaveLength(1);
      // A second pass finds nothing pending.
      expect(await relayBatch(100, publisher.publish)).toEqual({ claimed: 0, published: 0 });
      expect(out.lines).toEqual([]);
    } finally {
      await worker.close();
      await publisher.close();
    }
  }, 20_000);

  it('never relays a job whose transaction rolled back', async () => {
    const tenantId = await newTenant();
    let jobId = '';
    await expect(
      withTenant(tenantId, async (tx) => {
        ({ jobId } = await enqueue(tx, {
          tenantId,
          type: 'media.download',
          version: 1,
          data: { messageId: uuidv7() },
        }));
        throw new Error('business rollback');
      }),
    ).rejects.toThrow('business rollback');
    const publisher = new OutboxPublisher(redis, createRelayLogger('silent'));
    expect(await relayBatch(100, publisher.publish)).toEqual({ claimed: 0, published: 0 });
    await publisher.close();
    expect(await outboxRow(tenantId, jobId)).toBeUndefined();
    expect(await media.getJob(relayJobId({ tenantId, id: jobId }))).toBeUndefined();
  });

  it('a replay between publication and marking keeps one job', async () => {
    const tenantId = await newTenant();
    const jobId = await enqueueMedia(tenantId);
    const publisher = new OutboxPublisher(redis, createRelayLogger('silent'));
    // Published, then the process "crashed" before marking: the row is still pending.
    await publisher.publish([await eventOf(tenantId, jobId)]);
    expect((await outboxRow(tenantId, jobId))?.publishedAt).toBeNull();
    const first = await media.getJob(relayJobId({ tenantId, id: jobId }));
    expect(await relayBatch(100, publisher.publish)).toEqual({ claimed: 1, published: 1 });
    await publisher.close();
    expect((await outboxRow(tenantId, jobId))?.publishedAt).not.toBeNull();
    const jobs = await media.getJobs(['waiting', 'prioritized', 'delayed', 'active', 'completed']);
    expect(jobs.filter((j) => (j.data as { jobId?: string }).jobId === jobId)).toHaveLength(1);
    expect((await media.getJob(relayJobId({ tenantId, id: jobId })))?.timestamp).toBe(
      first?.timestamp,
    );
    await media.remove(relayJobId({ tenantId, id: jobId })); // no later worker may run it
  });
});

describe('relay: refused events stay pending', () => {
  it('refuses unsupported versions, malformed or foreign jobs and bad types, logging codes only', async () => {
    const tenantId = await newTenant();
    const other = await newTenant();
    const envelope = (id: string, tenant = tenantId) => ({
      tenantId: tenant,
      type: 'media.download',
      version: 1,
      data: { messageId: uuidv7() },
      jobId: id,
    });
    const v2 = uuidv7();
    const foreign = uuidv7();
    const wrongId = uuidv7();
    const ids = [
      await insertEvent(tenantId, 'queue.job', envelope(v2), { version: 2, id: v2 }),
      await insertEvent(tenantId, 'queue.job', envelope(foreign, other), { id: foreign }),
      await insertEvent(tenantId, 'queue.job', envelope(uuidv7()), { id: wrongId }),
      await insertEvent(tenantId, 'queue.job', { ...envelope(uuidv7()), note: SECRET }),
      await insertEvent(tenantId, 'chat.message_received', { tenantId: other, note: SECRET }),
    ];
    const out = capture();
    const publisher = new OutboxPublisher(redis, createRelayLogger('debug', out.destination));
    expect(await relayBatch(100, publisher.publish)).toEqual({ claimed: 5, published: 0 });
    // The outbox CHECK refuses such a type; the relay rechecks it before building a channel.
    const badType = { ...(await eventOf(tenantId, ids[4]!)), eventType: `t:${other}:x` };
    expect(await publisher.publish([badType])).toEqual({ published: [], failed: false });
    await publisher.close();
    for (const id of ids) {
      expect((await outboxRow(tenantId, id))?.publishedAt).toBeNull();
      expect(await media.getJob(relayJobId({ tenantId, id }))).toBeUndefined();
    }
    expect(out.lines.map((l) => [l.msg, l.code, l.eventId])).toEqual([
      ['relay.event_refused', 'RELAY_VERSION_UNSUPPORTED', ids[0]],
      ['relay.event_refused', 'RELAY_TENANT_MISMATCH', ids[1]],
      ['relay.event_refused', 'RELAY_JOB_INVALID', ids[2]],
      ['relay.event_refused', 'RELAY_JOB_INVALID', ids[3]],
      ['relay.event_refused', 'RELAY_TENANT_MISMATCH', ids[4]],
      ['relay.event_refused', 'RELAY_TYPE_INVALID', ids[4]],
    ]);
    expect(out.raw()).not.toContain(SECRET);
    expect(out.raw()).not.toContain(other);
  });
});

describe('relay: other events go to tenant pub/sub', () => {
  it('publishes on t:<tenant>:<type> with the envelope, audit events included, and marks them', async () => {
    const tenantId = await newTenant();
    const other = await newTenant();
    const received: { channel: string; message: Record<string, unknown> }[] = [];
    const onMessage = (_pattern: string, channel: string, message: string) =>
      received.push({ channel, message: JSON.parse(message) as Record<string, unknown> });
    subscriber.on('pmessage', onMessage);
    await subscriber.psubscribe(`t:${tenantId}:*`, `t:${other}:*`);
    try {
      const thingId = uuidv7();
      const id = await insertEvent(tenantId, 'chat.message_received', { thingId });
      const audit = await new AuditWriter().recordStandalone(tenantId, {
        action: 'auth.login_failed',
        actor: { kind: 'anonymous' },
      });
      const audits = () =>
        withTenant(tenantId, async (tx) => (await tx.select().from(schema.auditLogs)).length);
      expect(await audits()).toBe(1);

      const publisher = new OutboxPublisher(redis, createRelayLogger('silent'));
      expect(await relayBatch(100, publisher.publish)).toEqual({ claimed: 2, published: 2 });
      await publisher.close();
      await vi.waitFor(() => expect(received).toHaveLength(2));
      expect(received).toEqual([
        {
          channel: eventChannel(tenantId, 'chat.message_received'),
          message: {
            eventId: id,
            tenantId,
            type: 'chat.message_received',
            version: 1,
            data: { thingId },
          },
        },
        {
          channel: `t:${tenantId}:audit.auth.login_failed`,
          message: expect.objectContaining({
            eventId: audit.id,
            tenantId,
            type: 'audit.auth.login_failed',
            version: 1,
          }),
        },
      ]);
      expect(received.some((r) => r.channel.includes(other))).toBe(false);
      expect((await outboxRow(tenantId, id))?.publishedAt).not.toBeNull();
      expect((await outboxRow(tenantId, audit.id))?.publishedAt).not.toBeNull();
      expect(await audits()).toBe(1); // the relay never writes audit_logs
      // A second pass publishes nothing more.
      expect(await relayBatch(100, publisher.publish)).toEqual({ claimed: 0, published: 0 });
    } finally {
      await subscriber.punsubscribe();
      subscriber.off('pmessage', onMessage);
    }
  });

  it('leaves events pending when Redis fails, and the loop backs off without logging payloads', async () => {
    const tenantId = await newTenant();
    const first = await insertEvent(tenantId, 'chat.message_received', { note: SECRET });
    const second = await insertEvent(tenantId, 'chat.message_received', { note: SECRET });
    const dead = new Redis({
      host: config.redis.host,
      port: 1,
      lazyConnect: true,
      enableOfflineQueue: false,
      maxRetriesPerRequest: 0,
      retryStrategy: () => null,
    });
    dead.on('error', () => undefined); // the worker's connection logs these (redis.error)
    const out = capture();
    const logger = createRelayLogger('debug', out.destination);
    const publisher = new OutboxPublisher(dead, logger);
    expect(await relayBatch(100, publisher.publish)).toEqual({ claimed: 2, published: 0 });
    const loop = new OutboxRelayLoop(publisher, logger, { idleMs: 10, backoffMs: [20, 40] });
    loop.start();
    await vi.waitFor(() =>
      expect(out.lines.filter((l) => l.msg === 'relay.event_failed').length).toBeGreaterThan(3),
    );
    await loop.stop();
    dead.disconnect();
    for (const id of [first, second]) {
      expect((await outboxRow(tenantId, id))?.publishedAt).toBeNull();
    }
    // One failure per batch: the first event fails, the second is not tried.
    const failed = out.lines.filter((l) => l.msg === 'relay.event_failed');
    expect(failed.every((l) => l.eventId === first && l.code === 'RELAY_REDIS_FAILED')).toBe(true);
    expect(failed[0]).toMatchObject({ level: 'error', tenantId, err: expect.any(Object) });
    expect(out.raw()).not.toContain(SECRET);

    // Redis back: the same events are delivered and marked.
    const working = new OutboxPublisher(redis, logger);
    expect(await relayBatch(100, working.publish)).toEqual({ claimed: 2, published: 2 });
    await working.close();
  });
});
