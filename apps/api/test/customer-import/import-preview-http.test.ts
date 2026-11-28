// S7-14c (US-CUS-12; permissions.md §7.8 item 2; CLAUDE.md invariants 1, 2, 7): GET
// /customers/imports/template and POST /customers/imports over real HTTP (real RLS, permissions,
// MinIO). customer.import gates both (403 before any byte is read); rows whose branch is outside
// the caller's import scope or unknown are the same branch_invalid; a phone already known is
// phone_exists with a masked phone in the answer only; the body is bounded (declared and streamed);
// at most 20 previews per spa per day. The stored row, object and purge job belong to the caller's
// tenant only. No name or phone of the file reaches the answer (except masked) or the API log.
import {
  CUSTOMER_IMPORT_HEADERS,
  customerImportPreviewSchema,
  maskPhone,
  type Permission,
} from '@spamkt/shared';
import { type SQL, sql } from 'drizzle-orm';
import { request as httpRequest } from 'node:http';
import { randomInt } from 'node:crypto';
import { v5 as uuidv5, v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { rolePermissions, roles, userBranchRoles } from '../../src/db/schema/index.js';
import { PermissionCache } from '../../src/modules/rbac/permission-cache.js';
import { closeDatabase, withTenant } from '../../src/platform/db/index.js';
import { ImportStorage } from '../../src/platform/storage/import-storage.js';
import { readXlsx } from '../../src/platform/xlsx/read.js';
import { asOwnerTenant } from '../support/bare-tenant-fixture.js';
import { type SignedIn, signedIn } from '../support/session-http.js';
import {
  buildProfileWorld,
  type Key,
  PHONE_B,
  type ProfileWorld,
} from '../customer/customer-profile-fixture.js';
import { buildZip, xlsxParts } from '../xlsx/fixtures.js';

const XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const MAX = 5 * 1024 * 1024;
const NS = 'xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"';
let w: ProfileWorld;
let storage: ImportStorage;
let importerB: SignedIn;
const TAG = uuidv7().slice(-8);
const names: string[] = [];
const phones: string[] = [];

interface Reply {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  text: string;
}

const inline = (text: string) =>
  `<c t="inlineStr"><is><t xml:space="preserve">${text}</t></is></c>`;
const rowXml = (cells: string, r: number) => `<row r="${r}">${cells}</row>`;
/** A workbook of the template headers and `rows` (cell texts, or raw cell XML when starting `<`). */
function workbook(rows: readonly (readonly string[])[]): Buffer {
  const header = rowXml(CUSTOMER_IMPORT_HEADERS.map((h) => inline(h)).join(''), 1);
  const data = rows
    .map((cells, i) =>
      rowXml(cells.map((c) => (c.startsWith('<') ? c : inline(c))).join(''), i + 2),
    )
    .join('');
  return buildZip(
    xlsxParts({ sheetXml: `<worksheet ${NS}><sheetData>${header}${data}</sheetData></worksheet>` }),
  );
}
/** A unique, logged-for-leaks customer name. */
function name(label: string) {
  const value = `Khach ${label} ${TAG}`;
  names.push(value);
  return value;
}
/** A random mobile number: E.164 and the national form typed in the file. */
function phone() {
  const rest = String(randomInt(100_000, 999_999));
  const e164 = `+84913${rest}`;
  phones.push(e164, `0913${rest}`);
  return { e164, national: `0913${rest}` };
}

type Who = Key | SignedIn;
const tokenOf = (who: Who) => (typeof who === 'string' ? w.actors[who].token : who.token);
const hostOf = (who: Who) => `${who === 'ownerT2' ? w.foreignHost : w.host}:${w.server.port}`;

/** Raw request as `who`: Buffer body, chosen headers; chunked when `chunks` is given. */
function upload(
  who: Who,
  body: Buffer | null,
  options: { type?: string; headers?: Record<string, string>; chunks?: Buffer[] } = {},
): Promise<Reply> {
  const host = hostOf(who);
  const headers: Record<string, string> = {
    host,
    origin: `http://${host}`,
    'sec-fetch-site': 'same-origin',
    'content-type': options.type ?? XLSX,
    authorization: `Bearer ${tokenOf(who)}`,
    ...(body === null ? {} : { 'content-length': String(body.byteLength) }),
    ...(options.chunks ? { 'transfer-encoding': 'chunked' } : {}),
    ...options.headers,
  };
  return new Promise((resolve, reject) => {
    let answered = false;
    const req = httpRequest(
      {
        host: '127.0.0.1',
        port: w.server.port,
        path: '/customers/imports',
        method: 'POST',
        headers,
      },
      (res) => {
        answered = true;
        let text = '';
        res.setEncoding('utf8');
        res.on('data', (chunk: string) => (text += chunk));
        res.on('end', () => {
          resolve({ status: res.statusCode ?? 0, headers: res.headers, text });
          req.destroy();
        });
      },
    );
    req.on('error', (error) => {
      if (!answered) reject(error);
    });
    if (options.chunks) {
      // Writes until the server answers (it stops reading past the limit), never ends.
      const queue = [...options.chunks];
      const next = () => {
        while (!answered && queue.length > 0) if (!req.write(queue.shift()!)) return;
      };
      req.on('drain', next);
      next();
    } else if (body !== null && headers['content-length'] !== String(body.byteLength)) {
      req.flushHeaders();
      req.write(body); // fewer bytes than declared: the server must answer from the header alone
    } else req.end(body ?? undefined);
  });
}
const getTemplate = (who: Who) =>
  new Promise<{ status: number; headers: Reply['headers']; body: Buffer }>((resolve, reject) => {
    const host = hostOf(who);
    const req = httpRequest(
      {
        host: '127.0.0.1',
        port: w.server.port,
        path: '/customers/imports/template',
        method: 'GET',
        headers: { host, authorization: `Bearer ${tokenOf(who)}` },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () =>
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks),
          }),
        );
      },
    );
    req.on('error', reject);
    req.end();
  });

const rowsIn = async <T extends Record<string, unknown>>(tenantId: string, query: SQL) =>
  withTenant(tenantId, async (tx) => (await tx.execute<T>(query)).rows);
const importCount = async (tenantId: string, by?: string) =>
  (
    await rowsIn<{ n: number }>(
      tenantId,
      by === undefined
        ? sql`SELECT count(*)::int AS "n" FROM customer_imports`
        : sql`SELECT count(*)::int AS "n" FROM customer_imports WHERE created_by = ${by}`,
    )
  )[0]!.n;
const problem = (reply: Reply) => JSON.parse(reply.text) as { code?: string; detail?: string };
function preview(reply: Reply) {
  expect(reply.status, reply.text).toBe(201);
  return customerImportPreviewSchema.parse(JSON.parse(reply.text));
}
const storedRow = async (tenantId: string, id: string) =>
  (
    await rowsIn<{
      status: string;
      fileKey: string;
      branchIds: string[];
      errors: unknown;
      valid: number;
      duplicate: number;
      invalid: number;
      createdBy: string;
      fileBytes: number;
      rowCount: number;
      ttl: boolean;
    }>(
      tenantId,
      sql`SELECT status, file_key AS "fileKey", branch_ids::text[] AS "branchIds", errors,
        preview_valid AS "valid", preview_duplicate AS "duplicate", preview_invalid AS "invalid",
        created_by::text AS "createdBy", file_bytes AS "fileBytes", row_count AS "rowCount",
        file_expires_at = created_at + interval '168 hours' AS "ttl"
      FROM customer_imports WHERE id = ${id}`,
    )
  )[0];

/** A new user of tenant A holding only `permission` at `scope`, assigned at `branchId`. */
async function grantee(
  label: string,
  permission: Permission,
  scope: 'all' | 'branch',
  branchId: string | null,
) {
  const who = await signedIn(w.ta, label);
  const roleId = uuidv7();
  await withTenant(w.ta, async (tx) => {
    await tx.insert(roles).values({ id: roleId, tenantId: w.ta, name: `Import ${roleId}` });
    await tx
      .insert(rolePermissions)
      .values({ tenantId: w.ta, roleId, permissionKey: permission, scope });
    await tx
      .insert(userBranchRoles)
      .values({ tenantId: w.ta, userId: who.userId, roleId, branchId });
  });
  await w.server.app.get(PermissionCache).invalidate(w.ta, [who.userId]);
  return { who, roleId };
}

beforeAll(async () => {
  w = await buildProfileWorld('customer-import');
  storage = w.server.app.get(ImportStorage);
  ({ who: importerB } = await grantee('Importer B', 'customer.import', 'branch', w.B));
}, 60_000);
afterAll(async () => {
  await w?.server.app.close();
  await closeDatabase();
});

describe('POST /customers/imports', () => {
  it('owner (all), 3 valid rows: 201, previewed row, stored object, purge job', async () => {
    const file = workbook([
      [name('a1'), phone().national, '28/02/1990', 'Nữ', '', 'Branch B'],
      [name('a2'), '', '', '', 'Alpha', 'branch c'],
      [name('a3'), phone().national, '', 'Nam', '', 'Branch C'],
    ]);
    const body = preview(await upload('owner', file));
    expect(body).toMatchObject({
      status: 'previewed',
      rowCount: 3,
      valid: 3,
      duplicate: 0,
      invalid: 0,
      errors: [],
    });
    const row = await storedRow(w.ta, body.id);
    expect(row).toMatchObject({
      status: 'previewed',
      fileKey: `tenants/${w.ta}/imports/${body.id}.xlsx`,
      valid: 3,
      createdBy: w.actors.owner.userId,
      fileBytes: file.byteLength,
      rowCount: 3,
      ttl: true,
      errors: [],
    });
    expect([...row!.branchIds].sort()).toEqual([w.B, w.C].sort());
    expect(Buffer.from((await storage.getObject(w.ta, row!.fileKey))!)).toEqual(file);
    const jobId = uuidv5(`${body.id}/purge`, uuidv5.URL);
    const jobs = await rowsIn<{ payload: Record<string, unknown> }>(
      w.ta,
      sql`SELECT payload FROM outbox_events WHERE id = ${jobId}`,
    );
    expect(jobs).toHaveLength(1);
    expect(jobs[0]!.payload).toMatchObject({
      tenantId: w.ta,
      type: 'customer.file_purge',
      version: 1,
      data: { kind: 'import', id: body.id },
    });
    // No customer is written by a preview, and no customer.created audit.
    expect(
      await rowsIn(w.ta, sql`SELECT 1 FROM customers WHERE full_name LIKE ${`%${TAG}`}`),
    ).toEqual([]);
  });

  it('sale (no customer.import): 403 on POST and template, no row', async () => {
    const before = await importCount(w.ta, w.actors.saleB.userId);
    const reply = await upload('saleB', workbook([[name('s1'), '', '', '', '', 'Branch B']]));
    expect(reply.status).toBe(403);
    expect(problem(reply).code).toBe('PERMISSION_DENIED');
    expect((await getTemplate('saleB')).status).toBe(403);
    expect(await importCount(w.ta, w.actors.saleB.userId)).toBe(before);
  });

  it('importer with customer.import branch at B: a row at C or an unknown branch is branch_invalid', async () => {
    const body = preview(
      await upload(
        importerB,
        workbook([
          [name('m1'), '', '', '', '', 'Branch B'],
          [name('m2'), '', '', '', '', 'Branch C'],
          [name('m3'), '', '', '', '', `Nowhere ${TAG}`],
        ]),
      ),
    );
    expect(body).toMatchObject({ valid: 1, duplicate: 0, invalid: 2 });
    expect(body.errors).toEqual([
      { row: 3, code: 'branch_invalid' },
      { row: 4, code: 'branch_invalid' },
    ]);
    expect((await storedRow(w.ta, body.id))!.branchIds).toEqual([w.B]);
  });

  it('revoked: a grant removed after login (cache cleared) is 403', async () => {
    const { who, roleId } = await grantee('Revoked', 'customer.import', 'all', null);
    expect((await getTemplate(who)).status).toBe(200);
    await asOwnerTenant(w.ta, (client) =>
      client.query('DELETE FROM user_branch_roles WHERE role_id = $1', [roleId]),
    );
    await w.server.app.get(PermissionCache).invalidate(w.ta, [who.userId]);
    const reply = await upload(who, workbook([[name('r1'), '', '', '', '', 'Branch B']]));
    expect(reply.status).toBe(403);
    expect((await getTemplate(who)).status).toBe(403);
    expect(await importCount(w.ta, who.userId)).toBe(0);
  });

  it("another tenant's owner: only its own row; the first tenant's rows are untouched", async () => {
    const before = await rowsIn(
      w.ta,
      sql`SELECT id, status, version FROM customer_imports ORDER BY id`,
    );
    const body = preview(
      await upload(
        'ownerT2',
        workbook([
          [name('t2'), '', '', '', '', 'Foreign'],
          [name('t3'), '', '', '', '', 'Branch B'],
        ]),
      ),
    );
    expect(body).toMatchObject({ valid: 1, invalid: 1 });
    expect(body.errors).toEqual([{ row: 3, code: 'branch_invalid' }]);
    expect(await storedRow(w.tb, body.id)).toMatchObject({ createdBy: w.actors.ownerT2.userId });
    expect(await storedRow(w.ta, body.id)).toBeUndefined();
    expect(
      await rowsIn(w.ta, sql`SELECT id, status, version FROM customer_imports ORDER BY id`),
    ).toEqual(before);
    expect(await storage.getObject(w.tb, `tenants/${w.tb}/imports/${body.id}.xlsx`)).toBeDefined();
  });

  it('a known phone is phone_exists (masked in the answer only); a repeat in the file is phone_duplicate_file', async () => {
    const q = phone();
    const known = `0${PHONE_B.slice(3)}`;
    phones.push(known);
    const body = preview(
      await upload(
        'owner',
        workbook([
          [name('p1'), known, '', '', '', 'Branch B'],
          [name('p2'), q.national, '', '', '', 'Branch B'],
          [name('p3'), q.national, '', '', '', 'Branch C'],
        ]),
      ),
    );
    expect(body).toMatchObject({ valid: 1, duplicate: 2, invalid: 0 });
    expect(body.errors).toEqual([
      { row: 2, code: 'phone_exists', phoneMasked: maskPhone(PHONE_B) },
      { row: 4, code: 'phone_duplicate_file' },
    ]);
    const row = await storedRow(w.ta, body.id);
    expect(row!.errors).toEqual([
      { row: 2, code: 'phone_exists' },
      { row: 4, code: 'phone_duplicate_file' },
    ]);
    expect(row!.branchIds).toEqual([w.B]);
  });

  it('Content-Length over 5 MiB: 422 file_too_large without reading, nothing stored', async () => {
    const before = await importCount(w.ta);
    const reply = await upload('owner', Buffer.alloc(1024), {
      headers: { 'content-length': '6000000' },
    });
    expect(reply.status).toBe(422);
    expect(problem(reply)).toMatchObject({ code: 'IMPORT_FILE_INVALID', detail: 'file_too_large' });
    expect(await importCount(w.ta)).toBe(before);
  });

  it('a chunked body over 5 MiB without a length: 422 file_too_large', async () => {
    const before = await importCount(w.ta);
    const chunk = Buffer.alloc(64 * 1024, 1);
    const chunks = Array.from({ length: MAX / chunk.byteLength + 8 }, () => chunk);
    const reply = await upload('owner', null, { chunks });
    expect(reply.status).toBe(422);
    expect(problem(reply)).toMatchObject({ code: 'IMPORT_FILE_INVALID', detail: 'file_too_large' });
    expect(await importCount(w.ta)).toBe(before);
  });

  it('Content-Type application/json: 422 content_type', async () => {
    const reply = await upload('owner', Buffer.from('{}'), { type: 'application/json' });
    expect(reply.status).toBe(422);
    expect(problem(reply)).toMatchObject({ code: 'IMPORT_FILE_INVALID', detail: 'content_type' });
  });

  it('another media type is still the same-origin 415; a foreign origin is 403', async () => {
    const file = workbook([[name('o1'), '', '', '', '', 'Branch B']]);
    expect((await upload('owner', file, { type: 'text/plain' })).status).toBe(415);
    const foreign = await upload('owner', file, { headers: { origin: 'http://evil.example' } });
    expect(foreign.status).toBe(403);
    expect(problem(foreign).code).toBe('FORBIDDEN');
  });

  it('an empty body is not_xlsx; a formula cell at C3 is formula@R3C3 (no cell text)', async () => {
    const empty = await upload('owner', Buffer.alloc(0));
    expect(empty.status).toBe(422);
    expect(problem(empty)).toMatchObject({ code: 'IMPORT_FILE_INVALID', detail: 'not_xlsx' });
    const secret = name('f1');
    const reply = await upload(
      'owner',
      workbook([
        [name('f0'), '', '', '', '', 'Branch B'],
        [secret, '', '<c><f>TODAY()</f><v>1</v></c>', '', '', 'Branch B'],
      ]),
    );
    expect(reply.status).toBe(422);
    expect(problem(reply)).toMatchObject({ code: 'IMPORT_FILE_INVALID', detail: 'formula@R3C3' });
    expect(reply.text).not.toContain(secret);
  });

  it('GET template (owner): 200, xlsx attachment, no-store, the headers and no row', async () => {
    const reply = await getTemplate('owner');
    expect(reply.status).toBe(200);
    expect(reply.headers['content-type']).toBe(XLSX);
    expect(reply.headers['content-disposition']).toBe('attachment; filename="mau-nhap-khach.xlsx"');
    expect(reply.headers['cache-control']).toBe('private, no-store, max-age=0');
    const { rows } = await readXlsx(new Uint8Array(reply.body), {
      headers: CUSTOMER_IMPORT_HEADERS,
    });
    expect(rows).toEqual([]);
  });

  it('the API log carries no name or phone of any uploaded file', () => {
    const log = w.logs.join('\n');
    for (const value of [...names, ...phones, PHONE_B]) expect(log).not.toContain(value);
  });

  it('the 21st preview of the day is 409 IMPORT_LIMIT, nothing stored', async () => {
    const today = await importCount(w.ta);
    await withTenant(w.ta, async (tx) => {
      for (let i = today; i < 20; i += 1) {
        const id = uuidv7();
        await tx.execute(sql`INSERT INTO customer_imports (id, tenant_id, created_by, file_key,
            file_bytes, row_count, branch_ids, preview_valid, preview_duplicate, preview_invalid,
            file_expires_at)
          VALUES (${id}, ${w.ta}, ${w.actors.owner.userId}, ${`tenants/${w.ta}/imports/${id}.xlsx`},
            1, 0, '{}', 0, 0, 0, now() + interval '1 hour')`);
      }
    });
    const reply = await upload('owner', workbook([[name('l1'), '', '', '', '', 'Branch B']]));
    expect(reply.status).toBe(409);
    expect(problem(reply).code).toBe('IMPORT_LIMIT');
    expect(await importCount(w.ta)).toBe(Math.max(today, 20));
  });
});
