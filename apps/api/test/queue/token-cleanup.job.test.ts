// The auth.token_cleanup job (S1-06e): enqueueTokenCleanup writes at most one outbox job per
// tenant per UTC hour (deterministic job id, a repeat adds nothing), the envelope is the catalogue's
// (maintenance queue, empty strict data), and the production worker's maintenance processor runs the
// cleanup in withTenant(envelope tenant) as spa_app, touching that tenant only. Real Postgres (as
// spa_app); the processor is driven directly with a job object (no Redis: the relay path is
// covered by test/queue/worker-relay.serial.test.ts for every catalogue job).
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
  tokenCleanupJobId,
} from '../../src/modules/auth/token-cleanup.job.js';
import { closeDatabase, withTenant } from '../../src/platform/db/index.js';
import {
  createJobLogger,
  enqueue,
  jobProcessor,
  type ProcessorJob,
} from '../../src/platform/queue/index.js';
import { WORKER_REGISTRATIONS } from '../../src/platform/queue/worker.module.js';
import { sqlState } from '../support/db.js';
import { createTestTenant } from '../support/tenant-fixture.js';

const HOUR = 3_600_000;
const jobsOf = (tenantId: string) =>
  withTenant(tenantId, (tx) =>
    tx.select().from(outboxEvents).where(eq(outboxEvents.eventType, 'queue.job')),
  );
const silent = createJobLogger(
  'warn',
  new Writable({ write: (_chunk, _encoding, done) => done() }),
);

afterAll(async () => {
  await closeDatabase();
});

describe('enqueueTokenCleanup', () => {
  it('writes one job per tenant per UTC hour; a repeat in the hour adds nothing', async () => {
    const tenantId = await createTestTenant();
    const at = new Date('2026-10-24T10:15:00Z');
    const later = new Date('2026-10-24T10:59:59Z');
    const next = new Date('2026-10-24T11:00:00Z');
    expect(await withTenant(tenantId, (tx) => enqueueTokenCleanup(tx, at))).toBe(true);
    expect(await withTenant(tenantId, (tx) => enqueueTokenCleanup(tx, later))).toBe(false);
    expect(await withTenant(tenantId, (tx) => enqueueTokenCleanup(tx, next))).toBe(true);
    const jobs = await jobsOf(tenantId);
    expect(jobs.map((j) => j.id).sort()).toEqual(
      [tokenCleanupJobId(tenantId, at), tokenCleanupJobId(tenantId, next)].sort(),
    );
    for (const job of jobs) {
      const envelope = jobEnvelopeSchema.parse(job.payload);
      expect(envelope).toEqual({
        tenantId,
        type: TOKEN_CLEANUP_JOB,
        version: 1,
        data: {},
        jobId: job.id,
      });
      expect(queueOfJob(envelope)).toBe('maintenance');
    }
  });

  it('gives each tenant its own hourly job id', async () => {
    const [a, b] = [await createTestTenant(), await createTestTenant()];
    const at = new Date(Math.floor(Date.now() / HOUR) * HOUR);
    expect(tokenCleanupJobId(a, at)).not.toBe(tokenCleanupJobId(b, at));
    expect(tokenCleanupJobId(a, at)).toBe(tokenCleanupJobId(a, new Date(at.getTime() + HOUR - 1)));
    await withTenant(a, (tx) => enqueueTokenCleanup(tx));
    expect(await withTenant(b, (tx) => enqueueTokenCleanup(tx))).toBe(true);
    expect(await jobsOf(a)).toHaveLength(1);
    expect(await jobsOf(b)).toHaveLength(1);
  });

  it('validates the payload: data must be empty, a fixed job id must be a UUID', async () => {
    const tenantId = await createTestTenant();
    const bad = { tenantId, type: TOKEN_CLEANUP_JOB, version: 1, data: { userId: uuidv7() } };
    expect(jobRequestSchema.safeParse(bad).success).toBe(false);
    const run = withTenant(tenantId, (tx) =>
      enqueue(tx, { tenantId, type: TOKEN_CLEANUP_JOB, version: 1, data: {} }, undefined, {
        jobId: 'not-a-uuid',
      }),
    );
    expect(await sqlState(run)).toBe('JOB_INVALID');
    expect(await jobsOf(tenantId)).toEqual([]);
  });
});

describe('auth.token_cleanup processor', () => {
  it('is registered on the maintenance queue of the production worker', () => {
    expect(WORKER_REGISTRATIONS).toContainEqual(
      expect.objectContaining({ queue: 'maintenance', handlers: TOKEN_CLEANUP_HANDLERS }),
    );
  });

  it("runs the cleanup in the envelope's tenant only", async () => {
    const [a, b] = [await createTestTenant(), await createTestTenant()];
    const seed = (tenantId: string) =>
      withTenant(tenantId, async (tx) => {
        const userId = uuidv7();
        await tx.insert(users).values({ id: userId, tenantId, fullName: 'S', email: 's@spa.vn' });
        await tx.execute(sql`
          INSERT INTO user_sessions (id, tenant_id, user_id, idle_expires_at, expires_at,
                                     revoked_at, revoke_reason)
          VALUES (${uuidv7()}, ${tenantId}, ${userId}, now(), now() + interval '1 day',
                  now() - interval '8 days', 'self'),
                 (${uuidv7()}, ${tenantId}, ${userId}, now() + interval '1 day',
                  now() + interval '1 day', NULL, NULL)`);
      });
    await seed(a);
    await seed(b);
    const { jobId } = await withTenant(a, (tx) =>
      enqueue(tx, { tenantId: a, type: TOKEN_CLEANUP_JOB, version: 1, data: {} }),
    );
    const [event] = (await jobsOf(a)).filter((j) => j.id === jobId);
    const processor = jobProcessor('maintenance', TOKEN_CLEANUP_HANDLERS, silent);
    const job: ProcessorJob = {
      data: event!.payload,
      timestamp: Date.now(),
      moveToDelayed: () => Promise.resolve(),
    };
    await processor(job);
    await processor(job); // a redelivery: nothing more to delete
    const sessions = (tenantId: string) =>
      withTenant(tenantId, (tx) =>
        tx.select({ revokedAt: userSessions.revokedAt }).from(userSessions),
      );
    expect(await sessions(a)).toEqual([{ revokedAt: null }]);
    expect(await sessions(b)).toHaveLength(2);
  });
});
