// S24-03a1: portal.code_scrub nulls the stored counter code (code_enc) of an expired, unused code,
// against real spa_app and RLS. Expired rows are seeded as the owner so the creation time can be
// chosen. No external service.
import { randomBytes } from 'node:crypto';
import { JOB_CATALOGUE, jobRequestSchema } from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, describe, expect, it } from 'vitest';
import {
  armCodeScrub,
  CODE_SCRUB_HANDLERS,
  CODE_SCRUB_JOB,
  runCodeScrub,
} from '../../src/modules/portal/auth/code-scrub.job.js';
import { closeDatabase, type Tx, withTenant } from '../../src/platform/db/index.js';
import type { JobRunner } from '../../src/platform/queue/index.js';
import { WORKER_REGISTRATIONS } from '../../src/platform/queue/worker.module.js';
import { asOwnerTenant } from '../support/bare-tenant-fixture.js';
import { createTestTenant } from '../support/tenant-fixture.js';

afterAll(closeDatabase);

class Delayed extends Error {
  constructor(readonly ms: number) {
    super('TEST_DELAYED');
  }
}
const jobContext = (tenantId: string) => ({
  tenantId,
  jobId: uuidv7(),
  inTenant: <T>(fn: (tx: Tx) => Promise<T>) => withTenant(tenantId, fn),
  delay: async (ms: number): Promise<never> => {
    throw new Delayed(ms);
  },
  rateLimit: async (): Promise<never> => {
    throw new Error('UNEXPECTED_RATE_LIMIT');
  },
});

async function world() {
  const tenantId = await createTestTenant(`Code scrub ${uuidv7()}`);
  const [customerId, userId] = [uuidv7(), uuidv7()];
  await withTenant(tenantId, async (tx) => {
    await tx.execute(
      sql`INSERT INTO customers (id, tenant_id, source) VALUES (${customerId}, ${tenantId}, 'manual')`,
    );
    await tx.execute(sql`INSERT INTO users (id, tenant_id, full_name, email, status)
      VALUES (${userId}, ${tenantId}, 'Synthetic owner', ${`${userId}@example.test`}, 'active')`);
  });
  return { tenantId, customerId, userId };
}
type World = Awaited<ReturnType<typeof world>>;

/** A counter code created `ageMinutes` ago with a 10-minute lifetime; `withCode` stores code_enc. */
async function addCode(w: World, ageMinutes: number, withCode = true): Promise<string> {
  const id = uuidv7();
  await asOwnerTenant(w.tenantId, (client) =>
    client.query(
      `INSERT INTO customer_verification_codes
        (id, tenant_id, phone_enc, phone_bidx, key_version, purpose, source, issued_by, customer_id,
         code_digest, digest_key_version, created_at, updated_at, expires_at, resend_after, code_enc)
       VALUES ($1, $2, $3, $4, 1, 'register', 'counter', $5, $6, $7, 1,
         now() - $8::int * interval '1 minute', now() - $8::int * interval '1 minute',
         now() - $8::int * interval '1 minute' + interval '10 minutes',
         now() - $8::int * interval '1 minute', $9)`,
      [
        id,
        w.tenantId,
        randomBytes(33),
        randomBytes(32),
        w.userId,
        w.customerId,
        randomBytes(32),
        ageMinutes,
        withCode ? randomBytes(40) : null,
      ],
    ),
  );
  return id;
}
const stateOf = async (w: World, id: string) =>
  (
    await withTenant(w.tenantId, (tx) =>
      tx.execute<{ has: boolean; updatedAt: string; expiresMs: string }>(
        sql`SELECT code_enc IS NOT NULL AS has, updated_at::text AS "updatedAt",
          (extract(epoch FROM expires_at) * 1000)::bigint::text AS "expiresMs"
          FROM customer_verification_codes WHERE id = ${id}`,
      ),
    )
  ).rows[0]!;
const scrub = (w: World, id: string, now?: () => number) =>
  runCodeScrub({ codeId: id }, jobContext(w.tenantId), now);

describe('portal.code_scrub catalogue and registration', () => {
  const request = {
    tenantId: '0198b0f0-0000-7000-8000-000000000001',
    type: CODE_SCRUB_JOB,
    version: 1,
    data: { codeId: '0198b0f0-0000-7000-8000-000000000002' },
  };

  it('is a v1 maintenance job with a strict codeId', () => {
    expect(JOB_CATALOGUE).toHaveProperty([CODE_SCRUB_JOB, 'queue'], 'maintenance');
    expect(jobRequestSchema.safeParse(request).success).toBe(true);
    for (const data of [{}, { codeId: 'nope' }, { ...request.data, extra: true }])
      expect(jobRequestSchema.safeParse({ ...request, data }).success).toBe(false);
    expect(jobRequestSchema.safeParse({ ...request, version: 2 }).success).toBe(false);
  });

  it('is registered on the maintenance worker', () => {
    expect(WORKER_REGISTRATIONS.find((r) => r.queue === 'maintenance')?.handlers).toHaveProperty([
      CODE_SCRUB_JOB,
    ]);
    expect(CODE_SCRUB_HANDLERS).toHaveProperty([CODE_SCRUB_JOB, '1']);
    expect(typeof (CODE_SCRUB_HANDLERS[CODE_SCRUB_JOB]![1] as JobRunner).run).toBe('function');
  });
});

describe('runCodeScrub', () => {
  it('delays until one second after expiry and keeps the row while the code is live', async () => {
    const w = await world();
    const id = await addCode(w, 1);
    const before = await stateOf(w, id);
    const at = Number(before.expiresMs) - 5000;
    const failure = await scrub(w, id, () => at).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(Delayed);
    expect((failure as Delayed).ms).toBe(6000);
    expect(await stateOf(w, id)).toEqual(before);
  });

  it('nulls code_enc of an expired code', async () => {
    const w = await world();
    const id = await addCode(w, 30);
    expect((await stateOf(w, id)).has).toBe(true);
    await scrub(w, id);
    expect((await stateOf(w, id)).has).toBe(false);
  });

  it('nulls code_enc exactly when now reaches expires_at (boundary)', async () => {
    const w = await world();
    const id = await addCode(w, 1);
    const { expiresMs } = await stateOf(w, id);
    await expect(scrub(w, id, () => Number(expiresMs) - 1)).rejects.toBeInstanceOf(Delayed);
    expect((await stateOf(w, id)).has).toBe(true);
    await scrub(w, id, () => Number(expiresMs));
    expect((await stateOf(w, id)).has).toBe(false);
  });

  it('returns without touching a row whose code is already NULL (edge)', async () => {
    const w = await world();
    const id = await addCode(w, 30, false);
    const before = await stateOf(w, id);
    await scrub(w, id);
    expect(await stateOf(w, id)).toEqual(before);
  });

  it('returns for a missing code id and never reads another tenant (edge)', async () => {
    const [a, b] = [await world(), await world()];
    await scrub(a, uuidv7());
    const other = await addCode(b, 30);
    await scrub(a, other);
    expect((await stateOf(b, other)).has).toBe(true);
  });
});

describe('armCodeScrub', () => {
  it('writes one outbox job per code, however often it is armed', async () => {
    const w = await world();
    const id = await addCode(w, 1);
    const first = (await withTenant(w.tenantId, (tx) => armCodeScrub(tx, w.tenantId, id))) as {
      jobId: string;
      enqueued: boolean;
    };
    const second = await withTenant(w.tenantId, (tx) => armCodeScrub(tx, w.tenantId, id));
    expect(first.enqueued).toBe(true);
    expect(second).toEqual({ jobId: first.jobId, enqueued: false });
    const { rows } = await withTenant(w.tenantId, (tx) =>
      tx.execute<{ data: unknown }>(
        sql`SELECT payload->'data' AS data FROM outbox_events
          WHERE event_type = 'queue.job' AND payload->>'type' = ${CODE_SCRUB_JOB}`,
      ),
    );
    expect(rows).toEqual([{ data: { codeId: id } }]);
  });
});
