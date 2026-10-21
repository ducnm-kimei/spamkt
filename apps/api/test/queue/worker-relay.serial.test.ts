// S0-08c2: the worker role (APP_ROLE=worker): relay loop + registered processors in one Nest
// context, its shutdown and its configuration, against the real Compose Postgres (the test database,
// TEST_DB: never the dev stack's, #96) and Valkey. CLAUDE.md invariants 1, 4, 7 and 8. The publisher
// itself is covered by test/outbox/relay.serial.test.ts.
// A serial file (vitest.config.ts): relayBatch claims the pending events of every tenant, so every
// test starts by draining the outbox and nothing else runs meanwhile. Redis keys are test-owned: the
// relayed jobs are removed by id after the suite (never a FLUSH or an obliterate).
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import type { INestApplicationContext } from '@nestjs/common';
import { QUEUE_PREFIX } from '@spamkt/shared';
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
  openDatabase,
  openOutboxRelay,
  relayBatch,
  withTenant,
} from '../../src/platform/db/index.js';
import { createRelayLogger, OutboxPublisher, relayJobId } from '../../src/platform/outbox/relay.js';
import { enqueue, type JobContext, type JobHandler } from '../../src/platform/queue/index.js';
import { createWorker, type WorkerRegistration } from '../../src/platform/queue/worker.module.js';
import { createLogger } from '@spamkt/logger';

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

async function newTenant(): Promise<string> {
  const tenantId = uuidv7();
  await withTenant(tenantId, async (tx) => {
    await tx.insert(schema.tenants).values({ id: tenantId, tenantId, name: 'Spa relay' });
  });
  return tenantId;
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
  const registration: WorkerRegistration = {
    queue: 'media',
    handlers: { 'media.download': { 1: handler } },
  };
  return { seen, registration };
}

async function startWorker(registrations: WorkerRegistration[], destination: Writable) {
  const logger = createLogger('debug', destination);
  const app = await createWorker(config, logger, {
    registrations,
    relay: { idleMs: 50, backoffMs: [50, 200] },
    destination,
  });
  await app.init();
  return app;
}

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
    const tenantId = await newTenant();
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
      const publisher = new OutboxPublisher(redis, createRelayLogger('debug', out.destination));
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
    const tenantId = await newTenant();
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

  it('APP_ROLE=worker runs main.ts without an HTTP port and exits on SIGTERM', async () => {
    const apiDir = fileURLToPath(new URL('../..', import.meta.url));
    const flags = ['--conditions=@spamkt/source', '--import', '@swc-node/register/esm-register'];
    const child = spawn(process.execPath, [...flags, 'src/main.ts'], {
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
