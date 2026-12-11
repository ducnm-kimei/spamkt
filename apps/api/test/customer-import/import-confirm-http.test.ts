// S7-14d: import status and confirmation over real HTTP (RLS, DB permissions and outbox).
import {
  CUSTOMER_IMPORT_HEADERS,
  customerImportStatusSchema,
  type Permission,
} from '@spamkt/shared';
import { type SQL, sql } from 'drizzle-orm';
import { request as httpRequest } from 'node:http';
import { v5 as uuidv5, v7 as uuidv7 } from 'uuid';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { rolePermissions, roles, userBranchRoles } from '../../src/db/schema/index.js';
import { PermissionCache } from '../../src/modules/rbac/permission-cache.js';
import { closeDatabase, withTenant } from '../../src/platform/db/index.js';
import { asOwnerTenant } from '../support/bare-tenant-fixture.js';
import { type SignedIn, signedIn } from '../support/session-http.js';
import {
  buildProfileWorld,
  type Key,
  type ProfileWorld,
} from '../customer/customer-profile-fixture.js';
import { buildZip, xlsxParts } from '../xlsx/fixtures.js';

const XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const NS = 'xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"';
let w: ProfileWorld;
let importerB: SignedIn;
let importerRole: string;
const label = uuidv7().slice(-8);

type Reply = { status: number; text: string };
type Who = Key | SignedIn;
const tokenOf = (who: Who) => (typeof who === 'string' ? w.actors[who].token : who.token);
const hostOf = (who: Who) => `${who === 'ownerT2' ? w.foreignHost : w.host}:${w.server.port}`;
const rowXml = (cells: string, row: number) => `<row r="${row}">${cells}</row>`;
const inline = (value: string) => `<c t="inlineStr"><is><t>${value}</t></is></c>`;
function workbook(): Buffer {
  const headers = rowXml(CUSTOMER_IMPORT_HEADERS.map(inline).join(''), 1);
  const row = rowXml(['Import confirm', '', '', '', '', 'Branch B'].map(inline).join(''), 2);
  return buildZip(
    xlsxParts({ sheetXml: `<worksheet ${NS}><sheetData>${headers}${row}</sheetData></worksheet>` }),
  );
}

function upload(who: Who): Promise<Reply> {
  const host = hostOf(who);
  return new Promise((resolve, reject) => {
    let text = '';
    const body = workbook();
    const req = httpRequest(
      {
        host: '127.0.0.1',
        port: w.server.port,
        path: '/customers/imports',
        method: 'POST',
        headers: {
          host,
          origin: `http://${host}`,
          'sec-fetch-site': 'same-origin',
          'content-type': XLSX,
          'content-length': String(body.byteLength),
          authorization: `Bearer ${tokenOf(who)}`,
        },
      },
      (res) => {
        res.setEncoding('utf8');
        res.on('data', (chunk: string) => (text += chunk));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, text }));
      },
    );
    req.on('error', reject);
    req.end(body);
  });
}

const call = (who: Who, method: 'GET' | 'POST', path: string): Promise<Reply> => {
  const host = hostOf(who);
  return new Promise((resolve, reject) => {
    let text = '';
    const req = httpRequest(
      {
        host: '127.0.0.1',
        port: w.server.port,
        path,
        method,
        headers: {
          host,
          origin: `http://${host}`,
          'sec-fetch-site': 'same-origin',
          authorization: `Bearer ${tokenOf(who)}`,
        },
      },
      (res) => {
        res.setEncoding('utf8');
        res.on('data', (chunk: string) => (text += chunk));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, text }));
      },
    );
    req.on('error', reject);
    req.end();
  });
};

const rowsIn = async <T extends Record<string, unknown>>(tenantId: string, query: SQL) =>
  withTenant(tenantId, async (tx) => (await tx.execute<T>(query)).rows);
const problem = (reply: Reply) => JSON.parse(reply.text) as { code?: string };
async function preview(who: Who = 'owner') {
  const reply = await upload(who);
  expect(reply.status, reply.text).toBe(201);
  return JSON.parse(reply.text) as { id: string };
}
async function grant(
  userId: string,
  permission: Permission,
  branchId: string | null,
  scope: 'all' | 'branch' = 'branch',
) {
  const roleId = uuidv7();
  await withTenant(w.ta, async (tx) => {
    await tx.insert(roles).values({ id: roleId, tenantId: w.ta, name: `Import ${roleId}` });
    await tx
      .insert(rolePermissions)
      .values({ tenantId: w.ta, roleId, permissionKey: permission, scope });
    await tx.insert(userBranchRoles).values({ tenantId: w.ta, userId, roleId, branchId });
  });
  return roleId;
}

async function insertConfirmed(status: 'running' | 'failed', confirmedAt = 'now()') {
  const id = uuidv7();
  const complete = status === 'failed' ? sql`now()` : sql`NULL`;
  const failCode = status === 'failed' ? sql`'test_failure'` : sql`NULL`;
  await withTenant(w.ta, (tx) =>
    tx.execute(sql`INSERT INTO customer_imports (id, tenant_id, created_by, confirmed_by,
        confirmed_at, status, file_key, file_bytes, row_count, branch_ids, preview_valid,
        preview_duplicate, preview_invalid, failure_code, completed_at, file_expires_at)
      VALUES (${id}, ${w.ta}, ${w.actors.owner.userId}, ${w.actors.owner.userId},
        ${sql.raw(confirmedAt)}, ${status}, ${`tenants/${w.ta}/imports/${id}.xlsx`}, 1, 0, '{}',
        0, 0, 0, ${failCode}, ${complete}, now() + interval '1 hour')`),
  );
  return id;
}

beforeAll(async () => {
  w = await buildProfileWorld(`customer-import-confirm-${label}`);
  importerB = await signedIn(w.ta, `Importer ${label}`);
  // S15-06a (ADR 0003 M6): customer.import is usable only at all.
  importerRole = await grant(importerB.userId, 'customer.import', null, 'all');
  await w.server.app.get(PermissionCache).invalidate(w.ta, [importerB.userId]);
}, 60_000);
afterAll(async () => {
  await w?.server.app.close();
  await closeDatabase();
});
afterEach(async () => {
  if (w === undefined) return;
  await asOwnerTenant(w.ta, (client) =>
    client.query(
      `UPDATE customer_imports
      SET status = CASE WHEN status = 'running' THEN 'failed' ELSE status END,
          failure_code = CASE WHEN status = 'running' THEN 'test_cleanup' ELSE failure_code END,
          completed_at = CASE WHEN status = 'running' THEN now() ELSE completed_at END,
          confirmed_at = CASE WHEN confirmed_at IS NOT NULL
            THEN now() - interval '1 day' ELSE NULL END,
          version = version + 1, updated_at = now()
      WHERE tenant_id = $1 AND confirmed_by IS NOT NULL`,
      [w.ta],
    ),
  );
});

describe('customer import status and confirmation', () => {
  it('creator confirms with a stable job id; repeat is idempotent and status is readable', async () => {
    const { id } = await preview();
    const expectedJobId = uuidv5(`${id}/run`, uuidv5.URL);
    const first = await call('owner', 'POST', `/customers/imports/${id}/confirm`);
    expect(first.status, first.text).toBe(202);
    expect(customerImportStatusSchema.parse(JSON.parse(first.text))).toMatchObject({
      id,
      status: 'running',
    });
    const second = await call('owner', 'POST', `/customers/imports/${id}/confirm`);
    expect(second.status, second.text).toBe(202);
    expect(JSON.parse(second.text)).toEqual(JSON.parse(first.text));
    const job = await rowsIn<{ payload: Record<string, unknown> }>(
      w.ta,
      sql`SELECT payload FROM outbox_events WHERE id = ${expectedJobId}`,
    );
    expect(job).toHaveLength(1);
    expect(job[0]!.payload).toMatchObject({
      tenantId: w.ta,
      type: 'customer.import',
      version: 1,
      data: { importId: id },
    });
    const status = await call('owner', 'GET', `/customers/imports/${id}`);
    expect(status.status).toBe(200);
    expect(customerImportStatusSchema.parse(JSON.parse(status.text))).toMatchObject({
      id,
      status: 'running',
    });
  });

  it('requires customer.import and hides another creator’s import from an all-scope user', async () => {
    const { id } = await preview();
    expect((await call('saleB', 'GET', `/customers/imports/${id}`)).status).toBe(403);
    expect((await call('saleB', 'POST', `/customers/imports/${id}/confirm`)).status).toBe(403);
    const all = await signedIn(w.ta, `All importer ${label}`);
    await withTenant(w.ta, async (tx) => {
      const roleId = uuidv7();
      await tx.insert(roles).values({ id: roleId, tenantId: w.ta, name: `All import ${roleId}` });
      await tx
        .insert(rolePermissions)
        .values({ tenantId: w.ta, roleId, permissionKey: 'customer.import', scope: 'all' });
      await tx
        .insert(userBranchRoles)
        .values({ tenantId: w.ta, userId: all.userId, roleId, branchId: null });
    });
    await w.server.app.get(PermissionCache).invalidate(w.ta, [all.userId]);
    expect((await call(all, 'GET', `/customers/imports/${id}`)).status).toBe(404);
    expect((await call(all, 'POST', `/customers/imports/${id}/confirm`)).status).toBe(404);
    expect((await call('ownerT2', 'GET', `/customers/imports/${id}`)).status).toBe(404);
    expect((await call('ownerT2', 'POST', `/customers/imports/${id}/confirm`)).status).toBe(404);
  });

  it('403 when the creator’s grant moved from all to branch after the preview; 404 when malformed', async () => {
    // S15-06a (ADR 0003 M6): customer.import at branch counts as not granted.
    const { id } = await preview(importerB);
    await asOwnerTenant(w.ta, async (client) => {
      await client.query(
        "UPDATE role_permissions SET scope = 'branch' WHERE role_id = $1 AND permission_key = 'customer.import'",
        [importerRole],
      );
      await client.query('UPDATE user_branch_roles SET branch_id = $1 WHERE role_id = $2', [
        w.B,
        importerRole,
      ]);
    });
    await w.server.app.get(PermissionCache).invalidate(w.ta, [importerB.userId]);
    const denied = await call(importerB, 'POST', `/customers/imports/${id}/confirm`);
    expect(denied.status).toBe(403);
    expect(problem(denied).code).toBe('PERMISSION_DENIED');
    const [row] = await rowsIn<{ status: string }>(
      w.ta,
      sql`SELECT status FROM customer_imports WHERE id = ${id}`,
    );
    expect(row?.status).toBe('previewed');
    expect((await call('owner', 'GET', '/customers/imports/not-a-uuid')).status).toBe(404);
    expect((await call('owner', 'POST', '/customers/imports/not-a-uuid/confirm')).status).toBe(404);
  });

  it('enforces the daily confirmation limit, one running import, and file expiry', async () => {
    const limited = await preview();
    const dailyRows: string[] = [];
    for (let i = 0; i < 3; i += 1) dailyRows.push(await insertConfirmed('failed'));
    const limitReply = await call('owner', 'POST', `/customers/imports/${limited.id}/confirm`);
    expect(limitReply.status).toBe(409);
    expect(problem(limitReply).code).toBe('IMPORT_LIMIT');

    await asOwnerTenant(w.ta, (client) =>
      client.query(
        "UPDATE customer_imports SET confirmed_at = now() - interval '1 day' WHERE tenant_id = $1 AND id = ANY($2::uuid[])",
        [w.ta, dailyRows],
      ),
    );

    const running = await preview();
    await insertConfirmed('running');
    const busy = await call('owner', 'POST', `/customers/imports/${running.id}/confirm`);
    expect(busy.status).toBe(409);
    expect(problem(busy).code).toBe('IMPORT_IN_PROGRESS');

    const expired = await preview();
    await asOwnerTenant(w.ta, (client) =>
      client.query(
        "UPDATE customer_imports SET created_at = now() - interval '2 hours', file_expires_at = now() - interval '1 second' WHERE tenant_id = $1 AND id = $2",
        [w.ta, expired.id],
      ),
    );
    const past = await call('owner', 'POST', `/customers/imports/${expired.id}/confirm`);
    expect(past.status).toBe(409);
    expect(problem(past).code).toBe('IMPORT_EXPIRED');
  });
});
