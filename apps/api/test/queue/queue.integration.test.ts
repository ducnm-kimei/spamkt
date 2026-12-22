// S0-08b: transactional enqueue (outbox, real Postgres as spa_app) and the catalogue-bound BullMQ
// processor (real Compose Valkey), CLAUDE.md invariants 1, 4, 6 and 7, owner decision 1(a). spa_app
// cannot delete outbox rows, so every test uses fresh UUID v7 tenants and looks rows up by id. Redis
// keys are test-owned: the shared `media` queue is obliterated after each test and every send queue
// uses a fresh account id (never a FLUSH). There is no channel_accounts table yet (S0-10g/S2), so
// account ownership uses the TEST-ONLY AccountOwnership below (an in-memory account -> tenant map,
// compared with the transaction's app.tenant_id).
import { randomUUID } from 'node:crypto';
import { Writable } from 'node:stream';
import { errorFields } from '@spamkt/logger';
import { DelayedError, Queue, UnrecoverableError, Worker } from 'bullmq';
import { eq, sql } from 'drizzle-orm';
import {
  accountOfQueue,
  isQueueName,
  JOB_CATALOGUE,
  JOB_ENVELOPE_VERSION,
  JOB_EVENT_TYPE,
  jobDataSchema,
  jobEnvelopeSchema,
  jobRequestSchema,
  QUEUE_PREFIX,
  queueKind,
  type QueueName,
  queueOfJob,
  SHARED_QUEUES,
  sendQueueName,
} from '@spamkt/shared';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import type { z } from 'zod';
import * as schema from '../../src/db/schema/index.js';
import { Sensitive } from '../../src/platform/crypto/sensitive.js';
import { closeDatabase, DbAccessError, type Tx, withTenant } from '../../src/platform/db/index.js';
import {
  type AccountOwnership,
  type AccountRef,
  createJobLogger,
  enqueue,
  JobError,
  type JobHandler,
  type JobHandlers,
  JobRejectedError,
  jobProcessor,
  type JobProcessorOptions,
  type ProcessorJob,
  verifyAccount,
} from '../../src/platform/queue/index.js';
import { failureOf, onFreshConnection } from '../support/db.js';
import { createTestTenant } from '../support/tenant-fixture.js';

const connection = {
  host: process.env.REDIS_HOST ?? 'redis',
  port: Number(process.env.REDIS_PORT ?? 6379),
  db: Number(process.env.REDIS_DB ?? 0), // the tests' logical database (compose tools: 1)
  ...(process.env.REDIS_PASSWORD ? { password: process.env.REDIS_PASSWORD } : {}),
};
const SECRET = 'PAYLOAD-SENTINEL-0912345678';

afterAll(closeDatabase);

const outboxRow = (tenantId: string, id: string) =>
  withTenant(tenantId, (tx) =>
    tx.select().from(schema.outboxEvents).where(eq(schema.outboxEvents.id, id)),
  );
const branchRows = (tenantId: string, id: string) =>
  withTenant(tenantId, (tx) => tx.select().from(schema.branches).where(eq(schema.branches.id, id)));

const request = (tenantId: string, data: Record<string, unknown> = { messageId: uuidv7() }) => ({
  tenantId,
  type: 'media.download' as const,
  version: 1,
  data,
});
const sendRequest = (tenantId: string) => ({
  ...request(tenantId, { messageId: uuidv7(), priority: 'manual' }),
  type: 'message.send' as const,
});
/** A send job's envelope as the relay (or an attacker) would put it in BullMQ. */
const sendEnvelope = (tenantId: string, channelAccountId: string) => ({
  ...sendRequest(tenantId),
  channelAccountId,
  jobId: uuidv7(),
});

// TEST-ONLY AccountOwnership: account -> owning tenant, checked against the tx's tenant (RLS stand-in).
const owners = new Map<string, string>();
const ownsAccount: AccountOwnership = async (tx, channelAccountId) => {
  const { rows } = await tx.execute<{ tenant: string }>(
    sql`SELECT current_setting('app.tenant_id') AS tenant`,
  );
  return owners.get(channelAccountId) === rows[0]?.tenant;
};
/** A fresh Zalo account id owned by `tenantId` (test map). */
function accountOf(tenantId: string): string {
  const id = randomUUID();
  owners.set(id, tenantId);
  return id;
}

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

/** The BullMQ Job surface the processor uses, for direct calls. */
const fakeJob = (data: unknown, timestamp = Date.now()) => ({
  data,
  timestamp,
  moveToDelayed: vi.fn(async () => {}),
});
const call = (run: (job: ProcessorJob, token?: string) => Promise<void>, data: unknown) =>
  run(fakeJob(data) as unknown as ProcessorJob, 'token');

/** A raised SQLSTATE whose message is the secret. */
const raise = (code: string) => (tx: Tx) =>
  tx
    .execute(sql.raw(`DO $$ BEGIN RAISE EXCEPTION '${SECRET}' USING ERRCODE = '${code}'; END $$`))
    .then(() => undefined);

/** Runs `fn` with a test-only v2 of media.download in the catalogue (a deploy that added it). */
async function withMediaV2<T>(fn: () => Promise<T>): Promise<T> {
  const versions = JOB_CATALOGUE['media.download'].data as Record<number, z.ZodType>;
  versions[2] = versions[1]!;
  try {
    return await fn();
  } finally {
    delete versions[2];
  }
}

describe('job catalogue and schemas (@spamkt/shared)', () => {
  it('accepts a well-formed request and envelope, lowercasing every id', () => {
    const tenantId = uuidv7();
    const messageId = uuidv7();
    expect(jobRequestSchema.parse(request(tenantId, { messageId }))).toEqual(
      request(tenantId, { messageId }),
    );
    const account = randomUUID();
    const jobId = uuidv7();
    const upper = {
      ...sendRequest(tenantId.toUpperCase()),
      data: { messageId: messageId.toUpperCase(), priority: 'manual' },
      channelAccountId: account.toUpperCase(),
      jobId: jobId.toUpperCase(),
    };
    expect(jobEnvelopeSchema.parse(upper)).toEqual({
      ...sendRequest(tenantId),
      data: { messageId: messageId.toUpperCase(), priority: 'manual' }, // data shape only
      channelAccountId: account,
      jobId,
    });
    const upperRequest: Record<string, unknown> = { ...upper };
    delete upperRequest.jobId;
    expect(jobRequestSchema.parse(upperRequest).data).toEqual({ messageId, priority: 'manual' });
  });

  it.each([
    ['no tenantId', { type: 'media.download', version: 1, data: { messageId: uuidv7() } }],
    ['a malformed tenantId', { ...request('not-a-uuid') }],
    ['an empty tenantId', { ...request('') }],
    ['a type outside the catalogue', { ...request(uuidv7()), type: 'test.record' }],
    ['an uppercase type', { ...request(uuidv7()), type: 'Media.Download' }],
    ['a non-integer version', { ...request(uuidv7()), version: 1.5 }],
    ['version 0', { ...request(uuidv7()), version: 0 }],
    ['a version not in the catalogue', { ...request(uuidv7()), version: 2 }],
    ['array data', { ...request(uuidv7()), data: [] }],
    ['a queue name', { ...request(uuidv7()), queue: 'push' }],
    ['a prefix', { ...request(uuidv7()), prefix: 'other' }],
    ['BullMQ options', { ...request(uuidv7()), opts: { delay: 1 } }],
    ['a send job without its account', sendRequest(uuidv7())],
    ['a send job with a malformed account', { ...sendRequest(uuidv7()), channelAccountId: 'a:1' }],
    ['an account on a non-send job', { ...request(uuidv7()), channelAccountId: randomUUID() }],
    // Invariant 7: data is ids and codes only.
    ['data with a free-text field', request(uuidv7(), { messageId: uuidv7(), note: 'xin chào' })],
    ['data with a phone number', request(uuidv7(), { messageId: uuidv7(), phone: '0912345678' })],
    ['a non-UUID id', request(uuidv7(), { messageId: SECRET })],
    ['missing data fields', request(uuidv7(), {})],
    ['data of another type', request(uuidv7(), { campaignId: uuidv7() })],
    // Invariant 6: a send job names its priority from a closed set.
    ...['', 'urgent', 'MANUAL', 1].map((priority) => [
      `a send priority of ${JSON.stringify(priority)}`,
      {
        ...sendRequest(uuidv7()),
        channelAccountId: randomUUID(),
        data: { messageId: uuidv7(), priority },
      },
    ]),
    [
      'a send job without its priority',
      { ...sendRequest(uuidv7()), channelAccountId: randomUUID(), data: { messageId: uuidv7() } },
    ],
  ] as [string, unknown][])('rejects a request with %s', (_, value) => {
    expect(jobRequestSchema.safeParse(value).success).toBe(false);
  });

  it('gives every catalogue version a strict data schema of ids that refuses text and phones', () => {
    for (const [type, entry] of Object.entries(JOB_CATALOGUE)) {
      for (const version of Object.keys(entry.data)) {
        const dataSchema = jobDataSchema(type as keyof typeof JOB_CATALOGUE, Number(version))!;
        expect(dataSchema.safeParse({ extra: 'x' }).success).toBe(false);
        // Tenant-only maintenance jobs accept {}; other types require their ids.
        expect(dataSchema.safeParse({}).success).toBe(
          type === 'auth.token_cleanup' ||
            type === 'booking.hold_cleanup' ||
            type === 'booking.appointment_past_due' ||
            type === 'channel.profile_sweep' ||
            type === 'channel.contact_sweep' ||
            type === 'channel.avatar_fetch' ||
            type === 'channel.avatar_backfill',
        );
      }
    }
    expect(jobDataSchema('media.download', 2)).toBeUndefined();
    expect(jobDataSchema('media.download', 'toString' as never)).toBeUndefined();
  });

  it('requires a jobId UUID in the envelope', () => {
    expect(jobEnvelopeSchema.safeParse(request(uuidv7())).success).toBe(false);
    expect(jobEnvelopeSchema.safeParse({ ...request(uuidv7()), jobId: 'x' }).success).toBe(false);
  });

  it('maps every job type to a fixed queue; send queues only from a validated account id', () => {
    const account = randomUUID();
    expect(queueOfJob({ type: 'media.download' })).toBe('media');
    expect(queueOfJob({ type: 'channel.avatar_fetch' })).toBe('media');
    expect(queueOfJob({ type: 'channel.profile_sweep' })).toBe('maintenance');
    expect(queueOfJob({ type: 'channel.contact_sweep' })).toBe('maintenance');
    expect(queueOfJob({ type: 'channel.avatar_backfill' })).toBe('maintenance');
    expect(queueOfJob({ type: 'booking.appointment_past_due' })).toBe('maintenance');
    expect(queueOfJob({ type: 'push.deliver' })).toBe('push');
    expect(queueOfJob({ type: 'sla.check' })).toBe('reminder'); // S3-16b: worker in S3-16c
    expect(queueOfJob({ type: 'message.send', channelAccountId: account })).toBe(`send-${account}`);
    expect(queueOfJob({ type: 'campaign.send', channelAccountId: account })).toBe(
      `send-${account}`,
    );
    expect(sendQueueName(account.toUpperCase())).toBe(`send-${account}`);
    for (const bad of ['', 'x', `${account}:x`, '*', `../${account}`]) {
      expect(() => sendQueueName(bad)).toThrow();
    }
    expect(() => queueOfJob({ type: 'message.send' })).toThrow();
    for (const { queue } of Object.values(JOB_CATALOGUE)) {
      expect(queue === 'send' || SHARED_QUEUES.includes(queue)).toBe(true);
    }
    for (const name of [...SHARED_QUEUES, sendQueueName(account)]) {
      expect(isQueueName(name)).toBe(true);
      expect(name).not.toContain(':'); // BullMQ refuses ':' in a queue name
    }
    for (const bad of ['jobs', `send:${account}`, `send-${account.toUpperCase()}`, 'send-x', 3]) {
      expect(isQueueName(bad)).toBe(false);
      expect(accountOfQueue(bad)).toBeUndefined();
    }
    expect(QUEUE_PREFIX).toBe('spamkt');
  });

  it('queueKind and accountOfQueue read a queue name', () => {
    const account = randomUUID();
    expect(queueKind('media')).toBe('media');
    expect(queueKind(sendQueueName(account))).toBe('send');
    expect(accountOfQueue(sendQueueName(account))).toBe(account);
    expect(accountOfQueue('media')).toBeUndefined();
  });
});

describe('enqueue(tx, job)', () => {
  it('writes one pending queue.job outbox event in the caller transaction', async () => {
    const tenantId = await createTestTenant();
    const job = request(tenantId);
    const { jobId } = await withTenant(tenantId, (tx) => enqueue(tx, job));
    const [row, ...rest] = await outboxRow(tenantId, jobId);
    expect(rest).toEqual([]);
    expect(row).toMatchObject({
      id: jobId,
      tenantId,
      eventType: JOB_EVENT_TYPE,
      payloadVersion: JOB_ENVELOPE_VERSION,
      publishedAt: null,
      payload: { ...job, jobId },
    });
    expect(jobEnvelopeSchema.parse(row?.payload).jobId).toBe(jobId);
  });

  it('stores uppercase ids (tenant, account, data) lowercased in the column and the payload', async () => {
    const tenantId = await createTestTenant();
    const account = accountOf(tenantId);
    const messageId = uuidv7();
    const { jobId } = await withTenant(tenantId, async (tx) => {
      const ref = await verifyAccount(tx, account.toUpperCase(), ownsAccount);
      const upper = {
        ...sendRequest(tenantId.toUpperCase()),
        data: { messageId: messageId.toUpperCase(), priority: 'manual' },
      };
      return enqueue(tx, upper, ref);
    });
    const [row] = await outboxRow(tenantId, jobId);
    expect(row?.tenantId).toBe(tenantId);
    expect(row?.payload).toEqual({
      ...sendRequest(tenantId),
      data: { messageId, priority: 'manual' },
      channelAccountId: account,
      jobId,
    });
  });

  it('never touches Redis: the media queue stays empty', async () => {
    const tenantId = await createTestTenant();
    await withTenant(tenantId, (tx) => enqueue(tx, request(tenantId)));
    const queue = new Queue('media', { prefix: QUEUE_PREFIX, connection });
    try {
      expect(Object.values(await queue.getJobCounts()).every((n) => n === 0)).toBe(true);
    } finally {
      await queue.close();
    }
  });

  it('rolls back with the business transaction: neither the business row nor the event remains', async () => {
    const tenantId = await createTestTenant();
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
    const tenantId = await createTestTenant();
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

  /** Asserts that `attempt` fails JOB_INVALID and that the caller's transaction cannot commit. */
  async function expectRejectedAndAborted(attempt: (tx: Tx, tenantId: string) => Promise<unknown>) {
    const tenantId = await createTestTenant();
    const branchId = uuidv7();
    let caught: unknown;
    const error = await failureOf(() =>
      withTenant(tenantId, async (tx) => {
        await tx.insert(schema.branches).values({ id: branchId, tenantId, name: 'B' });
        caught = await failureOf(() => attempt(tx, tenantId));
      }),
    );
    expect(caught).toBeInstanceOf(JobError);
    expect(caught).toMatchObject({ code: 'JOB_INVALID', message: 'the job request is invalid' });
    expect(String((caught as Error).stack)).not.toContain(SECRET);
    expect(error).toBeInstanceOf(DbAccessError);
    expect(error).toMatchObject({ code: 'TX_ABORTED' });
    expect(await branchRows(tenantId, branchId)).toEqual([]);
  }

  const invalid: [string, (tenantId: string) => unknown][] = [
    ['without tenantId', () => ({ type: 'media.download', version: 1, data: {} })],
    ['with a malformed tenantId', () => request('tenant-a')],
    ['with an unknown key', (t) => ({ ...request(t), queue: 'x' })],
    ['of a type outside the catalogue', (t) => ({ ...request(t), type: 'test.record' })],
    ['of a version outside the catalogue', (t) => ({ ...request(t), version: 2 })],
    ['with unserializable data', (t) => request(t, { secret: new Sensitive(SECRET) })],
    ['with a bigint', (t) => request(t, { messageId: 1n })],
    ['with free text in its data', (t) => request(t, { messageId: uuidv7(), note: SECRET })],
    ['with a phone in its data', (t) => request(t, { messageId: uuidv7(), phone: '0912345678' })],
    ['with an oversized id', (t) => request(t, { messageId: 'x'.repeat(20_000) })],
  ];
  it.each(invalid)(
    'rejects a job %s and aborts the transaction even if the caller swallows the error',
    (_, make) => expectRejectedAndAborted((tx, t) => enqueue(tx, make(t) as never)),
  );

  describe('send jobs need an AccountRef proven in this transaction', () => {
    it('enqueues a send job with a ref from verifyAccount; its account comes from the ref', async () => {
      const tenantId = await createTestTenant();
      const account = accountOf(tenantId);
      const { jobId } = await withTenant(tenantId, async (tx) => {
        const ref = await verifyAccount(tx, account, ownsAccount);
        // A channelAccountId smuggled into the request is ignored: the ref's account wins.
        const smuggled = { ...sendRequest(tenantId), channelAccountId: randomUUID() };
        return enqueue(tx, smuggled as never, ref);
      });
      const [row] = await outboxRow(tenantId, jobId);
      expect(jobEnvelopeSchema.parse(row?.payload).channelAccountId).toBe(account);
    });

    it.each<[string, (tx: Tx, tenantId: string) => Promise<unknown>]>([
      ['no AccountRef', (tx, t) => enqueue(tx, sendRequest(t))],
      [
        'an account id in the request instead of a ref',
        (tx, t) => enqueue(tx, { ...sendRequest(t), channelAccountId: accountOf(t) } as never),
      ],
      [
        'a forged ref (a plain object)',
        (tx, t) =>
          enqueue(tx, sendRequest(t), { channelAccountId: accountOf(t) } as unknown as AccountRef),
      ],
      [
        'a copy of a real ref',
        async (tx, t) => {
          const ref = await verifyAccount(tx, accountOf(t), ownsAccount);
          return enqueue(tx, sendRequest(t), { ...ref });
        },
      ],
      [
        'a ref on a non-send job',
        async (tx, t) =>
          enqueue(tx, request(t), await verifyAccount(tx, accountOf(t), ownsAccount)),
      ],
    ])('rejects a send job with %s and aborts the transaction', (_, attempt) =>
      expectRejectedAndAborted(attempt),
    );

    it('rejects a ref minted in an earlier transaction of the same tenant', async () => {
      const tenantId = await createTestTenant();
      const account = accountOf(tenantId);
      const ref = await withTenant(tenantId, (tx) => verifyAccount(tx, account, ownsAccount));
      await expectRejectedAndAborted((tx) => enqueue(tx, sendRequest(tenantId), ref));
    });

    it("refuses to mint a ref for another tenant's account or a malformed id", async () => {
      const [tenantA, tenantB] = [await createTestTenant(), await createTestTenant()];
      const foreign = accountOf(tenantB);
      for (const id of [foreign, randomUUID(), 'acc:1']) {
        const error = await failureOf(() =>
          withTenant(tenantA, (tx) => verifyAccount(tx, id, ownsAccount)),
        );
        expect(error).toBeInstanceOf(JobError);
        expect(error).toMatchObject({ code: 'JOB_ACCOUNT_FOREIGN' });
      }
    });
  });

  it("rejects another tenant's job in the statement itself (RLS WITH CHECK); swallowing cannot commit", async () => {
    const [tenantA, tenantB] = [await createTestTenant(), await createTestTenant()];
    const branchId = uuidv7();
    let caught: unknown;
    const error = await failureOf(() =>
      withTenant(tenantA, async (tx) => {
        await tx.insert(schema.branches).values({ id: branchId, tenantId: tenantA, name: 'B' });
        caught = await failureOf(() => enqueue(tx, request(tenantB)));
      }),
    );
    expect(caught).toBeInstanceOf(JobError);
    expect(caught).toMatchObject({ code: 'JOB_DB_FAILED', cause: { code: '42501' } });
    // The SQLSTATE reaches the log as a code-only cause; no SQL, parameters or message.
    expect(errorFields(caught)).toEqual({
      errorType: 'JobError',
      code: 'JOB_DB_FAILED',
      causes: [{ errorType: 'Object', code: '42501' }],
    });
    expect(JSON.stringify(caught) + String((caught as Error).stack)).not.toMatch(
      /INSERT|VALUES|row-level/,
    );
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
const recordHandler = (version: number, foreignBranch?: string): JobHandler => ({
  async handle(tx, data, job) {
    const { rows } = await tx.execute<{ tenant: string; role: string; foreign: number }>(sql`
      SELECT current_setting('app.tenant_id') AS tenant, current_user AS role,
             (SELECT count(*)::int FROM branches WHERE id = ${foreignBranch ?? uuidv7()}::uuid)
               AS foreign`);
    runs.push({ ...rows[0]!, jobId: job.jobId, version, account: job.channelAccountId });
    await tx.execute(sql`
      INSERT INTO branches (id, tenant_id, name)
      VALUES (${job.jobId}::uuid, ${job.tenantId}::uuid, ${String(data.messageId)})
      ON CONFLICT (id) DO NOTHING`);
  },
});
const failing = (fail: (tx: Tx, job: { tenantId: string }) => Promise<unknown>): JobHandler => ({
  handle: async (tx, _data, job) => {
    await fail(tx, job);
  },
});

describe('jobProcessor: validation and error classification (called directly)', () => {
  const tenantId = uuidv7(); // never reaches the database unless a handler runs
  afterEach(() => {
    runs.length = 0;
  });

  it('refuses to build a processor for an unknown queue, a foreign job type or a bad version', () => {
    const { logger } = capturedLogger();
    const v1 = { 1: recordHandler(1) };
    expect(() => jobProcessor('jobs' as QueueName, {}, logger)).toThrow();
    expect(() => jobProcessor(`send:${randomUUID()}` as QueueName, {}, logger)).toThrow();
    expect(() => jobProcessor('media', { 'push.deliver': v1 }, logger)).toThrow();
    expect(() => jobProcessor('media', { 'message.send': v1 }, logger)).toThrow();
    expect(() => jobProcessor('media', { 'test.record': v1 } as JobHandlers, logger)).toThrow();
    for (const version of ['0', '1.5', 'x', '1001', '01', '2']) {
      const handlers = { 'media.download': { [version]: recordHandler(1) } } as JobHandlers;
      expect(() => jobProcessor('media', handlers, logger)).toThrow();
    }
  });

  it('refuses to build a send processor without accountBelongsToTenant', () => {
    const { logger } = capturedLogger();
    const queue = sendQueueName(randomUUID());
    const handlers = { 'message.send': { 1: recordHandler(1) } };
    expect(() => jobProcessor(queue, handlers, logger)).toThrow(/accountBelongsToTenant/);
    expect(() => jobProcessor(queue, handlers, logger, {})).toThrow(/accountBelongsToTenant/);
    const options = { accountBelongsToTenant: ownsAccount };
    expect(() => jobProcessor(queue, handlers, logger, options)).not.toThrow();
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
    const error = await failureOf(() => call(run, data));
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
      {
        accountBelongsToTenant: ownsAccount,
      },
    );
    for (const [run, data] of [
      [media, sendEnvelope(tenantId, account)],
      [send, sendEnvelope(tenantId, randomUUID())],
    ] as const) {
      const error = await failureOf(() => call(run, data));
      expect(error).toBeInstanceOf(JobRejectedError);
      expect(error).toMatchObject({ code: 'JOB_QUEUE_MISMATCH' });
    }
    expect(runs).toEqual([]);
  });

  it('fails data that misses its catalogue schema (free text, phone) without running a handler', async () => {
    const { logger, lines, raw } = capturedLogger();
    const run = jobProcessor('media', { 'media.download': { 1: recordHandler(1) } }, logger);
    for (const data of [
      { messageId: SECRET },
      { messageId: uuidv7(), note: SECRET },
      { messageId: uuidv7(), phone: '0912345678' },
      {},
    ]) {
      const bad = await failureOf(() => call(run, { ...request(tenantId, data), jobId: uuidv7() }));
      expect(bad).toBeInstanceOf(JobRejectedError);
      expect(bad).toMatchObject({ code: 'JOB_DATA_INVALID' });
    }
    expect(lines.map((l) => [l.outcome, l.code])).toEqual(
      Array(4).fill(['failed', 'JOB_DATA_INVALID']),
    );
    expect(raw.join('')).not.toMatch(new RegExp(`${SECRET}|0912345678`));
    expect(runs).toEqual([]);
  });

  it('delays an unknown (type, version) without an attempt, and fails it once older than the cap', async () => {
    const { logger, lines } = capturedLogger();
    const options: JobProcessorOptions = { unknownDelayMs: 30_000, unknownMaxAgeMs: 86_400_000 };
    const run = jobProcessor(
      'media',
      { 'media.download': { 1: recordHandler(1) } },
      logger,
      options,
    );
    const before = Date.now();
    const job = fakeJob({ ...request(tenantId), version: 2, jobId: uuidv7() });
    const delayed = await failureOf(() => run(job as unknown as ProcessorJob, 'tok'));
    expect(delayed).toBeInstanceOf(DelayedError);
    expect(job.moveToDelayed).toHaveBeenCalledTimes(1);
    const [until, token] = job.moveToDelayed.mock.calls[0] as unknown as [number, string];
    expect(until).toBeGreaterThanOrEqual(before + 30_000);
    expect(token).toBe('tok');
    const old = fakeJob(
      { ...request(tenantId), version: 2, jobId: uuidv7() },
      Date.now() - 86_400_001,
    );
    const failed = await failureOf(() => run(old as unknown as ProcessorJob, 'tok'));
    expect(failed).toBeInstanceOf(JobRejectedError);
    expect(failed).toMatchObject({ code: 'JOB_TYPE_UNKNOWN' });
    expect(old.moveToDelayed).not.toHaveBeenCalled();
    expect(lines.map((l) => [l.msg, l.outcome, l.code])).toEqual([
      ['job.delayed', 'delayed', 'JOB_TYPE_UNKNOWN'],
      ['job.failed', 'failed', 'JOB_TYPE_UNKNOWN'],
    ]);
    expect(runs).toEqual([]);
  });

  it("fails a send job permanently when the account is not the job tenant's; the handler never runs", async () => {
    const [tenantA, tenantB] = [await createTestTenant(), await createTestTenant()];
    const account = accountOf(tenantB);
    const { logger, lines } = capturedLogger();
    const seen: string[] = [];
    const run = jobProcessor(
      sendQueueName(account),
      { 'message.send': { 1: recordHandler(1) } },
      logger,
      {
        accountBelongsToTenant: async (tx, id) => {
          seen.push(id);
          return ownsAccount(tx, id);
        },
      },
    );
    const error = await failureOf(() => call(run, sendEnvelope(tenantA, account)));
    expect(error).toBeInstanceOf(JobRejectedError);
    expect(error).toMatchObject({ code: 'JOB_ACCOUNT_FOREIGN' });
    expect(seen).toEqual([account]);
    expect(runs).toEqual([]);
    expect(lines).toMatchObject([
      { msg: 'job.failed', outcome: 'failed', code: 'JOB_ACCOUNT_FOREIGN' },
    ]);
    // The owning tenant's job runs, with the account in its context.
    await call(run, sendEnvelope(tenantB, account));
    expect(runs).toMatchObject([{ tenant: tenantB, account }]);
  });

  const handlerFailures: [
    string,
    (tx: Tx, job: { tenantId: string }) => Promise<unknown>,
    'failed' | 'retry',
    string?,
  ][] = [
    ['an UnrecoverableError', () => Promise.reject(new UnrecoverableError(SECRET)), 'failed'],
    [
      'a JobRejectedError',
      () => Promise.reject(new JobRejectedError('JOB_DATA_INVALID')),
      'failed',
    ],
    [
      'an invalid follow-up enqueue (JOB_INVALID)',
      (tx) => enqueue(tx, request('not-a-tenant')),
      'failed',
    ],
    ['a data exception (22P02)', (tx) => tx.execute(sql`SELECT ${SECRET}::int`), 'failed', '22P02'],
    ['an invalid parameter (22023)', raise('22023'), 'failed', '22023'],
    ['a not-null violation (23502)', raise('23502'), 'failed', '23502'],
    ['a check violation (23514)', raise('23514'), 'failed', '23514'],
    [
      'a swallowed SQL error (TX_ABORTED)',
      (tx) => raise('22012')(tx).catch(() => undefined),
      'failed',
    ],
    [
      'a tenant switch (TX_TAMPERED)',
      (tx) => tx.execute(sql`SELECT set_config('app.tenant_id', ${uuidv7()}, true)`),
      'failed',
    ],
    ['a serialization failure (40001)', raise('40001'), 'retry', '40001'],
    ['a deadlock (40P01)', raise('40P01'), 'retry', '40P01'],
    [
      'a missing table (42P01, deploy order)',
      (tx) => tx.execute(sql`SELECT * FROM job_no_table`),
      'retry',
      '42P01',
    ],
    [
      'a missing column (42703)',
      (tx) => tx.execute(sql`SELECT no_col FROM branches`),
      'retry',
      '42703',
    ],
    ['a missing function (42883)', (tx) => tx.execute(sql`SELECT job_no_fn()`), 'retry', '42883'],
    [
      'a missing grant (42501)',
      (tx) => tx.execute(sql`DELETE FROM outbox_events`),
      'retry',
      '42501',
    ],
    [
      "an enqueue of another tenant's job (JOB_DB_FAILED 42501)",
      (tx) => enqueue(tx, request(uuidv7())),
      'retry',
      '42501',
    ],
    ['an unknown error', () => Promise.reject(new Error(SECRET)), 'retry'],
  ];
  it.each(handlerFailures)(
    'classifies a handler throwing %s and logs it without its text',
    async (_, fail, outcome, sqlState) => {
      const tenant = await createTestTenant();
      const { logger, lines, raw } = capturedLogger();
      const run = jobProcessor('media', { 'media.download': { 1: failing(fail) } }, logger);
      const error = await failureOf(() => call(run, { ...request(tenant), jobId: uuidv7() }));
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
      if (sqlState) expect(JSON.stringify(lines[0]!.err)).toContain(`"${sqlState}"`);
      expect(raw.join('')).not.toMatch(new RegExp(`${SECRET}|SELECT|RAISE|DELETE`));
      expect(lines[0]!.droppedFields).toBeUndefined();
    },
  );

  it('completes a job whose handler hits a unique violation (23505) as a logged duplicate', async () => {
    const tenant = await createTestTenant();
    const existing = uuidv7();
    await withTenant(tenant, (tx) =>
      tx.insert(schema.branches).values({ id: existing, tenantId: tenant, name: 'done' }),
    );
    const { logger, lines, raw } = capturedLogger();
    const handler = failing((tx, job) =>
      tx.insert(schema.branches).values({ id: existing, tenantId: job.tenantId, name: SECRET }),
    );
    const run = jobProcessor('media', { 'media.download': { 1: handler } }, logger);
    await expect(call(run, { ...request(tenant), jobId: uuidv7() })).resolves.toBeUndefined();
    expect(lines).toMatchObject([
      {
        msg: 'job.duplicate',
        outcome: 'duplicate',
        tenantId: tenant,
        err: { errorType: expect.any(String) },
      },
    ]);
    expect(JSON.stringify(lines[0]!.err)).toContain('"23505"');
    expect(raw.join('')).not.toMatch(new RegExp(`${SECRET}|INSERT`));
  });
});

describe('jobProcessor with a real BullMQ queue (Valkey)', () => {
  const opened: { close: () => Promise<unknown> }[] = [];
  afterEach(async () => {
    for (const resource of opened.splice(0).reverse()) await resource.close();
    runs.length = 0;
  });

  /** A catalogue queue and its worker; jobs are added directly (as an attacker or the relay could). */
  function startQueue(name: QueueName, handlers: JobHandlers, options: JobProcessorOptions = {}) {
    const bull = { prefix: QUEUE_PREFIX, connection };
    const queue = new Queue(name, bull);
    const { logger, lines } = capturedLogger();
    const worker = new Worker(name, jobProcessor(name, handlers, logger, options), {
      ...bull,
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
    return { run, queue, lines };
  }

  it('runs a valid job as spa_app inside withTenant(its tenant), unable to see tenant B', async () => {
    const [tenantA, tenantB] = [await createTestTenant(), await createTestTenant()];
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

  it('runs a send job of the tenant’s account under the one prefix; fails a foreign account at once', async () => {
    const [tenantA, tenantB] = [await createTestTenant(), await createTestTenant()];
    const account = accountOf(tenantA);
    const name = sendQueueName(account);
    const { run, queue } = startQueue(
      name,
      { 'message.send': { 1: recordHandler(1) } },
      {
        accountBelongsToTenant: ownsAccount,
      },
    );
    const job = await run(sendEnvelope(tenantA, account));
    expect(await job.getState()).toBe('completed');
    expect(runs.map((r) => r.account)).toEqual([account]);
    const foreign = await run(sendEnvelope(tenantB, account));
    expect(await foreign.getState()).toBe('failed');
    expect(foreign.attemptsMade).toBe(1);
    expect(foreign.failedReason).toBe(new JobRejectedError('JOB_ACCOUNT_FOREIGN').message);
    expect(runs).toHaveLength(1);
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
    const tenantId = await createTestTenant();
    const { run } = startQueue('media', { 'media.download': { 1: recordHandler(1) } });
    const envelope = { ...request(tenantId), jobId: uuidv7() };
    expect(await (await run(envelope)).getState()).toBe('completed');
    expect(await (await run(envelope)).getState()).toBe('completed');
    expect(runs).toHaveLength(2);
    expect(await branchRows(tenantId, envelope.jobId)).toHaveLength(1);
  });

  it('a newer worker still runs pending jobs of older versions', () =>
    withMediaV2(async () => {
      const tenantId = await createTestTenant();
      const { run } = startQueue('media', {
        'media.download': { 1: recordHandler(1), 2: recordHandler(2) },
      });
      for (const version of [1, 2]) {
        const job = await run({ ...request(tenantId), version, jobId: uuidv7() });
        expect(await job.getState()).toBe('completed');
      }
      expect(runs.map((r) => r.version)).toEqual([1, 2]);
    }));

  it('delays an unknown version without spending attempts, then fails it after the age cap', async () => {
    const tenantId = await createTestTenant();
    const { run, lines } = startQueue(
      'media',
      { 'media.download': { 1: recordHandler(1) } },
      { unknownDelayMs: 150, unknownMaxAgeMs: 1_500 },
    );
    const job = await run({ ...request(tenantId), version: 3, jobId: uuidv7() }, 1);
    expect(await job.getState()).toBe('failed');
    // attempts: 1, yet it was started several times: the delays did not use the one attempt.
    expect(job.attemptsStarted).toBeGreaterThan(2);
    expect(job.attemptsMade).toBe(1);
    expect(job.failedReason).toBe(new JobRejectedError('JOB_TYPE_UNKNOWN').message);
    expect(lines.filter((l) => l.outcome === 'delayed').length).toBeGreaterThan(1);
    expect(lines.at(-1)).toMatchObject({
      msg: 'job.failed',
      outcome: 'failed',
      code: 'JOB_TYPE_UNKNOWN',
    });
    expect(runs).toEqual([]);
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
      (a) => ({ ...request(a, { messageId: uuidv7(), x: SECRET }), jobId: uuidv7() }),
    ],
  ])('fails a job %s without retries and without running the handler', async (_, code, make) => {
    const tenantA = await createTestTenant();
    const { run } = startQueue('media', { 'media.download': { 1: recordHandler(1) } });
    const job = await run(make(tenantA));
    expect(await job.getState()).toBe('failed');
    expect(job.attemptsMade).toBe(1);
    expect(job.failedReason).toBe(new JobRejectedError(code as never).message);
    expect(job.failedReason + (job.stacktrace ?? []).join('')).not.toContain(SECRET);
    expect(runs).toEqual([]);
  });

  it('fails a deterministic handler error at once, retries a transient one, completes a duplicate', () =>
    withMediaV2(async () => {
      const tenantId = await createTestTenant();
      const existing = uuidv7();
      await withTenant(tenantId, (tx) =>
        tx.insert(schema.branches).values({ id: existing, tenantId, name: 'done' }),
      );
      const versions = JOB_CATALOGUE['media.download'].data as Record<number, z.ZodType>;
      versions[3] = versions[1]!;
      try {
        const { run } = startQueue('media', {
          'media.download': {
            1: failing((tx) => tx.execute(sql`SELECT ${SECRET}::int`)),
            2: failing(raise('40001')),
            3: failing((tx, job) =>
              tx
                .insert(schema.branches)
                .values({ id: existing, tenantId: job.tenantId, name: 'x' }),
            ),
          },
        });
        const permanent = await run({ ...request(tenantId), jobId: uuidv7() }, 3);
        expect(permanent.attemptsMade).toBe(1);
        expect(permanent.failedReason).toBe('the job handler rejected the job');
        const transient = await run({ ...request(tenantId), version: 2, jobId: uuidv7() }, 2);
        expect(transient.attemptsMade).toBe(2);
        expect(transient.failedReason).toBe('the job handler failed');
        for (const job of [permanent, transient]) {
          expect(await job.getState()).toBe('failed');
          expect(job.failedReason + (job.stacktrace ?? []).join('')).not.toMatch(
            new RegExp(`${SECRET}|SELECT|RAISE`),
          );
        }
        const duplicate = await run({ ...request(tenantId), version: 3, jobId: uuidv7() }, 3);
        expect(await duplicate.getState()).toBe('completed');
      } finally {
        delete versions[3];
      }
    }));
});
