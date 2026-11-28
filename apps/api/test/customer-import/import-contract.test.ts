// S7-14e; Q-66 (3a); CLAUDE.md invariant 6: imports cannot select messaging recipients or
// create messaging identities, conversations, customer.created events or send jobs.
import 'reflect-metadata';
import { randomBytes, randomInt } from 'node:crypto';
import type { OpenAPIObject } from '@nestjs/swagger';
import { CUSTOMER_IMPORT_HEADERS } from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { beforeAll, describe, expect, it } from 'vitest';
import { createOpenApiDocument } from '../../src/platform/openapi/document.js';
import type { JobRunner } from '../../src/platform/queue/index.js';
import { buildZip, xlsxParts } from '../xlsx/fixtures.js';

type Input = {
  $ref?: string;
  name?: string;
  properties?: Record<string, Input>;
  items?: Input;
  allOf?: Input[];
  oneOf?: Input[];
  anyOf?: Input[];
  schema?: Input;
  content?: Record<string, { schema?: Input }>;
};
const METHODS = ['get', 'put', 'post', 'delete', 'options', 'head', 'patch', 'trace'] as const;
const FORBIDDEN = new Set(['importId', 'import_id', 'customerImportId']);

/** Resolve local JSON pointers for schemas, parameters and request bodies; fail closed on bad refs. */
function reference(doc: OpenAPIObject, ref: string): Input {
  if (!ref.startsWith('#/')) throw new Error(`Unsupported OpenAPI reference: ${ref}`);
  let value: unknown = doc;
  for (const part of ref.slice(2).split('/')) {
    const key = part.replaceAll('~1', '/').replaceAll('~0', '~');
    if (value === null || typeof value !== 'object')
      throw new Error(`Unresolved OpenAPI reference: ${ref}`);
    value = (value as Record<string, unknown>)[key];
  }
  if (value === null || typeof value !== 'object')
    throw new Error(`Unresolved OpenAPI reference: ${ref}`);
  return value as Input;
}

function inputNames(doc: OpenAPIObject, input: Input | undefined, seen = new Set<string>()) {
  if (input === undefined) return [];
  const names: string[] = input.name === undefined ? [] : [input.name];
  if (input.$ref !== undefined && !seen.has(input.$ref))
    names.push(...inputNames(doc, reference(doc, input.$ref), new Set(seen).add(input.$ref)));
  for (const [name, child] of Object.entries(input.properties ?? {}))
    names.push(name, ...inputNames(doc, child, seen));
  for (const child of [
    input.schema,
    input.items,
    ...(input.allOf ?? []),
    ...(input.oneOf ?? []),
    ...(input.anyOf ?? []),
    ...Object.values(input.content ?? {}).map((media) => media.schema),
  ])
    names.push(...inputNames(doc, child, seen));
  return names;
}

function importInputs(doc: OpenAPIObject) {
  const offending: string[] = [];
  for (const [path, item] of Object.entries(doc.paths)) {
    if (path.startsWith('/customers/imports')) continue;
    for (const method of METHODS) {
      const op = item[method];
      if (op === undefined) continue;
      const names = [
        ...(item.parameters ?? []).flatMap((param) => inputNames(doc, param as Input)),
        ...(op.parameters ?? []).flatMap((param) => inputNames(doc, param as Input)),
        ...inputNames(doc, op.requestBody as Input | undefined),
      ];
      for (const name of new Set(names))
        if (FORBIDDEN.has(name)) offending.push(`${method.toUpperCase()} ${path}: ${name}`);
    }
  }
  return offending;
}

function assertNoImportInputs(doc: OpenAPIObject) {
  const offending = importInputs(doc);
  if (offending.length > 0) throw new Error(offending.join('\n'));
}

describe('customer import OpenAPI contract', () => {
  let doc: OpenAPIObject;
  beforeAll(async () => {
    doc = await createOpenApiDocument();
  });

  it('accepts no import identifier in any other operation parameter or request body', () => {
    expect(Object.keys(doc.paths)).toEqual(
      expect.arrayContaining(['/campaigns', '/segments', '/conversations']),
    );
    expect(() => assertNoImportInputs(doc)).not.toThrow();
  });

  it.each([...FORBIDDEN])('rejects %s inside a future route with nested items and refs', (name) => {
    const fixture: OpenAPIObject = {
      ...doc,
      paths: {
        '/future': {
          post: {
            responses: {},
            requestBody: { $ref: '#/components/requestBodies/Recipients' },
          },
        },
      },
      components: {
        requestBodies: {
          Recipients: {
            content: {
              'application/json': {
                schema: { type: 'array', items: { $ref: '#/components/schemas/Nested' } },
              },
            },
          },
        },
        schemas: {
          Nested: {
            allOf: [{ oneOf: [{ anyOf: [{ properties: { [name]: { type: 'string' } } }] }] }],
            properties: { next: { $ref: '#/components/schemas/Nested' } },
          },
        },
      },
    };
    expect(() => assertNoImportInputs(fixture)).toThrow(`POST /future: ${name}`);
  });

  it.each(['operation', 'path', 'schema'] as const)(
    'rejects import identifiers in %s parameters, including referenced parameters',
    (where) => {
      const parameter = { $ref: '#/components/parameters/Filter' };
      const fixture: OpenAPIObject = {
        ...doc,
        paths: {
          '/future': {
            ...(where === 'path' ? { parameters: [parameter] } : {}),
            get: { responses: {}, ...(where === 'path' ? {} : { parameters: [parameter] }) },
          },
        },
        components: {
          parameters: {
            Filter: {
              in: 'query',
              name: where === 'schema' ? 'filter' : 'importId',
              schema: {
                ...(where === 'schema'
                  ? {
                      type: 'array',
                      items: { properties: { customerImportId: { type: 'string' } } },
                    }
                  : { type: 'string' }),
              },
            },
          },
        },
      };
      expect(() => assertNoImportInputs(fixture)).toThrow(
        `GET /future: ${where === 'schema' ? 'customerImportId' : 'importId'}`,
      );
    },
  );

  it('exposes exactly the four import operations, with no messaging names or tags', () => {
    const operations: string[] = [];
    for (const [path, item] of Object.entries(doc.paths)) {
      if (!path.startsWith('/customers/imports')) continue;
      for (const method of METHODS) {
        const op = item[method];
        if (op === undefined) continue;
        operations.push(`${method.toUpperCase()} ${path}`);
        for (const name of [op.operationId ?? '', ...(op.tags ?? [])])
          expect(name).not.toMatch(/send|message|campaign|segment/i);
      }
    }
    expect(operations.sort()).toEqual(
      [
        'GET /customers/imports/template',
        'POST /customers/imports',
        'GET /customers/imports/{id}',
        'POST /customers/imports/{id}/confirm',
      ].sort(),
    );
  });
});

describe('customer import database contract', () => {
  it('imports two phones without creating a messaging path or customer.created event', async () => {
    // Keep the fixture/config imports inside this test: the OpenAPI cases above need no DB/env.
    const { buildProfileWorld } = await import('../customer/customer-profile-fixture.js');
    const { closeDatabase, openDatabase, withTenant } =
      await import('../../src/platform/db/index.js');
    const { ImportStorage } = await import('../../src/platform/storage/import-storage.js');
    const { CryptoService } = await import('../../src/platform/crypto/crypto.service.js');
    const { CUSTOMER_IMPORT_HANDLERS } =
      await import('../../src/modules/customer/import/import.job.js');
    const mark = randomBytes(6).toString('hex');
    // Earlier API suites in this worker may have closed the shared pool in their afterAll hooks.
    openDatabase();
    const w = await buildProfileWorld(`import-contract-${mark}`);
    const storage = w.server.app.get(ImportStorage);
    const crypto = w.server.app.get(CryptoService);
    const id = uuidv7();
    const key = storage.importKey(w.ta, id);
    const start = randomInt(100_000, 999_998);
    const data = [0, 1].map((n) => [
      `Contract-${mark}-${n}`,
      `0913${start + n}`,
      '',
      '',
      '',
      'Branch B',
    ]);
    const inline = (text: string) => `<c t="inlineStr"><is><t>${text}</t></is></c>`;
    const sheet = [CUSTOMER_IMPORT_HEADERS, ...data]
      .map((cells, n) => `<row r="${n + 1}">${cells.map(inline).join('')}</row>`)
      .join('');
    const bytes = buildZip(
      xlsxParts({
        sheetXml: `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${sheet}</sheetData></worksheet>`,
      }),
    );
    try {
      await storage.putObject(w.ta, key, bytes);
      // Same running-import fixture and real runner as import.job.test.ts.
      await withTenant(w.ta, (tx) =>
        tx.execute(sql`INSERT INTO customer_imports (id, tenant_id, created_by, confirmed_by,
            confirmed_at, status, file_key, file_bytes, row_count, branch_ids, preview_valid,
            preview_duplicate, preview_invalid, file_expires_at)
          VALUES (${id}, ${w.ta}, ${w.actors.owner.userId}, ${w.actors.owner.userId}, now(),
            'running', ${key}, ${bytes.byteLength}, 2, ${sql.param([w.B])}::uuid[], 2, 0, 0,
            now() + interval '167 hours')`),
      );
      const runner = CUSTOMER_IMPORT_HANDLERS(storage, crypto)['customer.import']![1] as JobRunner;
      await runner.run(
        { importId: id },
        {
          tenantId: w.ta,
          jobId: uuidv7(),
          inTenant: (fn) => withTenant(w.ta, fn),
          delay: async () => {
            throw new Error('UNEXPECTED_DELAY');
          },
          rateLimit: async () => {
            throw new Error('UNEXPECTED_RATE_LIMIT');
          },
        },
      );
      await withTenant(w.ta, async (tx) => {
        const columns = await tx.execute<{ name: string }>(sql`SELECT column_name AS name
          FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'customers'`);
        expect(columns.rows.length).toBeGreaterThan(0);
        expect(columns.rows.filter((col) => /import/i.test(col.name))).toEqual([]);
        const state = await tx.execute(sql`SELECT status, processed_rows, created_count
          FROM customer_imports WHERE id = ${id}`);
        expect(state.rows).toEqual([{ status: 'completed', processed_rows: 2, created_count: 2 }]);
        const result = await tx.execute(sql`WITH imported AS (
            SELECT id FROM customers WHERE source = 'import'
              AND full_name = ANY(${sql.param(data.map((row) => row[0]!))}::text[])
          ) SELECT
            (SELECT count(*)::int FROM imported) AS customers,
            (SELECT count(*)::int FROM customer_identities WHERE kind = 'phone'
              AND customer_id IN (SELECT id FROM imported)) AS phones,
            (SELECT count(*)::int FROM customer_identities WHERE kind = 'zalo_uid'
              AND customer_id IN (SELECT id FROM imported)) AS zalo,
            (SELECT count(*)::int FROM conversations
              WHERE customer_id IN (SELECT id FROM imported)) AS conversations,
            (SELECT count(*)::int FROM outbox_events
              WHERE event_type IN ('customer.created', 'audit.customer.created')) AS created_events,
            (SELECT count(*)::int FROM audit_logs
              WHERE action = 'customer.created'
                AND object_id IN (SELECT id FROM imported)) AS created_audits,
            (SELECT count(*)::int FROM outbox_events WHERE event_type = 'queue.job'
              AND payload->>'type' IN ('campaign.send', 'message.send')) AS send_jobs`);
        // S7-08 (todo) consumes customer.created; its absence prevents a "Khách mới" run.
        expect(result.rows).toEqual([
          {
            customers: 2,
            phones: 2,
            zalo: 0,
            conversations: 0,
            created_events: 0,
            created_audits: 0,
            send_jobs: 0,
          },
        ]);
      });
    } finally {
      try {
        await storage.deleteObject(w.ta, key);
      } finally {
        await w.server.app.close();
        await closeDatabase();
      }
    }
  }, 60_000);
});
