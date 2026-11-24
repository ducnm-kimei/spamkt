// S0-08c2: the worker role (APP_ROLE=worker): relay loop + registered processors in one Nest
// context, its shutdown and its configuration, against the real Compose Postgres (the test database,
// TEST_DB: never the dev stack's, #96) and Valkey. CLAUDE.md invariants 1, 4, 7 and 8. The publisher
// itself is covered by test/outbox/relay.serial.test.ts.
// A serial file (vitest.config.ts): relayBatch claims the pending events of every tenant, so every
// test starts by draining the outbox and nothing else runs meanwhile. Redis is the tests' logical
// database (REDIS_DB=1 in the Compose tools; the dev worker uses 0) and its keys are test-owned: the
// relayed media jobs are removed by id after the suite, and only the per-test send queues (random
// account ids) are obliterated; never a FLUSH.
import { readFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import type { INestApplicationContext } from '@nestjs/common';
import { QUEUE_PREFIX, sendQueueName } from '@spamkt/shared';
import { Queue } from 'bullmq';
import { eq, sql } from 'drizzle-orm';
import { Redis } from 'ioredis';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import * as schema from '../../src/db/schema/index.js';
import { main } from '../../src/app.module.js';
import {
  type ApiConfig,
  ConfigError,
  loadApiConfig,
  redisOptions,
} from '../../src/platform/config/config.module.js';
import {
  closeDatabase,
  closeOutboxRelay,
  type OutboxEvent,
  type Tx,
  openDatabase,
  openOutboxRelay,
  relayBatch,
  withTenant,
} from '../../src/platform/db/index.js';
import {
  createRelayLogger,
  OutboxPublisher,
  type RelayAccountOwnership,
  relayJobId,
  relayOwnership,
} from '../../src/platform/outbox/relay.js';
import {
  type AccountOwnership,
  enqueue,
  type JobContext,
  type JobHandler,
  verifyAccount,
} from '../../src/platform/queue/index.js';
import {
  createWorker,
  startWorker as runWorker,
  type WorkerOptions,
  type WorkerRegistration,
} from '../../src/platform/queue/worker.module.js';
import { createLogger } from '@spamkt/logger';
import { createTestTenant } from '../support/tenant-fixture.js';

const env = { ...process.env, NODE_ENV: 'test', APP_ROLE: 'worker', LOG_LEVEL: 'debug' };
const config: ApiConfig = loadApiConfig(env);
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
  const registration: WorkerRegistration = {
    queue: 'media',
    handlers: { 'media.download': { 1: handler } },
  };
  return { seen, registration };
}

const workerOptions = (
  registrations: WorkerRegistration[],
  destination: Writable,
  accountOwnership: RelayAccountOwnership | null = relayOwnership(ownsAccount), // null: none
): WorkerOptions => ({
  ingest: false,
  registrations,
  relay: { idleMs: 50, backoffMs: [50, 200] },
  destination,
  accountOwnership: accountOwnership ?? undefined,
});

async function startWorker(
  registrations: WorkerRegistration[],
  destination: Writable,
  accountOwnership?: RelayAccountOwnership | null,
) {
  const app = await createWorker(
    config,
    createLogger('debug', destination),
    workerOptions(registrations, destination, accountOwnership),
  );
  await runWorker(app);
  return app;
}

// TEST-ONLY AccountOwnership: account -> owning tenant, checked against the tx's tenant.
const owners = new Map<string, string>();
const ownsAccount: AccountOwnership = async (tx, channelAccountId) => {
  const { rows } = await tx.execute<{ tenant: string }>(
    sql`SELECT current_setting('app.tenant_id') AS tenant`,
  );
  return owners.get(channelAccountId) === rows[0]?.tenant;
};
const sendQueues: Queue[] = []; // per-test send queues, obliterated after the suite
afterAll(async () => {
  for (const queue of sendQueues) await queue.obliterate({ force: true }).catch(() => undefined);
  await Promise.allSettled(sendQueues.map((queue) => queue.close()));
});
/** A fresh Zalo account of `tenantId` and a client for its send queue. */
function sendQueueOf(tenantId: string) {
  const account = randomUUID();
  owners.set(account, tenantId);
  const queue = new Queue(sendQueueName(account), {
    connection: redisOptions(config.redis),
    prefix: QUEUE_PREFIX,
  });
  sendQueues.push(queue);
  return { account, queue };
}
const sendRegistration = (account: string, handler: JobHandler): WorkerRegistration => ({
  queue: sendQueueName(account),
  handlers: { 'message.send': { 1: handler } },
  options: { accountBelongsToTenant: ownsAccount },
});
const enqueueSend = (tenantId: string, account: string, tx: Tx) =>
  verifyAccount(tx, account, ownsAccount).then((ref) =>
    enqueue(
      tx,
      {
        tenantId,
        type: 'message.send',
        version: 1,
        data: { messageId: uuidv7(), priority: 'manual' },
      },
      ref,
    ),
  );
/** Open TCP sockets of this process (Postgres, Redis). */
const sockets = () =>
  process.getActiveResourcesInfo().filter((name) => name === 'TCPSocketWrap').length;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Closes the worker, then reopens what it closed for the rest of the file (shared module pools). */
async function stopWorker(app: INestApplicationContext): Promise<void> {
  await app.close();
  openDatabase();
  openOutboxRelay();
}

const jobState = async (tenantId: string, id: string) =>
  (await media.getJob(relayJobId({ tenantId, id })))?.getState();

describe('worker: committed jobs reach BullMQ and run in withTenant', () => {
  it('relays a committed job to its queue under a deterministic id and runs it once as spa_app', async () => {
    const tenantId = await createTestTenant();
    const out = capture();
    const { seen, registration } = recordingHandler();
    const app = await startWorker([registration], out.destination);
    let jobId: string;
    try {
      jobId = await enqueueMedia(tenantId);
      await vi.waitFor(async () => expect(await jobState(tenantId, jobId)).toBe('completed'), {
        timeout: 10_000,
      });
      expect(relayJobId({ tenantId, id: jobId })).toBe(`${tenantId}_${jobId}`);
      expect(seen).toEqual([{ tenant: tenantId, user: 'spa_app', job: expect.anything() }]);
      expect(seen[0]?.job).toMatchObject({ tenantId, jobId });
      expect((await outboxRow(tenantId, jobId))?.publishedAt).not.toBeNull();

      // Replay (a crash after Redis accepted it, before the mark): the retained job id adds nothing.
      const job = await media.getJob(relayJobId({ tenantId, id: jobId }));
      const publisher = new OutboxPublisher(
        () => redis.duplicate(),
        createRelayLogger('debug', out.destination),
      );
      expect(await publisher.publish([await eventOf(tenantId, jobId)])).toEqual({
        published: [jobId],
        failed: false,
      });
      await publisher.close();
      await new Promise((resolve) => setTimeout(resolve, 300));
      const again = await media.getJob(relayJobId({ tenantId, id: jobId }));
      expect(again?.timestamp).toBe(job?.timestamp);
      expect(await jobState(tenantId, jobId)).toBe('completed');
      expect(seen).toHaveLength(1);
    } finally {
      await stopWorker(app);
    }
    const started = out.lines.find((l) => l.msg === 'worker.started');
    expect(started).toMatchObject({ service: 'worker', count: 1 });
    expect(out.lines.at(-1)).toMatchObject({ msg: 'worker.stopped' });
  }, 20_000);
});

describe('worker: lifecycle', () => {
  it('on shutdown stops polling, finishes the active job, then closes Redis and both pools', async () => {
    const tenantId = await createTestTenant();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const { seen, registration } = recordingHandler(gate);
    const out = capture();
    const app = await startWorker([registration], out.destination);
    let closing: Promise<unknown> | undefined;
    let closed = false;
    let jobId: string | undefined;
    try {
      jobId = await enqueueMedia(tenantId);
      await vi.waitFor(() => expect(seen).toHaveLength(1), { timeout: 10_000 });
      closing = app.close().then(() => (closed = true));
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(closed).toBe(false); // waits for the job in flight
    } finally {
      release();
      await (closing ?? app.close());
    }
    expect(await jobState(tenantId, jobId!)).toBe('completed');
    // Both pools are closed until reopened.
    await expect(relayBatch(1, async () => ({ published: [] }))).rejects.toMatchObject({
      code: 'RELAY_CLOSED',
    });
    await expect(withTenant(tenantId, async () => undefined)).rejects.toMatchObject({
      code: 'DB_CLOSED',
    });
    openDatabase();
    openOutboxRelay();
    expect(await withTenant(tenantId, (tx) => tx.select().from(schema.branches))).toHaveLength(1);
    expect(out.lines.at(-1)).toMatchObject({ msg: 'worker.stopped', count: 1 });
  }, 20_000);

  it('a send queue runs one job at a time across two worker processes (global concurrency 1)', async () => {
    const tenantId = await createTestTenant();
    const { account, queue } = sendQueueOf(tenantId);
    let active = 0;
    let maxActive = 0;
    const ran: string[] = [];
    const handler = (label: string): JobHandler => ({
      async handle(_tx, _data, job) {
        active++;
        maxActive = Math.max(maxActive, active);
        await sleep(150);
        ran.push(`${label}:${job.jobId}`);
        active--;
      },
    });
    const out = capture();
    const first = await startWorker([sendRegistration(account, handler('a'))], out.destination);
    const second = await startWorker([sendRegistration(account, handler('b'))], out.destination);
    try {
      expect(await queue.getGlobalConcurrency()).toBe(1);
      await withTenant(tenantId, async (tx) => {
        for (let i = 0; i < 6; i++) await enqueueSend(tenantId, account, tx);
      });
      // A job is done when BullMQ records it, after its handler returned and its transaction
      // committed: waiting on `ran` alone could catch the last job still active (#107).
      await vi.waitFor(
        async () => {
          const { completed = 0, failed = 0 } = await queue.getJobCounts('completed', 'failed');
          expect(completed + failed).toBe(6);
        },
        { timeout: 15_000, interval: 50 },
      );
      expect(await queue.getJobCounts('completed', 'failed')).toEqual({ completed: 6, failed: 0 });
      expect(ran).toHaveLength(6);
      expect(await queue.getWorkersCount()).toBe(2); // both consumed the same queue
      expect(maxActive).toBe(1);
    } finally {
      await second.close();
      await first.close();
      openDatabase();
      openOutboxRelay();
    }
  }, 30_000);

  it('the send processor still refuses a foreign account a too-trusting relay let through (#97)', async () => {
    const tenantId = await createTestTenant();
    const other = await createTestTenant();
    const { account, queue } = sendQueueOf(tenantId);
    const { jobId } = await withTenant(tenantId, (tx) => enqueueSend(tenantId, account, tx));
    owners.set(account, other); // the account moved (or the relay's provider is wrong)
    const handled: string[] = [];
    const handler: JobHandler = { handle: async (_tx, _data, job) => void handled.push(job.jobId) };
    const out = capture();
    // A provider that answers yes to everything: only the processor's own check is left.
    const app = await startWorker([sendRegistration(account, handler)], out.destination, () =>
      Promise.resolve(true),
    );
    try {
      const id = relayJobId({ tenantId, id: jobId });
      await vi.waitFor(
        async () => expect(await (await queue.getJob(id))?.getState()).toBe('failed'),
        {
          timeout: 10_000,
        },
      );
      const job = await queue.getJob(id);
      expect(job?.failedReason).toBe('the Zalo account is not an account of the job tenant');
      expect(job?.attemptsMade).toBe(1);
      expect(handled).toEqual([]);
    } finally {
      await stopWorker(app);
    }
  }, 20_000);

  it('warns once, before the first batch, whenever the relay runs without an ownership provider', async () => {
    const tenantId = await createTestTenant();
    const noop: JobHandler = { handle: async () => undefined };
    const warned = (out: ReturnType<typeof capture>) =>
      out.lines.filter((l) => l.msg === 'worker.ownership_missing');
    const cases: [WorkerRegistration[], RelayAccountOwnership | null | undefined, number][] = [
      [[sendRegistration(sendQueueOf(tenantId).account, noop)], null, 1],
      [[sendRegistration(sendQueueOf(tenantId).account, noop)], undefined, 0], // relayOwnership(ownsAccount)
      [[recordingHandler().registration], null, 1], // no send queue: the relay still routes sends
      [[], null, 1], // a relay-only worker (production today)
    ];
    for (const [registrations, ownership, count] of cases) {
      const out = capture();
      const app = await startWorker(registrations, out.destination, ownership);
      await stopWorker(app);
      expect(warned(out)).toHaveLength(count);
      if (count > 0) {
        expect(warned(out)[0]).toMatchObject({ level: 'warn', code: 'RELAY_ACCOUNT_UNVERIFIED' });
        const messages = out.lines.map((l) => l.msg);
        expect(messages.indexOf('worker.ownership_missing')).toBeLessThan(
          messages.indexOf('worker.started'),
        );
      }
    }
    // S2-14c: with `send` the relay proves accounts itself (relayOwnership(accountOfTenant)).
    const out = capture();
    const options = { ...workerOptions([], out.destination, null), send: {} };
    const app = await createWorker(config, createLogger('debug', out.destination), options);
    await runWorker(app);
    await stopWorker(app);
    expect(warned(out)).toHaveLength(0);
  }, 20_000);

  it('a registration that throws at startup closes everything started so far and exits 1', async () => {
    const tenantId = await createTestTenant();
    const { account, queue } = sendQueueOf(tenantId);
    const noop: JobHandler = { handle: async () => undefined };
    // The second registration is a send queue without its AccountOwnership hook: jobProcessor
    // throws after the relay loop, Redis and the first queue's Worker have started.
    const broken: WorkerRegistration = { ...sendRegistration(randomUUID(), noop), options: {} };
    await closeOutboxRelay();
    await closeDatabase(); // only this file's Redis clients stay open from here
    await sleep(100);
    const before = sockets();
    const out = capture();
    const exit = vi.fn();
    expect(
      await main({
        env,
        destination: out.destination,
        exit,
        buildWorker: (c, logger) =>
          createWorker(
            c,
            logger,
            workerOptions([sendRegistration(account, noop), broken], out.destination),
          ),
      }),
    ).toBeUndefined();
    expect(exit).toHaveBeenCalledExactlyOnceWith(1);
    const messages = out.lines.map((l) => l.msg);
    expect(messages).toContain('startup failed');
    expect(messages).not.toContain('worker.started');
    expect(out.lines.at(-1)).toMatchObject({ msg: 'worker.stopped', count: 1 });
    // Both pools closed, the started Worker gone from Redis, no socket left behind.
    await expect(relayBatch(1, async () => ({ published: [] }))).rejects.toMatchObject({
      code: 'RELAY_CLOSED',
    });
    await expect(withTenant(tenantId, async () => undefined)).rejects.toMatchObject({
      code: 'DB_CLOSED',
    });
    expect(await queue.getWorkersCount()).toBe(0);
    await vi.waitFor(() => expect(sockets()).toBe(before), { timeout: 5_000 });
    // The relay loop stopped too: a job committed now stays pending.
    openDatabase();
    openOutboxRelay();
    const jobId = await enqueueMedia(tenantId);
    await sleep(400);
    expect((await outboxRow(tenantId, jobId))?.publishedAt).toBeNull();
  }, 20_000);

  it('APP_ROLE=worker runs main without an HTTP port and exits on SIGTERM', async () => {
    const apiDir = fileURLToPath(new URL('../..', import.meta.url));
    const flags = ['--conditions=@spamkt/source', '--import', '@swc-node/register/esm-register'];
    // Exercise the process lifecycle with core ingest explicitly disabled: never read the real index.
    const script = `
      import { main } from './src/app.module.ts';
      import { createWorker, WORKER_REGISTRATIONS, WORKER_SUBSCRIPTIONS }
        from './src/platform/queue/worker.module.ts';
      await main({ buildWorker: (config, logger) => createWorker(config, logger, {
        registrations: WORKER_REGISTRATIONS, subscriptions: WORKER_SUBSCRIPTIONS, ingest: false,
      }) });
    `;
    const child = spawn(process.execPath, [...flags, '--input-type=module', '-e', script], {
      cwd: apiDir,
      env: { ...env, LOG_LEVEL: 'info' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    child.stdout.on('data', (chunk: Buffer) => (stdout += chunk.toString()));
    try {
      await vi.waitFor(() => expect(stdout).toContain('"msg":"worker.started"'), {
        timeout: 20_000,
      });
      expect(stdout).not.toContain('"msg":"listening"');
      const exited = once(child, 'close');
      child.kill('SIGTERM');
      expect((await exited)[1]).toBe('SIGTERM'); // Nest re-raises the signal after closing
      expect(stdout).toContain('"msg":"worker.stopped"');
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    }
  }, 30_000);
});

describe('APP_ROLE configuration', () => {
  const base = { ...env, APP_ROLE: undefined };
  const errorOf = (e: Record<string, string | undefined>) => {
    try {
      loadApiConfig(e);
    } catch (error) {
      if (error instanceof ConfigError) return error;
    }
    throw new Error('expected a ConfigError');
  };

  it('defaults to api, which needs no relay credentials', () => {
    const noRelay = { ...base, DB_RELAY_USER: undefined, DB_RELAY_PASSWORD: undefined };
    expect(loadApiConfig(noRelay).role).toBe('api');
    expect(loadApiConfig({ ...noRelay, APP_ROLE: '' }).role).toBe('api');
  });

  it('a worker validates the relay settings as its pool reads them: no DB_PORT default', () => {
    for (const DB_PORT of [undefined, '']) {
      expect(loadApiConfig({ ...base, DB_PORT }).database.port).toBe(5432); // api: the default
      expect(errorOf({ ...base, APP_ROLE: 'worker', DB_PORT }).missing).toEqual(['DB_PORT']);
    }
    expect(errorOf({ ...base, APP_ROLE: 'worker', DB_PORT: '5432x' }).invalid).toEqual(['DB_PORT']);
    expect(loadApiConfig({ ...base, APP_ROLE: 'worker' }).role).toBe('worker');
  });

  it('REDIS_DB selects the logical database; the tests run on their own (1)', () => {
    expect(config.redis.db).toBe(1);
    expect(redisOptions(config.redis).db).toBe(1);
    expect(loadApiConfig({ ...base, REDIS_DB: '0' }).redis).not.toHaveProperty('db');
    expect(loadApiConfig({ ...base, REDIS_DB: undefined }).redis).not.toHaveProperty('db');
    for (const bad of ['16', '-1', '1x', ' 1']) {
      expect(errorOf({ ...base, REDIS_DB: bad }).invalid).toEqual(['REDIS_DB']);
    }
  });

  it('refuses an unknown role, and a worker without the spa_relay credentials', () => {
    expect(errorOf({ ...base, APP_ROLE: 'Worker' }).invalid).toEqual(['APP_ROLE']);
    const error = errorOf({ ...base, APP_ROLE: 'worker', DB_RELAY_PASSWORD: undefined });
    expect(error.missing).toEqual(['DB_RELAY_PASSWORD']);
    expect(errorOf({ ...base, APP_ROLE: 'worker', DB_RELAY_USER: 'spa_app' }).invalid).toEqual([
      'DB_RELAY_USER',
    ]);
  });

  it('main() reports an invalid role as a startup failure and exits 1', async () => {
    const exit = vi.fn();
    const out = capture();
    expect(
      await main({ env: { ...base, APP_ROLE: 'cron' }, destination: out.destination, exit }),
    ).toBeUndefined();
    expect(exit).toHaveBeenCalledExactlyOnceWith(1);
    expect(out.lines[0]).toMatchObject({ msg: 'startup failed', variables: ['APP_ROLE'] });
  });
});

// S3-15d2 (US-PUSH-03; brainstorm §3.6; invariants 4,10): opt-in consumption and bootstrap.
it('main enables push, while an unconfigured worker never consumes the push queue', async () => {
  const source = readFileSync(new URL('../../src/app.module.ts', import.meta.url), 'utf8');
  expect(source).toMatch(/createWorker\(config, logger, \{[\s\S]*?push:\s*\{\}/);
  const push = new Queue('push', { connection: redisOptions(config.redis), prefix: QUEUE_PREFIX });
  const before = await push.getWorkersCount();
  const out = capture();
  const app = await startWorker([], out.destination);
  try {
    expect(await push.getWorkersCount()).toBe(before);
    expect(out.lines.find((line) => line.msg === 'worker.started')).toMatchObject({ count: 0 });
  } finally {
    await stopWorker(app);
    await push.close();
  }
});

// S6-09b (invariant 6): campaign.send rides its account's send queue at campaign priority (3), after
// staff chat; a message.send keeps the priority its data names.
it('relays campaign.send at campaign priority and message.send at its own', async () => {
  const tenantId = await createTestTenant();
  const { account, queue } = sendQueueOf(tenantId);
  const [campaign, manual] = await withTenant(tenantId, async (tx) => {
    const ref = await verifyAccount(tx, account, ownsAccount);
    const c = await enqueue(
      tx,
      { tenantId, type: 'campaign.send', version: 1, data: { recipientId: uuidv7() } },
      ref,
    );
    const m = await enqueueSend(tenantId, account, tx);
    return [c.jobId, m.jobId];
  });
  const publisher = new OutboxPublisher(
    () => redis.duplicate(),
    createRelayLogger('silent'),
    relayOwnership(ownsAccount),
  );
  try {
    expect(
      await publisher.publish([await eventOf(tenantId, campaign), await eventOf(tenantId, manual)]),
    ).toEqual({ published: [campaign, manual], failed: false });
  } finally {
    await publisher.close();
  }
  const relayed = async (id: string) => (await queue.getJob(relayJobId({ tenantId, id })))!;
  const c = await relayed(campaign);
  expect(c.name).toBe('campaign.send');
  expect(c.opts.priority).toBe(3);
  expect(c.data).toMatchObject({
    channelAccountId: account,
    data: { recipientId: expect.any(String) },
  });
  expect((await relayed(manual)).opts.priority).toBe(1);
});
