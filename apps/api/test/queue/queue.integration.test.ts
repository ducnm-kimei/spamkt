// S0-08b: transactional enqueue (outbox, real Postgres as spa_app) and the catalogue-bound BullMQ
// processor (real Compose Valkey), CLAUDE.md invariants 1, 4 and 6, owner decision 1(a). spa_app
// cannot delete outbox rows, so every test uses fresh UUID v7 tenants and looks rows up by id. Redis
// keys are test-owned: the shared `media` queue is obliterated after each test and every send queue
// uses a fresh account id (never a FLUSH).
import { randomUUID } from 'node:crypto';
import { Writable } from 'node:stream';
import { Queue, UnrecoverableError, Worker } from 'bullmq';
import { eq, sql } from 'drizzle-orm';
import {
  isQueueName,
  JOB_CATALOGUE,
  JOB_ENVELOPE_VERSION,
  JOB_EVENT_TYPE,
  jobEnvelopeSchema,
  jobRequestSchema,
  QUEUE_PREFIX,
  type QueueName,
  queueOfJob,
  SHARED_QUEUES,
  sendQueueName,
} from '@spamkt/shared';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import * as schema from '../../src/db/schema/index.js';
import { Sensitive } from '../../src/platform/crypto/sensitive.js';
import { closeDatabase, DbAccessError, type Tx, withTenant } from '../../src/platform/db/index.js';
import {
  createJobLogger,
  defineJobHandler,
  enqueue,
  JobError,
  type JobHandlers,
  JobRejectedError,
  jobProcessor,
  MAX_JOB_PAYLOAD_BYTES,
} from '../../src/platform/queue/index.js';
import { failureOf, onFreshConnection } from '../support/db.js';

const connection = {
  host: process.env.REDIS_HOST ?? 'redis',
  port: Number(process.env.REDIS_PORT ?? 6379),
  ...(process.env.REDIS_PASSWORD ? { password: process.env.REDIS_PASSWORD } : {}),
};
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
  type: 'media.download' as const,
  version: 1,
  data,
});
const sendRequest = (tenantId: string, channelAccountId: string) => ({
  tenantId,
  type: 'message.send' as const,
  version: 1,
  channelAccountId,
  data: { key: 'k1' },
});

/** Captures the job logger's JSON lines. */
function capturedLogger() {
  const lines: Record<string, unknown>[] = [];
  const raw: string[] = [];
  const destination = new Writable({
    write(chunk: Buffer, _encoding, done) {
      raw.push(chunk.toString());
      lines.push(JSON.parse(chunk.toString()) as Record<string, unknown>);
      done();
    },
  });
  return { logger: createJobLogger('debug', destination), lines, raw };
}

describe('job catalogue and schemas (@spamkt/shared)', () => {
  it('accepts a well-formed request and envelope, lowercasing every id', () => {
    const tenantId = uuidv7();
    expect(jobRequestSchema.parse(request(tenantId))).toEqual(request(tenantId));
    const account = randomUUID();
    const upper = { ...sendRequest(tenantId.toUpperCase(), account.toUpperCase()) };
    const jobId = uuidv7();
    expect(jobEnvelopeSchema.parse({ ...upper, jobId: jobId.toUpperCase() })).toEqual({
      ...sendRequest(tenantId, account),
      jobId,
    });
  });

  it.each([
    ['no tenantId', { type: 'media.download', version: 1, data: {} }],
    ['a malformed tenantId', { ...request('not-a-uuid') }],
    ['an empty tenantId', { ...request('') }],
    ['a type outside the catalogue', { ...request(uuidv7()), type: 'test.record' }],
    ['an uppercase type', { ...request(uuidv7()), type: 'Media.Download' }],
    ['a non-integer version', { ...request(uuidv7()), version: 1.5 }],
    ['version 0', { ...request(uuidv7()), version: 0 }],
    ['array data', { ...request(uuidv7()), data: [] }],
    ['a queue name', { ...request(uuidv7()), queue: 'push' }],
    ['a prefix', { ...request(uuidv7()), prefix: 'other' }],
    ['BullMQ options', { ...request(uuidv7()), opts: { delay: 1 } }],
    [
      'a send job without its account',
      { ...sendRequest(uuidv7(), ''), channelAccountId: undefined },
    ],
    ['a send job with a malformed account', sendRequest(uuidv7(), 'acc:1')],
    ['an account on a non-send job', { ...request(uuidv7()), channelAccountId: randomUUID() }],
  ])('rejects a request with %s', (_, value) => {
    expect(jobRequestSchema.safeParse(value).success).toBe(false);
  });

  it('requires a jobId UUID in the envelope', () => {
    expect(jobEnvelopeSchema.safeParse(request(uuidv7())).success).toBe(false);
    expect(jobEnvelopeSchema.safeParse({ ...request(uuidv7()), jobId: 'x' }).success).toBe(false);
  });

  it('maps every job type to a fixed queue; send queues only from a validated account id', () => {
    const account = randomUUID();
    expect(queueOfJob({ type: 'media.download' })).toBe('media');
    expect(queueOfJob({ type: 'push.deliver' })).toBe('push');
    expect(queueOfJob({ type: 'message.send', channelAccountId: account })).toBe(`send-${account}`);
    expect(sendQueueName(account.toUpperCase())).toBe(`send-${account}`);
    for (const bad of ['', 'x', `${account}:x`, '*', `../${account}`]) {
      expect(() => sendQueueName(bad)).toThrow();
    }
    expect(() => queueOfJob({ type: 'message.send' })).toThrow();
    for (const kind of Object.values(JOB_CATALOGUE)) {
      expect(kind === 'send' || SHARED_QUEUES.includes(kind)).toBe(true);
    }
    for (const name of [...SHARED_QUEUES, sendQueueName(account)]) {
      expect(isQueueName(name)).toBe(true);
      expect(name).not.toContain(':'); // BullMQ refuses ':' in a queue name
    }
    for (const bad of ['jobs', `send:${account}`, `send-${account.toUpperCase()}`, 'send-x', 3]) {
      expect(isQueueName(bad)).toBe(false);
    }
    expect(QUEUE_PREFIX).toBe('spamkt');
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

  it('stores an uppercase tenantId and account id lowercased in both the column and the payload', async () => {
    const tenantId = await newTenant();
    const account = randomUUID();
    const { jobId } = await withTenant(tenantId, (tx) =>
      enqueue(tx, sendRequest(tenantId.toUpperCase(), account.toUpperCase())),
    );
    const [row] = await outboxRow(tenantId, jobId);
    expect(row?.tenantId).toBe(tenantId);
    expect(row?.payload).toEqual({ ...sendRequest(tenantId, account), jobId });
  });

  it('never touches Redis: the media queue stays empty', async () => {
    const tenantId = await newTenant();
    await withTenant(tenantId, (tx) => enqueue(tx, request(tenantId)));
    const queue = new Queue('media', { prefix: QUEUE_PREFIX, connection });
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
    ['without tenantId', () => ({ type: 'media.download', version: 1, data: {} })],
    ['with a malformed tenantId', () => request('tenant-a')],
    ['with an unknown key', (t) => ({ ...request(t), queue: 'x' })],
    ['of a type outside the catalogue', (t) => ({ ...request(t), type: 'test.record' })],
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

// The test handler: records under which tenant/role/version it ran, then inserts one branch whose
// id is the jobId (ON CONFLICT DO NOTHING): the tenant-scoped idempotent effect the header asks for.
type Run = {
  tenant: string;
  role: string;
  foreign: number;
  jobId: string;
  version: number;
  account?: string;
};
const runs: Run[] = [];
const recordHandler = (version: number, foreignBranch?: string) =>
  defineJobHandler({
    schema: z.strictObject({ key: z.string() }),
    async handle(tx: Tx, data, job) {
      const { rows } = await tx.execute<{ tenant: string; role: string; foreign: number }>(sql`
        SELECT current_setting('app.tenant_id') AS tenant, current_user AS role,
               (SELECT count(*)::int FROM branches WHERE id = ${foreignBranch ?? uuidv7()}::uuid)
                 AS foreign`);
      runs.push({ ...rows[0]!, jobId: job.jobId, version, account: job.channelAccountId });
      await tx.execute(sql`
        INSERT INTO branches (id, tenant_id, name)
        VALUES (${job.jobId}::uuid, ${job.tenantId}::uuid, ${data.key})
        ON CONFLICT (id) DO NOTHING`);
    },
  });
const failing = (fail: (tx: Tx) => Promise<void>) =>
  defineJobHandler({ schema: z.object({}), handle: (tx) => fail(tx) });

describe('jobProcessor: validation and error classification (called directly)', () => {
  const tenantId = uuidv7(); // never reaches the database unless a handler runs

  it('refuses to build a processor for an unknown queue, a foreign job type or a bad version', () => {
    const { logger } = capturedLogger();
    const v1 = { 1: recordHandler(1) };
    expect(() => jobProcessor('jobs' as QueueName, {}, logger)).toThrow();
    expect(() => jobProcessor(`send:${randomUUID()}` as QueueName, {}, logger)).toThrow();
    expect(() => jobProcessor('media', { 'push.deliver': v1 }, logger)).toThrow();
    expect(() => jobProcessor('media', { 'message.send': v1 }, logger)).toThrow();
    expect(() => jobProcessor('media', { 'test.record': v1 } as JobHandlers, logger)).toThrow();
    for (const version of ['0', '1.5', 'x', '1001', '01']) {
      const handlers = { 'media.download': { [version]: recordHandler(1) } } as JobHandlers;
      expect(() => jobProcessor('media', handlers, logger)).toThrow();
    }
  });

  it.each<[string, unknown]>([
    ['without tenantId', { type: 'media.download', version: 1, data: {}, jobId: uuidv7() }],
    ['with a malformed tenantId', { ...request('x'), jobId: uuidv7() }],
    ['without jobId', request(tenantId)],
    ['that is not an object', 'job'],
    ['with a queue option', { ...request(tenantId), jobId: uuidv7(), queue: 'media' }],
  ])('rejects a job %s as JOB_ENVELOPE_INVALID without running a handler', async (_, data) => {
    const { logger, lines } = capturedLogger();
    const run = jobProcessor('media', { 'media.download': { 1: recordHandler(1) } }, logger);
    const error = await failureOf(() => run({ data }));
    expect(error).toBeInstanceOf(JobRejectedError);
    expect(error).toMatchObject({ code: 'JOB_ENVELOPE_INVALID' });
    expect(lines).toMatchObject([{ msg: 'job.failed', outcome: 'failed' }]);
  });

  it('rejects a job of another queue kind, or a send job of another account (JOB_QUEUE_MISMATCH)', async () => {
    const { logger } = capturedLogger();
    const account = randomUUID();
    const media = jobProcessor('media', { 'media.download': { 1: recordHandler(1) } }, logger);
    const send = jobProcessor(
      sendQueueName(account),
      { 'message.send': { 1: recordHandler(1) } },
      logger,
    );
    for (const [run, data] of [
      [media, { ...sendRequest(tenantId, account), jobId: uuidv7() }],
      [send, { ...sendRequest(tenantId, randomUUID()), jobId: uuidv7() }],
    ] as const) {
      const error = await failureOf(() => run({ data }));
      expect(error).toBeInstanceOf(JobRejectedError);
      expect(error).toMatchObject({ code: 'JOB_QUEUE_MISMATCH' });
    }
    expect(runs).toEqual([]);
  });

  it('retries an unknown version (rolling deploy) and fails data that misses its schema', async () => {
    const { logger, lines } = capturedLogger();
    const run = jobProcessor('media', { 'media.download': { 1: recordHandler(1) } }, logger);
    const unknown = await failureOf(() =>
      run({ data: { ...request(tenantId), version: 2, jobId: uuidv7() } }),
    );
    expect(unknown).toBeInstanceOf(JobError);
    expect(unknown).not.toBeInstanceOf(UnrecoverableError);
    expect(unknown).toMatchObject({ code: 'JOB_TYPE_UNKNOWN' });
    const bad = await failureOf(() =>
      run({ data: { ...request(tenantId, { key: 1, x: SECRET }), jobId: uuidv7() } }),
    );
    expect(bad).toMatchObject({ code: 'JOB_DATA_INVALID' });
    expect(bad).toBeInstanceOf(JobRejectedError);
    expect(lines.map((l) => [l.outcome, l.code])).toEqual([
      ['retry', 'JOB_TYPE_UNKNOWN'],
      ['failed', 'JOB_DATA_INVALID'],
    ]);
  });

  const handlerFailures: [string, (tx: Tx) => Promise<void>, 'failed' | 'retry', string?][] = [
    ['an UnrecoverableError', () => Promise.reject(new UnrecoverableError(SECRET)), 'failed'],
    [
      'a JobRejectedError',
      () => Promise.reject(new JobRejectedError('JOB_DATA_INVALID')),
      'failed',
    ],
    [
      'an invalid follow-up enqueue (JOB_INVALID)',
      async (tx) => {
        await enqueue(tx, request('not-a-tenant'));
      },
      'failed',
    ],
    [
      'a data exception (22P02)',
      async (tx) => {
        await tx.execute(sql`SELECT ${SECRET}::int`);
      },
      'failed',
      '22P02',
    ],
    [
      'a serialization failure (40001)',
      async (tx) => {
        await tx.execute(
          sql.raw(`DO $$ BEGIN RAISE EXCEPTION '${SECRET}' USING ERRCODE = '40001'; END $$`),
        );
      },
      'retry',
      '40001',
    ],
    [
      'a deadlock (40P01)',
      async (tx) => {
        await tx.execute(
          sql.raw(`DO $$ BEGIN RAISE EXCEPTION '${SECRET}' USING ERRCODE = '40P01'; END $$`),
        );
      },
      'retry',
      '40P01',
    ],
    ['an unknown error', () => Promise.reject(new Error(SECRET)), 'retry'],
  ];
  it.each(handlerFailures)(
    'classifies a handler throwing %s and logs it without its text',
    async (_, fail, outcome, sqlState) => {
      const tenant = await newTenant();
      const { logger, lines, raw } = capturedLogger();
      const run = jobProcessor('media', { 'media.download': { 1: failing(fail) } }, logger);
      const error = await failureOf(() =>
        run({ data: { ...request(tenant, {}), jobId: uuidv7() } }),
      );
      expect(error instanceof UnrecoverableError).toBe(outcome === 'failed');
      expect(error instanceof JobError || error instanceof JobRejectedError).toBe(true);
      expect((error as Error).message).toMatch(
        /^the job handler (failed|rejected the job)$|^the job data/,
      );
      expect(lines).toHaveLength(1);
      expect(lines[0]).toMatchObject({
        msg: 'job.failed',
        service: 'jobs',
        tenantId: tenant,
        jobType: 'media.download',
        jobVersion: 1,
        queue: 'media',
        outcome,
        err: { errorType: expect.any(String) },
      });
      if (sqlState) expect(JSON.stringify(lines[0]!.err)).toContain(sqlState);
      expect(raw.join('')).not.toMatch(new RegExp(`${SECRET}|SELECT|RAISE`));
      expect(lines[0]!.droppedFields).toBeUndefined();
    },
  );
});

describe('jobProcessor with a real BullMQ queue (Valkey)', () => {
  const opened: { close: () => Promise<unknown> }[] = [];
  afterEach(async () => {
    for (const resource of opened.splice(0).reverse()) await resource.close();
    runs.length = 0;
  });

  /** A catalogue queue and its worker; jobs are added directly (as an attacker or the relay could). */
  function startQueue(name: QueueName, handlers: JobHandlers) {
    const options = { prefix: QUEUE_PREFIX, connection };
    const queue = new Queue(name, options);
    const { logger } = capturedLogger();
    const worker = new Worker(name, jobProcessor(name, handlers, logger), {
      ...options,
      concurrency: 1,
    });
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
    const { run } = startQueue('media', { 'media.download': { 1: recordHandler(1, foreign) } });
    const jobId = uuidv7();
    // Uppercase ids work end to end: the envelope lowercases them before withTenant.
    const job = await run({ ...request(tenantA.toUpperCase()), jobId: jobId.toUpperCase() });
    expect(await job.getState()).toBe('completed');
    expect(runs).toEqual([
      { tenant: tenantA, role: 'spa_app', foreign: 0, jobId, version: 1, account: undefined },
    ]);
    expect(await branchRows(tenantA, jobId)).toHaveLength(1);
    expect(await branchRows(tenantB, jobId)).toEqual([]);
  });

  it('keeps every key under the one prefix and the catalogue queue name', async () => {
    const tenantId = await newTenant();
    const account = randomUUID();
    const name = sendQueueName(account);
    const { run, queue } = startQueue(name, { 'message.send': { 1: recordHandler(1) } });
    const job = await run({ ...sendRequest(tenantId, account), jobId: uuidv7() });
    expect(await job.getState()).toBe('completed');
    expect(runs.map((r) => r.account)).toEqual([account]);
    const client = await queue.backend.connection.client;
    const keys: string[] = [];
    let cursor = '0';
    do {
      const [next, batch] = await client.scan(cursor, { MATCH: `*${account}*`, COUNT: 1000 });
      keys.push(...batch);
      cursor = next;
    } while (cursor !== '0');
    expect(keys.length).toBeGreaterThan(0);
    expect(keys.every((k) => k.startsWith(`${QUEUE_PREFIX}:send-${account}:`))).toBe(true);
  });

  it('processing the same job twice commits one effect (idempotent on tenantId + jobId)', async () => {
    const tenantId = await newTenant();
    const { run } = startQueue('media', { 'media.download': { 1: recordHandler(1) } });
    const envelope = { ...request(tenantId), jobId: uuidv7() };
    expect(await (await run(envelope)).getState()).toBe('completed');
    expect(await (await run(envelope)).getState()).toBe('completed');
    expect(runs).toHaveLength(2);
    expect(await branchRows(tenantId, envelope.jobId)).toHaveLength(1);
  });

  it('a newer worker still runs pending jobs of older versions; an unknown version is retried', async () => {
    const tenantId = await newTenant();
    const { run } = startQueue('media', {
      'media.download': { 1: recordHandler(1), 2: recordHandler(2) },
    });
    for (const version of [1, 2]) {
      const job = await run({ ...request(tenantId), version, jobId: uuidv7() });
      expect(await job.getState()).toBe('completed');
    }
    expect(runs.map((r) => r.version)).toEqual([1, 2]);
    const job = await run({ ...request(tenantId), version: 3, jobId: uuidv7() }, 2);
    expect(await job.getState()).toBe('failed');
    expect(job.attemptsMade).toBe(2);
    expect(job.failedReason).toBe(new JobError('JOB_TYPE_UNKNOWN').message);
    expect(runs).toHaveLength(2);
  });

  it.each<[string, string, (tenantA: string) => unknown]>([
    [
      'with a malformed tenantId',
      'JOB_ENVELOPE_INVALID',
      () => ({ ...request('x'), jobId: uuidv7() }),
    ],
    ['without jobId', 'JOB_ENVELOPE_INVALID', (a) => request(a)],
    [
      'of another queue (a push job in the media queue)',
      'JOB_QUEUE_MISMATCH',
      (a) => ({ ...request(a), type: 'push.deliver', jobId: uuidv7() }),
    ],
    [
      'whose data fails its schema',
      'JOB_DATA_INVALID',
      (a) => ({ ...request(a, { key: 1, x: SECRET }), jobId: uuidv7() }),
    ],
  ])('fails a job %s without retries and without running the handler', async (_, code, make) => {
    const tenantA = await newTenant();
    const { run } = startQueue('media', { 'media.download': { 1: recordHandler(1) } });
    const job = await run(make(tenantA));
    expect(await job.getState()).toBe('failed');
    expect(job.attemptsMade).toBe(1);
    expect(job.failedReason).toBe(new JobRejectedError(code as never).message);
    expect(job.failedReason + (job.stacktrace ?? []).join('')).not.toContain(SECRET);
    expect(runs).toEqual([]);
  });

  it('fails a deterministic handler error at once and retries a transient one, storing fixed text', async () => {
    const tenantId = await newTenant();
    const { run } = startQueue('media', {
      'media.download': {
        1: failing(async (tx) => {
          await tx.execute(sql`SELECT ${SECRET}::int`);
        }),
        2: failing(async (tx) => {
          await tx.execute(
            sql.raw(`DO $$ BEGIN RAISE EXCEPTION '${SECRET}' USING ERRCODE = '40001'; END $$`),
          );
        }),
      },
    });
    const permanent = await run({ ...request(tenantId, {}), jobId: uuidv7() }, 3);
    expect(permanent.attemptsMade).toBe(1);
    expect(permanent.failedReason).toBe('the job handler rejected the job');
    const transient = await run({ ...request(tenantId, {}), version: 2, jobId: uuidv7() }, 2);
    expect(transient.attemptsMade).toBe(2);
    expect(transient.failedReason).toBe('the job handler failed');
    for (const job of [permanent, transient]) {
      expect(await job.getState()).toBe('failed');
      expect(job.failedReason + (job.stacktrace ?? []).join('')).not.toMatch(
        new RegExp(`${SECRET}|SELECT|RAISE`),
      );
    }
  });
});
