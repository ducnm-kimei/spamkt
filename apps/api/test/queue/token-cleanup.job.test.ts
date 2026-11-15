// The auth.token_cleanup job (S1-06e). enqueueTokenCleanup(tenantId) writes, in a transaction of
// its own, at most one outbox job per tenant per UTC hour of the database clock (deterministic job
// id; a repeat adds nothing) and refuses to run inside another transaction. A fixed job id that an
// existing different job holds is JOB_ID_CONFLICT, never a silent drop. The production worker's
// maintenance processor runs the cleanup in withTenant(envelope tenant) as spa_app, touching that
// tenant only; a full batch enqueues one continuation whose id derives from the parent's, so a
// redelivered parent adds no second one. Real Postgres (spa_app); the processor is driven directly
// with a job object (the relay path is test/queue/worker-relay.serial.test.ts for every job).
import { Writable } from 'node:stream';
import { jobEnvelopeSchema, jobRequestSchema, queueOfJob } from '@spamkt/shared';
import { eq, sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, describe, expect, it } from 'vitest';
import { outboxEvents, users, userSessions } from '../../src/db/schema/index.js';
import {
  enqueueTokenCleanup,
  TOKEN_CLEANUP_HANDLERS,
  TOKEN_CLEANUP_JOB,
  tokenCleanupContinuationId,
  tokenCleanupHandlers,
  tokenCleanupJobId,
} from '../../src/modules/auth/token-cleanup.job.js';
import { closeDatabase, withTenant } from '../../src/platform/db/index.js';
import {
  createJobLogger,
  enqueue,
  type JobHandlers,
  jobProcessor,
  type ProcessorJob,
} from '../../src/platform/queue/index.js';
import { WORKER_REGISTRATIONS } from '../../src/platform/queue/worker.module.js';
import { sqlState } from '../support/db.js';
import { createTestTenant } from '../support/tenant-fixture.js';

const jobsOf = (tenantId: string) =>
  withTenant(tenantId, (tx) =>
    tx.select().from(outboxEvents).where(eq(outboxEvents.eventType, 'queue.job')),
  );
const silent = createJobLogger(
  'warn',
  new Writable({ write: (_chunk, _encoding, done) => done() }),
);
const cleanupRequest = (tenantId: string) =>
  ({ tenantId, type: TOKEN_CLEANUP_JOB, version: 1, data: {} }) as const;
/** The database clock's current UTC hour, epoch seconds. */
const dbHour = (tenantId: string) =>
  withTenant(tenantId, async (tx) => {
    const { rows } = await tx.execute<{ hour: number }>(
      sql`SELECT extract(epoch FROM date_trunc('hour', now()))::bigint::float8 AS hour`,
    );
    return rows[0]!.hour;
  });

/** Two sessions dead for 8 days (no tokens) and one live session. */
const deadSessions = (tenantId: string) =>
  withTenant(tenantId, async (tx) => {
    const userId = uuidv7();
    await tx.insert(users).values({ id: userId, tenantId, fullName: 'S', email: 's@spa.vn' });
    const dead = sql`now() - interval '8 days'`;
    await tx.execute(sql`
      INSERT INTO user_sessions (id, tenant_id, user_id, idle_expires_at, expires_at)
      VALUES (${uuidv7()}, ${tenantId}, ${userId}, ${dead}, ${dead}),
             (${uuidv7()}, ${tenantId}, ${userId}, ${dead}, ${dead}),
             (${uuidv7()}, ${tenantId}, ${userId}, now() + interval '1 day', now() + interval '1 day')`);
  });
const sessionCount = async (tenantId: string) =>
  (await withTenant(tenantId, (tx) => tx.select().from(userSessions))).length;

/** Runs the job `jobId` of tenantId through a maintenance processor built from `handlers`. */
async function run(tenantId: string, jobId: string, handlers: JobHandlers) {
  const [event] = (await jobsOf(tenantId)).filter((j) => j.id === jobId);
  const job: ProcessorJob = {
    data: event!.payload,
    timestamp: Date.now(),
    moveToDelayed: () => Promise.resolve(),
  };
  await jobProcessor('maintenance', handlers, silent)(job);
}

afterAll(async () => {
  await closeDatabase();
});

describe('enqueueTokenCleanup', () => {
  it('writes one job per tenant per database hour; a repeat adds nothing', async () => {
    const tenantId = await createTestTenant();
    expect(await enqueueTokenCleanup(tenantId)).toBe(true);
    expect(await enqueueTokenCleanup(tenantId)).toBe(false);
    const jobs = await jobsOf(tenantId);
    expect(jobs.map((j) => j.id)).toEqual([tokenCleanupJobId(tenantId, await dbHour(tenantId))]);
    const envelope = jobEnvelopeSchema.parse(jobs[0]!.payload);
    expect(envelope).toEqual({ ...cleanupRequest(tenantId), jobId: jobs[0]!.id });
    expect(queueOfJob(envelope)).toBe('maintenance');
  });

  it('derives distinct ids per tenant and per hour', async () => {
    const [a, b] = [await createTestTenant(), await createTestTenant()];
    const hour = await dbHour(a);
    expect(tokenCleanupJobId(a, hour)).not.toBe(tokenCleanupJobId(b, hour));
    expect(tokenCleanupJobId(a, hour)).not.toBe(tokenCleanupJobId(a, hour + 3600));
    expect(await enqueueTokenCleanup(a)).toBe(true);
    expect(await enqueueTokenCleanup(b)).toBe(true);
  });

  it('refuses to run inside another transaction (TX_NESTED)', async () => {
    const tenantId = await createTestTenant();
    const nested = withTenant(tenantId, () => enqueueTokenCleanup(tenantId));
    expect(await sqlState(nested)).toBe('TX_NESTED');
    expect(await jobsOf(tenantId)).toEqual([]);
  });

  it('validates the payload: data must be empty, a fixed job id must be a UUID', async () => {
    const tenantId = await createTestTenant();
    expect(
      jobRequestSchema.safeParse({ ...cleanupRequest(tenantId), data: { userId: uuidv7() } })
        .success,
    ).toBe(false);
    const bad = withTenant(tenantId, (tx) =>
      enqueue(tx, cleanupRequest(tenantId), undefined, { jobId: 'not-a-uuid' }),
    );
    expect(await sqlState(bad)).toBe('JOB_INVALID');
    expect(await jobsOf(tenantId)).toEqual([]);
  });

  it("refuses a fixed id held by a different job, or by another tenant's (JOB_ID_CONFLICT)", async () => {
    const [a, b] = [await createTestTenant(), await createTestTenant()];
    const { jobId } = await withTenant(a, (tx) =>
      enqueue(tx, {
        tenantId: a,
        type: 'media.download',
        version: 1,
        data: { messageId: uuidv7() },
      }),
    );
    const sameTenant = withTenant(a, (tx) => enqueue(tx, cleanupRequest(a), undefined, { jobId }));
    expect(await sqlState(sameTenant)).toBe('JOB_ID_CONFLICT');
    const otherTenant = withTenant(b, (tx) => enqueue(tx, cleanupRequest(b), undefined, { jobId }));
    expect(await sqlState(otherTenant)).toBe('JOB_ID_CONFLICT');
    expect(await jobsOf(b)).toEqual([]);
  });
});

describe('auth.token_cleanup processor', () => {
  it('is registered on the maintenance queue of the production worker', () => {
    expect(WORKER_REGISTRATIONS).toContainEqual(
      expect.objectContaining({
        queue: 'maintenance',
        handlers: expect.objectContaining(TOKEN_CLEANUP_HANDLERS),
      }),
    );
  });

  it("runs the cleanup in the envelope's tenant only; a redelivery deletes nothing more", async () => {
    const [a, b] = [await createTestTenant(), await createTestTenant()];
    await deadSessions(a);
    await deadSessions(b);
    const { jobId } = await withTenant(a, (tx) => enqueue(tx, cleanupRequest(a)));
    await run(a, jobId, TOKEN_CLEANUP_HANDLERS);
    await run(a, jobId, TOKEN_CLEANUP_HANDLERS);
    expect(await sessionCount(a)).toBe(1);
    expect(await sessionCount(b)).toBe(3);
  });

  it('a full batch enqueues one deterministic continuation, even when redelivered', async () => {
    const tenantId = await createTestTenant();
    await deadSessions(tenantId);
    const handlers = tokenCleanupHandlers(1);
    const { jobId } = await withTenant(tenantId, (tx) => enqueue(tx, cleanupRequest(tenantId)));
    await run(tenantId, jobId, handlers);
    const next = tokenCleanupContinuationId(jobId);
    const ids = async () => (await jobsOf(tenantId)).map((j) => j.id).sort();
    expect(await ids()).toEqual([jobId, next].sort());
    expect(await sessionCount(tenantId)).toBe(2);
    // The parent redelivered: it deletes the second dead session and finds its continuation written.
    await run(tenantId, jobId, handlers);
    expect(await ids()).toEqual([jobId, next].sort());
    expect(await sessionCount(tenantId)).toBe(1);
    // The continuation runs: nothing left (its batch is not full), so no further job.
    await run(tenantId, next, handlers);
    expect(await ids()).toEqual([jobId, next].sort());
  });
});
