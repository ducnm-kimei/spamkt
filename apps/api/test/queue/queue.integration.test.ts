// S0-08b: transactional enqueue (outbox, real Postgres as spa_app) and the tenant-bound BullMQ
// processor (real Compose Valkey), CLAUDE.md invariants 1, 4 and 8. spa_app cannot delete outbox
// rows, so every test uses fresh UUID v7 tenants and looks rows up by id. Redis keys are test-owned:
// each tenant's queue lives under its own t:<tenantId> prefix and is obliterated afterwards (never
// a FLUSH).
import { randomUUID } from 'node:crypto';
import { Queue, Worker } from 'bullmq';
import { eq, sql } from 'drizzle-orm';
import { Redis } from 'ioredis';
import {
  JOB_ENVELOPE_VERSION,
  JOB_EVENT_TYPE,
  jobEnvelopeSchema,
  jobRequestSchema,
  TENANT_QUEUE_NAME,
  tenantQueuePrefix,
} from '@spamkt/shared';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import * as schema from '../../src/db/schema/index.js';
import { loadApiConfig, redisOptions } from '../../src/platform/config/config.module.js';
import { Sensitive } from '../../src/platform/crypto/sensitive.js';
import { closeDatabase, DbAccessError, type Tx, withTenant } from '../../src/platform/db/index.js';
import {
  defineJobHandler,
  enqueue,
  JobError,
  JobRejectedError,
  MAX_JOB_PAYLOAD_BYTES,
  tenantJobProcessor,
  tenantQueueOptions,
} from '../../src/platform/queue/index.js';
import { failureOf, onFreshConnection } from '../support/db.js';

const config = loadApiConfig(
  {
    NODE_ENV: 'test',
    DB_PASSWORD: process.env.DB_PASSWORD,
    REDIS_HOST: process.env.REDIS_HOST,
    REDIS_PORT: process.env.REDIS_PORT,
    REDIS_PASSWORD: process.env.REDIS_PASSWORD,
  },
  { scrubSecrets: false },
);
const SECRET = 'PAYLOAD-SENTINEL-0912345678';

afterAll(closeDatabase);

async function newTenant(): Promise<string> {
  const tenantId = uuidv7();
  await withTenant(tenantId, async (tx) => {
    await tx.insert(schema.tenants).values({ id: tenantId, tenantId, name: 'Spa queue' });
  });
  return tenantId;
}

const outboxRow = (tenantId: string, id: string) =>
  withTenant(tenantId, (tx) =>
    tx.select().from(schema.outboxEvents).where(eq(schema.outboxEvents.id, id)),
  );
const branchRows = (tenantId: string, id: string) =>
  withTenant(tenantId, (tx) => tx.select().from(schema.branches).where(eq(schema.branches.id, id)));

const request = (tenantId: string, data: Record<string, unknown> = { key: 'k1' }) => ({
  tenantId,
  type: 'test.record',
  version: 1,
  data,
});

describe('job schemas (@spamkt/shared)', () => {
  it('accepts a well-formed request and envelope', () => {
    const tenantId = uuidv7();
    expect(jobRequestSchema.parse(request(tenantId))).toEqual(request(tenantId));
    const envelope = { ...request(tenantId), jobId: uuidv7() };
    expect(jobEnvelopeSchema.parse(envelope)).toEqual(envelope);
  });

  it.each([
    ['no tenantId', { type: 'test.record', version: 1, data: {} }],
    ['a malformed tenantId', { ...request('not-a-uuid') }],
    ['an empty tenantId', { ...request('') }],
    ['a type without a dot', { ...request(uuidv7()), type: 'record' }],
    ['an uppercase type', { ...request(uuidv7()), type: 'Test.Record' }],
    ['a non-integer version', { ...request(uuidv7()), version: 1.5 }],
    ['version 0', { ...request(uuidv7()), version: 0 }],
    ['array data', { ...request(uuidv7()), data: [] }],
    ['an unknown key (queue name)', { ...request(uuidv7()), queue: 'other' }],
    ['an unknown key (BullMQ options)', { ...request(uuidv7()), opts: { delay: 1 } }],
  ])('rejects a request with %s', (_, value) => {
    expect(jobRequestSchema.safeParse(value).success).toBe(false);
  });

  it('requires a jobId UUID in the envelope', () => {
    expect(jobEnvelopeSchema.safeParse(request(uuidv7())).success).toBe(false);
    expect(jobEnvelopeSchema.safeParse({ ...request(uuidv7()), jobId: 'x' }).success).toBe(false);
  });

  it('prefixes queue keys with the tenant and refuses anything but a UUID', () => {
    const tenantId = uuidv7();
    expect(tenantQueuePrefix(tenantId)).toBe(`t:${tenantId}`);
    expect(TENANT_QUEUE_NAME).not.toContain(':');
    for (const bad of ['', 'x', `${tenantId}:jobs`, '*']) {
      expect(() => tenantQueuePrefix(bad)).toThrow();
    }
  });
});

describe('enqueue(tx, job)', () => {
  it('writes one pending queue.job outbox event in the caller transaction', async () => {
    const tenantId = await newTenant();
    const { jobId } = await withTenant(tenantId, (tx) => enqueue(tx, request(tenantId)));
    const [row, ...rest] = await outboxRow(tenantId, jobId);
    expect(rest).toEqual([]);
    expect(row).toMatchObject({
      id: jobId,
      tenantId,
      eventType: JOB_EVENT_TYPE,
      payloadVersion: JOB_ENVELOPE_VERSION,
      publishedAt: null,
      payload: { ...request(tenantId), jobId },
    });
    expect(jobEnvelopeSchema.parse(row?.payload).jobId).toBe(jobId);
  });

  it('never touches Redis: the tenant queue stays empty', async () => {
    const tenantId = await newTenant();
    await withTenant(tenantId, (tx) => enqueue(tx, request(tenantId)));
    const queue = new Queue(TENANT_QUEUE_NAME, tenantQueueOptions(tenantId, config.redis));
    try {
      expect(Object.values(await queue.getJobCounts()).every((n) => n === 0)).toBe(true);
    } finally {
      await queue.close();
    }
  });

  it('rolls back with the business transaction: neither the business row nor the event remains', async () => {
    const tenantId = await newTenant();
    const branchId = uuidv7();
    let jobId = '';
    const boom = new Error('business failed');
    const error = await failureOf(() =>
      withTenant(tenantId, async (tx) => {
        await tx.insert(schema.branches).values({ id: branchId, tenantId, name: 'B' });
        ({ jobId } = await enqueue(tx, request(tenantId)));
        throw boom;
      }),
    );
    expect(error).toBe(boom);
    expect(jobId).not.toBe('');
    expect(await outboxRow(tenantId, jobId)).toEqual([]);
    expect(await branchRows(tenantId, branchId)).toEqual([]);
  });

  it('is invisible to other connections until the transaction commits', async () => {
    const tenantId = await newTenant();
    const seen = (id: string) =>
      onFreshConnection(async (query) => {
        await query('BEGIN');
        await query(`SELECT set_config('app.tenant_id', $1, true)`, [tenantId]);
        const rows = await query('SELECT id FROM outbox_events WHERE id = $1', [id]);
        await query('ROLLBACK');
        return rows.length;
      });
    let during = -1;
    const { jobId } = await withTenant(tenantId, async (tx) => {
      const job = await enqueue(tx, request(tenantId));
      during = await seen(job.jobId);
      return job;
    });
    expect(during).toBe(0);
    expect(await seen(jobId)).toBe(1);
  });

  const invalid: [string, (tenantId: string) => unknown][] = [
    ['without tenantId', () => ({ type: 'test.record', version: 1, data: {} })],
    ['with a malformed tenantId', () => request('tenant-a')],
    ['with an unknown key', (t) => ({ ...request(t), queue: 'x' })],
    ['with unserializable data', (t) => request(t, { secret: new Sensitive(SECRET) })],
    ['with a bigint', (t) => request(t, { n: 1n })],
    ['over the size limit', (t) => request(t, { blob: 'x'.repeat(MAX_JOB_PAYLOAD_BYTES) })],
  ];
  it.each(invalid)(
    'rejects a job %s and aborts the transaction even if the caller swallows the error',
    async (_, make) => {
      const tenantId = await newTenant();
      const branchId = uuidv7();
      let caught: unknown;
      const error = await failureOf(() =>
        withTenant(tenantId, async (tx) => {
          await tx.insert(schema.branches).values({ id: branchId, tenantId, name: 'B' });
          caught = await failureOf(() => enqueue(tx, make(tenantId) as never));
        }),
      );
      expect(caught).toBeInstanceOf(JobError);
      expect(caught).toMatchObject({ code: 'JOB_INVALID', message: 'the job request is invalid' });
      expect(String((caught as Error).stack)).not.toContain(SECRET);
      expect(error).toBeInstanceOf(DbAccessError);
      expect(error).toMatchObject({ code: 'TX_ABORTED' });
      expect(await branchRows(tenantId, branchId)).toEqual([]);
    },
  );

  it("rejects another tenant's job in the statement itself (RLS WITH CHECK); swallowing cannot commit", async () => {
    const [tenantA, tenantB] = [await newTenant(), await newTenant()];
    const branchId = uuidv7();
    let caught: unknown;
    const error = await failureOf(() =>
      withTenant(tenantA, async (tx) => {
        await tx.insert(schema.branches).values({ id: branchId, tenantId: tenantA, name: 'B' });
        caught = await failureOf(() => enqueue(tx, request(tenantB, { key: SECRET })));
      }),
    );
    expect(caught).toBeInstanceOf(JobError);
    expect(caught).toMatchObject({ code: 'JOB_DB_FAILED', sqlState: '42501' });
    expect(JSON.stringify(caught) + String((caught as Error).stack)).not.toContain(SECRET);
    expect(error).toMatchObject({ code: 'TX_ABORTED' });
    expect(await branchRows(tenantA, branchId)).toEqual([]);
    for (const tenant of [tenantA, tenantB]) {
      const rows = await withTenant(tenant, (tx) =>
        tx
          .select({ id: schema.outboxEvents.id })
          .from(schema.outboxEvents)
          .where(eq(schema.outboxEvents.eventType, JOB_EVENT_TYPE)),
      );
      expect(rows).toEqual([]);
    }
  });
});

// The test handler: records under which tenant/role it ran, then inserts one branch whose id is the
// jobId (ON CONFLICT DO NOTHING): the tenant-scoped idempotent effect the header asks handlers for.
type Run = { tenant: string; role: string; foreign: number; jobId: string };
const runs: Run[] = [];
const recordHandler = (foreignBranch?: string) =>
  defineJobHandler({
    version: 1,
    schema: z.strictObject({ key: z.string() }),
    async handle(tx: Tx, data, job) {
      const { rows } = await tx.execute<{ tenant: string; role: string; foreign: number }>(sql`
        SELECT current_setting('app.tenant_id') AS tenant, current_user AS role,
               (SELECT count(*)::int FROM branches WHERE id = ${foreignBranch ?? uuidv7()}::uuid)
                 AS foreign`);
      runs.push({ ...rows[0]!, jobId: job.jobId });
      await tx.execute(sql`
        INSERT INTO branches (id, tenant_id, name)
        VALUES (${job.jobId}::uuid, ${job.tenantId}::uuid, ${data.key})
        ON CONFLICT (id) DO NOTHING`);
    },
  });

describe('tenantJobProcessor with a real BullMQ queue (Valkey)', () => {
  const opened: { close: () => Promise<unknown> }[] = [];
  afterEach(async () => {
    for (const resource of opened.splice(0).reverse()) await resource.close();
    runs.length = 0;
  });

  /** Tenant A's queue and worker; jobs are added directly (as an attacker or the relay could). */
  async function tenantQueue(tenantId: string, foreignBranch?: string) {
    const options = tenantQueueOptions(tenantId, config.redis);
    const queue = new Queue(TENANT_QUEUE_NAME, options);
    const worker = new Worker(
      TENANT_QUEUE_NAME,
      tenantJobProcessor(tenantId, {
        'test.record': recordHandler(foreignBranch),
        'test.broken': defineJobHandler({
          version: 1,
          schema: z.object({}),
          handle: async (tx) => {
            await tx.execute(sql`SELECT ${SECRET}::int`);
          },
        }),
      }),
      { ...options, concurrency: 1 },
    );
    opened.push(
      { close: () => queue.obliterate({ force: true }).then(() => queue.close()) },
      worker,
    );
    /** Adds a job and waits until it is completed or failed. */
    const run = async (data: unknown, attempts = 3) => {
      const job = await queue.add('job', data, { jobId: randomUUID(), attempts });
      await expect.poll(() => job.getState(), { timeout: 10_000 }).toMatch(/^(completed|failed)$/);
      return (await queue.getJob(job.id!))!;
    };
    return { run, queue };
  }

  it('runs a valid job as spa_app inside withTenant(its tenant), unable to see tenant B', async () => {
    const [tenantA, tenantB] = [await newTenant(), await newTenant()];
    const foreign = uuidv7();
    await withTenant(tenantB, (tx) =>
      tx.insert(schema.branches).values({ id: foreign, tenantId: tenantB, name: 'B only' }),
    );
    const { run } = await tenantQueue(tenantA, foreign);
    const jobId = uuidv7();
    const job = await run({ ...request(tenantA), jobId });
    expect(await job.getState()).toBe('completed');
    expect(runs).toEqual([{ tenant: tenantA, role: 'spa_app', foreign: 0, jobId }]);
    expect(await branchRows(tenantA, jobId)).toHaveLength(1);
    expect(await branchRows(tenantB, jobId)).toEqual([]);
  });

  it('keeps every key of the tenant queue under t:<tenantId>', async () => {
    const tenantId = await newTenant();
    const { run } = await tenantQueue(tenantId);
    await run({ ...request(tenantId), jobId: uuidv7() });
    const redis = new Redis(redisOptions(config.redis));
    try {
      const keys = await redis.keys(`*${tenantId}*`);
      expect(keys.length).toBeGreaterThan(0);
      expect(keys.every((k) => k.startsWith(`t:${tenantId}:${TENANT_QUEUE_NAME}:`))).toBe(true);
    } finally {
      redis.disconnect();
    }
  });

  it('processing the same job twice commits one effect (idempotent on tenantId + jobId)', async () => {
    const tenantId = await newTenant();
    const { run } = await tenantQueue(tenantId);
    const envelope = { ...request(tenantId), jobId: uuidv7() };
    expect(await (await run(envelope)).getState()).toBe('completed');
    expect(await (await run(envelope)).getState()).toBe('completed');
    expect(runs).toHaveLength(2);
    expect(await branchRows(tenantId, envelope.jobId)).toHaveLength(1);
  });

  const rejected: [string, string, (tenantA: string, tenantB: string) => unknown][] = [
    [
      'without tenantId',
      'JOB_ENVELOPE_INVALID',
      () => ({ type: 'test.record', version: 1, data: {}, jobId: uuidv7() }),
    ],
    [
      'with a malformed tenantId',
      'JOB_ENVELOPE_INVALID',
      () => ({ ...request('x'), jobId: uuidv7() }),
    ],
    ['without jobId', 'JOB_ENVELOPE_INVALID', (a) => request(a)],
    ['that is not an object', 'JOB_ENVELOPE_INVALID', () => 'job'],
    [
      "of another tenant (B's job in A's queue)",
      'JOB_TENANT_MISMATCH',
      (_, b) => ({ ...request(b), jobId: uuidv7() }),
    ],
    [
      'whose data fails its schema',
      'JOB_DATA_INVALID',
      (a) => ({ ...request(a, { key: 1, x: SECRET }), jobId: uuidv7() }),
    ],
  ];
  it.each(rejected)(
    'fails a job %s without retries and without running the handler',
    async (_, code, make) => {
      const [tenantA, tenantB] = [await newTenant(), await newTenant()];
      const { run } = await tenantQueue(tenantA);
      const job = await run(make(tenantA, tenantB));
      expect(await job.getState()).toBe('failed');
      expect(job.attemptsMade).toBe(1);
      expect(job.failedReason).toBe(new JobRejectedError(code as never).message);
      expect(job.failedReason + (job.stacktrace ?? []).join('')).not.toContain(SECRET);
      expect(runs).toEqual([]);
    },
  );

  it('retries a job type or version it does not know (rolling deploys), never running a handler', async () => {
    const tenantId = await newTenant();
    const { run } = await tenantQueue(tenantId);
    for (const envelope of [
      { ...request(tenantId), type: 'test.unknown', jobId: uuidv7() },
      { ...request(tenantId), version: 2, jobId: uuidv7() },
    ]) {
      const job = await run(envelope, 2);
      expect(await job.getState()).toBe('failed');
      expect(job.attemptsMade).toBe(2);
      expect(job.failedReason).toBe(new JobError('JOB_TYPE_UNKNOWN').message);
    }
    expect(runs).toEqual([]);
  });

  it('stores only a fixed message when the handler fails (no SQL, parameters or driver text)', async () => {
    const tenantId = await newTenant();
    const { run } = await tenantQueue(tenantId);
    const job = await run(
      { ...request(tenantId), type: 'test.broken', data: {}, jobId: uuidv7() },
      1,
    );
    expect(await job.getState()).toBe('failed');
    expect(job.failedReason).toBe('the job handler failed');
    expect(job.failedReason + (job.stacktrace ?? []).join('')).not.toMatch(
      new RegExp(`${SECRET}|SELECT`),
    );
  });

  it('refuses to build a processor for a malformed tenant or job type', () => {
    expect(() => tenantJobProcessor('tenant-a', {})).toThrow();
    expect(() => tenantJobProcessor(uuidv7(), { Bad: recordHandler() })).toThrow();
    expect(() => tenantQueueOptions('tenant-a', config.redis)).toThrow();
  });
});
