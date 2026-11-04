import { Writable } from 'node:stream';
import { sql } from 'drizzle-orm';
import { sendQueueName } from '@spamkt/shared';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, describe, expect, it } from 'vitest';
import { closeDatabase } from '../../src/platform/db/index.js';
import {
  createJobLogger,
  jobProcessor,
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
  it('refuses a runner on a send queue at registration', () => {
    expect(() =>
      jobProcessor(sendQueueName(uuidv7()), { 'message.send': { 1: { async run() {} } } }, logger, {
        accountBelongsToTenant: async () => true,
      }),
    ).toThrow('a send queue requires handle');
  });
});
