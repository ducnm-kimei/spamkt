// S7-14e; CLAUDE.md invariants 1 and 7: planted file cells never reach debug logs, audit,
// outbox, stored errors or status answers. Real HTTP, RLS and MinIO through completion and purge.
import { randomBytes, randomInt } from 'node:crypto';
import { request as httpRequest } from 'node:http';
import {
  CUSTOMER_IMPORT_HEADERS,
  customerImportPreviewSchema,
  customerImportStatusSchema,
  maskPhone,
} from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createFilePurgeHandlers } from '../../src/modules/customer/file-purge.job.js';
import { CUSTOMER_IMPORT_HANDLERS } from '../../src/modules/customer/import/import.job.js';
import {
  insertManualCustomer,
  insertPhoneIdentity,
} from '../../src/modules/customer/customer-write.repository.js';
import { CryptoService } from '../../src/platform/crypto/crypto.service.js';
import { Sensitive } from '../../src/platform/crypto/sensitive.js';
import { closeDatabase, withTenant } from '../../src/platform/db/index.js';
import type { JobRunner } from '../../src/platform/queue/index.js';
import { ImportStorage } from '../../src/platform/storage/import-storage.js';
import { readXlsx } from '../../src/platform/xlsx/read.js';
import { buildProfileWorld, type ProfileWorld } from '../customer/customer-profile-fixture.js';
import { asOwnerTenant } from '../support/bare-tenant-fixture.js';
import { buildZip, xlsxParts } from '../xlsx/fixtures.js';

const XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const NAMES = Array.from({ length: 6 }, () => `Leak-${randomBytes(8).toString('hex')}`);
const CELL = `Cell-${randomBytes(8).toString('hex')}`; // A birth-date cell, never a tag.
const numbers = new Set<number>();
while (numbers.size < NAMES.length) numbers.add(randomInt(100_000, 1_000_000));
const PHONES = [...numbers].map((number) => ({
  national: `0913${number}`,
  e164: `+84913${number}`,
}));
const MARKERS = [NAMES, [CELL], PHONES.flatMap((p) => [p.national, p.e164])].flat();
let w: ProfileWorld;
let storage: ImportStorage;
let crypto: CryptoService;
let importer: JobRunner;
let purger: JobRunner;
const imports: string[] = [];
const responses: Array<{ label: string; text: string }> = [];

function clean(label: string, text: string) {
  for (const marker of MARKERS) expect(text, `${label}: ${marker}`).not.toContain(marker);
}

function workbook(rows: readonly (readonly string[])[]): Buffer {
  const inline = (text: string) => `<c t="inlineStr"><is><t>${text}</t></is></c>`;
  const sheet = [CUSTOMER_IMPORT_HEADERS, ...rows]
    .map((cells, n) => `<row r="${n + 1}">${cells.map(inline).join('')}</row>`)
    .join('');
  return buildZip(
    xlsxParts({
      sheetXml: `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${sheet}</sheetData></worksheet>`,
    }),
  );
}

function call(method: 'GET' | 'POST', path: string, body?: Buffer, foreign = false) {
  const host = `${foreign ? w.foreignHost : w.host}:${w.server.port}`;
  return new Promise<{ status: number; text: string; body: Buffer }>((resolve, reject) => {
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
          authorization: `Bearer ${w.actors[foreign ? 'ownerT2' : 'owner'].token}`,
          ...(body === undefined
            ? {}
            : { 'content-type': XLSX, 'content-length': String(body.byteLength) }),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          const bytes = Buffer.concat(chunks);
          const text = bytes.toString('utf8');
          responses.push({ label: `${method} ${path}`, text });
          resolve({ status: res.statusCode ?? 0, text, body: bytes });
        });
      },
    );
    req.on('error', reject);
    req.end(body);
  });
}

async function preview(bytes: Buffer) {
  const reply = await call('POST', '/customers/imports', bytes);
  expect(reply.status, reply.text).toBe(201);
  const result = customerImportPreviewSchema.parse(JSON.parse(reply.text));
  imports.push(result.id);
  expect(Buffer.from((await storage.getObject(w.ta, storage.importKey(w.ta, result.id)))!)).toEqual(
    bytes,
  );
  return result;
}

async function status(id: string, method: 'GET' | 'POST' = 'GET') {
  const path = `/customers/imports/${id}${method === 'POST' ? '/confirm' : ''}`;
  const reply = await call(method, path);
  expect(reply.status, reply.text).toBe(method === 'POST' ? 202 : 200);
  return customerImportStatusSchema.parse(JSON.parse(reply.text));
}

const run = (runner: JobRunner, data: Record<string, unknown>, tenantId = w.ta) =>
  runner.run(data, {
    tenantId,
    jobId: uuidv7(),
    inTenant: (fn) => withTenant(tenantId, fn),
    delay: async () => {
      throw new Error('UNEXPECTED_DELAY');
    },
    rateLimit: async () => {
      throw new Error('UNEXPECTED_RATE_LIMIT');
    },
  });

async function scan(label: string) {
  const { rows } = await withTenant(w.ta, (tx) =>
    tx.execute<{ surface: string; text: string }>(sql`SELECT 'audit_logs' AS surface,
        row_to_json(a)::text AS text FROM audit_logs a
      UNION ALL SELECT 'outbox_events', payload::text FROM outbox_events
      UNION ALL SELECT 'customer_imports.errors', errors::text FROM customer_imports`),
  );
  expect(rows.some((r) => r.surface === 'customer_imports.errors')).toBe(true);
  for (const row of rows) clean(`${label}: ${row.surface}`, row.text);
  for (const reply of responses) clean(reply.label, reply.text);
  expect(w.logs.length).toBeGreaterThan(0);
  clean(`${label}: debug log`, w.logs.join('\n'));
  return rows;
}

/** Compare the second tenant's rows without assuming a UUID ordering. Every read stays under RLS. */
async function foreignSnapshot() {
  const { rows } = await withTenant(w.tb, (tx) =>
    tx.execute<{
      text: string;
    }>(sql`SELECT 'customers:' || row_to_json(c)::text AS text FROM customers c
      UNION ALL SELECT 'identities:' || row_to_json(i)::text FROM customer_identities i
      UNION ALL SELECT 'conversations:' || row_to_json(c)::text FROM conversations c
      UNION ALL SELECT 'tags:' || row_to_json(t)::text FROM customer_tags t
      UNION ALL SELECT 'imports:' || row_to_json(i)::text FROM customer_imports i
      UNION ALL SELECT 'audit:' || row_to_json(a)::text FROM audit_logs a
      UNION ALL SELECT 'outbox:' || row_to_json(o)::text FROM outbox_events o`),
  );
  const texts = rows.map((row) => row.text).sort();
  expect(texts.some((text) => text.startsWith('customers:'))).toBe(true);
  clean('other tenant', texts.join('\n'));
  return texts;
}

async function expire(id: string) {
  // created_at is intentionally not writable by spa_app; use the existing fixture helper to age it.
  await asOwnerTenant(w.ta, (client) =>
    client.query(
      `UPDATE customer_imports SET created_at = now() - interval '2 hours',
        file_expires_at = now() - interval '1 second' WHERE tenant_id = $1 AND id = $2`,
      [w.ta, id],
    ),
  );
}

beforeAll(async () => {
  w = await buildProfileWorld(`import-leak-${randomBytes(6).toString('hex')}`);
  storage = w.server.app.get(ImportStorage);
  crypto = w.server.app.get(CryptoService);
  importer = CUSTOMER_IMPORT_HANDLERS(storage, crypto)['customer.import']![1] as JobRunner;
  purger = createFilePurgeHandlers(storage)['customer.file_purge']![1] as JobRunner;
}, 60_000);

afterAll(async () => {
  try {
    if (w !== undefined)
      for (const id of imports) await storage.deleteObject(w.ta, storage.importKey(w.ta, id));
  } finally {
    await w?.server.app.close();
    await closeDatabase();
  }
});

describe('customer import leak scan', () => {
  it('keeps file markers out of every metadata surface through completion and running-file purge', async () => {
    const foreignBefore = await foreignSnapshot();
    const known = PHONES[2]!;
    await withTenant(w.ta, async (tx) => {
      const customerId = await insertManualCustomer(tx, {
        fullName: NAMES[2]!,
        primaryBranchId: w.B,
        gender: undefined,
        birthDate: undefined,
        address: undefined,
      });
      const index = await crypto.blindIndex(tx, w.ta, new Sensitive(known.e164), 'phone');
      expect(index).not.toBeNull();
      await insertPhoneIdentity(tx, {
        customerId,
        e164: known.e164,
        bidx: Buffer.from(index!, 'hex'),
      });
    });

    const template = await call('GET', '/customers/imports/template');
    expect(template.status).toBe(200);
    await expect(
      readXlsx(new Uint8Array(template.body), { headers: CUSTOMER_IMPORT_HEADERS }),
    ).resolves.toEqual({ rows: [] });
    const file = workbook([
      [NAMES[0]!, PHONES[0]!.national, '', '', '', 'Branch B'],
      [NAMES[1]!, PHONES[1]!.national, '', '', '', 'Branch C'],
      [NAMES[2]!, known.national, '', '', '', 'Branch B'],
      [NAMES[3]!, PHONES[3]!.national, '', '', '', 'Missing branch'],
      [NAMES[4]!, PHONES[4]!.national, CELL, '', '', 'Branch B'],
    ]);
    // The markers really are in the parsed upload and the object stored by preview.
    const cells = JSON.stringify(
      (await readXlsx(new Uint8Array(file), { headers: CUSTOMER_IMPORT_HEADERS })).rows,
    );
    for (const value of [...NAMES.slice(0, 5), CELL, ...PHONES.slice(0, 5).map((p) => p.national)])
      expect(cells).toContain(value);
    const first = await preview(file);
    const errors = [
      { row: 4, code: 'phone_exists' },
      { row: 5, code: 'branch_invalid' },
      { row: 6, code: 'birth_date_invalid' },
    ];
    expect(first).toMatchObject({ rowCount: 5, valid: 2, duplicate: 1, invalid: 2 });
    expect(first.errors).toEqual([
      { ...errors[0], phoneMasked: maskPhone(known.e164) },
      errors[1],
      errors[2],
    ]);
    expect(maskPhone(known.e164)).not.toBe(known.e164);
    expect((await status(first.id)).errors).toEqual(errors);
    await scan('preview');

    expect(await status(first.id, 'POST')).toMatchObject({ status: 'running', errors: [] });
    await scan('confirmed');
    await run(importer, { importId: first.id });
    expect(await status(first.id)).toMatchObject({
      status: 'completed',
      processedRows: 5,
      created: 2,
      duplicate: 1,
      invalid: 2,
      errors,
    });
    const imported = await withTenant(w.ta, (tx) =>
      tx.execute(sql`SELECT c.full_name AS name, i.value AS phone FROM customers c
        JOIN customer_identities i ON i.customer_id = c.id AND i.tenant_id = c.tenant_id
        WHERE c.source = 'import' AND i.kind = 'phone'`),
    );
    expect(imported.rows).toHaveLength(2);
    expect(imported.rows).toEqual(
      expect.arrayContaining([
        { name: NAMES[0], phone: PHONES[0]!.e164 },
        { name: NAMES[1], phone: PHONES[1]!.e164 },
      ]),
    );
    await scan('completed');

    // A foreign envelope and foreign HTTP caller cannot touch this import or its stored file.
    expect((await call('GET', `/customers/imports/${first.id}`, undefined, true)).status).toBe(404);
    expect(
      (await call('POST', `/customers/imports/${first.id}/confirm`, undefined, true)).status,
    ).toBe(404);
    await expire(first.id);
    await run(purger, { kind: 'import', id: first.id }, w.tb);
    expect(await storage.getObject(w.ta, storage.importKey(w.ta, first.id))).toBeDefined();
    await run(purger, { kind: 'import', id: first.id });
    expect(await storage.getObject(w.ta, storage.importKey(w.ta, first.id))).toBeUndefined();
    expect(await status(first.id)).toMatchObject({ status: 'completed', errors });
    await scan('completed file purged');

    // Purging a still-running import takes the failure/audit path without exposing a file cell.
    const running = await preview(
      workbook([[NAMES[5]!, PHONES[5]!.national, '', '', '', 'Branch B']]),
    );
    expect(running).toMatchObject({ valid: 1, duplicate: 0, invalid: 0 });
    expect(await status(running.id, 'POST')).toMatchObject({ status: 'running' });
    await scan('running before expiry');
    await expire(running.id);
    await run(purger, { kind: 'import', id: running.id });
    expect(await storage.getObject(w.ta, storage.importKey(w.ta, running.id))).toBeUndefined();
    expect(await status(running.id)).toMatchObject({
      status: 'failed',
      failureCode: 'file_expired',
      created: 0,
      duplicate: 0,
      invalid: 0,
      errors: [],
    });
    const audits = await withTenant(w.ta, (tx) =>
      tx.execute(sql`SELECT object_id::text AS id, after FROM audit_logs
        WHERE action = 'customer.imported'`),
    );
    expect(audits.rows).toHaveLength(2);
    expect(audits.rows).toEqual(
      expect.arrayContaining([
        { id: first.id, after: { status: 'completed', created: 2, duplicate: 1, invalid: 2 } },
        { id: running.id, after: { status: 'failed', created: 0, duplicate: 0, invalid: 0 } },
      ]),
    );
    const surfaces = await scan('running file purged');
    expect(surfaces.some((row) => row.surface === 'audit_logs')).toBe(true);
    expect(surfaces.some((row) => row.surface === 'outbox_events')).toBe(true);
    expect(await foreignSnapshot()).toEqual(foreignBefore);
  }, 60_000);
});
