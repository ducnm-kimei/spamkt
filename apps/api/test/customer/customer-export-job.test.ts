import { randomBytes } from 'node:crypto';
import { Writable } from 'node:stream';
import { GetObjectCommand, HeadObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { jobEnvelopeSchema } from '@spamkt/shared';
import { and, eq, sql } from 'drizzle-orm';
import { Queue, Worker } from 'bullmq';
import { Redis } from 'ioredis';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, expect, it } from 'vitest';
import {
  auditLogs,
  customerExports,
  outboxEvents,
  rolePermissions,
  users,
} from '../../src/db/schema/index.js';
import {
  createCustomerExportHandlers,
  CUSTOMER_EXPORT_HEADERS,
  claimCustomerExportForUpload,
  exportPurgeJobId,
} from '../../src/modules/customer/customer-export.job.js';
import { createChannelAccount } from '../../src/modules/channel/channel-account.repository.js';
import { loadApiConfig, redisOptions } from '../../src/platform/config/config.module.js';
import { closeDatabase, withTenant } from '../../src/platform/db/index.js';
import {
  createJobLogger,
  enqueue,
  jobProcessor,
  type JobHandlers,
  type JobRunner,
} from '../../src/platform/queue/index.js';
import { ExportStorage } from '../../src/platform/storage/export-storage.js';
import { readXlsx } from '../../src/platform/xlsx/read.js';
import { TOKEN_CLEANUP_HANDLERS } from '../../src/modules/auth/token-cleanup.job.js';
import {
  mergeMaintenanceHandlers,
  WORKER_REGISTRATIONS,
} from '../../src/platform/queue/worker.module.js';
import {
  createCustomerExportFixture,
  exportMembersAt,
  exportMembersAtPrimary,
} from './customer-export.fixture.js';
import { createFilePurgeHandlers } from '../../src/modules/customer/file-purge.job.js';

const apiConfig = loadApiConfig({ ...process.env, NODE_ENV: 'test' }, { scrubSecrets: false });
if (!apiConfig.storage) throw new Error('customer export job tests require test object storage');
const storageConfig = apiConfig.storage;
const storage = new ExportStorage(apiConfig);
const redis = new Redis({ ...redisOptions(apiConfig.redis), maxRetriesPerRequest: 1 });
const s3 = new S3Client({
  endpoint: storageConfig.endpoint,
  region: storageConfig.region,
  forcePathStyle: true,
  credentials: {
    accessKeyId: storageConfig.accessKeyId,
    secretAccessKey: storageConfig.secretAccessKey(),
  },
});
const objectKeys: { tenantId: string; key: string }[] = [];
const logger = createJobLogger(
  'warn',
  new Writable({ write: (_chunk, _encoding, done) => done() }),
);

afterAll(async () => {
  for (const object of objectKeys) await storage.deleteObject(object.tenantId, object.key);
  redis.disconnect();
  s3.destroy();
  storage.onModuleDestroy();
  await closeDatabase();
});

async function readEvent(tenantId: string, jobId: string) {
  return withTenant(tenantId, async (tx) => {
    const [event] = await tx.select().from(outboxEvents).where(eq(outboxEvents.id, jobId));
    return event!;
  });
}

async function exportEvent(fixture: Awaited<ReturnType<typeof createCustomerExportFixture>>) {
  const { jobId } = await withTenant(fixture.tenantId, (tx) =>
    enqueue(tx, {
      tenantId: fixture.tenantId,
      type: 'customer.export',
      version: 1,
      data: { exportId: fixture.exportId },
    }),
  );
  return readEvent(fixture.tenantId, jobId);
}

async function purgeEvent(
  fixture: Awaited<ReturnType<typeof createCustomerExportFixture>>,
  jobId = uuidv7(),
) {
  const { jobId: queuedId } = await withTenant(fixture.tenantId, (tx) =>
    enqueue(
      tx,
      {
        tenantId: fixture.tenantId,
        type: 'customer.file_purge',
        version: 1,
        data: { kind: 'export', id: fixture.exportId },
      },
      undefined,
      { jobId },
    ),
  );
  return readEvent(fixture.tenantId, queuedId);
}

async function exportPurgeEvents(fixture: Awaited<ReturnType<typeof createCustomerExportFixture>>) {
  const events = await withTenant(fixture.tenantId, (tx) =>
    tx.select().from(outboxEvents).where(eq(outboxEvents.eventType, 'queue.job')),
  );
  return events.filter((event) => {
    const job = jobEnvelopeSchema.parse(event.payload);
    return (
      job.type === 'customer.file_purge' &&
      job.data.kind === 'export' &&
      job.data.id === fixture.exportId
    );
  });
}

async function runEvent(event: { payload: unknown }, handlers: JobHandlers, attempts = 1) {
  await jobProcessor(
    'maintenance',
    handlers,
    logger,
  )({
    data: event.payload,
    timestamp: Date.now(),
    attemptsMade: 0,
    opts: { attempts },
    moveToDelayed: async () => {},
  });
}

async function storedExport(fixture: Awaited<ReturnType<typeof createCustomerExportFixture>>) {
  return withTenant(fixture.tenantId, async (tx) => {
    const [row] = await tx
      .select()
      .from(customerExports)
      .where(eq(customerExports.id, fixture.exportId));
    return row!;
  });
}

async function putTestObject(tenantId: string) {
  const key = storage.exportKey(tenantId, uuidv7());
  objectKeys.push({ tenantId, key });
  await storage.putObject(tenantId, key, Uint8Array.of(0x50, 0x4b, 0x03, 0x04));
  return key;
}

async function objectExists(key: string): Promise<boolean> {
  try {
    await s3.send(new HeadObjectCommand({ Bucket: storageConfig.bucket, Key: key }));
    return true;
  } catch (error) {
    const failure = error as { name?: string; $metadata?: { httpStatusCode?: number } };
    if (failure.$metadata?.httpStatusCode === 404 || failure.name === 'NotFound') return false;
    throw error;
  }
}

const handlers = () => createCustomerExportHandlers({ storage, redis });

async function bullMaintenance(registeredHandlers: JobHandlers, concurrency = 1) {
  const prefix = `customer-export-${uuidv7()}`;
  const connection = redisOptions(apiConfig.redis);
  const queue = new Queue('maintenance', { prefix, connection });
  const worker = new Worker(
    'maintenance',
    jobProcessor('maintenance', registeredHandlers, logger),
    { prefix, connection: { ...connection, maxRetriesPerRequest: null }, concurrency },
  );
  return {
    queue,
    worker,
    add: (payload: unknown, attempts = 3) =>
      queue.add('customer-export-test', payload, { jobId: uuidv7(), attempts }),
    async close() {
      await worker.close();
      await queue.obliterate({ force: true });
      await queue.close();
    },
  };
}

it('merges export and purge handlers into one maintenance worker without replacing existing handlers', () => {
  const exportHandlers = handlers();
  const exportPurge = exportHandlers['customer.file_purge']![1] as JobRunner;
  const configured = {
    ...exportHandlers,
    ...createFilePurgeHandlers({ deleteObject: storage.deleteObject.bind(storage) }, exportPurge),
  };
  const merged = mergeMaintenanceHandlers(WORKER_REGISTRATIONS, configured);
  const maintenance = merged.filter((registration) => registration.queue === 'maintenance');
  expect(maintenance).toHaveLength(1);
  expect(maintenance[0]!.handlers).toMatchObject(TOKEN_CLEANUP_HANDLERS);
  expect(maintenance[0]!.handlers).toMatchObject(configured);
});

it('writes a pending export as a masked, eight-column text workbook and keeps both purge jobs durable', async () => {
  const customerId = uuidv7();
  const fixture = await createCustomerExportFixture({
    rowCount: 1,
    filter: { source: 'manual' },
    permissions: ['customer.view', 'customer.export', 'customer.phone.full'],
    beforeExport: async (tx, context) => {
      await tx.execute(sql`INSERT INTO customers
        (id,tenant_id,primary_branch_id,source,full_name,address,custom_fields)
        VALUES (${customerId},${context.tenantId},${context.branchIds[0]},'manual',
          '=HYPERLINK("https://example.test","Lan")','ADDRESS_MARKER',
          '{"note":"CUSTOMER_NOTE_MARKER"}'::jsonb)`);
      const account = await createChannelAccount(
        tx,
        {
          tenantId: context.tenantId,
          branchId: context.branchIds[0]!,
          kind: 'zalo_personal',
          createdBy: context.creatorId,
        },
        1,
      );
      if (!account.ok) throw new Error('FIXTURE_ACCOUNT_REFUSED');
      await tx.execute(sql`INSERT INTO customer_identities
        (id,tenant_id,customer_id,kind,value,value_bidx)
        VALUES (${uuidv7()},${context.tenantId},${customerId},'phone','+84912345678',${randomBytes(32)})`);
      await tx.execute(sql`INSERT INTO customer_identities
        (id,tenant_id,customer_id,kind,channel_account_id,value)
        VALUES (${uuidv7()},${context.tenantId},${customerId},'zalo_uid',${account.id},'ZALO_ID_MARKER')`);
      await tx.execute(sql`INSERT INTO customer_notes
        (id,tenant_id,customer_id,author_user_id,body)
        VALUES (${uuidv7()},${context.tenantId},${customerId},${context.creatorId},'NOTE_MARKER')`);
      await tx.execute(sql`INSERT INTO consents
        (id,tenant_id,customer_id,branch_id,kind,status,text_version,method,recorded_by)
        VALUES (${uuidv7()},${context.tenantId},${customerId},${context.branchIds[0]},
          'clinical_data','granted','v1','staff_attested',${context.creatorId})`);
      await tx.execute(sql`INSERT INTO customer_clinical_profiles
        (id,tenant_id,customer_id,skin_condition_enc,key_version,updated_by)
        VALUES (${uuidv7()},${context.tenantId},${customerId},${Buffer.from('CLINICAL_MARKER_'.repeat(3))},1,${context.creatorId})`);
      const conversationId = uuidv7();
      await tx.execute(sql`INSERT INTO conversations
        (id,tenant_id,channel_account_id,branch_id,customer_id,thread_type,thread_id,status_at,last_message_at)
        VALUES (${conversationId},${context.tenantId},${account.id},${context.branchIds[0]},${customerId},
          'user',${`export-${uuidv7()}`},now(),now())`);
      await tx.execute(sql`INSERT INTO messages
        (id,tenant_id,sent_at,conversation_id,channel_account_id,direction,origin,msg_type,
         content_kind,text,zalo_msg_id,sender_uid,received_at)
        VALUES (${uuidv7()},${context.tenantId},now(),${conversationId},${account.id},'inbound',
          'customer','webchat','text','MESSAGE_MARKER','zalo-message-marker','synthetic-uid',now())`);
    },
  });
  const event = await exportEvent(fixture);

  const observedStorage = {
    exportKey: storage.exportKey.bind(storage),
    deleteObject: storage.deleteObject.bind(storage),
    async putObject(
      tenantId: string,
      key: string,
      body: Parameters<ExportStorage['putObject']>[2],
    ) {
      const running = await withTenant(tenantId, async (tx) => {
        const [exportRow] = await tx
          .select()
          .from(customerExports)
          .where(eq(customerExports.id, fixture.exportId));
        const purgeJobs = await tx
          .select()
          .from(outboxEvents)
          .where(eq(outboxEvents.eventType, 'queue.job'));
        return {
          status: exportRow?.status,
          provisionalKey: exportRow?.fileKey,
          hasPurge: purgeJobs.some(
            (job) => jobEnvelopeSchema.parse(job.payload).type === 'customer.file_purge',
          ),
        };
      });
      expect(running).toMatchObject({ status: 'running', provisionalKey: key, hasPurge: true });
      objectKeys.push({ tenantId, key });
      await storage.putObject(tenantId, key, body);
    },
  };
  await runEvent(event, createCustomerExportHandlers({ storage: observedStorage, redis }));

  const row = await storedExport(fixture);
  expect(row.status).toBe('ready');
  expect(row.fileKey).toMatch(/^tenants\/[0-9a-f-]+\/exports\/[0-9a-f-]+\.xlsx$/u);
  expect(row.fileExpiresAt!.getTime() - row.completedAt!.getTime()).toBe(86_400_000);
  expect(row).toMatchObject({
    filter: { source: 'manual' },
    rowCount: 1,
    branchIds: fixture.branchIds.slice(0, 1),
  });
  objectKeys.push({ tenantId: fixture.tenantId, key: row.fileKey! });
  const queueRows = await withTenant(fixture.tenantId, async (tx) =>
    tx.select().from(outboxEvents).where(eq(outboxEvents.eventType, 'queue.job')),
  );
  const purgeJobs = queueRows
    .map((job) => jobEnvelopeSchema.parse(job.payload))
    .filter((job) => job.type === 'customer.file_purge');
  expect(purgeJobs).toHaveLength(2);
  expect(purgeJobs.map((job) => job.jobId)).toContain(
    exportPurgeJobId(fixture.exportId, row.fileExpiresAt!.toISOString()),
  );
  const exportAudits = await withTenant(fixture.tenantId, (tx) =>
    tx
      .select()
      .from(auditLogs)
      .where(
        and(eq(auditLogs.action, 'customer.exported'), eq(auditLogs.objectId, fixture.exportId)),
      ),
  );
  expect(exportAudits).toEqual([]);

  const file = await s3.send(
    new GetObjectCommand({ Bucket: storageConfig.bucket, Key: row.fileKey! }),
  );
  const workbook = await readXlsx(await file.Body!.transformToByteArray(), {
    headers: CUSTOMER_EXPORT_HEADERS,
  });
  expect(CUSTOMER_EXPORT_HEADERS).toEqual([
    'Họ tên',
    'Số điện thoại',
    'Nhãn',
    'Hạng',
    'Giai đoạn',
    'Nguồn',
    'Ngày tạo',
    'Người phụ trách',
  ]);
  expect(workbook.rows).toHaveLength(1);
  expect(workbook.rows[0]!.cells).toHaveLength(8);
  expect(workbook.rows[0]!.cells[0]).toEqual({
    text: '=HYPERLINK("https://example.test","Lan")',
    kind: 'text',
  });
  expect(workbook.rows[0]!.cells[1]).toEqual({ text: '09xx xxx 678', kind: 'text' });
  expect(workbook.rows[0]!.cells.map((cell) => cell.text)).toEqual([
    '=HYPERLINK("https://example.test","Lan")',
    '09xx xxx 678',
    '',
    'new',
    'consulting',
    'manual',
    expect.stringMatching(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/u),
    '',
  ]);
  const exportedText = workbook.rows[0]!.cells.map((cell) => cell.text).join('\n');
  for (const secret of [
    '+84912345678',
    'ADDRESS_MARKER',
    'CUSTOMER_NOTE_MARKER',
    'CLINICAL_MARKER',
    'MESSAGE_MARKER',
    'ZALO_ID_MARKER',
  ])
    expect(exportedText).not.toContain(secret);
});

it('fails rows_changed for a matching customer in the immutable pre-cutoff snapshot', async () => {
  const fixture = await createCustomerExportFixture({
    rowCount: 0,
    filter: { source: 'manual' },
    beforeExport: async (tx, context) => {
      await tx.execute(sql`INSERT INTO customers (id,tenant_id,primary_branch_id,source)
        VALUES (${uuidv7()},${context.tenantId},${context.branchIds[0]},'manual')`);
      // S15-06b (ADR 0003 M6): the `branch` export scope reaches members only.
      await exportMembersAtPrimary(tx, context);
    },
  });

  await runEvent(await exportEvent(fixture), handlers());

  expect(await storedExport(fixture)).toMatchObject({
    status: 'failed',
    failureCode: 'rows_changed',
  });
});

it('excludes a matching customer created after the export cutoff', async () => {
  const fixture = await createCustomerExportFixture({ rowCount: 0, filter: { source: 'manual' } });
  const late = uuidv7();
  await withTenant(fixture.tenantId, async (tx) => {
    await tx.execute(sql`INSERT INTO customers (id,tenant_id,primary_branch_id,source,created_at)
      VALUES (${late},${fixture.tenantId},${fixture.branchIds[0]},'manual',clock_timestamp())`);
    // S15-06b (ADR 0003 M6): a member of the export branch, so only the cutoff excludes it.
    await exportMembersAt(tx, fixture, [[late, fixture.branchIds[0]!]]);
  });

  await runEvent(await exportEvent(fixture), handlers());

  const row = await storedExport(fixture);
  expect(row.status).toBe('ready');
  objectKeys.push({ tenantId: fixture.tenantId, key: row.fileKey! });
  const stored = await s3.send(
    new GetObjectCommand({ Bucket: storageConfig.bucket, Key: row.fileKey! }),
  );
  expect(
    await readXlsx(await stored.Body!.transformToByteArray(), {
      headers: CUSTOMER_EXPORT_HEADERS,
    }),
  ).toEqual({ rows: [] });
});

it('rolls back the running claim when the initial durable purge enqueue fails', async () => {
  const fixture = await createCustomerExportFixture({ rowCount: 0 });
  const before = await storedExport(fixture);
  const expiry = await withTenant(fixture.tenantId, async (tx) => {
    const result = await tx.execute<{ now: string }>(sql`
      SELECT date_trunc('milliseconds', clock_timestamp()) AS now`);
    const now = new Date(result.rows[0]!.now);
    return new Date(now.getTime() + 86_400_000);
  });
  const jobId = exportPurgeJobId(fixture.exportId, expiry.toISOString());
  const key = storage.exportKey(fixture.tenantId, uuidv7());
  let schedulingError: unknown;

  await expect(
    withTenant(fixture.tenantId, async (tx) => {
      await enqueue(
        tx,
        {
          tenantId: fixture.tenantId,
          type: 'customer.file_purge',
          version: 1,
          data: { kind: 'import', id: fixture.exportId },
        },
        undefined,
        { jobId },
      );
      try {
        await claimCustomerExportForUpload(tx, before, key, expiry);
      } catch (error) {
        schedulingError = error;
      }
    }),
  ).rejects.toMatchObject({ code: 'TX_ABORTED' });
  expect(schedulingError).toMatchObject({ code: 'JOB_ID_CONFLICT' });

  expect(await storedExport(fixture)).toMatchObject({
    status: 'pending',
    fileKey: null,
    fileExpiresAt: null,
    version: 1,
  });
  const conflictingJob = await withTenant(fixture.tenantId, (tx) =>
    tx.select().from(outboxEvents).where(eq(outboxEvents.id, jobId)),
  );
  expect(conflictingJob).toEqual([]);
  expect(await objectExists(key)).toBe(false);
});

it('uploads a header-only workbook for an empty, valid branch snapshot', async () => {
  const fixture = await createCustomerExportFixture({ rowCount: 0 });

  await runEvent(await exportEvent(fixture), handlers());

  const row = await storedExport(fixture);
  expect(row.status).toBe('ready');
  objectKeys.push({ tenantId: fixture.tenantId, key: row.fileKey! });
  const stored = await s3.send(
    new GetObjectCommand({ Bucket: storageConfig.bucket, Key: row.fileKey! }),
  );
  expect(
    await readXlsx(await stored.Body!.transformToByteArray(), {
      headers: CUSTOMER_EXPORT_HEADERS,
    }),
  ).toEqual({ rows: [] });
});

it.each(['customer.view', 'customer.export'] as const)(
  'fails permission_revoked after current %s is revoked without consulting cached grants',
  async (permissionKey) => {
    const fixture = await createCustomerExportFixture();
    await withTenant(fixture.tenantId, (tx) =>
      tx
        .delete(rolePermissions)
        .where(
          and(
            eq(rolePermissions.tenantId, fixture.tenantId),
            eq(rolePermissions.permissionKey, permissionKey),
          ),
        ),
    );

    await runEvent(await exportEvent(fixture), handlers());

    expect(await storedExport(fixture)).toMatchObject({
      status: 'failed',
      failureCode: 'permission_revoked',
    });
  },
);

it.each([
  { permissionScopes: { 'customer.view': 'assigned' as const }, exportBranchIndexes: [0] },
  { permissionScopes: { 'customer.export': 'branch' as const }, exportBranchIndexes: [0, 1] },
])(
  'fails permission_revoked when current grants do not cover every snapshot branch',
  async (input) => {
    const fixture = await createCustomerExportFixture({
      branchCount: 2,
      assignedBranchIndexes: [0],
      ...input,
    });

    await runEvent(await exportEvent(fixture), handlers());

    expect(await storedExport(fixture)).toMatchObject({
      status: 'failed',
      failureCode: 'permission_revoked',
    });
  },
);

it('fails permission_revoked when the creator is no longer active', async () => {
  const fixture = await createCustomerExportFixture({ rowCount: 0 });
  await withTenant(fixture.tenantId, (tx) =>
    tx
      .update(users)
      .set({ status: 'disabled', disabledAt: new Date() })
      .where(eq(users.id, fixture.creatorId)),
  );

  await runEvent(await exportEvent(fixture), handlers());

  expect(await storedExport(fixture)).toMatchObject({
    status: 'failed',
    failureCode: 'permission_revoked',
  });
});

it('remains idempotent on concurrent and repeated delivery without losing the ready object', async () => {
  const fixture = await createCustomerExportFixture();
  const event = await exportEvent(fixture);
  let startUpload!: () => void;
  let releaseUpload!: () => void;
  const uploadStarted = new Promise<void>((resolve) => {
    startUpload = resolve;
  });
  const uploadGate = new Promise<void>((resolve) => {
    releaseUpload = resolve;
  });
  const slowStorage = {
    exportKey: storage.exportKey.bind(storage),
    deleteObject: storage.deleteObject.bind(storage),
    async putObject(
      tenantId: string,
      key: string,
      body: Parameters<ExportStorage['putObject']>[2],
    ) {
      startUpload();
      await uploadGate;
      objectKeys.push({ tenantId, key });
      await storage.putObject(tenantId, key, body);
    },
  };
  const queue = await bullMaintenance(
    createCustomerExportHandlers({ storage: slowStorage, redis }),
    2,
  );
  try {
    const first = await queue.add(event.payload);
    await uploadStarted;
    const duplicate = await queue.add(event.payload);
    await expect.poll(() => duplicate.getState()).toBe('delayed');
    releaseUpload();
    await expect.poll(() => first.getState()).toBe('completed');
    await expect.poll(() => duplicate.getState(), { timeout: 10_000 }).toBe('completed');
    expect(duplicate.attemptsMade).toBe(0);
  } finally {
    releaseUpload();
    await queue.close();
  }

  const row = await storedExport(fixture);
  expect(row.status).toBe('ready');
  expect(row.fileKey).not.toBeNull();
  expect(await objectExists(row.fileKey!)).toBe(true);
});

it('resumes a running export after worker death while its provisional purge remains durable', async () => {
  const fixture = await createCustomerExportFixture({ rowCount: 0 });
  const event = await exportEvent(fixture);
  const interruptedStorage = {
    exportKey: storage.exportKey.bind(storage),
    deleteObject: storage.deleteObject.bind(storage),
    async putObject(
      tenantId: string,
      key: string,
      body: Parameters<ExportStorage['putObject']>[2],
    ) {
      objectKeys.push({ tenantId, key });
      await storage.putObject(tenantId, key, body);
      throw new Error('synthetic worker death after object upload');
    },
  };
  await expect(
    runEvent(event, createCustomerExportHandlers({ storage: interruptedStorage, redis }), 2),
  ).rejects.toThrow();
  const interrupted = await storedExport(fixture);
  expect(interrupted.status).toBe('running');
  expect(interrupted.fileKey).not.toBeNull();
  const provisionalExpiry = interrupted.fileExpiresAt!.toISOString();
  const queuedBeforeRetry = await withTenant(fixture.tenantId, (tx) =>
    tx.select().from(outboxEvents).where(eq(outboxEvents.eventType, 'queue.job')),
  );
  expect(queuedBeforeRetry.map((job) => jobEnvelopeSchema.parse(job.payload).jobId)).toContain(
    exportPurgeJobId(fixture.exportId, provisionalExpiry),
  );

  await runEvent(event, handlers(), 2);

  const row = await storedExport(fixture);
  expect(row.status).toBe('ready');
  expect(row.fileKey).not.toBe(interrupted.fileKey);
  expect(await objectExists(interrupted.fileKey!)).toBe(true);
  objectKeys.push({ tenantId: fixture.tenantId, key: row.fileKey! });
  const jobs = await withTenant(fixture.tenantId, (tx) =>
    tx.select().from(outboxEvents).where(eq(outboxEvents.eventType, 'queue.job')),
  );
  expect(jobs.map((job) => jobEnvelopeSchema.parse(job.payload).jobId)).toContain(
    exportPurgeJobId(fixture.exportId, provisionalExpiry),
  );
  expect(jobs.map((job) => jobEnvelopeSchema.parse(job.payload).jobId)).toContain(
    exportPurgeJobId(fixture.exportId, row.fileExpiresAt!.toISOString()),
  );
  await withTenant(fixture.tenantId, (tx) =>
    tx
      .update(customerExports)
      .set({
        completedAt: sql`now() - interval '23 hours'`,
        fileExpiresAt: sql`now() - interval '1 second'`,
      })
      .where(eq(customerExports.id, fixture.exportId)),
  );
  const oldPurge = jobs.find(
    (job) =>
      jobEnvelopeSchema.parse(job.payload).jobId ===
      exportPurgeJobId(fixture.exportId, provisionalExpiry),
  )!;
  await runEvent(oldPurge, handlers());
  expect(await storedExport(fixture)).toMatchObject({
    status: 'expired',
    fileDeletedAt: expect.any(Date),
  });
  expect(await objectExists(interrupted.fileKey!)).toBe(false);
  expect(await objectExists(row.fileKey!)).toBe(false);
});

it('removes a late upload after expiry purge and does not let deletion markers suppress cleanup', async () => {
  const fixture = await createCustomerExportFixture({ rowCount: 0 });
  const event = await exportEvent(fixture);
  let startUpload!: () => void;
  let releaseUpload!: () => void;
  const uploadStarted = new Promise<void>((resolve) => {
    startUpload = resolve;
  });
  const uploadGate = new Promise<void>((resolve) => {
    releaseUpload = resolve;
  });
  let failLateDelete = false;
  const lateStorage = {
    exportKey: storage.exportKey.bind(storage),
    async deleteObject(tenantId: string, key: string) {
      if (failLateDelete) {
        failLateDelete = false;
        throw new Error('synthetic late cleanup failure');
      }
      await storage.deleteObject(tenantId, key);
    },
    async putObject(
      tenantId: string,
      key: string,
      body: Parameters<ExportStorage['putObject']>[2],
    ) {
      startUpload();
      await uploadGate;
      objectKeys.push({ tenantId, key });
      await storage.putObject(tenantId, key, body);
    },
  };
  const processor = jobProcessor(
    'maintenance',
    createCustomerExportHandlers({ storage: lateStorage, redis }),
    logger,
  );
  const uploadJob = {
    data: event.payload,
    timestamp: Date.now(),
    attemptsMade: 0,
    opts: { attempts: 3 },
    moveToDelayed: async () => {},
  };
  const upload = processor(uploadJob);
  await uploadStarted;
  const claimed = await storedExport(fixture);
  expect(claimed.status).toBe('running');
  await redis.del(`customer-export:${fixture.tenantId}:${fixture.exportId}:lease`);
  await withTenant(fixture.tenantId, (tx) =>
    tx
      .update(customerExports)
      .set({ fileExpiresAt: sql`now() - interval '1 second'` })
      .where(eq(customerExports.id, fixture.exportId)),
  );
  const purge = await purgeEvent(fixture);
  await runEvent(purge, handlers());
  expect(await storedExport(fixture)).toMatchObject({
    status: 'failed',
    failureCode: 'file_expired',
    fileDeletedAt: expect.any(Date),
  });

  failLateDelete = true;
  releaseUpload();
  await expect(upload).rejects.toThrow();
  expect(await objectExists(claimed.fileKey!)).toBe(true);
  const queued = await withTenant(fixture.tenantId, (tx) =>
    tx.select().from(outboxEvents).where(eq(outboxEvents.eventType, 'queue.job')),
  );
  const cleanup = queued
    .map((job) => jobEnvelopeSchema.parse(job.payload))
    .find(
      (job) =>
        job.type === 'customer.file_purge' &&
        job.data.kind === 'export' &&
        job.data.id === fixture.exportId &&
        job.jobId !== exportPurgeJobId(fixture.exportId, 'failed') &&
        job.jobId !== exportPurgeJobId(fixture.exportId, claimed.fileExpiresAt!.toISOString()),
    );
  expect(cleanup).toBeDefined();
  const cleanupQueue = await bullMaintenance(handlers());
  try {
    const retry = await cleanupQueue.add(cleanup!);
    await expect.poll(() => retry.getState(), { timeout: 10_000 }).toBe('completed');
  } finally {
    await cleanupQueue.close();
  }
  expect(await objectExists(claimed.fileKey!)).toBe(false);

  // Model a storage PUT that commits after the purge's successful DELETE. A redelivered purge
  // must inspect the known generation even though file_deleted_at is already set.
  await storage.putObject(fixture.tenantId, claimed.fileKey!, Uint8Array.of(1, 2, 3));
  expect(await objectExists(claimed.fileKey!)).toBe(true);
  const replay = await purgeEvent(fixture);
  const replayQueue = await bullMaintenance(handlers());
  try {
    const replayJob = await replayQueue.add(replay.payload);
    await expect.poll(() => replayJob.getState(), { timeout: 10_000 }).toBe('completed');
  } finally {
    await replayQueue.close();
  }
  expect(await objectExists(claimed.fileKey!)).toBe(false);
});

it('retries an upload failure without losing the running row or its provisional purge', async () => {
  const fixture = await createCustomerExportFixture({ rowCount: 0 });
  const event = await exportEvent(fixture);
  let failedUpload = false;
  const failingStorage = {
    exportKey: storage.exportKey.bind(storage),
    deleteObject: storage.deleteObject.bind(storage),
    async putObject(
      tenantId: string,
      key: string,
      body: Parameters<ExportStorage['putObject']>[2],
    ) {
      if (!failedUpload) {
        failedUpload = true;
        throw new Error('synthetic temporary storage failure');
      }
      objectKeys.push({ tenantId, key });
      await storage.putObject(tenantId, key, body);
    },
  };
  const queue = await bullMaintenance(
    createCustomerExportHandlers({ storage: failingStorage, redis }),
  );
  try {
    const job = await queue.add(event.payload, 2);
    await expect.poll(() => job.getState(), { timeout: 10_000 }).toBe('completed');
    expect((await queue.queue.getJob(job.id!))?.attemptsMade).toBe(2);
  } finally {
    await queue.close();
  }

  expect(await storedExport(fixture)).toMatchObject({
    status: 'ready',
    fileKey: expect.any(String),
  });
  const row = await storedExport(fixture);
  objectKeys.push({ tenantId: fixture.tenantId, key: row.fileKey! });
});

it('compensates only its own object when the running version loses CAS to a ready winner', async () => {
  const fixture = await createCustomerExportFixture({ rowCount: 0 });
  let losingKey = '';
  let winningKey = '';
  const racingStorage = {
    exportKey: storage.exportKey.bind(storage),
    deleteObject: storage.deleteObject.bind(storage),
    async putObject(
      tenantId: string,
      key: string,
      body: Parameters<ExportStorage['putObject']>[2],
    ) {
      losingKey = key;
      objectKeys.push({ tenantId, key });
      await storage.putObject(tenantId, key, body);
      winningKey = storage.exportKey(tenantId, uuidv7());
      objectKeys.push({ tenantId, key: winningKey });
      await storage.putObject(tenantId, winningKey, Uint8Array.of(0x50, 0x4b, 0x03, 0x04));
      await withTenant(tenantId, (tx) =>
        tx
          .update(customerExports)
          .set({
            status: 'ready',
            fileKey: winningKey,
            completedAt: sql`now()`,
            fileExpiresAt: sql`now() + interval '24 hours'`,
            version: sql`${customerExports.version} + 1`,
          })
          .where(eq(customerExports.id, fixture.exportId)),
      );
    },
  };

  await runEvent(
    await exportEvent(fixture),
    createCustomerExportHandlers({ storage: racingStorage, redis }),
  );

  expect(await storedExport(fixture)).toMatchObject({ status: 'ready', fileKey: winningKey });
  expect(await objectExists(losingKey)).toBe(false);
  expect(await objectExists(winningKey)).toBe(true);
});

it('persists final upload failure and purges an object from an ambiguous failed upload', async () => {
  const fixture = await createCustomerExportFixture();
  const event = await exportEvent(fixture);
  const failingStorage = {
    exportKey: storage.exportKey.bind(storage),
    putObject: async (...args: Parameters<ExportStorage['putObject']>) => {
      await storage.putObject(...args);
      throw new Error('synthetic object-store timeout');
    },
    deleteObject: storage.deleteObject.bind(storage),
  };

  const queue = await bullMaintenance(
    createCustomerExportHandlers({ storage: failingStorage, redis }),
  );
  try {
    const job = await queue.add(event.payload, 1);
    await expect.poll(() => job.getState(), { timeout: 10_000 }).toBe('failed');
    expect((await queue.queue.getJob(job.id!))?.attemptsMade).toBe(1);
  } finally {
    await queue.close();
  }

  const failed = await storedExport(fixture);
  expect(failed).toMatchObject({ status: 'failed', failureCode: 'storage_failed' });
  expect(failed.fileKey).not.toBeNull();
  objectKeys.push({ tenantId: fixture.tenantId, key: failed.fileKey! });
  const purge = await purgeEvent(fixture, exportPurgeJobId(fixture.exportId, 'failed'));

  await runEvent(purge, handlers());

  expect(await storedExport(fixture)).toMatchObject({
    status: 'failed',
    fileDeletedAt: expect.any(Date),
  });
  expect(await objectExists(failed.fileKey!)).toBe(false);
});

it.each([
  { cleanup: 'available', deleteFails: false },
  { cleanup: 'unavailable', deleteFails: true },
])(
  'durably cleans a final ambiguous PUT after all earlier purges completed (delete $cleanup)',
  async ({ deleteFails }) => {
    const fixture = await createCustomerExportFixture({ rowCount: 0 });
    const event = await exportEvent(fixture);
    let startUpload!: () => void;
    let releaseUpload!: () => void;
    const uploadStarted = new Promise<void>((resolve) => {
      startUpload = resolve;
    });
    const uploadGate = new Promise<void>((resolve) => {
      releaseUpload = resolve;
    });
    let deleteUnavailable = false;
    let lateBytes: Uint8Array | undefined;
    const lateStorage = {
      exportKey: storage.exportKey.bind(storage),
      async deleteObject(tenantId: string, key: string) {
        if (deleteUnavailable) throw new Error('synthetic late cleanup outage');
        await storage.deleteObject(tenantId, key);
      },
      async putObject(
        tenantId: string,
        key: string,
        body: Parameters<ExportStorage['putObject']>[2],
      ) {
        objectKeys.push({ tenantId, key });
        startUpload();
        await uploadGate;
        await storage.putObject(tenantId, key, body);
        const stored = await s3.send(
          new GetObjectCommand({ Bucket: storageConfig.bucket, Key: key }),
        );
        lateBytes = await stored.Body!.transformToByteArray();
        throw new Error('synthetic object-store timeout after late PUT');
      },
    };
    const queue = await bullMaintenance(
      createCustomerExportHandlers({ storage: lateStorage, redis }),
      2,
    );
    try {
      const upload = await queue.add(event.payload, 1);
      await uploadStarted;
      const claimed = await storedExport(fixture);
      expect(claimed).toMatchObject({ status: 'running', fileKey: expect.any(String) });
      const leaseKey = `customer-export:${fixture.tenantId}:${fixture.exportId}:lease`;
      expect(await redis.del(leaseKey)).toBe(1);
      await withTenant(fixture.tenantId, (tx) =>
        tx
          .update(customerExports)
          .set({ fileExpiresAt: sql`now() - interval '1 second'` })
          .where(eq(customerExports.id, fixture.exportId)),
      );
      const expiryPurgeId = exportPurgeJobId(
        fixture.exportId,
        claimed.fileExpiresAt!.toISOString(),
      );
      expect((await exportPurgeEvents(fixture)).map((purge) => purge.id)).toContain(expiryPurgeId);

      // Consume the real outbox jobs, including cleanup created by the expiry purge.
      // Completed BullMQ jobs must not count as cleanup for a later storage write.
      const completedPurgeIds = new Set<string>();
      for (let pass = 0; pass < 10; pass++) {
        const pending = (await exportPurgeEvents(fixture)).filter(
          (purge) => !completedPurgeIds.has(purge.id),
        );
        if (pending.length === 0) break;
        for (const purge of pending) {
          const job = await queue.queue.add('customer-export-test', purge.payload, {
            jobId: purge.id,
            attempts: 1,
          });
          await expect.poll(() => job.getState(), { timeout: 10_000 }).toBe('completed');
          completedPurgeIds.add(purge.id);
        }
      }
      expect([...completedPurgeIds]).toEqual(
        expect.arrayContaining([expiryPurgeId, exportPurgeJobId(fixture.exportId, 'failed')]),
      );
      expect(
        (await exportPurgeEvents(fixture)).filter((purge) => !completedPurgeIds.has(purge.id)),
      ).toEqual([]);
      const purged = await storedExport(fixture);
      expect(purged).toMatchObject({
        status: 'failed',
        failureCode: 'file_expired',
        fileDeletedAt: expect.any(Date),
      });
      expect(purged.version).toBeGreaterThan(claimed.version);
      expect(await objectExists(claimed.fileKey!)).toBe(false);

      deleteUnavailable = deleteFails;
      releaseUpload();
      await expect.poll(() => upload.getState(), { timeout: 10_000 }).toBe('failed');
      expect((await queue.queue.getJob(upload.id!))?.attemptsMade).toBe(1);
      expect(lateBytes).toBeDefined();
      expect(await readXlsx(lateBytes!, { headers: CUSTOMER_EXPORT_HEADERS })).toEqual({
        rows: [],
      });

      if (await objectExists(claimed.fileKey!)) {
        const freshCleanup = (await exportPurgeEvents(fixture)).filter(
          (purge) => !completedPurgeIds.has(purge.id),
        );
        expect(
          freshCleanup.length,
          'the late MinIO object needs fresh durable cleanup after every earlier purge completed',
        ).toBeGreaterThan(0);
        deleteUnavailable = false;
        for (const cleanup of freshCleanup) {
          const job = await queue.queue.add('customer-export-test', cleanup.payload, {
            jobId: cleanup.id,
            attempts: 3,
          });
          await expect.poll(() => job.getState(), { timeout: 10_000 }).toBe('completed');
        }
      }
      expect(await objectExists(claimed.fileKey!)).toBe(false);
      expect(await storedExport(fixture)).toMatchObject({
        status: 'failed',
        failureCode: 'file_expired',
        fileKey: claimed.fileKey,
      });
    } finally {
      deleteUnavailable = false;
      releaseUpload();
      await queue.close();
    }
  },
);

it('cleans a final ambiguous PUT without deleting a newer ready generation', async () => {
  const fixture = await createCustomerExportFixture({ rowCount: 0 });
  const event = await exportEvent(fixture);
  let startUpload!: () => void;
  let releaseUpload!: () => void;
  const uploadStarted = new Promise<void>((resolve) => {
    startUpload = resolve;
  });
  const uploadGate = new Promise<void>((resolve) => {
    releaseUpload = resolve;
  });
  let losingKey: string | undefined;
  let lateObjectWasStored = false;
  const racingStorage = {
    exportKey: storage.exportKey.bind(storage),
    deleteObject: storage.deleteObject.bind(storage),
    async putObject(
      tenantId: string,
      key: string,
      body: Parameters<ExportStorage['putObject']>[2],
    ) {
      objectKeys.push({ tenantId, key });
      if (losingKey === undefined) {
        losingKey = key;
        startUpload();
        await uploadGate;
        await storage.putObject(tenantId, key, body);
        lateObjectWasStored = await objectExists(key);
        throw new Error('synthetic object-store timeout after losing PUT');
      }
      await storage.putObject(tenantId, key, body);
    },
  };
  const queue = await bullMaintenance(
    createCustomerExportHandlers({ storage: racingStorage, redis }),
    2,
  );
  try {
    const losing = await queue.add(event.payload, 1);
    await uploadStarted;
    const leaseKey = `customer-export:${fixture.tenantId}:${fixture.exportId}:lease`;
    expect(await redis.del(leaseKey)).toBe(1);
    const winning = await queue.add(event.payload, 1);
    await expect.poll(() => winning.getState(), { timeout: 10_000 }).toBe('completed');
    const winner = await storedExport(fixture);
    expect(winner).toMatchObject({ status: 'ready', fileKey: expect.any(String) });
    expect(winner.fileKey).not.toBe(losingKey);
    expect(await objectExists(winner.fileKey!)).toBe(true);
    const earlierPurgeIds = new Set((await exportPurgeEvents(fixture)).map((purge) => purge.id));

    releaseUpload();
    await expect.poll(() => losing.getState(), { timeout: 10_000 }).toBe('failed');
    expect((await queue.queue.getJob(losing.id!))?.attemptsMade).toBe(1);
    expect(lateObjectWasStored).toBe(true);
    if (await objectExists(losingKey!)) {
      const freshCleanup = (await exportPurgeEvents(fixture)).filter(
        (purge) => !earlierPurgeIds.has(purge.id),
      );
      expect(
        freshCleanup.length,
        'the losing MinIO generation needs fresh cleanup that preserves the ready winner',
      ).toBeGreaterThan(0);
      for (const cleanup of freshCleanup) {
        const job = await queue.queue.add('customer-export-test', cleanup.payload, {
          jobId: cleanup.id,
          attempts: 3,
        });
        await expect.poll(() => job.getState(), { timeout: 10_000 }).toBe('completed');
      }
    }
    expect(await objectExists(losingKey!)).toBe(false);
    expect(await storedExport(fixture)).toMatchObject({
      status: 'ready',
      fileKey: winner.fileKey,
      fileExpiresAt: winner.fileExpiresAt,
    });
    expect(await objectExists(winner.fileKey!)).toBe(true);
  } finally {
    releaseUpload();
    await queue.close();
  }
});

it('retries a failed object deletion and records deletion only after storage succeeds', async () => {
  const fixture = await createCustomerExportFixture();
  const key = await putTestObject(fixture.tenantId);
  await withTenant(fixture.tenantId, (tx) =>
    tx
      .update(customerExports)
      .set({
        status: 'failed',
        fileKey: key,
        fileExpiresAt: new Date(Date.now() + 60_000),
        completedAt: new Date(),
        failureCode: 'storage_failed',
      })
      .where(eq(customerExports.id, fixture.exportId)),
  );
  let deleteAttempts = 0;
  const unavailableStorage = {
    exportKey: storage.exportKey.bind(storage),
    putObject: storage.putObject.bind(storage),
    async deleteObject(tenantId: string, objectKey: string) {
      deleteAttempts++;
      if (deleteAttempts === 1) throw new Error('synthetic temporary delete failure');
      await storage.deleteObject(tenantId, objectKey);
    },
  };
  const purge = await purgeEvent(fixture, exportPurgeJobId(fixture.exportId, 'failed'));

  await expect(
    runEvent(purge, createCustomerExportHandlers({ storage: unavailableStorage, redis }), 2),
  ).rejects.toThrow();
  expect(await storedExport(fixture)).toMatchObject({ status: 'failed', fileDeletedAt: null });
  expect(await objectExists(key)).toBe(true);
  await runEvent(purge, handlers(), 2);

  expect(await storedExport(fixture)).toMatchObject({
    status: 'failed',
    fileDeletedAt: expect.any(Date),
  });
  expect(await objectExists(key)).toBe(false);
});

it.each(['ready', 'running', 'failed'] as const)(
  'purges a %s export from its current row state',
  async (status) => {
    const fixture = await createCustomerExportFixture();
    const key = await putTestObject(fixture.tenantId);
    const now = Date.now();
    const expiry = new Date(now - 60_000);
    await withTenant(fixture.tenantId, (tx) =>
      tx
        .update(customerExports)
        .set({
          status,
          fileKey: key,
          fileExpiresAt: expiry,
          completedAt: status === 'running' ? null : new Date(now - 120_000),
          failureCode: status === 'failed' ? 'storage_failed' : null,
        })
        .where(eq(customerExports.id, fixture.exportId)),
    );
    const purge = await purgeEvent(fixture);

    await runEvent(purge, handlers());

    const row = await storedExport(fixture);
    expect(row.fileDeletedAt).toBeInstanceOf(Date);
    expect(row.status).toBe(status === 'ready' ? 'expired' : 'failed');
    if (status === 'running') expect(row.failureCode).toBe('file_expired');
    expect(await objectExists(key)).toBe(false);
    await runEvent(purge, handlers());
    expect(await storedExport(fixture)).toMatchObject({ fileDeletedAt: expect.any(Date) });
  },
);

it('delays an early ready purge until the row current expiry', async () => {
  const fixture = await createCustomerExportFixture();
  const key = await putTestObject(fixture.tenantId);
  await withTenant(fixture.tenantId, (tx) =>
    tx
      .update(customerExports)
      .set({
        status: 'ready',
        fileKey: key,
        completedAt: sql`now()`,
        fileExpiresAt: sql`now() + interval '24 hours'`,
      })
      .where(eq(customerExports.id, fixture.exportId)),
  );
  const purge = await purgeEvent(fixture);
  const queue = await bullMaintenance(handlers());
  try {
    const delayed = await queue.add(purge.payload);
    await expect.poll(() => delayed.getState()).toBe('delayed');
    expect(await storedExport(fixture)).toMatchObject({ status: 'ready', fileKey: key });
    expect(await objectExists(key)).toBe(true);
  } finally {
    await queue.close();
  }

  await withTenant(fixture.tenantId, (tx) =>
    tx
      .update(customerExports)
      .set({
        completedAt: sql`now() - interval '23 hours'`,
        fileExpiresAt: sql`now() - interval '1 second'`,
      })
      .where(eq(customerExports.id, fixture.exportId)),
  );
  await runEvent(purge, handlers());
  expect(await storedExport(fixture)).toMatchObject({
    status: 'expired',
    fileDeletedAt: expect.any(Date),
  });
  expect(await objectExists(key)).toBe(false);
  await runEvent(purge, handlers());
  expect(await storedExport(fixture)).toMatchObject({
    status: 'expired',
    fileDeletedAt: expect.any(Date),
  });
});
