// S13-08c (erd.md §18; permissions.md §7.12; CLAUDE.md invariants 1, 2, 7, 8): the service package
// import over real HTTP (real RLS, permissions, MinIO). Every route needs booking.settings `all`
// (a branch manager and a chat-only user: 403, before any byte of the body is read; the
// template too); status and
// confirm are creator-only (another admin, another tenant: 404). A preview stores the file, a row
// and a purge job and applies nothing; confirm applies every clean package in one transaction (or
// none), once (double and parallel confirms answer the stored status). No package name or cell
// text reaches an answer, an audit row or the API log: only row numbers, codes and counts.
// The pure planner (row codes and precedence, group rules, package cap, counts) is covered at the
// end of the file, without a DB.
import type { AddressInfo } from 'node:net';
import { request as httpRequest } from 'node:http';
import { createLogger } from '@spamkt/logger';
import {
  SERVICE_PACKAGE_IMPORT_HEADERS,
  SERVICE_PACKAGE_MAX,
  type ServicePackageImportStatus,
  servicePackageImportPreviewSchema,
  servicePackageImportStatusSchema,
} from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { v5 as uuidv5, v7 as uuidv7 } from 'uuid';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createApp } from '../../src/app.module.js';
import { branches, rolePermissions, roles, userBranchRoles } from '../../src/db/schema/index.js';
import {
  type PackageImportContext,
  planPackageImport,
} from '../../src/modules/booking/service-packages/package-import-rows.js';
import { importKey } from '../../src/modules/customer/import/import-rows.js';
import { seedSystemRoles } from '../../src/modules/rbac/seed-system-roles.js';
import { closeDatabase, withTenant } from '../../src/platform/db/index.js';
import { ImportStorage } from '../../src/platform/storage/import-storage.js';
import { readXlsx, type XlsxCell, type XlsxRow } from '../../src/platform/xlsx/read.js';
import { asOwnerTenant } from '../support/bare-tenant-fixture.js';
import { send } from '../support/http.js';
import {
  codeOf,
  config,
  json,
  type Server,
  type SignedIn,
  signedIn,
} from '../support/session-http.js';
import { createTestTenant } from '../support/tenant-fixture.js';
import { buildZip, xlsxParts } from '../xlsx/fixtures.js';

const XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const MAX = 5 * 1024 * 1024;
const NS = 'xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"';
const BASE = '/service-packages/imports';

describe('service package import', () => {
  type Key = 'owner' | 'owner2' | 'mgrA' | 'chatOnly' | 'ownerT2' | 'ownerC';
  const MARKER = `Bi mat ${uuidv7().slice(-8)}`;
  const logs: string[] = [];
  let server: Server;
  let ta: string;
  let tb: string;
  let tc: string;
  let actors: Record<Key, SignedIn>;
  const hostOf: Record<string, string> = {};
  const HOST = {
    a: `pimp-${uuidv7()}.spa.localhost`,
    b: `pimp-b-${uuidv7()}.spa.localhost`,
    c: `pimp-c-${uuidv7()}.spa.localhost`,
  };
  const tenantHost = (key: Key) =>
    key === 'ownerT2' ? HOST.b : key === 'ownerC' ? HOST.c : HOST.a;
  const tenantOf = (key: Key) => (key === 'ownerT2' ? tb : key === 'ownerC' ? tc : ta);
  const suffix = () => uuidv7().slice(-8);
  const unique = (label: string) => `${label} ${suffix()}`;

  const call = (key: Key, method: string, path: string, body?: unknown) =>
    send(server.port, method, `${tenantHost(key)}:${server.port}`, path, {
      lines: [['authorization', `Bearer ${actors[key].token}`]],
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const upload = (key: Key, body: Buffer, type = XLSX) =>
    send(server.port, 'POST', `${tenantHost(key)}:${server.port}`, BASE, {
      body,
      headers: { 'content-type': type },
      lines: [['authorization', `Bearer ${actors[key].token}`]],
    });
  /** A chunked upload that never declares its length: the server must stop at the limit. */
  const streamed = (key: Key, chunks: Buffer[]) =>
    new Promise<{ status: number; text: string }>((resolve, reject) => {
      const host = `${tenantHost(key)}:${server.port}`;
      let answered = false;
      const req = httpRequest(
        {
          host: '127.0.0.1',
          port: server.port,
          path: BASE,
          method: 'POST',
          headers: {
            host,
            origin: `http://${host}`,
            'sec-fetch-site': 'same-origin',
            'content-type': XLSX,
            authorization: `Bearer ${actors[key].token}`,
            'transfer-encoding': 'chunked',
          },
        },
        (res) => {
          answered = true;
          let text = '';
          res.setEncoding('utf8');
          res.on('data', (chunk: string) => (text += chunk));
          res.on('end', () => {
            resolve({ status: res.statusCode ?? 0, text });
            req.destroy();
          });
        },
      );
      req.on('error', (error) => {
        if (!answered) reject(error);
      });
      const queue = [...chunks];
      const next = () => {
        while (!answered && queue.length > 0) if (!req.write(queue.shift()!)) return;
      };
      req.on('drain', next);
      next();
    });

  const inline = (text: string) =>
    `<c t="inlineStr"><is><t xml:space="preserve">${text}</t></is></c>`;
  const rowXml = (cells: string, r: number) => `<row r="${r}">${cells}</row>`;
  /** A workbook of `headers` and `rows` (cell texts, or raw cell XML when starting `<`). */
  function workbook(
    rows: readonly (readonly string[])[],
    headers: readonly string[] = SERVICE_PACKAGE_IMPORT_HEADERS,
  ): Buffer {
    const head = rowXml(headers.map((h) => inline(h)).join(''), 1);
    const data = rows
      .map((cells, i) =>
        rowXml(cells.map((c) => (c.startsWith('<') ? c : inline(c))).join(''), i + 2),
      )
      .join('');
    return buildZip(
      xlsxParts({ sheetXml: `<worksheet ${NS}><sheetData>${head}${data}</sheetData></worksheet>` }),
    );
  }

  const problemOf = (text: string) => json(text) as { code?: string; detail?: string };
  async function previewOf(key: Key, file: Buffer) {
    const reply = await upload(key, file);
    expect(reply.status, reply.text).toBe(201);
    return servicePackageImportPreviewSchema.parse(json(reply.text));
  }
  const confirm = (key: Key, id: string) => call(key, 'POST', `${BASE}/${id}/confirm`, {});
  const statusOf = (reply: { text: string }): ServicePackageImportStatus =>
    servicePackageImportStatusSchema.parse(json(reply.text));
  const query = <T extends Record<string, unknown>>(tenantId: string, q: ReturnType<typeof sql>) =>
    withTenant(tenantId, async (tx) => (await tx.execute<T>(q)).rows);
  const rowOf = async (id: string) =>
    (
      await query<{
        status: string;
        fileKey: string;
        errors: unknown[];
        ttl: boolean;
        version: number;
        deleted: boolean;
        errorBytes: number;
      }>(
        ta,
        sql`SELECT status, file_key AS "fileKey", errors, version,
          file_expires_at = created_at + interval '168 hours' AS "ttl",
          file_deleted_at IS NOT NULL AS "deleted", octet_length(errors::text) AS "errorBytes"
        FROM service_package_imports WHERE id = ${id}`,
      )
    )[0];
  const packagesNamed = (tenantId: string, name: string) =>
    query<{
      id: string;
      name: string;
      description: string | null;
      price: number | null;
      status: string;
      version: number;
      kind: string;
      validDays: number | null;
      items: { serviceId: string; sessions: number | null }[];
    }>(
      tenantId,
      sql`SELECT p.id::text AS "id", p.name, p.description,
        p.reference_price_vnd::float8 AS "price", p.status, p.version,
        p.kind, p.valid_days AS "validDays",
        coalesce((SELECT json_agg(json_build_object('serviceId', i.service_id::text,
          'sessions', i.sessions_included) ORDER BY i.service_id)
          FROM service_package_items i WHERE i.package_id = p.id), '[]'::json) AS "items"
      FROM service_packages p WHERE lower(p.name) = lower(${name})`,
    );
  const importAudits = (id: string) =>
    query<{ after: Record<string, unknown> }>(
      ta,
      sql`SELECT after FROM audit_logs
        WHERE action = 'booking.package_catalog_imported' AND object_id = ${id}`,
    );
  async function service(key: Key = 'owner', name = unique('Dich vu')) {
    const reply = await call(key, 'POST', '/services', { name, durationMinutes: 60 });
    expect(reply.status, reply.text).toBe(201);
    return { id: json(reply.text).id as string, name };
  }
  async function archiveService(id: string) {
    const reply = await call('owner', 'PATCH', `/services/${id}`, {
      version: 1,
      status: 'archived',
    });
    expect(reply.status, reply.text).toBe(200);
  }
  async function packageViaApi(name: string, serviceId: string) {
    const reply = await call('owner', 'POST', '/service-packages', {
      name,
      items: [{ serviceId, sessionsIncluded: 2 }],
    });
    expect(reply.status, reply.text).toBe(201);
    return json(reply.text) as { id: string; version: number };
  }
  async function customRole(tenantId: string, grants: ['chat.view', 'all'][]) {
    const id = uuidv7();
    await withTenant(tenantId, async (tx) => {
      await tx.insert(roles).values({ id, tenantId, name: `Vai ${id}` });
      await tx
        .insert(rolePermissions)
        .values(
          grants.map(([permissionKey, scope]) => ({ tenantId, roleId: id, permissionKey, scope })),
        );
    });
    return id;
  }

  beforeAll(async () => {
    [ta, tb, tc] = [await createTestTenant(), await createTestTenant(), await createTestTenant()];
    Object.assign(hostOf, { [HOST.a]: ta, [HOST.b]: tb, [HOST.c]: tc });
    const keys: Key[] = ['owner', 'owner2', 'mgrA', 'chatOnly', 'ownerT2', 'ownerC'];
    const entries: [Key, SignedIn][] = [];
    for (const key of keys) entries.push([key, await signedIn(tenantOf(key), `Staff ${key}`)]);
    actors = Object.fromEntries(entries) as Record<Key, SignedIn>;
    const A = uuidv7();
    await withTenant(ta, (tx) =>
      tx.insert(branches).values([{ id: A, tenantId: ta, name: 'Branch A' }]),
    );
    const chatOnly = await customRole(ta, [['chat.view', 'all']]);
    await withTenant(ta, async (tx) => {
      const ids = await seedSystemRoles(tx, ta);
      const plan: [Key, string, string | null][] = [
        ['owner', ids.owner, null],
        ['owner2', ids.owner, null],
        ['mgrA', ids.manager, A],
        ['chatOnly', chatOnly, null],
      ];
      for (const [key, roleId, branchId] of plan)
        await tx
          .insert(userBranchRoles)
          .values({ tenantId: ta, userId: actors[key].userId, roleId, branchId });
    });
    for (const [tenantId, key] of [
      [tb, 'ownerT2'],
      [tc, 'ownerC'],
    ] as const) {
      await withTenant(tenantId, async (tx) => {
        await tx.insert(branches).values({ id: uuidv7(), tenantId, name: 'Other' });
        const ids = await seedSystemRoles(tx, tenantId);
        await tx
          .insert(userBranchRoles)
          .values({ tenantId, userId: actors[key].userId, roleId: ids.owner, branchId: null });
      });
    }
    const app = await createApp(
      config,
      createLogger('debug', { write: (line: string) => void logs.push(line) }),
      [],
      {
        tenantResolver: {
          resolve: async (req) => hostOf[(req.headers.host ?? '').split(':')[0]!] ?? ta,
        },
      },
    );
    await app.listen(0, '127.0.0.1');
    server = { app, port: (app.getHttpServer().address() as AddressInfo).port };
  }, 60_000);
  afterAll(async () => {
    await server?.app.close();
    await closeDatabase();
  });
  afterEach(() => vi.restoreAllMocks());

  describe('permissions on all four routes (scope all)', () => {
    it('no permission and branch scope: 403 without reading the body; other tenant and other admin: 404; owner 2xx', async () => {
      const svc = await service();
      const name = unique('Goi quyen');
      const file = workbook([[name, '', '', svc.name, '2']]);
      for (const key of ['chatOnly', 'mgrA'] as const) {
        // A JSON content type would be 422 content_type had the body been read: 403 comes first.
        expect(codeOf(await upload(key, Buffer.from('{}'), 'application/json')), key).toBe(
          '403 PERMISSION_DENIED',
        );
        expect(codeOf(await call(key, 'GET', `${BASE}/template`)), key).toBe(
          '403 PERMISSION_DENIED',
        );
        expect(codeOf(await call(key, 'GET', `${BASE}/${uuidv7()}`)), key).toBe(
          '403 PERMISSION_DENIED',
        );
        expect(codeOf(await confirm(key, uuidv7())), key).toBe('403 PERMISSION_DENIED');
      }
      const before = await query<{ n: number }>(
        ta,
        sql`SELECT count(*)::int AS "n" FROM service_package_imports`,
      );

      const { id } = await previewOf('owner', file);
      expect((await call('owner', 'GET', `${BASE}/${id}`)).status).toBe(200);
      for (const key of ['owner2', 'ownerT2'] as const) {
        expect(codeOf(await call(key, 'GET', `${BASE}/${id}`)), key).toBe('404 NOT_FOUND');
        expect(codeOf(await confirm(key, id)), key).toBe('404 NOT_FOUND');
      }
      expect(codeOf(await call('owner', 'GET', `${BASE}/not-a-uuid`))).toBe('404 NOT_FOUND');
      expect(codeOf(await confirm('owner', 'not-a-uuid'))).toBe('404 NOT_FOUND');
      expect((await rowOf(id))?.status).toBe('previewed');
      const after = await query<{ n: number }>(
        ta,
        sql`SELECT count(*)::int AS "n" FROM service_package_imports`,
      );
      expect(after[0]!.n).toBe(before[0]!.n + 1);
      expect((await confirm('owner', id)).status).toBe(200);
    });
  });

  describe('template', () => {
    it('is a headers-only workbook named mau-nhap-goi-dich-vu.xlsx, never cached', async () => {
      const reply = await send(server.port, 'GET', `${HOST.a}:${server.port}`, `${BASE}/template`, {
        lines: [['authorization', `Bearer ${actors.owner.token}`]],
        headers: { accept: XLSX },
      });
      expect(reply.status).toBe(200);
      expect(reply.headers['content-type']).toBe(XLSX);
      expect(reply.headers['content-disposition']).toContain('mau-nhap-goi-dich-vu.xlsx');
      expect(reply.headers['cache-control']).toBe('private, no-store, max-age=0');
    });
  });

  describe('preview', () => {
    it('stores a previewed row, the private object and a purge job; applies nothing', async () => {
      const [s1, s2] = [await service(), await service()];
      const name = `${MARKER} ${suffix()}`;
      const file = workbook([
        [name, 'Mô tả', '1.500.000', s1.name, '5'],
        [name, '', '', s2.name, '3'],
        [unique('Goi loi'), '', '', 'Khong co dich vu', '1'],
      ]);
      const body = await previewOf('owner', file);
      expect(body).toMatchObject({
        status: 'previewed',
        rowCount: 3,
        valid: 2,
        duplicate: 0,
        invalid: 1,
        errors: [{ row: 4, code: 'service_not_found' }],
      });
      const row = await rowOf(body.id);
      expect(row).toMatchObject({
        status: 'previewed',
        fileKey: `tenants/${ta}/package-imports/${body.id}.xlsx`,
        ttl: true,
        version: 1,
        deleted: false,
      });
      const storage = server.app.get(ImportStorage);
      expect(Buffer.from((await storage.getObject(ta, row!.fileKey))!)).toEqual(file);
      const jobId = uuidv5(`${body.id}/purge`, uuidv5.URL);
      const jobs = await query<{ payload: Record<string, unknown> }>(
        ta,
        sql`SELECT payload FROM outbox_events WHERE id = ${jobId}`,
      );
      expect(jobs).toHaveLength(1);
      expect(jobs[0]!.payload).toMatchObject({
        tenantId: ta,
        type: 'customer.file_purge',
        version: 1,
        data: { kind: 'package_import', id: body.id },
      });
      expect(await packagesNamed(ta, name)).toEqual([]);
      expect((await call('owner', 'GET', `${BASE}/${body.id}`)).headers['cache-control']).toBe(
        'no-store',
      );
    });

    it('refuses a formula cell with its position, never its text', async () => {
      const reply = await upload(
        'owner',
        workbook([['<c><f>1+1</f><v>2</v></c>', '', '', '', '']]),
      );
      expect(codeOf(reply)).toBe('422 IMPORT_FILE_INVALID');
      expect(problemOf(reply.text).detail).toBe('formula@R2C1');
    });

    it('refuses over 5000 rows, a wrong header, a wrong content type and an empty body', async () => {
      const many = Array.from({ length: 5001 }, () => ['G', '', '', 'S', '1']);
      expect(codeOf(await upload('owner', workbook(many)))).toBe('422 IMPORT_FILE_INVALID');
      expect(
        codeOf(
          await upload('owner', workbook([['G', '', '', 'S', '1']], ['A', 'B', 'C', 'D', 'E'])),
        ),
      ).toBe('422 IMPORT_FILE_INVALID');
      const sixth = [...SERVICE_PACKAGE_IMPORT_HEADERS.slice(0, 5), 'Sai', 'Số ngày hiệu lực'];
      const wrongSixth = await upload('owner', workbook([['G', '', '', 'S', '1']], sixth));
      expect(codeOf(wrongSixth)).toBe('422 IMPORT_FILE_INVALID');
      expect(problemOf(wrongSixth.text).detail).toBe('header_mismatch@R1C6');
      const wrongType = await upload('owner', Buffer.from('{}'), 'application/json');
      expect(problemOf(wrongType.text)).toMatchObject({
        code: 'IMPORT_FILE_INVALID',
        detail: 'content_type',
      });
      expect(codeOf(await upload('owner', Buffer.alloc(0)))).toBe('422 IMPORT_FILE_INVALID');
    });

    it('bounds the body at 5 MiB, declared and streamed', async () => {
      const declared = await upload('owner', Buffer.alloc(MAX + 1));
      expect(problemOf(declared.text)).toMatchObject({
        code: 'IMPORT_FILE_INVALID',
        detail: 'file_too_large',
      });
      const chunk = Buffer.alloc(256 * 1024);
      const stream = await streamed(
        'owner',
        Array.from({ length: 24 }, () => chunk),
      );
      expect(stream.status).toBe(422);
      expect(JSON.parse(stream.text)).toMatchObject({
        code: 'IMPORT_FILE_INVALID',
        detail: 'file_too_large',
      });
    });

    it('keeps at most 500 errors, within 256 KB, and no cell text in the answer or the log', async () => {
      const rows = Array.from({ length: 600 }, (_, i) => [
        `${MARKER} ${i}`,
        '',
        '',
        'Khong co',
        '1',
      ]);
      const reply = await upload('owner', workbook(rows));
      expect(reply.status, reply.text).toBe(201);
      const body = servicePackageImportPreviewSchema.parse(json(reply.text));
      expect(body).toMatchObject({ rowCount: 600, valid: 0, invalid: 600 });
      expect(body.errors).toHaveLength(500);
      const row = await rowOf(body.id);
      expect(row!.errors).toHaveLength(500);
      expect(row!.errorBytes).toBeLessThanOrEqual(262_144);
      expect(reply.text).not.toContain(MARKER);
      expect(logs.join('\n')).not.toContain(MARKER);
    });

    it('answers 409 IMPORT_LIMIT on the 21st preview of a day, and cleans up a lost race', async () => {
      const fill = (n: number) =>
        asOwnerTenant(tc, (client) =>
          client.query(
            `INSERT INTO service_package_imports (id, tenant_id, created_by, file_key, file_bytes,
              row_count, preview_valid, preview_duplicate, preview_invalid, file_expires_at)
            SELECT g, $1::uuid, $2::uuid, 'tenants/' || $1::text || '/package-imports/' || g::text
              || '.xlsx', 1, 0, 0, 0, 0, now() + interval '7 days'
            FROM (SELECT gen_random_uuid() AS g FROM generate_series(1, $3::int)) s`,
            [tc, actors.ownerC.userId, n],
          ),
        );
      await fill(19);
      // The 20th preview lands between the first limit check and the write: 409 and no object.
      const storage = server.app.get(ImportStorage);
      const put = storage.putObject.bind(storage);
      const del = vi.spyOn(ImportStorage.prototype, 'deleteObject');
      let racedKey = '';
      vi.spyOn(ImportStorage.prototype, 'putObject').mockImplementationOnce(
        async (tenantId, key, bytes) => {
          racedKey = key;
          await fill(1);
          return put(tenantId, key, bytes);
        },
      );
      const raced = await upload('ownerC', workbook([]));
      expect(codeOf(raced)).toBe('409 IMPORT_LIMIT');
      expect(del).toHaveBeenCalledWith(tc, racedKey);
      expect(await storage.getObject(tc, racedKey)).toBeUndefined();
      expect(codeOf(await upload('ownerC', workbook([])))).toBe('409 IMPORT_LIMIT');
    });

    it('answers 503 and stores nothing when the object store is down', async () => {
      const before = await query<{ n: number }>(
        ta,
        sql`SELECT count(*)::int AS "n" FROM service_package_imports`,
      );
      vi.spyOn(ImportStorage.prototype, 'putObject').mockRejectedValueOnce(
        Object.assign(new Error('down'), { status: 503 }),
      );
      const reply = await upload('owner', workbook([]));
      expect(reply.status).toBeGreaterThanOrEqual(500);
      const after = await query<{ n: number }>(
        ta,
        sql`SELECT count(*)::int AS "n" FROM service_package_imports`,
      );
      expect(after[0]!.n).toBe(before[0]!.n);
    });
  });

  describe('confirm', () => {
    it('creates packages with their lines; a repeat answers the stored status; audit holds counts only', async () => {
      const [s1, s2] = [await service(), await service()];
      const a = `${MARKER} ${suffix()}`;
      const b = unique('Goi B');
      const file = workbook([
        [a, 'Mô tả A', '1.500.000', s1.name, '5'],
        [a, '', '', s2.name, '3'],
        [b, '', '', s1.name, '1'],
        [unique('Goi sai'), '', '', 'Khong co', '1'],
      ]);
      const { id } = await previewOf('owner', file);
      const reply = await confirm('owner', id);
      expect(reply.status, reply.text).toBe(200);
      const done = statusOf(reply);
      expect(done).toMatchObject({
        id,
        status: 'completed',
        rowCount: 4,
        processedRows: 4,
        created: 2,
        updated: 0,
        invalid: 1,
        errors: [{ row: 5, code: 'service_not_found' }],
        failureCode: null,
      });
      expect(done.confirmedAt).not.toBeNull();
      expect(done.completedAt).not.toBeNull();
      const [pa] = await packagesNamed(ta, a);
      expect(pa).toMatchObject({ description: 'Mô tả A', price: 1_500_000, version: 1 });
      expect(pa!.items.map((i) => i.sessions).sort()).toEqual([3, 5]);
      expect(await packagesNamed(ta, b)).toHaveLength(1);

      const again = await confirm('owner', id);
      expect(again.status).toBe(200);
      expect(statusOf(again)).toEqual(done);
      expect(statusOf(await call('owner', 'GET', `${BASE}/${id}`))).toEqual(done);
      const audits = await importAudits(id);
      expect(audits).toEqual([
        { after: { status: 'completed', created: 2, updated: 0, invalid: 1 } },
      ]);
      expect(JSON.stringify(audits)).not.toContain(MARKER);
      expect(reply.text).not.toContain(MARKER);
      expect(logs.join('\n')).not.toContain(MARKER);
    });

    it('updates a same-name package keeping its id, replacing lines, version + 1; blank overwrites to NULL', async () => {
      const [s1, s2] = [await service(), await service()];
      const name = unique('Goi cu');
      const existing = await packageViaApi(name, s1.id);
      const typed = name.toUpperCase();
      const { id } = await previewOf('owner', workbook([[typed, '', '', s2.name, '4']]));
      const done = statusOf(await confirm('owner', id));
      expect(done).toMatchObject({ status: 'completed', created: 0, updated: 1, invalid: 0 });
      const rows = await packagesNamed(ta, name);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        id: existing.id,
        name: typed,
        description: null,
        price: null,
        status: 'active',
        version: existing.version + 1,
        items: [{ serviceId: s2.id, sessions: 4 }],
      });
    });

    it('creates a time package from a 7-column file (S31-03)', async () => {
      const svc = await service();
      const name = unique('Goi thoi gian');
      const { id } = await previewOf(
        'owner',
        workbook([[name, '', '', svc.name, '', 'Thời gian', '30']]),
      );
      const done = statusOf(await confirm('owner', id));
      expect(done).toMatchObject({ status: 'completed', created: 1, invalid: 0 });
      expect((await packagesNamed(ta, name))[0]).toMatchObject({
        kind: 'time',
        validDays: 30,
        items: [{ serviceId: svc.id, sessions: null }],
      });
    });

    it('a file of the 5-column template still applies and keeps kind and validity (S31-03)', async () => {
      const [s1, s2] = [await service(), await service()];
      const name = unique('Goi mau cu');
      const created = await call('owner', 'POST', '/service-packages', {
        name,
        kind: 'time',
        validDays: 60,
        items: [{ serviceId: s1.id, sessionsIncluded: null }],
      });
      expect(created.status, created.text).toBe(201);
      const legacy = SERVICE_PACKAGE_IMPORT_HEADERS.slice(0, 5);
      const { id } = await previewOf('owner', workbook([[name, '', '', s2.name, '']], legacy));
      const done = statusOf(await confirm('owner', id));
      expect(done).toMatchObject({ status: 'completed', updated: 1, invalid: 0 });
      expect((await packagesNamed(ta, name))[0]).toMatchObject({
        kind: 'time',
        validDays: 60,
        items: [{ serviceId: s2.id, sessions: null }],
      });
    });

    it('rejects an archived package name and an archived service, applying neither', async () => {
      const [s1, s2] = [await service(), await service()];
      const name = unique('Goi luu tru');
      const old = await packageViaApi(name, s1.id);
      const archived = await call('owner', 'PATCH', `/service-packages/${old.id}`, {
        version: old.version,
        status: 'archived',
      });
      expect(archived.status, archived.text).toBe(200);
      await archiveService(s2.id);
      const other = unique('Goi dv luu tru');
      const body = await previewOf(
        'owner',
        workbook([
          [name, '', '', s1.name, '1'],
          [other, '', '', s2.name, '1'],
        ]),
      );
      expect(body).toMatchObject({ valid: 0, invalid: 2 });
      expect(body.errors).toEqual([
        { row: 2, code: 'package_archived' },
        { row: 3, code: 'service_not_found' },
      ]);
      const done = statusOf(await confirm('owner', body.id));
      expect(done).toMatchObject({ status: 'completed', created: 0, updated: 0, invalid: 2 });
      expect((await packagesNamed(ta, name)).map((p) => p.status)).toEqual(['archived']);
      expect(await packagesNamed(ta, other)).toEqual([]);
    });

    it('a service archived between preview and confirm: its package is not applied', async () => {
      const [s1, s2] = [await service(), await service()];
      const kept = unique('Goi giu');
      const lost = unique('Goi mat');
      const { id } = await previewOf(
        'owner',
        workbook([
          [kept, '', '', s1.name, '1'],
          [lost, '', '', s2.name, '1'],
        ]),
      );
      await archiveService(s2.id);
      const done = statusOf(await confirm('owner', id));
      expect(done).toMatchObject({ status: 'completed', created: 1, invalid: 1 });
      expect(done.errors).toEqual([{ row: 3, code: 'service_not_found' }]);
      expect(await packagesNamed(ta, kept)).toHaveLength(1);
      expect(await packagesNamed(ta, lost)).toEqual([]);
    });

    it('a parallel double confirm applies once and answers the same stored status twice', async () => {
      const svc = await service();
      const name = unique('Goi song song');
      const { id } = await previewOf('owner', workbook([[name, '', '', svc.name, '2']]));
      const [x, y] = await Promise.all([confirm('owner', id), confirm('owner', id)]);
      expect([x.status, y.status]).toEqual([200, 200]);
      expect(statusOf(x)).toEqual(statusOf(y));
      expect(statusOf(x)).toMatchObject({ status: 'completed', created: 1 });
      expect(await packagesNamed(ta, name)).toHaveLength(1);
      expect(await importAudits(id)).toHaveLength(1);
    });

    it('an expired preview: 409 IMPORT_EXPIRED; a missing object: 409; a store failure: 503, row kept', async () => {
      const svc = await service();
      const make = async () =>
        previewOf('owner', workbook([[unique('Goi het han'), '', '', svc.name, '1']]));
      const expired = await make();
      await asOwnerTenant(ta, (client) =>
        client.query(
          `UPDATE service_package_imports
          SET created_at = now() - interval '2 hours', file_expires_at = now() - interval '1 second'
          WHERE tenant_id = $1 AND id = $2`,
          [ta, expired.id],
        ),
      );
      expect(codeOf(await confirm('owner', expired.id))).toBe('409 IMPORT_EXPIRED');

      // After the purge job: the row is `expired` and the file is gone; confirm is 409, not 200.
      const purged = await make();
      await asOwnerTenant(ta, (client) =>
        client.query(
          `UPDATE service_package_imports SET status = 'expired', file_deleted_at = now()
          WHERE tenant_id = $1 AND id = $2`,
          [ta, purged.id],
        ),
      );
      expect(codeOf(await confirm('owner', purged.id))).toBe('409 IMPORT_EXPIRED');

      const gone = await make();
      const storage = server.app.get(ImportStorage);
      await storage.deleteObject(ta, (await rowOf(gone.id))!.fileKey);
      expect(codeOf(await confirm('owner', gone.id))).toBe('409 IMPORT_EXPIRED');
      expect((await rowOf(gone.id))?.status).toBe('previewed');

      const flaky = await make();
      vi.spyOn(ImportStorage.prototype, 'getObject').mockRejectedValueOnce(
        Object.assign(new Error('down'), { status: 503 }),
      );
      expect((await confirm('owner', flaky.id)).status).toBeGreaterThanOrEqual(500);
      expect((await rowOf(flaky.id))?.status).toBe('previewed');
      expect((await confirm('owner', flaky.id)).status).toBe(200);
    });

    it('a name collision on insert: 409 SERVICE_PACKAGE_NAME_TAKEN, nothing applied, row stays previewed', async () => {
      const svc = await service();
      const clash = unique('Goi trung');
      const fine = unique('Goi tot');
      const { id } = await previewOf(
        'owner',
        workbook([
          [fine, '', '', svc.name, '1'],
          [clash, '', '', svc.name, '1'],
        ]),
      );
      // A trigger raises the unique violation only for this name: the race the catalogue lock
      // normally prevents, forced.
      const fn = `pimp_race_${suffix()}`;
      await asOwnerTenant(ta, async (client) => {
        await client.query(`CREATE FUNCTION public.${fn}() RETURNS trigger LANGUAGE plpgsql AS $$
          BEGIN
            RAISE EXCEPTION 'race' USING ERRCODE = '23505', CONSTRAINT = 'service_packages_name_key';
          END $$`);
        await client.query(
          `CREATE TRIGGER ${fn} BEFORE INSERT ON public.service_packages
          FOR EACH ROW WHEN (NEW.name = '${clash}') EXECUTE FUNCTION public.${fn}()`,
        );
      });
      try {
        expect(codeOf(await confirm('owner', id))).toBe('409 SERVICE_PACKAGE_NAME_TAKEN');
      } finally {
        await asOwnerTenant(ta, async (client) => {
          await client.query(`DROP TRIGGER ${fn} ON public.service_packages`);
          await client.query(`DROP FUNCTION public.${fn}()`);
        });
      }
      expect((await rowOf(id))?.status).toBe('previewed');
      expect(await packagesNamed(ta, fine)).toEqual([]);
      expect(await packagesNamed(ta, clash)).toEqual([]);
      expect(await importAudits(id)).toEqual([]);
    });

    it('the stored file is the one applied: it reads back as the previewed rows', async () => {
      const svc = await service();
      const file = workbook([[unique('Goi doc lai'), '', '', svc.name, '1']]);
      const { id } = await previewOf('owner', file);
      const bytes = await server.app.get(ImportStorage).getObject(ta, (await rowOf(id))!.fileKey);
      const { rows } = await readXlsx(bytes!, { headers: SERVICE_PACKAGE_IMPORT_HEADERS });
      expect(rows).toHaveLength(1);
    });
  });
});

const S1 = '0198b0f0-0000-7000-8000-0000000000a1';
const S2 = '0198b0f0-0000-7000-8000-0000000000a2';
const S3 = '0198b0f0-0000-7000-8000-0000000000a3';
const S4 = '0198b0f0-0000-7000-8000-0000000000a4';
const S5 = '0198b0f0-0000-7000-8000-0000000000a5';
const S6 = '0198b0f0-0000-7000-8000-0000000000a6';
const AMBIG = '';
const services = new Map<string, string>([
  [importKey('Massage'), S1],
  [importKey('Facial'), S2],
  [importKey('Gội đầu'), S3],
  [importKey('Tẩy tế bào chết'), S4],
  [importKey('Đắp mặt nạ'), S5],
  [importKey('Waxing'), S6],
  [importKey('Trùng tên'), AMBIG],
]);
const base: PackageImportContext = { services, packages: [], activeCount: 0 };
const ctxWith = (extra: Partial<PackageImportContext>): PackageImportContext => ({
  ...base,
  ...extra,
});

type Fields = {
  name?: string;
  description?: string;
  price?: string;
  service?: string;
  sessions?: string;
  kind?: string;
  days?: string;
};
const cell = (value: string | undefined): XlsxCell =>
  value === undefined || value === '' ? { text: '', kind: 'empty' } : { text: value, kind: 'text' };
const row = (fields: Fields = {}, rowNumber = 2): XlsxRow => {
  const f = {
    name: 'Gói thư giãn',
    description: '',
    price: '',
    service: 'Massage',
    sessions: '5',
    kind: '',
    days: '',
    ...fields,
  };
  return {
    rowNumber,
    cells: [f.name, f.description, f.price, f.service, f.sessions, f.kind, f.days].map(cell),
  };
};
const rowsOf = (list: Fields[]): XlsxRow[] => list.map((f, i) => row(f, i + 2));
const codes = (list: Fields[], ctx = base) =>
  planPackageImport(rowsOf(list), ctx).entries.map((e) => e.code);

describe('planPackageImport: one clean package', () => {
  it('builds a new package with its lines, nulls for blank description and price', () => {
    const plan = planPackageImport(
      rowsOf([
        { service: 'Massage', sessions: '5' },
        { service: 'Facial', sessions: '3' },
      ]),
      base,
    );
    expect(plan.entries).toEqual([{ row: 2 }, { row: 3 }]);
    expect(plan.packages).toEqual([
      {
        key: importKey('Gói thư giãn'),
        name: 'Gói thư giãn',
        description: null,
        price: null,
        kind: 'sessions',
        validDays: null,
        items: [
          { serviceId: S1, sessionsIncluded: 5 },
          { serviceId: S2, sessionsIncluded: 3 },
        ],
      },
    ]);
    expect(plan.counts).toEqual({ valid: 2, duplicate: 0, invalid: 0 });
  });

  it('takes the first non-blank description and price from any row of the group', () => {
    const plan = planPackageImport(
      rowsOf([
        { service: 'Massage' },
        { service: 'Facial', description: 'Mô tả', price: '1.500.000' },
        { service: 'Gội đầu', description: 'Mô tả', price: '1500000' },
      ]),
      base,
    );
    expect(plan.packages[0]).toMatchObject({ description: 'Mô tả', price: 1_500_000 });
    expect(plan.counts.valid).toBe(3);
  });

  it('skips all-empty rows and keeps the real sheet row numbers', () => {
    const rows = [row({}, 2), { rowNumber: 3, cells: [] }, row({ service: 'Facial' }, 4)];
    const plan = planPackageImport(rows, base);
    expect(plan.entries.map((e) => e.row)).toEqual([2, 4]);
  });

  it('matches package and service names after NFC, trim and case folding', () => {
    const decomposed = 'Go\u0323i thư giãn'.normalize('NFD');
    const plan = planPackageImport(
      rowsOf([
        { name: `  ${decomposed}  `, service: ' MASSAGE ' },
        { name: 'GỌI THƯ GIÃN', service: 'tẩy tế bào chết' },
      ]),
      base,
    );
    expect(plan.entries).toEqual([{ row: 2 }, { row: 3 }]);
    expect(plan.packages).toHaveLength(1);
    expect(plan.packages[0]!.name).toBe(decomposed.trim().normalize('NFC'));
  });
});

describe('planPackageImport: row codes and precedence', () => {
  const longName = 'a'.repeat(121);
  it.each<[string, Fields, string]>([
    ['blank name', { name: '' }, 'package_name_invalid'],
    ['name over 120', { name: longName }, 'package_name_invalid'],
    ['NUL in the name', { name: 'a\u0000b' }, 'package_name_invalid'],
    ['lone surrogate in the name', { name: 'a\ud800b' }, 'package_name_invalid'],
    ['description over 1000', { description: 'x'.repeat(1001) }, 'description_too_long'],
    ['negative price', { price: '-1' }, 'price_invalid'],
    ['decimal price', { price: '1.5' }, 'price_invalid'],
    ['letters in the price', { price: '12abc' }, 'price_invalid'],
    ['price over the payment ceiling', { price: '99999999999999' }, 'price_invalid'],
    ['blank service', { service: '' }, 'service_not_found'],
    ['unknown service', { service: 'Không có' }, 'service_not_found'],
    ['ambiguous service', { service: 'Trùng tên' }, 'service_not_found'],
    ['blank sessions', { sessions: '' }, 'sessions_invalid'],
    ['sessions 0', { sessions: '0' }, 'sessions_invalid'],
    ['sessions 101', { sessions: '101' }, 'sessions_invalid'],
    ['sessions 1.5', { sessions: '1.5' }, 'sessions_invalid'],
    ['sessions text', { sessions: 'năm' }, 'sessions_invalid'],
  ])('%s', (_label, fields, code) => {
    expect(codes([fields])).toEqual([code]);
  });

  it('accepts the bounds: name 120, description 1000, sessions 1 and 100', () => {
    expect(
      codes([{ name: 'a'.repeat(120), description: 'd'.repeat(1000), sessions: '1' }]),
    ).toEqual([undefined]);
    expect(codes([{ sessions: '100' }])).toEqual([undefined]);
  });

  it('reads the price as plain digits or thousands groups, never decimals or negatives', () => {
    const price = (text: string) =>
      planPackageImport(rowsOf([{ price: text }]), base).packages[0]?.price;
    expect(price('1500000')).toBe(1_500_000);
    expect(price('1.500.000')).toBe(1_500_000);
    expect(price('1,500,000')).toBe(1_500_000);
    expect(price('0')).toBe(0);
    expect(codes([{ price: '1.500,000' }])).toEqual(['price_invalid']);
    expect(codes([{ price: '1.50' }])).toEqual(['price_invalid']);
    expect(codes([{ price: '1500000.0' }])).toEqual(['price_invalid']);
  });

  it('reports the first failing rule in order: name, description, price, service, sessions', () => {
    const bad = {
      name: '',
      description: 'x'.repeat(1001),
      price: '-1',
      service: 'Không có',
      sessions: '0',
    };
    expect(codes([bad])).toEqual(['package_name_invalid']);
    expect(codes([{ ...bad, name: 'G' }])).toEqual(['description_too_long']);
    expect(codes([{ ...bad, name: 'G', description: '' }])).toEqual(['price_invalid']);
    expect(codes([{ ...bad, name: 'G', description: '', price: '' }])).toEqual([
      'service_not_found',
    ]);
    expect(codes([{ ...bad, name: 'G', description: '', price: '', service: 'Facial' }])).toEqual([
      'sessions_invalid',
    ]);
  });

  it('refuses an archived service name that is absent from the active map', () => {
    // The caller builds `services` over ACTIVE services only: an archived-only name is unknown.
    expect(codes([{ service: 'Dịch vụ đã lưu trữ' }])).toEqual(['service_not_found']);
  });
});

describe('planPackageImport: group rules', () => {
  it('flags a later different description or price on that row (package_field_conflict)', () => {
    expect(
      codes([
        { service: 'Massage', description: 'A', price: '100' },
        { service: 'Facial', description: 'B' },
        { service: 'Gội đầu', price: '200' },
        { service: 'Waxing', description: 'A', price: '100' },
      ]),
    ).toEqual([
      'package_skipped',
      'package_field_conflict',
      'package_field_conflict',
      'package_skipped',
    ]);
  });

  it('flags a repeated service on the later row (service_duplicate), counted as duplicate', () => {
    const plan = planPackageImport(
      rowsOf([{ service: 'Massage' }, { service: 'facial' }, { service: ' MASSAGE ' }]),
      base,
    );
    expect(plan.entries.map((e) => e.code)).toEqual([
      'package_skipped',
      'package_skipped',
      'service_duplicate',
    ]);
    expect(plan.packages).toEqual([]);
    expect(plan.counts).toEqual({ valid: 0, duplicate: 1, invalid: 2 });
  });

  it('accepts 5 lines and flags the 6th (too_many_services)', () => {
    const five = ['Massage', 'Facial', 'Gội đầu', 'Tẩy tế bào chết', 'Đắp mặt nạ'].map(
      (service) => ({ service }),
    );
    expect(codes(five)).toEqual([undefined, undefined, undefined, undefined, undefined]);
    expect(codes([...five, { service: 'Waxing' }])).toEqual([
      'package_skipped',
      'package_skipped',
      'package_skipped',
      'package_skipped',
      'package_skipped',
      'too_many_services',
    ]);
  });

  it('skips the clean rows of a package that has one coded row, not other packages', () => {
    const plan = planPackageImport(
      rowsOf([
        { name: 'Gói A', service: 'Massage' },
        { name: 'Gói A', service: 'Không có' },
        { name: 'Gói B', service: 'Facial' },
      ]),
      base,
    );
    expect(plan.entries.map((e) => e.code)).toEqual([
      'package_skipped',
      'service_not_found',
      undefined,
    ]);
    expect(plan.packages.map((p) => p.name)).toEqual(['Gói B']);
    expect(plan.counts).toEqual({ valid: 1, duplicate: 0, invalid: 2 });
  });

  it('keeps a row with a blank name apart: it joins no package', () => {
    expect(codes([{ name: '' }, { name: 'Gói B', service: 'Facial' }])).toEqual([
      'package_name_invalid',
      undefined,
    ]);
  });

  it('updates an active package by name and carries its id and version', () => {
    const ctx = ctxWith({
      packages: [
        {
          id: 'p1',
          key: importKey('Gói thư giãn'),
          status: 'active',
          version: 4,
          kind: 'sessions',
          validDays: null,
        },
      ],
      activeCount: 1,
    });
    const plan = planPackageImport(rowsOf([{ name: 'gói THƯ giãn' }]), ctx);
    expect(plan.packages).toEqual([
      expect.objectContaining({ existingId: 'p1', version: 4, name: 'gói THƯ giãn' }),
    ]);
  });

  it('overwrites an existing description and price with NULL when the file leaves them blank', () => {
    const ctx = ctxWith({
      packages: [
        {
          id: 'p1',
          key: importKey('Gói thư giãn'),
          status: 'active',
          version: 1,
          kind: 'sessions',
          validDays: null,
        },
      ],
      activeCount: 1,
    });
    const plan = planPackageImport(rowsOf([{ description: '', price: '' }]), ctx);
    expect(plan.packages[0]).toMatchObject({ existingId: 'p1', description: null, price: null });
  });

  it('rejects every row of a name that matches only an archived package (package_archived)', () => {
    const ctx = ctxWith({
      packages: [
        {
          id: 'p9',
          key: importKey('Gói thư giãn'),
          status: 'archived',
          version: 2,
          kind: 'sessions',
          validDays: null,
        },
      ],
    });
    const plan = planPackageImport(
      rowsOf([{ service: 'Massage' }, { service: 'Facial' }, { service: 'Không có' }]),
      ctx,
    );
    expect(plan.entries.map((e) => e.code)).toEqual([
      'package_archived',
      'package_archived',
      'package_archived',
    ]);
    expect(plan.packages).toEqual([]);
    expect(plan.counts).toEqual({ valid: 0, duplicate: 0, invalid: 3 });
  });

  it('prefers the active package when an archived one shares the name', () => {
    const key = importKey('Gói thư giãn');
    const ctx = ctxWith({
      packages: [
        { id: 'old', key, status: 'archived', version: 2, kind: 'sessions', validDays: null },
        { id: 'live', key, status: 'active', version: 3, kind: 'sessions', validDays: null },
      ],
      activeCount: 1,
    });
    expect(planPackageImport(rowsOf([{}]), ctx).packages[0]).toMatchObject({
      existingId: 'live',
      version: 3,
    });
  });

  it('caps new packages at 100 active, in first-appearance order (99 + 2)', () => {
    const ctx = ctxWith({ activeCount: SERVICE_PACKAGE_MAX - 1 });
    const plan = planPackageImport(
      rowsOf([
        { name: 'Gói 1', service: 'Massage' },
        { name: 'Gói 2', service: 'Massage' },
        { name: 'Gói 2', service: 'Facial' },
        { name: 'Gói 1', service: 'Facial' },
      ]),
      ctx,
    );
    expect(plan.entries.map((e) => e.code)).toEqual([
      undefined,
      'package_limit',
      'package_limit',
      undefined,
    ]);
    expect(plan.packages.map((p) => p.name)).toEqual(['Gói 1']);
  });

  it('does not count an update, or a package with a coded row, against the cap', () => {
    const ctx = ctxWith({
      packages: [
        {
          id: 'p1',
          key: importKey('Cũ'),
          status: 'active',
          version: 1,
          kind: 'sessions',
          validDays: null,
        },
      ],
      activeCount: SERVICE_PACKAGE_MAX - 1,
    });
    const plan = planPackageImport(
      rowsOf([
        { name: 'Cũ', service: 'Massage' },
        { name: 'Lỗi', service: 'Không có' },
        { name: 'Mới', service: 'Massage' },
      ]),
      ctx,
    );
    expect(plan.entries.map((e) => e.code)).toEqual([undefined, 'service_not_found', undefined]);
    expect(plan.packages.map((p) => p.name)).toEqual(['Cũ', 'Mới']);
  });

  it('keeps counts consistent: valid + duplicate + invalid is the number of rows', () => {
    const list: Fields[] = [
      { name: 'A', service: 'Massage' },
      { name: 'A', service: 'Massage' },
      { name: 'B', service: 'Không có' },
      { name: '', service: 'Massage' },
      { name: 'C', service: 'Facial' },
    ];
    const plan = planPackageImport(rowsOf(list), base);
    const { valid, duplicate, invalid } = plan.counts;
    expect(valid + duplicate + invalid).toBe(list.length);
    expect(plan.counts).toEqual({ valid: 1, duplicate: 1, invalid: 3 });
  });
});
