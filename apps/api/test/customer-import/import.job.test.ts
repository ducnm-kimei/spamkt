// S7-14d: customer.import v1 on real RLS/Postgres and MinIO. Each committed batch is resumable.
import { CUSTOMER_IMPORT_HEADERS } from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  customerTagDefs,
  rolePermissions,
  roles,
  userBranchRoles,
} from '../../src/db/schema/index.js';
import { CryptoService } from '../../src/platform/crypto/crypto.service.js';
import { Sensitive } from '../../src/platform/crypto/sensitive.js';
import { closeDatabase, withTenant } from '../../src/platform/db/index.js';
import type { JobRunner } from '../../src/platform/queue/index.js';
import { ImportStorage } from '../../src/platform/storage/import-storage.js';
import { CUSTOMER_IMPORT_HANDLERS } from '../../src/modules/customer/import/import.job.js';
import {
  insertManualCustomer,
  insertPhoneIdentity,
} from '../../src/modules/customer/customer-write.repository.js';
import { signedIn } from '../support/session-http.js';
import { asOwnerTenant } from '../support/bare-tenant-fixture.js';
import { buildProfileWorld, type ProfileWorld } from '../customer/customer-profile-fixture.js';
import { buildZip, xlsxParts } from '../xlsx/fixtures.js';

const NS = 'xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"';
const ROWS = 250;
const MARK = uuidv7().slice(-8);
let activeMark = MARK;
let testNo = 0;
let phoneOffset = 0;
let w: ProfileWorld;
let storage: ImportStorage;
let crypto: CryptoService;
let runner: JobRunner;

class InjectedCrash extends Error {}
const inline = (text: string) => `<c t="inlineStr"><is><t>${text}</t></is></c>`;
function workbook(rows: readonly (readonly string[])[]): Buffer {
  const header = `<row r="1">${CUSTOMER_IMPORT_HEADERS.map(inline).join('')}</row>`;
  const body = rows
    .map((cells, index) => `<row r="${index + 2}">${cells.map(inline).join('')}</row>`)
    .join('');
  return buildZip(
    xlsxParts({ sheetXml: `<worksheet ${NS}><sheetData>${header}${body}</sheetData></worksheet>` }),
  );
}
const row = (index: number, tag = '') => [
  `Imported ${activeMark} ${index}`,
  `0913${String(100000 + phoneOffset + index).padStart(6, '0')}`,
  '',
  '',
  tag,
  'Branch B',
];
const rows = (count: number, tag = '') => Array.from({ length: count }, (_, i) => row(i, tag));

async function createRunning(
  data: readonly (readonly string[])[],
  options: { creator?: string; store?: boolean } = {},
) {
  const id = uuidv7();
  const bytes = workbook(data);
  const key = storage.importKey(w.ta, id);
  if (options.store !== false) await storage.putObject(w.ta, key, bytes);
  const createdBy = options.creator ?? w.actors.owner.userId;
  await withTenant(w.ta, (tx) =>
    tx.execute(sql`INSERT INTO customer_imports (id, tenant_id, created_by, confirmed_by,
        confirmed_at, status, file_key, file_bytes, row_count, branch_ids, preview_valid,
        preview_duplicate, preview_invalid, file_expires_at)
      VALUES (${id}, ${w.ta}, ${createdBy}, ${createdBy}, now(), 'running', ${key},
        ${bytes.byteLength}, ${data.length}, ${sql.param([w.B])}::uuid[], ${data.length}, 0, 0,
        now() + interval '167 hours')`),
  );
  return id;
}

async function run(
  id: string,
  inTenant: Parameters<JobRunner['run']>[1]['inTenant'] = (fn) => withTenant(w.ta, fn),
  finalAttempt = false,
) {
  await runner.run(
    { importId: id },
    {
      tenantId: w.ta,
      jobId: uuidv7(),
      finalAttempt,
      inTenant,
      delay: async () => {
        throw new Error('UNEXPECTED_DELAY');
      },
      rateLimit: async () => {
        throw new Error('UNEXPECTED_RATE_LIMIT');
      },
    },
  );
}

const importRow = async (id: string) =>
  (
    await withTenant(w.ta, (tx) =>
      tx.execute<{
        status: string;
        failureCode: string | null;
        processed: number;
        created: number;
        duplicate: number;
        invalid: number;
        errors: Array<{ row: number; code: string }>;
      }>(sql`SELECT status, failure_code AS "failureCode", processed_rows AS "processed",
        created_count AS "created", duplicate_count AS "duplicate", invalid_count AS "invalid", errors
        FROM customer_imports WHERE id = ${id}`),
    )
  ).rows[0];
const audits = async (id: string) =>
  (
    await withTenant(w.ta, (tx) =>
      tx.execute<{ actorId: string; after: unknown }>(sql`SELECT actor_id::text AS "actorId", after
        FROM audit_logs WHERE action = 'customer.imported' AND object_id = ${id}`),
    )
  ).rows;
const customerCount = async (nameLike: string) =>
  (
    await withTenant(w.ta, (tx) =>
      tx.execute<{ n: number }>(sql`SELECT count(*)::int AS n FROM customers
        WHERE source = 'import' AND full_name LIKE ${`%${nameLike}%`}`),
    )
  ).rows[0]!.n;

beforeAll(async () => {
  w = await buildProfileWorld(`customer-import-job-${MARK}`);
  storage = w.server.app.get(ImportStorage);
  crypto = w.server.app.get(CryptoService);
  runner = CUSTOMER_IMPORT_HANDLERS(storage, crypto)['customer.import']![1] as JobRunner;
}, 60_000);
afterAll(async () => {
  await w?.server.app.close();
  await closeDatabase();
});
beforeEach(() => {
  testNo += 1;
  activeMark = `t${testNo}_${MARK}`;
  phoneOffset = testNo * 1000;
});
afterEach(async () => {
  if (w === undefined) return;
  await withTenant(w.ta, (tx) =>
    tx.execute(sql`UPDATE customer_imports
      SET status = 'failed', failure_code = 'test_cleanup', completed_at = now(),
          version = version + 1, updated_at = now()
      WHERE status = 'running'`),
  );
});

describe('customer.import v1', () => {
  it('keeps profile fields without a primary branch and rejects rows outside the branch snapshot', async () => {
    const fullName = `Imported profile ${activeMark}`;
    const outsideName = `Outside branch ${activeMark}`;
    const id = await createRunning([
      [` ${fullName} `, '', '1990-03-15', 'Nữ', '', 'Branch B'],
      [outsideName, '', '1990-03-15', 'Nữ', '', 'Branch C'],
    ]);

    await run(id);

    expect(await importRow(id)).toMatchObject({
      status: 'completed',
      failureCode: null,
      processed: 2,
      created: 1,
      duplicate: 0,
      invalid: 1,
      errors: [{ row: 3, code: 'branch_invalid' }],
    });
    const result = await withTenant(w.ta, (tx) =>
      tx.execute<{
        fullName: string;
        gender: string;
        birthDate: string;
        primaryBranchId: string | null;
        source: string;
      }>(sql`SELECT full_name AS "fullName", gender,
          to_char(birth_date, 'YYYY-MM-DD') AS "birthDate",
          primary_branch_id AS "primaryBranchId", source
        FROM customers WHERE full_name IN (${fullName}, ${outsideName})`),
    );
    expect(result.rows).toEqual([
      {
        fullName,
        gender: 'female',
        birthDate: '1990-03-15',
        primaryBranchId: null,
        source: 'import',
      },
    ]);
  });

  it('imports 250 rows in three batches and redelivery does not duplicate customers or audit', async () => {
    const id = await createRunning(rows(ROWS));
    let transactions = 0;
    const countTransactions: Parameters<JobRunner['run']>[1]['inTenant'] = (fn) => {
      transactions += 1;
      return withTenant(w.ta, fn);
    };
    await run(id, countTransactions);
    expect(transactions).toBe(4); // initial state read plus exactly three committed batches
    expect(await importRow(id)).toMatchObject({
      status: 'completed',
      failureCode: null,
      processed: ROWS,
      created: ROWS,
      duplicate: 0,
      invalid: 0,
    });
    expect(await customerCount(activeMark)).toBe(ROWS);
    const result = await withTenant(w.ta, async (tx) => ({
      customers: (
        await tx.execute<{ n: number }>(sql`SELECT count(*)::int AS n FROM customers
        WHERE source = 'import' AND tier = 'new' AND full_name LIKE ${`%${activeMark}%`}`)
      ).rows[0]!.n,
      zaloIdentities: (
        await tx.execute<{ n: number }>(sql`SELECT count(*)::int AS n
        FROM customer_identities i JOIN customers c ON c.id = i.customer_id
        WHERE c.full_name LIKE ${`%${activeMark}%`} AND i.kind = 'zalo_uid'`)
      ).rows[0]!.n,
      conversations: (
        await tx.execute<{ n: number }>(sql`SELECT count(*)::int AS n FROM conversations
        WHERE customer_id IN (SELECT id FROM customers WHERE full_name LIKE ${`%${activeMark}%`})`)
      ).rows[0]!.n,
      createdAudits: (
        await tx.execute<{ n: number }>(sql`SELECT count(*)::int AS n FROM audit_logs
        WHERE action = 'customer.created' AND object_id IN
          (SELECT id FROM customers WHERE full_name LIKE ${`%${activeMark}%`})`)
      ).rows[0]!.n,
      createdEvents: (
        await tx.execute<{ n: number }>(sql`SELECT count(*)::int AS n FROM outbox_events
        WHERE event_type = 'audit.customer.created'
          AND payload #>> '{object,id}' IN
            (SELECT id::text FROM customers WHERE full_name LIKE ${`%${activeMark}%`})`)
      ).rows[0]!.n,
    }));
    expect(result).toEqual({
      customers: ROWS,
      zaloIdentities: 0,
      conversations: 0,
      createdAudits: 0,
      createdEvents: 0,
    });
    expect(await audits(id)).toEqual([
      {
        actorId: w.actors.owner.userId,
        after: { status: 'completed', created: ROWS, duplicate: 0, invalid: 0 },
      },
    ]);
    await run(id);
    expect(await customerCount(activeMark)).toBe(ROWS);
    expect(await audits(id)).toHaveLength(1);
  }, 60_000);

  it('resumes from processed_rows after a batch commit and preserves unique phones', async () => {
    const id = await createRunning(rows(ROWS));
    let calls = 0;
    const interrupted: Parameters<JobRunner['run']>[1]['inTenant'] = async (fn) => {
      calls += 1;
      if (calls === 3) throw new InjectedCrash('after first committed batch');
      return withTenant(w.ta, fn);
    };
    await expect(run(id, interrupted)).rejects.toBeInstanceOf(InjectedCrash);
    expect(await importRow(id)).toMatchObject({ status: 'running', processed: 100, created: 100 });
    await run(id);
    expect(await importRow(id)).toMatchObject({
      status: 'completed',
      processed: ROWS,
      created: ROWS,
    });
    expect(await customerCount(activeMark)).toBe(ROWS);
    const phones = await withTenant(w.ta, (tx) =>
      tx.execute<{ n: number }>(sql`SELECT count(DISTINCT i.value_bidx)::int AS n
        FROM customer_identities i JOIN customers c ON c.id = i.customer_id
        WHERE c.source = 'import' AND c.full_name LIKE ${`%${activeMark}%`}`),
    );
    expect(phones.rows[0]!.n).toBe(ROWS);
    expect(await audits(id)).toHaveLength(1);
  }, 60_000);

  it('fails the import on the final attempt so it cannot stay running', async () => {
    const id = await createRunning(rows(5));
    let calls = 0;
    const crash: Parameters<JobRunner['run']>[1]['inTenant'] = async (fn) => {
      calls += 1;
      if (calls === 2) throw new InjectedCrash('boom');
      return withTenant(w.ta, fn);
    };
    await expect(run(id, crash)).rejects.toBeInstanceOf(InjectedCrash);
    expect(await importRow(id)).toMatchObject({ status: 'running' });
    calls = 0;
    await expect(run(id, crash, true)).rejects.toBeInstanceOf(InjectedCrash);
    expect(await importRow(id)).toMatchObject({ status: 'failed', failureCode: 'job_failed' });
  });

  it('rechecks DB permissions per batch and records revoked permission in the failing transaction', async () => {
    const user = await signedIn(w.ta, `Import revoke ${activeMark}`);
    const roleId = uuidv7();
    await withTenant(w.ta, async (tx) => {
      await tx
        .insert(roles)
        .values({ id: roleId, tenantId: w.ta, name: `Import worker ${roleId}` });
      await tx
        .insert(rolePermissions)
        .values({ tenantId: w.ta, roleId, permissionKey: 'customer.import', scope: 'all' });
      await tx
        .insert(userBranchRoles)
        .values({ tenantId: w.ta, userId: user.userId, roleId, branchId: null });
    });
    const id = await createRunning(rows(150), { creator: user.userId });
    let calls = 0;
    const revoke: Parameters<JobRunner['run']>[1]['inTenant'] = async (fn) => {
      calls += 1;
      if (calls === 3)
        await asOwnerTenant(w.ta, (client) =>
          client.query('DELETE FROM user_branch_roles WHERE user_id = $1 AND role_id = $2', [
            user.userId,
            roleId,
          ]),
        );
      return withTenant(w.ta, fn);
    };
    await run(id, revoke);
    expect(await importRow(id)).toMatchObject({
      status: 'failed',
      failureCode: 'permission_revoked',
      processed: 100,
      created: 100,
    });
    expect(await customerCount(activeMark)).toBe(100);
    expect(await audits(id)).toEqual([
      { actorId: user.userId, after: { status: 'failed', created: 100, duplicate: 0, invalid: 0 } },
    ]);
  }, 60_000);

  it('a grant moved from all to branch mid-run counts as revoked (S15-06a, ADR 0003 M6)', async () => {
    const user = await signedIn(w.ta, `Import narrowed ${activeMark}`);
    const roleId = uuidv7();
    await withTenant(w.ta, async (tx) => {
      await tx
        .insert(roles)
        .values({ id: roleId, tenantId: w.ta, name: `Import narrowed ${roleId}` });
      await tx
        .insert(rolePermissions)
        .values({ tenantId: w.ta, roleId, permissionKey: 'customer.import', scope: 'all' });
      await tx
        .insert(userBranchRoles)
        .values({ tenantId: w.ta, userId: user.userId, roleId, branchId: null });
    });
    const id = await createRunning(rows(150), { creator: user.userId });
    let calls = 0;
    const narrow: Parameters<JobRunner['run']>[1]['inTenant'] = async (fn) => {
      calls += 1;
      if (calls === 3)
        await asOwnerTenant(w.ta, async (client) => {
          await client.query(
            "UPDATE role_permissions SET scope = 'branch' WHERE role_id = $1 AND permission_key = 'customer.import'",
            [roleId],
          );
          await client.query('UPDATE user_branch_roles SET branch_id = $1 WHERE role_id = $2', [
            w.B,
            roleId,
          ]);
        });
      return withTenant(w.ta, fn);
    };
    await run(id, narrow);
    expect(await importRow(id)).toMatchObject({
      status: 'failed',
      failureCode: 'permission_revoked',
      processed: 100,
      created: 100,
    });
    expect(await customerCount(activeMark)).toBe(100);
  }, 60_000);

  it('fails safely when the confirming user is disabled', async () => {
    const user = await signedIn(w.ta, `Disabled importer ${activeMark}`);
    const roleId = uuidv7();
    await withTenant(w.ta, async (tx) => {
      await tx
        .insert(roles)
        .values({ id: roleId, tenantId: w.ta, name: `Disabled import ${roleId}` });
      await tx
        .insert(rolePermissions)
        .values({ tenantId: w.ta, roleId, permissionKey: 'customer.import', scope: 'all' });
      await tx
        .insert(userBranchRoles)
        .values({ tenantId: w.ta, userId: user.userId, roleId, branchId: null });
    });
    const id = await createRunning(rows(1), { creator: user.userId });
    await asOwnerTenant(w.ta, (client) =>
      client.query("UPDATE users SET status = 'disabled', disabled_at = now() WHERE id = $1", [
        user.userId,
      ]),
    );
    await run(id);
    expect(await importRow(id)).toMatchObject({
      status: 'failed',
      failureCode: 'permission_revoked',
      created: 0,
    });
    expect(await audits(id)).toMatchObject([
      { actorId: user.userId, after: { status: 'failed', created: 0 } },
    ]);
  });

  it('marks a phone added after preview as phone_exists and continues with later rows', async () => {
    const number = '0913999999';
    const e164 = '+84913999999';
    const id = await createRunning([
      [`Late duplicate ${activeMark}`, number, '', '', '', 'Branch B'],
      row(1),
    ]);
    await withTenant(w.ta, async (tx) => {
      const customerId = await insertManualCustomer(tx, {
        fullName: `Manual late ${activeMark}`,
        gender: undefined,
        birthDate: undefined,
        address: undefined,
      });
      const index = await crypto.blindIndex(tx, w.ta, new Sensitive(e164), 'phone');
      expect(index).not.toBeNull();
      await insertPhoneIdentity(tx, { customerId, e164, bidx: Buffer.from(index!, 'hex') });
    });
    await run(id);
    expect(await importRow(id)).toMatchObject({
      status: 'completed',
      created: 1,
      duplicate: 1,
      invalid: 0,
    });
    expect(await importRow(id)).toMatchObject({ errors: [{ row: 2, code: 'phone_exists' }] });
    expect(await audits(id)).toMatchObject([
      { after: { status: 'completed', created: 1, duplicate: 1, invalid: 0 } },
    ]);
  });

  it('rebuilds active tags each batch, inserts surviving tags with the confirmer, and rejects archived tags', async () => {
    const id = await createRunning([[`Tagged ${activeMark}`, '', '', '', 'Alpha', 'Branch B']]);
    await run(id);
    const tagRows = await withTenant(w.ta, (tx) =>
      tx.execute<{
        createdBy: string;
        n: number;
      }>(sql`SELECT created_by::text AS "createdBy", count(*)::int AS n
        FROM customer_tags WHERE customer_id IN (SELECT id FROM customers WHERE full_name = ${`Tagged ${activeMark}`})
        GROUP BY created_by`),
    );
    expect(tagRows.rows).toEqual([{ createdBy: w.actors.owner.userId, n: 1 }]);

    const archived = await createRunning([
      [`Archived tag ${activeMark}`, '', '', '', 'Alpha', 'Branch B'],
    ]);
    await withTenant(w.ta, (tx) =>
      tx
        .update(customerTagDefs)
        .set({ archivedAt: new Date() })
        .where(sql`name = 'Alpha'`),
    );
    await run(archived);
    expect(await importRow(archived)).toMatchObject({
      status: 'completed',
      created: 0,
      invalid: 1,
    });
    expect(await importRow(archived)).toMatchObject({ errors: [{ row: 2, code: 'tag_unknown' }] });
  });

  it('marks a missing object unreadable and audits the failure; audit and logs contain no cell data', async () => {
    const privateName = `Private name ${activeMark}`;
    const privatePhone = '09130000001';
    const id = await createRunning([[privateName, privatePhone, '', '', '', 'Branch B']], {
      store: false,
    });
    await run(id);
    expect(await importRow(id)).toMatchObject({ status: 'failed', failureCode: 'file_unreadable' });
    expect(await audits(id)).toMatchObject([
      { after: { status: 'failed', created: 0, duplicate: 0, invalid: 0 } },
    ]);
    const payloads = await withTenant(w.ta, (tx) =>
      tx.execute<{ payload: string }>(sql`SELECT payload::text AS payload FROM outbox_events
        WHERE event_type = 'audit.customer.imported' AND payload #>> '{object,id}' = ${id}`),
    );
    const log = w.logs.join('\n');
    const audit = JSON.stringify({ records: await audits(id), payloads: payloads.rows });
    expect(log).not.toContain(privateName);
    expect(log).not.toContain(privatePhone);
    expect(audit).not.toContain(privateName);
    expect(audit).not.toContain(privatePhone);
  });
});
