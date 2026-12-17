import { Writable } from 'node:stream';
import { sql } from 'drizzle-orm';
import { sendQueueName } from '@spamkt/shared';
import { v7 as uuidv7 } from 'uuid';
import { DelayedError, RateLimitError } from 'bullmq';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { closeDatabase } from '../../src/platform/db/index.js';
import {
  type AccountOwnership,
  createJobLogger,
  jobProcessor,
  type JobHandler,
  type JobProcessorOptions,
  type JobRunner,
  JobError,
  JobRejectedError,
} from '../../src/platform/queue/index.js';
import { createTestTenant } from '../support/tenant-fixture.js';

const lines: string[] = [];
const logger = createJobLogger(
  'debug',
  new Writable({
    write(chunk: Buffer, _encoding, done) {
      lines.push(chunk.toString());
      done();
    },
  }),
);
afterAll(closeDatabase);
async function execute(runner: JobRunner, attemptsMade = 0, attempts = 8) {
  const tenantId = await createTestTenant(`Runner ${uuidv7()}`);
  const processor = jobProcessor('media', { 'media.download': { 1: runner } }, logger);
  await processor({
    data: {
      tenantId,
      jobId: uuidv7(),
      type: 'media.download',
      version: 1,
      data: { messageId: uuidv7() },
    },
    attemptsMade,
    opts: { attempts },
    timestamp: Date.now(),
    moveToDelayed: async () => undefined,
  });
  return tenantId;
}
const TIMESTAMP = Date.now() - 1_000;
const moveToDelayed = vi.fn<(until: number, token?: string) => Promise<void>>(async () => {});
const runner = (run: JobRunner['run']): JobRunner => ({ run });
async function executeSend(
  handler: JobRunner | JobHandler,
  o: { owns?: AccountOwnership; rateLimit?: JobProcessorOptions['rateLimit'] } = {},
) {
  const tenantId = await createTestTenant(`Send runner ${uuidv7()}`);
  const account = uuidv7();
  const owns = vi.fn<AccountOwnership>(o.owns ?? (async () => true));
  const options = { accountBelongsToTenant: owns, ...(o.rateLimit && { rateLimit: o.rateLimit }) };
  const handlers = { 'message.send': { 1: handler } };
  const processor = jobProcessor(sendQueueName(account), handlers, logger, options);
  await processor(
    {
      data: {
        tenantId,
        jobId: uuidv7(),
        type: 'message.send',
        version: 1,
        channelAccountId: account,
        data: { messageId: uuidv7(), priority: 'manual' },
      },
      attemptsMade: 0,
      opts: { attempts: 1 },
      timestamp: TIMESTAMP,
      moveToDelayed,
    },
    'token',
  );
  return { tenantId, owns };
}
describe('short transaction job runner', () => {
  it.each<[number, number, boolean]>([
    [0, 8, false],
    [4, 8, false],
    [7, 8, true],
    [0, 1, true],
  ])('passes final attempt metadata (%i/%i)', async (made, attempts, final) => {
    await execute(
      {
        async run(_data, job) {
          expect(job.finalAttempt).toBe(final);
        },
      },
      made,
      attempts,
    );
  });
  it.each([
    [0, 1],
    [2, 3],
  ])('passes the 1-based attempt number (attemptsMade=%i -> %i)', async (made, attempt) => {
    await execute(
      {
        async run(_data, job) {
          expect(job.attempt).toBe(attempt);
        },
      },
      made,
      8,
    );
  });
  it('runs outside a transaction and opens two independent tenant transactions', async () => {
    const ids: string[] = [];
    await execute({
      async run(_data, job) {
        for (let i = 0; i < 2; i++)
          await job.inTenant(async (tx) => {
            const row = (
              await tx.execute<{ tenant: string; id: string }>(
                sql`SELECT current_setting('app.tenant_id') AS tenant, txid_current()::text AS id`,
              )
            ).rows[0]!;
            expect(row.tenant).toBe(job.tenantId);
            ids.push(row.id);
          });
      },
    });
    expect(new Set(ids).size).toBe(2);
  });
  it('rejects nested inTenant permanently', async () => {
    await expect(
      execute({
        async run(_data, job) {
          await job.inTenant(() => job.inTenant(async () => undefined));
        },
      }),
    ).rejects.toBeInstanceOf(JobRejectedError);
    expect(lines.join('')).toContain('TX_NESTED');
  });
  it('classifies 23505 inside inTenant as duplicate', async () => {
    await expect(
      execute({
        async run(_data, job) {
          await job.inTenant(async () => {
            throw Object.assign(new Error('unique'), { code: '23505' });
          });
        },
      }),
    ).resolves.toBeTypeOf('string');
    expect(lines.join('')).toContain('job.duplicate');
  });
  it('retries an ordinary error', async () => {
    await expect(
      execute({
        async run() {
          throw new Error('failure');
        },
      }),
    ).rejects.toBeInstanceOf(JobError);
  });
  it('accepts a runner on a send queue', async () => {
    const run = vi.fn(async () => undefined);
    const sent = await executeSend({ run });
    expect(run).toHaveBeenCalledOnce();
    expect(sent.owns).toHaveBeenCalledOnce();
  });
  it('fails JOB_ACCOUNT_FOREIGN without running when the account is not the tenant', async () => {
    const run = vi.fn(async () => undefined);
    const failed = executeSend({ run }, { owns: async () => false });
    await expect(failed).rejects.toBeInstanceOf(JobRejectedError);
    await expect(failed).rejects.toMatchObject({ code: 'JOB_ACCOUNT_FOREIGN' });
    expect(run).not.toHaveBeenCalled();
  });
  it('delays a send job (attempts: 1) when the ownership check fails transiently', async () => {
    const before = lines.length;
    const start = Date.now();
    const run = vi.fn(async () => undefined);
    const owns = async (): Promise<boolean> => {
      throw Object.assign(new Error('connection terminated'), { code: 'ECONNRESET' });
    };
    await expect(executeSend({ run }, { owns })).rejects.toBeInstanceOf(DelayedError);
    expect(run).not.toHaveBeenCalled();
    expect(moveToDelayed.mock.calls.at(-1)![0]).toBeGreaterThanOrEqual(start + 30_000);
    const logged = lines.slice(before).join('');
    expect(logged).toContain('JOB_OWNERSHIP_FAILED');
    expect(logged).not.toContain('job.failed');
  });
  it('delay(ms) moves the job to delayed and throws DelayedError, unlogged', async () => {
    const before = lines.length;
    const start = Date.now();
    const sent = executeSend(runner((_data, job) => job.delay(5_000)));
    await expect(sent).rejects.toBeInstanceOf(DelayedError);
    const [until, token] = moveToDelayed.mock.calls.at(-1)!;
    expect(until).toBeGreaterThanOrEqual(start + 5_000);
    expect(token).toBe('token');
    expect(lines.slice(before).join('')).not.toContain('job.failed');
  });
  it('rateLimit(ms) calls the worker hook and throws RateLimitError, else delays', async () => {
    const before = lines.length;
    const rateLimit = vi.fn(async () => undefined);
    const limited = executeSend(
      runner((_data, job) => job.rateLimit(7_000)),
      { rateLimit },
    );
    await expect(limited).rejects.toBeInstanceOf(RateLimitError);
    expect(rateLimit).toHaveBeenCalledExactlyOnceWith(7_000);
    const calls = moveToDelayed.mock.calls.length;
    const delayed = executeSend(runner((_data, job) => job.rateLimit(7_000)));
    await expect(delayed).rejects.toBeInstanceOf(DelayedError);
    expect(moveToDelayed.mock.calls.length).toBe(calls + 1);
    expect(lines.slice(before).join('')).not.toContain('job.failed');
  });
  it('passes addedAt from job.timestamp', async () => {
    const addedAt: number[] = [];
    await executeSend(runner(async (_data, job) => void addedAt.push(job.addedAt!)));
    expect(addedAt).toEqual([TIMESTAMP]);
  });
  it('still runs handlers on a send queue', async () => {
    const handle = vi.fn<JobHandler['handle']>(async () => undefined);
    await executeSend({ handle });
    expect(handle).toHaveBeenCalledOnce();
    expect(handle.mock.calls[0]![2]).toMatchObject({ addedAt: TIMESTAMP });
  });
});
