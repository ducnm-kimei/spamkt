// S7-14c (US-CUS-12; erd.md decision 53; CLAUDE.md invariants 1, 8): customer.file_purge v1 for
// kind `import` on real RLS and MinIO. Before file_expires_at the job waits and the object stays;
// after it the object is deleted and the row marked: previewed → expired, running → failed
// (file_expired) with one customer.imported audit, completed keeps its status. A re-run is a
// no-op; another tenant's envelope finds nothing (the object stays); exports use the same dispatcher.
import { createHash } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { Redis } from 'ioredis';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createFilePurgeHandlers } from '../../src/modules/customer/file-purge.job.js';
import { createCustomerExportHandlers } from '../../src/modules/customer/customer-export.job.js';
import { loadApiConfig, redisOptions } from '../../src/platform/config/config.module.js';
import { closeDatabase, withTenant } from '../../src/platform/db/index.js';
import type { JobRunner } from '../../src/platform/queue/index.js';
import { ExportStorage } from '../../src/platform/storage/export-storage.js';
import { ImportStorage } from '../../src/platform/storage/import-storage.js';
import { asOwnerTenant } from '../support/bare-tenant-fixture.js';
import { signedIn } from '../support/session-http.js';
import { createTestTenant } from '../support/tenant-fixture.js';

const apiConfig = loadApiConfig({ ...process.env, NODE_ENV: 'test' }, { scrubSecrets: false });
const storage = new ImportStorage(apiConfig);
const exportStorage = new ExportStorage(apiConfig);
const redis = new Redis({ ...redisOptions(apiConfig.redis), maxRetriesPerRequest: 1 });
const exportPurge = createCustomerExportHandlers({ storage: exportStorage, redis })[
  'customer.file_purge'
]![1] as JobRunner;
const runner = createFilePurgeHandlers(storage, exportPurge)[
  'customer.file_purge'
]![1] as JobRunner;
let ta: string;
let tb: string;
let userA: string;

class Delayed extends Error {
  constructor(readonly ms: number) {
    super('TEST_DELAYED');
  }
}
/** Runs the purge as `tenantId`'s job; returns the delay asked for, else null. */
async function run(
  data: Record<string, unknown>,
  tenantId = ta,
  handler: JobRunner = runner,
): Promise<number | null> {
  try {
    await handler.run(data, {
      tenantId,
      jobId: uuidv7(),
      inTenant: (fn) => withTenant(tenantId, fn),
      delay: async (ms) => {
        throw new Delayed(ms);
      },
      rateLimit: async () => {
        throw new Error('UNEXPECTED_RATE_LIMIT');
      },
    });
  } catch (error) {
    if (error instanceof Delayed) return error.ms;
    throw error;
  }
  return null;
}

type Status = 'previewed' | 'running' | 'completed';
/** An import row of tenant A with its stored object; `expired`: created 8 days ago, file past. */
async function importRow(status: Status, expired: boolean) {
  const id = uuidv7();
  const key = storage.importKey(ta, id);
  await storage.putObject(ta, key, Uint8Array.of(1, 2, 3));
  const createdAt = expired ? sql`now() - interval '8 days'` : sql`now()`;
  const expiresAt = expired ? sql`now() - interval '1 day'` : sql`now() + interval '2 hours'`;
  const confirmed = status === 'previewed' ? sql`NULL` : sql`${userA}::uuid`;
  const confirmedAt = status === 'previewed' ? sql`NULL` : createdAt;
  const completedAt = status === 'completed' ? createdAt : sql`NULL`;
  await withTenant(ta, (tx) =>
    tx.execute(sql`INSERT INTO customer_imports (id, tenant_id, created_by, confirmed_by,
        confirmed_at, status, file_key, file_bytes, row_count, branch_ids, preview_valid,
        preview_duplicate, preview_invalid, created_count, duplicate_count, invalid_count,
        completed_at, file_expires_at, created_at, updated_at)
      VALUES (${id}, ${ta}, ${userA}, ${confirmed}, ${confirmedAt}, ${status}, ${key}, 3, 4, '{}',
        4, 0, 0, 2, 1, 1, ${completedAt}, ${expiresAt}, ${createdAt}, ${createdAt})`),
  );
  return { id, key };
}
const rowOf = async (id: string) =>
  (
    await withTenant(ta, (tx) =>
      tx.execute<{
        status: string;
        failureCode: string | null;
        deleted: boolean;
        completed: boolean;
        version: number;
      }>(sql`SELECT status, failure_code AS "failureCode", file_deleted_at IS NOT NULL AS "deleted",
          completed_at IS NOT NULL AS "completed", version
        FROM customer_imports WHERE id = ${id}`),
    )
  ).rows[0];
const audits = async (id: string) =>
  (
    await withTenant(ta, (tx) =>
      tx.execute<{ actorId: string; after: unknown }>(sql`SELECT actor_id::text AS "actorId", after
        FROM audit_logs WHERE action = 'customer.imported' AND object_id = ${id}`),
    )
  ).rows;
const stored = async (key: string) => (await storage.getObject(ta, key)) !== undefined;

beforeAll(async () => {
  [ta, tb] = [await createTestTenant(), await createTestTenant()];
  userA = (await signedIn(ta, 'Importer')).userId;
}, 60_000);
afterAll(async () => {
  redis.disconnect();
  exportStorage.onModuleDestroy();
  storage.onModuleDestroy();
  await closeDatabase();
});

describe('customer.file_purge (import)', () => {
  it('before file_expires_at: delayed past the expiry, object and row kept', async () => {
    const { id, key } = await importRow('previewed', false);
    const delay = await run({ kind: 'import', id });
    expect(delay).toBeGreaterThan(2 * 3_600_000 - 60_000);
    expect(delay).toBeLessThanOrEqual(2 * 3_600_000 + 60_000);
    expect(await stored(key)).toBe(true);
    expect(await rowOf(id)).toMatchObject({ status: 'previewed', deleted: false, version: 1 });
  });

  it('previewed past expiry: object deleted, row expired; a re-run is a no-op', async () => {
    const { id, key } = await importRow('previewed', true);
    expect(await run({ kind: 'import', id })).toBeNull();
    expect(await stored(key)).toBe(false);
    expect(await rowOf(id)).toMatchObject({ status: 'expired', deleted: true, version: 2 });
    expect(await run({ kind: 'import', id })).toBeNull();
    expect(await rowOf(id)).toMatchObject({ status: 'expired', version: 2 });
    expect(await audits(id)).toEqual([]);
  });

  it('running past expiry: failed/file_expired with one customer.imported audit', async () => {
    const { id, key } = await importRow('running', true);
    expect(await run({ kind: 'import', id })).toBeNull();
    expect(await stored(key)).toBe(false);
    expect(await rowOf(id)).toMatchObject({
      status: 'failed',
      failureCode: 'file_expired',
      deleted: true,
      completed: true,
      version: 2,
    });
    expect(await audits(id)).toEqual([
      { actorId: userA, after: { status: 'failed', created: 2, duplicate: 1, invalid: 1 } },
    ]);
    await run({ kind: 'import', id });
    expect(await audits(id)).toHaveLength(1);
  });

  it('completed past expiry: status kept, file_deleted_at set', async () => {
    const { id, key } = await importRow('completed', true);
    expect(await run({ kind: 'import', id })).toBeNull();
    expect(await stored(key)).toBe(false);
    expect(await rowOf(id)).toMatchObject({
      status: 'completed',
      failureCode: null,
      deleted: true,
    });
    expect(await audits(id)).toEqual([]);
  });

  it("tenant B's envelope with tenant A's id: nothing changes, A's object stays", async () => {
    const { id, key } = await importRow('previewed', true);
    expect(await run({ kind: 'import', id }, tb)).toBeNull();
    expect(await stored(key)).toBe(true);
    expect(await rowOf(id)).toMatchObject({ status: 'previewed', deleted: false, version: 1 });
    // The real owner's job still purges it.
    expect(await run({ kind: 'import', id })).toBeNull();
    expect(await stored(key)).toBe(false);
  });

  it('dispatches kind export to the registered export purge runner', async () => {
    expect(await run({ kind: 'export', id: uuidv7() })).toBeNull();
  });
});

// S13-08c: kind `package_import` (service_package_imports; the file purge of the package import).
describe('customer.file_purge (package_import)', () => {
  const fake = {
    deleteObject: vi.fn<(tenantId: string, key: string) => Promise<void>>(async () => undefined),
  };
  const packageRunner = createFilePurgeHandlers(fake, exportPurge)[
    'customer.file_purge'
  ]![1] as JobRunner;
  const runPackage = (id: string, tenantId = ta) =>
    run({ kind: 'package_import', id }, tenantId, packageRunner);

  /** A package import row of tenant A; `expired`: created 8 days ago, file past its expiry. */
  async function packageRow(status: 'previewed' | 'completed', expired: boolean) {
    const id = uuidv7();
    const key = `tenants/${ta}/package-imports/${id}.xlsx`;
    const createdAt = expired ? "now() - interval '8 days'" : 'now()';
    const expiresAt = expired ? "now() - interval '1 day'" : "now() + interval '2 hours'";
    const done = status === 'previewed';
    // spa_app may INSERT only the preview columns; the confirmed shape is seeded as the owner.
    await asOwnerTenant(ta, (client) =>
      client.query(
        `INSERT INTO service_package_imports (id, tenant_id, created_by, confirmed_by,
          confirmed_at, status, file_key, file_bytes, row_count, preview_valid, preview_duplicate,
          preview_invalid, created_count, updated_count, invalid_count, completed_at,
          file_expires_at, created_at, updated_at)
        VALUES ($1, $2, $3, ${done ? 'NULL' : '$3::uuid'}, ${done ? 'NULL' : createdAt}, $4, $5, 3, 4,
          4, 0, 0, 2, 1, 1, ${status === 'completed' ? createdAt : 'NULL'}, ${expiresAt},
          ${createdAt}, ${createdAt})`,
        [id, ta, userA, status, key],
      ),
    );
    return { id, key };
  }
  const packageRowOf = async (id: string) =>
    (
      await withTenant(ta, (tx) =>
        tx.execute<{ status: string; deleted: boolean; version: number }>(
          sql`SELECT status, file_deleted_at IS NOT NULL AS "deleted", version
          FROM service_package_imports WHERE id = ${id}`,
        ),
      )
    ).rows[0];

  it('before file_expires_at: delayed past the expiry, nothing deleted or marked', async () => {
    fake.deleteObject.mockClear();
    const { id } = await packageRow('previewed', false);
    const delay = await runPackage(id);
    expect(delay).toBeGreaterThan(2 * 3_600_000 - 60_000);
    expect(delay).toBeLessThanOrEqual(2 * 3_600_000 + 60_000);
    expect(fake.deleteObject).not.toHaveBeenCalled();
    expect(await packageRowOf(id)).toMatchObject({ status: 'previewed', deleted: false });
  });

  it('previewed past 7 days: object deleted under its key, row expired; a re-run is a no-op', async () => {
    fake.deleteObject.mockClear();
    const { id, key } = await packageRow('previewed', true);
    expect(await runPackage(id)).toBeNull();
    expect(fake.deleteObject).toHaveBeenCalledExactlyOnceWith(ta, key);
    expect(await packageRowOf(id)).toMatchObject({ status: 'expired', deleted: true, version: 2 });
    expect(await runPackage(id)).toBeNull();
    expect(fake.deleteObject).toHaveBeenCalledTimes(1);
    expect(await packageRowOf(id)).toMatchObject({ status: 'expired', version: 2 });
  });

  it('completed past 7 days: status kept, file_deleted_at set, no audit', async () => {
    fake.deleteObject.mockClear();
    const { id } = await packageRow('completed', true);
    expect(await runPackage(id)).toBeNull();
    expect(fake.deleteObject).toHaveBeenCalledTimes(1);
    expect(await packageRowOf(id)).toMatchObject({ status: 'completed', deleted: true });
    expect(await audits(id)).toEqual([]);
  });

  it("tenant B's envelope with tenant A's id: nothing deleted or changed", async () => {
    fake.deleteObject.mockClear();
    const { id } = await packageRow('previewed', true);
    expect(await runPackage(id, tb)).toBeNull();
    expect(fake.deleteObject).not.toHaveBeenCalled();
    expect(await packageRowOf(id)).toMatchObject({ status: 'previewed', deleted: false });
  });

  it('a failed delete leaves the row unmarked, so the retry deletes again', async () => {
    fake.deleteObject.mockClear();
    const { id } = await packageRow('previewed', true);
    fake.deleteObject.mockRejectedValueOnce(new Error('STORAGE_DOWN'));
    await expect(runPackage(id)).rejects.toThrow('STORAGE_DOWN');
    expect(await packageRowOf(id)).toMatchObject({ status: 'previewed', deleted: false });
    expect(await runPackage(id)).toBeNull();
    expect(await packageRowOf(id)).toMatchObject({ status: 'expired', deleted: true });
  });
});

// S25-04b: kind `product_import` (product_imports; the file purge of the product catalog import).
describe('customer.file_purge (product_import)', () => {
  const fake = {
    deleteObject: vi.fn<(tenantId: string, key: string) => Promise<void>>(async () => undefined),
  };
  const productRunner = createFilePurgeHandlers(fake, exportPurge)[
    'customer.file_purge'
  ]![1] as JobRunner;
  const runProduct = (id: string, tenantId = ta) =>
    run({ kind: 'product_import', id }, tenantId, productRunner);

  /** A product import row of tenant A; `expired`: created 8 days ago, file past its expiry. */
  async function productRow(status: 'previewed' | 'completed', expired: boolean) {
    const id = uuidv7();
    const key = `tenants/${ta}/product-imports/${id}.xlsx`;
    const hash = createHash('sha256').update(id).digest('hex');
    const createdAt = expired ? "now() - interval '8 days'" : 'now()';
    const expiresAt = expired ? "now() - interval '1 day'" : "now() + interval '2 hours'";
    const done = status === 'previewed';
    // spa_app may INSERT only the preview columns; the confirmed shape is seeded as the owner.
    await asOwnerTenant(ta, (client) =>
      client.query(
        `INSERT INTO product_imports (id, tenant_id, created_by, confirmed_by, confirmed_at,
          status, file_key, file_bytes, content_sha256, row_count, preview, created_count,
          updated_count, document_count, stock_line_count, invalid_count, completed_at,
          file_expires_at, created_at, updated_at)
        VALUES ($1, $2, $3, ${done ? 'NULL' : '$3::uuid'}, ${done ? 'NULL' : createdAt}, $4, $5, 3,
          $6, 4, '{}'::jsonb, 2, 1, 1, 5, 1, ${status === 'completed' ? createdAt : 'NULL'},
          ${expiresAt}, ${createdAt}, ${createdAt})`,
        [id, ta, userA, status, key, hash],
      ),
    );
    return { id, key };
  }
  const productRowOf = async (id: string) =>
    (
      await withTenant(ta, (tx) =>
        tx.execute<{ status: string; deleted: boolean; version: number }>(
          sql`SELECT status, file_deleted_at IS NOT NULL AS "deleted", version
          FROM product_imports WHERE id = ${id}`,
        ),
      )
    ).rows[0];

  it('before file_expires_at: delayed past the expiry, nothing deleted or marked', async () => {
    fake.deleteObject.mockClear();
    const { id } = await productRow('previewed', false);
    const delay = await runProduct(id);
    expect(delay).toBeGreaterThan(2 * 3_600_000 - 60_000);
    expect(delay).toBeLessThanOrEqual(2 * 3_600_000 + 60_000);
    expect(fake.deleteObject).not.toHaveBeenCalled();
    expect(await productRowOf(id)).toMatchObject({ status: 'previewed', deleted: false });
  });

  it('previewed past 7 days: object deleted under its key, row expired; a re-run is a no-op', async () => {
    fake.deleteObject.mockClear();
    const { id, key } = await productRow('previewed', true);
    expect(await runProduct(id)).toBeNull();
    expect(fake.deleteObject).toHaveBeenCalledExactlyOnceWith(ta, key);
    expect(await productRowOf(id)).toMatchObject({ status: 'expired', deleted: true, version: 2 });
    expect(await runProduct(id)).toBeNull();
    expect(fake.deleteObject).toHaveBeenCalledTimes(1);
    expect(await productRowOf(id)).toMatchObject({ status: 'expired', version: 2 });
  });

  it('completed past 7 days: status kept, file_deleted_at set, no audit', async () => {
    fake.deleteObject.mockClear();
    const { id } = await productRow('completed', true);
    expect(await runProduct(id)).toBeNull();
    expect(fake.deleteObject).toHaveBeenCalledTimes(1);
    expect(await productRowOf(id)).toMatchObject({ status: 'completed', deleted: true });
    expect(await audits(id)).toEqual([]);
  });

  it("tenant B's envelope with tenant A's id: nothing deleted or changed", async () => {
    fake.deleteObject.mockClear();
    const { id } = await productRow('previewed', true);
    expect(await runProduct(id, tb)).toBeNull();
    expect(fake.deleteObject).not.toHaveBeenCalled();
    expect(await productRowOf(id)).toMatchObject({ status: 'previewed', deleted: false });
  });

  it('a failed delete leaves the row unmarked, so the retry deletes again', async () => {
    fake.deleteObject.mockClear();
    const { id } = await productRow('previewed', true);
    fake.deleteObject.mockRejectedValueOnce(new Error('STORAGE_DOWN'));
    await expect(runProduct(id)).rejects.toThrow('STORAGE_DOWN');
    expect(await productRowOf(id)).toMatchObject({ status: 'previewed', deleted: false });
    expect(await runProduct(id)).toBeNull();
    expect(await productRowOf(id)).toMatchObject({ status: 'expired', deleted: true });
  });
});
