// S7-20c: export canaries stay in the workbook/CRM, never in metadata or debug logs.
// Negative proof (do not add): logger.debug(LOG.requestFailed, { birthDate }) in the
// export/download/purge path makes `debug logs` red. Copying that object to an audit,
// outbox envelope, export failure or BullMQ data makes the corresponding count red.
import { randomBytes } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { Writable } from 'node:stream';
import { HeadObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { createLogger } from '@spamkt/logger';
import {
  CUSTOMER_EXPORT_FIELDS,
  customerExportDownloadSchema,
  customerExportStatusSchema,
  jobEnvelopeSchema,
} from '@spamkt/shared';
import { Queue, Worker } from 'bullmq';
import { type SQL, sql } from 'drizzle-orm';
import { Redis } from 'ioredis';
import { v7 as uuid } from 'uuid';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { createApp } from '../../src/app.module.js';
import {
  createCustomerExportHandlers,
  CUSTOMER_EXPORT_HEADERS,
} from '../../src/modules/customer/customer-export.job.js';
import { redisOptions } from '../../src/platform/config/config.module.js';
import { closeDatabase, withTenant } from '../../src/platform/db/index.js';
import { createJobLogger, jobProcessor } from '../../src/platform/queue/index.js';
import { ExportStorage } from '../../src/platform/storage/export-storage.js';
import { readXlsx } from '../../src/platform/xlsx/read.js';
import { send } from '../support/http.js';
import { config, openSession } from '../support/session-http.js';
import { createCustomerExportFixture, exportMembersAtPrimary } from './customer-export.fixture.js';

const R = randomBytes(6)
  .toString('hex')
  .toUpperCase()
  .replace(/[0-9A-F]/g, (char) => String.fromCharCode(65 + Number.parseInt(char, 16)));
const NAME = `S7SWEEP-CUST-${R}`,
  TAG = `S7SWEEP-TAG-${R}`;
const markers = [NAME, TAG, 'S7SWEEP-', '1987-06-15', '912345678'];
const clean = (surface: string, values: unknown[]) =>
  expect(
    values.filter((value) => markers.some((marker) => JSON.stringify(value).includes(marker)))
      .length,
    surface,
  ).toBe(0);
const w = { logs: [] as string[] };
const storageConfig = config.storage;
if (!storageConfig) throw new Error('export sweep requires test object storage');
const storage = new ExportStorage(config);
const s3 = new S3Client({
  endpoint: storageConfig.endpoint,
  region: storageConfig.region,
  forcePathStyle: true,
  credentials: {
    accessKeyId: storageConfig.accessKeyId,
    secretAccessKey: storageConfig.secretAccessKey(),
  },
});
const redis = new Redis({ ...redisOptions(config.redis), maxRetriesPerRequest: 1 });
const hosts = new Map<string, string>();
const objects: { tenant: string; key: string }[] = [];
let app: Awaited<ReturnType<typeof createApp>>;
let port: number;

beforeAll(async () => {
  app = await createApp(
    { ...config, storage: { ...storageConfig, publicEndpoint: storageConfig.endpoint } },
    createLogger('debug', { write: (line: string) => void w.logs.push(line) }),
    [],
    {
      tenantResolver: {
        resolve: async (req) => hosts.get((req.headers.host ?? '').split(':')[0]!)!,
      },
    },
  );
  await app.listen(0, '127.0.0.1');
  port = (app.getHttpServer().address() as AddressInfo).port;
}, 60_000);
afterAll(async () => {
  try {
    for (const object of objects) await storage.deleteObject(object.tenant, object.key);
  } finally {
    await app?.close();
    storage.onModuleDestroy();
    s3.destroy();
    redis.disconnect();
    await closeDatabase();
  }
});

async function fixture(foreign = false) {
  const tag = uuid(),
    customer = uuid();
  const f = await createCustomerExportFixture({
    createExport: false,
    beforeExport: async (tx, context) => {
      await tx.execute(sql`INSERT INTO customers (id, tenant_id, primary_branch_id, source, full_name, birth_date)
        VALUES (${customer}, ${context.tenantId}, ${context.branchIds[0]}, 'manual',
          ${foreign ? 'Foreign export customer' : NAME}, '1987-06-15'::date)`);
      await tx.execute(sql`INSERT INTO customer_identities (id, tenant_id, customer_id, kind, value, value_bidx)
        VALUES (${uuid()}, ${context.tenantId}, ${customer}, 'phone', '+84912345678', ${randomBytes(32)})`);
      await tx.execute(sql`INSERT INTO customer_tag_defs (id, tenant_id, name, color)
        VALUES (${tag}, ${context.tenantId}, ${foreign ? 'Foreign tag' : TAG}, 'teal')`);
      await tx.execute(sql`INSERT INTO customer_tags (tenant_id, customer_id, tag_id, created_by)
        VALUES (${context.tenantId}, ${customer}, ${tag}, ${context.creatorId})`);
      // S15-06b (ADR 0003 M6): membership of the customer's branch.
      await exportMembersAtPrimary(tx, context);
    },
  });
  const host = `sweep-export-${uuid()}.spa.localhost`;
  hosts.set(host, f.tenantId);
  const session = await openSession(f.tenantId, f.creatorId);
  return { ...f, tag, customer, host, token: session.token };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;
async function call(f: Fixture, method: string, path: string, body?: unknown, status = 200) {
  const response = await send(port, method, `${f.host}:${port}`, path, {
    lines: [['authorization', `Bearer ${f.token}`]],
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  expect(response.status, `HTTP ${method} ${path}`).toBe(status);
  return response;
}
const rows = <T extends Record<string, unknown>>(f: Fixture, query: SQL) =>
  withTenant(f.tenantId, async (tx) => (await tx.execute<T>(query)).rows);

async function scan(f: Fixture) {
  const values = await rows<{ surface: string; value: unknown }>(
    f,
    sql`
    SELECT 'audit_logs' AS surface, to_jsonb(a) AS value FROM audit_logs a
    UNION ALL SELECT 'outbox_events', to_jsonb(o) FROM outbox_events o
    UNION ALL SELECT 'customer_exports', to_jsonb(e) FROM customer_exports e
    UNION ALL SELECT 'stored errors', jsonb_build_object('failureCode', failure_code) FROM customer_exports`,
  );
  for (const surface of ['audit_logs', 'outbox_events', 'customer_exports', 'stored errors']) {
    const selected = values.filter((row) => row.surface === surface);
    expect(selected.length, surface).toBeGreaterThan(0);
    clean(surface, selected);
  }
  const audits = await rows<{ after: Record<string, unknown> }>(
    f,
    sql`SELECT after FROM audit_logs WHERE action = 'customer.exported'`,
  );
  expect(audits.length, 'customer.exported').toBeGreaterThan(0);
  for (const audit of audits) {
    expect(Object.keys(audit.after).sort(), 'customer.exported keys').toEqual([
      'branchIds',
      'fields',
      'format',
      'fullPhone',
      'rowCount',
    ]);
    expect(audit.after, 'customer.exported codes').toEqual({
      branchIds: f.branchIds,
      fields: [...CUSTOMER_EXPORT_FIELDS],
      format: 'xlsx',
      fullPhone: false,
      rowCount: 1,
    });
  }
  const metadata = await rows<{ filter: Record<string, unknown> }>(
    f,
    sql`SELECT filter FROM customer_exports`,
  );
  expect(
    metadata.map((row) => row.filter),
    'export filter codes and ids',
  ).toEqual([{ tagId: [f.tag] }]);
  expect(w.logs.length, 'debug logs').toBeGreaterThan(0);
  clean('debug logs', w.logs);
}

it('keeps metadata private through tagged export, masked download and 24-hour purge; isolates tenant B', async () => {
  const a = await fixture(),
    b = await fixture(true);
  const prefix = `s7-export-${uuid()}`;
  const queue = new Queue('maintenance', { prefix, connection: redisOptions(config.redis) });
  const logger = createJobLogger(
    'debug',
    new Writable({
      write: (chunk, _encoding, done) => {
        w.logs.push(String(chunk));
        done();
      },
    }),
  );
  const worker = new Worker(
    'maintenance',
    jobProcessor('maintenance', createCustomerExportHandlers({ storage, redis }), logger),
    { prefix, connection: { ...redisOptions(config.redis), maxRetriesPerRequest: null } },
  );
  const workerErrors: unknown[] = [];
  worker.on('error', (error) => workerErrors.push(error));
  async function run(payload: unknown) {
    const job = await queue.add('sweep', payload, { jobId: uuid(), attempts: 1 });
    await expect.poll(() => job.getState(), { timeout: 30_000 }).toBe('completed');
    expect(workerErrors.length, 'worker errors').toBe(0);
  }
  try {
    await worker.waitUntilReady();
    for (const f of [a, b]) {
      const response = await call(f, 'POST', '/customers/exports', { tagId: f.tag }, 202);
      const created = customerExportStatusSchema.parse(JSON.parse(response.text));
      const events = await rows<{ payload: unknown }>(
        f,
        sql`SELECT payload FROM outbox_events
        WHERE event_type = 'queue.job' AND payload->>'type' = 'customer.export'
          AND payload->'data'->>'exportId' = ${created.id}`,
      );
      expect(events.length, 'customer.export job').toBe(1);
      await run(events[0]!.payload);
      const status = customerExportStatusSchema.parse(
        JSON.parse((await call(f, 'GET', `/customers/exports/${created.id}`)).text),
      );
      expect(status.status, 'export status').toBe('ready');
      expect(status.rowCount, 'export row count').toBe(1);
      const [stored] = await rows<{ key: string; expiry: Date; completed: Date }>(
        f,
        sql`SELECT file_key AS key, file_expires_at AS expiry, completed_at AS completed
          FROM customer_exports WHERE id = ${created.id}::uuid`,
      );
      objects.push({ tenant: f.tenantId, key: stored!.key });
      expect(
        new Date(stored!.expiry).getTime() - new Date(stored!.completed).getTime(),
        '24-hour retention',
      ).toBe(86_400_000);
      const download = customerExportDownloadSchema.parse(
        JSON.parse((await call(f, 'GET', `/customers/exports/${created.id}/download`)).text),
      );
      const file = await fetch(download.url);
      expect(file.status, 'download').toBe(200);
      const workbook = await readXlsx(new Uint8Array(await file.arrayBuffer()), {
        headers: CUSTOMER_EXPORT_HEADERS,
      });
      expect(workbook.rows.length, 'XLSX rows').toBe(1);
      expect(
        workbook.rows.filter((row) => row.cells[1]?.text !== '09xx xxx 678').length,
        'XLSX masked phones',
      ).toBe(0);
      expect(
        workbook.rows.filter((row) => row.cells.some((cell) => cell.text.includes('912345678')))
          .length,
        'XLSX full phone',
      ).toBe(0);
      expect(
        workbook.rows.filter(
          (row) => row.cells[0]?.text === (f === a ? NAME : 'Foreign export customer'),
        ).length,
        'XLSX tenant customer',
      ).toBe(1);
      if (f === b)
        expect(
          workbook.rows.filter((row) => row.cells.some((cell) => cell.text.includes(R))).length,
          'tenant B XLSX',
        ).toBe(0);
      await scan(f);
      // The production job uses the DB clock (no clock injection). Match customer-export-job.test:
      // translate only the expiry and completion instants, retaining the real durable purge job.
      await rows(
        f,
        sql`UPDATE customer_exports SET completed_at = now() - interval '24 hours',
        file_expires_at = now() - interval '1 millisecond' WHERE id = ${created.id}::uuid`,
      );
      const purges = await rows<{ payload: unknown }>(
        f,
        sql`SELECT payload FROM outbox_events
        WHERE event_type = 'queue.job' AND payload->>'type' = 'customer.file_purge'
          AND payload->'data'->>'id' = ${created.id}`,
      );
      expect(purges.length, 'durable purge').toBeGreaterThan(0);
      await run(purges[purges.length - 1]!.payload);
      let exists = true;
      try {
        await s3.send(new HeadObjectCommand({ Bucket: storageConfig!.bucket, Key: stored!.key }));
      } catch (error) {
        const failure = error as { name?: string; $metadata?: { httpStatusCode?: number } };
        if (failure.name === 'NotFound' || failure.$metadata?.httpStatusCode === 404)
          exists = false;
        else throw error;
      }
      expect(Number(exists), 'purged file object').toBe(0);
      const expired = customerExportStatusSchema.parse(
        JSON.parse((await call(f, 'GET', `/customers/exports/${created.id}`)).text),
      );
      expect(expired.status, 'purged export status').toBe('expired');
      await scan(f);
      if (f === a) await call(b, 'GET', `/customers/exports/${created.id}`, undefined, 404);
    }
    const jobs = await queue.getJobs(['waiting', 'active', 'delayed', 'completed', 'failed']);
    expect(jobs.length, 'BullMQ jobs').toBeGreaterThan(0);
    clean(
      'BullMQ job data',
      jobs.map((job) => job.data),
    );
    expect(
      jobs.filter((job) => !jobEnvelopeSchema.safeParse(job.data).success).length,
      'BullMQ envelopes',
    ).toBe(0);
    clean(
      'BullMQ errors',
      jobs.map((job) => [job.failedReason, job.stacktrace]),
    );
    const foreign = await rows(
      b,
      sql`SELECT to_jsonb(e) AS value FROM customer_exports e
      UNION ALL SELECT to_jsonb(a) FROM audit_logs a UNION ALL SELECT to_jsonb(o) FROM outbox_events o`,
    );
    expect(
      foreign.filter((row) =>
        [a.tenantId, a.customer, a.tag].some((id) => JSON.stringify(row).includes(id)),
      ).length,
      'tenant B ids',
    ).toBe(0);
    clean('tenant B metadata', foreign);
  } finally {
    await worker.close();
    await queue.obliterate({ force: true });
    await queue.close();
  }
}, 120_000);
