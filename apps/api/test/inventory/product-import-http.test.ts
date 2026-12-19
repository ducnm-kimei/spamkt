// S25-04e (erd.md decision 95; permissions.md §7.10; CLAUDE.md invariants 1, 2, 7, 8, 9): the product
// import with opening stock over real HTTP + Postgres (real RLS, permissions, MinIO). Preview stores
// the file, one row and one purge job and writes nothing else; confirm applies products and the
// opening-stock receipts in ONE transaction, once (the same file twice, or the same content in
// another file, never doubles the stock); stock_balances always equals the sum of the movements; a
// different file for the same warehouse adds to the stock (Q-94 3a). Status and confirm are
// creator-only (404 otherwise). No code, name, lot or cell text reaches an answer, an audit row, an
// outbox payload, the stored error JSON or the log: only row numbers, reason codes and counts.
// Cases of the phase prompt are numbered in the test titles (1-17, P1-P7).
import { request as httpRequest } from 'node:http';
import {
  lotDatePart,
  PRODUCT_IMPORT_HEADERS,
  type ProductImportStatus,
  productImportPreviewSchema,
  productImportStatusSchema,
} from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { v5 as uuidv5, v7 as uuidv7 } from 'uuid';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { withTenant } from '../../src/platform/db/index.js';
import { ImportStorage } from '../../src/platform/storage/import-storage.js';
import { readXlsx } from '../../src/platform/xlsx/read.js';
import { asOwnerTenant } from '../support/bare-tenant-fixture.js';
import { send } from '../support/http.js';
import { codeOf, json } from '../support/session-http.js';
import { buildZip, xlsxParts } from '../xlsx/fixtures.js';
import { type ConsumptionActor, consumptionWorld } from './consumption.fixture.js';

const XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const MAX = 5 * 1024 * 1024;
const NS = 'xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"';
const BASE = '/inventory/product-imports';
// One token without spaces: it appears in codes, names, categories, lots and error cells.
const MARKER = `BIMAT${uuidv7().slice(-10)}`;

let w: Awaited<ReturnType<typeof consumptionWorld>>;
const logs: string[] = [];

beforeAll(async () => {
  w = await consumptionWorld({
    level: 'debug',
    destination: { write: (line: string) => void logs.push(line) },
  });
}, 120_000);
afterAll(async () => {
  await w?.close();
});
afterEach(() => vi.restoreAllMocks());

// ---- HTTP and xlsx helpers (the package import test's, on the inventory world) ----
const auth = (key: ConsumptionActor) => ['authorization', `Bearer ${w.actors[key].token}`] as const;
const upload = (key: ConsumptionActor, body: Buffer, type = XLSX) =>
  send(w.port, 'POST', w.hostOf(key), BASE, {
    body,
    headers: { 'content-type': type },
    lines: [auth(key)],
  });
/** A chunked upload that never declares its length: the server must stop at the limit. */
const streamed = (key: ConsumptionActor, chunks: Buffer[]) =>
  new Promise<{ status: number; text: string }>((resolve, reject) => {
    const host = w.hostOf(key);
    let answered = false;
    const req = httpRequest(
      {
        host: '127.0.0.1',
        port: w.port,
        path: BASE,
        method: 'POST',
        headers: {
          host,
          origin: `http://${host}`,
          'sec-fetch-site': 'same-origin',
          'content-type': XLSX,
          authorization: `Bearer ${w.actors[key].token}`,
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
/** A GET whose body stays binary (the project's `send` decodes it as text). */
const rawGet = (key: ConsumptionActor, path: string) =>
  new Promise<{ status: number; headers: Record<string, unknown>; body: Buffer }>(
    (resolve, reject) => {
      const req = httpRequest(
        {
          host: '127.0.0.1',
          port: w.port,
          path,
          method: 'GET',
          headers: {
            host: w.hostOf(key),
            authorization: `Bearer ${w.actors[key].token}`,
            accept: XLSX,
          },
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
    },
  );

const escapeXml = (text: string) =>
  text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
const inline = (text: string) =>
  `<c t="inlineStr"><is><t xml:space="preserve">${escapeXml(text)}</t></is></c>`;
const rowXml = (cells: string, r: number) => `<row r="${r}">${cells}</row>`;
/** A workbook of `headers` and `rows` (cell texts, or raw cell XML when starting `<`). */
function workbook(
  rows: readonly (readonly string[])[],
  headers: readonly string[] = PRODUCT_IMPORT_HEADERS,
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

type Cells = {
  code: string;
  name?: string;
  category?: string;
  kind?: string;
  unit?: string;
  price?: string;
  wh?: string;
  qty?: string;
  cost?: string;
  lot?: string;
  expiry?: string;
};
/** One data row in the column order of PRODUCT_IMPORT_HEADERS. */
const row = (c: Cells): string[] => [
  c.code,
  c.name ?? '',
  c.category ?? '',
  c.kind ?? '',
  c.unit ?? '',
  c.price ?? '',
  c.wh ?? '',
  c.qty ?? '',
  c.cost ?? '',
  c.lot ?? '',
  c.expiry ?? '',
];
/** A row of a new consumable (ml) product; `extra` adds stock or overrides cells. */
const fresh = (code: string, extra: Partial<Cells> = {}) =>
  row({ code, name: `Ten ${code}`, kind: 'consumable', unit: 'ml', ...extra });
const BLANK_ROW = Array.from({ length: 11 }, () => '');

const suffix = () => uuidv7().slice(-10);
const codeOf10 = (label: string) => `${label}-${suffix()}`;
const problemOf = (text: string) => json(text) as { code?: string; detail?: string };
async function previewOf(key: ConsumptionActor, file: Buffer) {
  const reply = await upload(key, file);
  expect(reply.status, reply.text).toBe(201);
  return productImportPreviewSchema.parse(json(reply.text));
}
const confirm = (key: ConsumptionActor, id: string) => w.post(key, `${BASE}/${id}/confirm`, {});
const statusGet = (key: ConsumptionActor, id: string) => w.get(key, `${BASE}/${id}`);
const statusOf = (reply: { text: string }): ProductImportStatus =>
  productImportStatusSchema.parse(json(reply.text));

// ---- DB helpers (tenant A unless said) ----
const rows = <T extends Record<string, unknown>>(q: ReturnType<typeof sql>, tenantId = w.ta) =>
  withTenant(tenantId, async (tx) => (await tx.execute<T>(q)).rows);
const importRow = async (id: string) =>
  (
    await rows<{
      status: string;
      fileKey: string;
      errors: unknown[];
      preview: Record<string, unknown>;
    }>(
      sql`SELECT status, file_key AS "fileKey", errors, preview FROM product_imports
        WHERE id = ${id}::uuid`,
    )
  )[0];
const importCount = async () =>
  (await rows<{ n: number }>(sql`SELECT count(*)::int AS "n" FROM product_imports`))[0]!.n;
const totals = async () =>
  (
    await rows<{ products: number; documents: number; movements: number; balances: number }>(
      sql`SELECT (SELECT count(*)::int FROM products) AS "products",
        (SELECT count(*)::int FROM stock_documents) AS "documents",
        (SELECT count(*)::int FROM stock_movements) AS "movements",
        (SELECT count(*)::int FROM stock_balances) AS "balances"`,
    )
  )[0]!;
const auditCount = async () =>
  (
    await rows<{ n: number }>(
      sql`SELECT count(*)::int AS "n" FROM audit_logs
        WHERE action IN ('inventory.product_catalog_imported', 'inventory.document_posted')`,
    )
  )[0]!.n;
const productsOf = (code: string) =>
  rows<{
    id: string;
    code: string;
    name: string;
    kind: string;
    baseUnit: string;
    price: number | null;
    status: string;
    version: number;
  }>(
    sql`SELECT id::text AS "id", code, name, kind, base_unit AS "baseUnit",
      sale_price_vnd::int AS "price", status, version::int AS "version"
    FROM products WHERE lower(code) = lower(${code})`,
  );
const lotsOf = (code: string) =>
  rows<{ lot: string; sup: string | null; cost: number | null; expiry: string | null }>(
    sql`SELECT l.lot_code AS "lot", l.supplier_lot_code AS "sup", l.unit_cost_vnd::int AS "cost",
      l.expiry_date::text AS "expiry"
    FROM stock_lots l JOIN products p ON p.id = l.product_id
    WHERE lower(p.code) = lower(${code}) ORDER BY l.lot_code`,
  );
const movementsOf = (code: string) =>
  rows<{ wh: string; lot: string; qty: number; cost: number | null; kind: string }>(
    sql`SELECT m.warehouse_id::text AS "wh", m.lot_code AS "lot", m.quantity::float8 AS "qty",
      m.unit_cost_vnd::int AS "cost", m.kind
    FROM stock_movements m JOIN products p ON p.id = m.product_id
    WHERE lower(p.code) = lower(${code}) ORDER BY m.lot_code, m.line_no`,
  );
const balancesOf = (code: string) =>
  rows<{ wh: string; lot: string; qty: number }>(
    sql`SELECT b.warehouse_id::text AS "wh", b.lot_code AS "lot", b.quantity::float8 AS "qty"
    FROM stock_balances b JOIN products p ON p.id = b.product_id
    WHERE lower(p.code) = lower(${code}) ORDER BY b.lot_code`,
  );
/** Rows where the balance differs from the sum of the movements (both directions): must be 0. */
const ledgerMismatches = async (codes: readonly string[]) =>
  (
    await rows<{ n: number }>(
      sql`WITH ids AS (SELECT id FROM products WHERE lower(code) = ANY(${sql.param(
        codes.map((c) => c.toLowerCase()),
      )}::text[])),
      m AS (SELECT warehouse_id, product_id, lot_code, sum(quantity) AS q FROM stock_movements
        WHERE product_id IN (SELECT id FROM ids) GROUP BY 1, 2, 3),
      b AS (SELECT warehouse_id, product_id, lot_code, quantity AS q FROM stock_balances
        WHERE product_id IN (SELECT id FROM ids))
      SELECT count(*)::int AS "n" FROM m FULL JOIN b
        ON m.warehouse_id = b.warehouse_id AND m.product_id = b.product_id AND m.lot_code = b.lot_code
      WHERE m.q IS DISTINCT FROM b.q`,
    )
  )[0]!.n;
/** The opening-stock receipt documents of these warehouses, with their line counts. */
const openingDocs = (warehouseIds: readonly string[]) =>
  rows<{ id: string; wh: string; kind: string; source: string; reason: string; lines: number }>(
    sql`SELECT d.id::text AS "id", d.warehouse_id::text AS "wh", d.kind, d.source,
      d.reason_code AS "reason", count(m.id)::int AS "lines"
    FROM stock_documents d JOIN stock_movements m ON m.document_id = d.id
    WHERE d.warehouse_id = ANY(${sql.param([...warehouseIds])}::uuid[])
      AND d.reason_code = 'opening_stock'
    GROUP BY d.id ORDER BY d.warehouse_id, d.code`,
  );

async function warehouse(branchId: string | null, name = `Kho ${suffix()}`) {
  const reply = await w.post('owner', '/inventory/warehouses', { name, branchId });
  expect(reply.status, reply.text).toBe(201);
  return { id: json(reply.text).id as string, name };
}
async function productViaApi(body: {
  code: string;
  name: string;
  kind: 'retail' | 'consumable';
  baseUnit: string;
  salePriceVnd?: number;
}) {
  const reply = await w.post('owner', '/inventory/products', body);
  expect(reply.status, reply.text).toBe(201);
  return json(reply.text).id as string;
}

// Previews per day are limited to 20 per tenant: every test starts from a clean list, except the
// sequential opening-stock flow (cases 2-6), which keeps its imports between its steps.
let keepImports = false;
beforeEach(async () => {
  if (keepImports) return;
  await asOwnerTenant(w.ta, (client) =>
    client.query('DELETE FROM product_imports WHERE tenant_id = $1', [w.ta]),
  );
});

describe('1: template', () => {
  it('1: headers-only workbook, xlsx media type, never cached', async () => {
    const reply = await rawGet('owner', `${BASE}/template`);
    expect(reply.status).toBe(200);
    expect(reply.headers['content-type']).toBe(XLSX);
    expect(String(reply.headers['cache-control'])).toContain('private, no-store');
    expect(String(reply.headers['content-disposition'])).toContain(
      'mau-nhap-san-pham-ton-dau-ky.xlsx',
    );
    // The reader refuses a sheet whose header row differs from PRODUCT_IMPORT_HEADERS.
    await expect(readXlsx(reply.body, { headers: PRODUCT_IMPORT_HEADERS })).resolves.toEqual({
      rows: [],
    });
  });
});

describe('2-6: opening stock flow (sequential, shares its imports and products)', () => {
  const f = {} as {
    whA: { id: string; name: string };
    whB: { id: string; name: string };
    n1: string;
    n2: string;
    e: string;
    bad: string;
    eId: string;
    file: Buffer;
    previewId: string;
    confirmed: ProductImportStatus;
  };
  const day = () => lotDatePart(new Date());

  beforeAll(async () => {
    keepImports = true;
    f.whA = await warehouse(w.branchA);
    f.whB = await warehouse(w.branchB);
    [f.n1, f.n2, f.e, f.bad] = [codeOf10('N1'), codeOf10('N2'), codeOf10('E'), codeOf10('BAD')];
    f.eId = await productViaApi({
      code: f.e,
      name: 'Old E name',
      kind: 'retail',
      baseUnit: 'cái',
      salePriceVnd: 100_000,
    });
    f.file = workbook([
      fresh(f.n1, {
        category: 'Nhóm A',
        wh: f.whA.name,
        qty: '5',
        cost: '1500',
        lot: 'LOT-1',
        expiry: '31/12/2028',
      }),
      row({
        code: f.n2,
        name: `Ten ${f.n2}`,
        kind: 'retail',
        unit: 'cái',
        price: '250.000',
        wh: f.whB.name,
        qty: '3',
        cost: '2000',
      }),
      row({
        code: f.e.toUpperCase(),
        name: 'New E name',
        wh: f.whA.name,
        qty: '4.5',
        cost: '3000',
      }),
      row({ code: f.bad, name: 'Bad kind', kind: 'foo', unit: 'ml' }),
    ]);
  }, 60_000);
  afterAll(() => {
    keepImports = false;
  });

  it('2: preview of 3 valid rows and 1 bad row writes only the import row and a purge job', async () => {
    const before = await totals();
    const body = await previewOf('owner', f.file);
    f.previewId = body.id;
    expect(body).toMatchObject({
      status: 'previewed',
      rowCount: 4,
      summary: {
        valid: 3,
        invalid: 1,
        newProducts: 2,
        existingProducts: 1,
        stockLines: 3,
        documents: 2,
        linesWithoutCost: 0,
        repeatOpeningWarehouses: 0,
      },
    });
    expect(body.errors).toEqual([{ row: 5, code: 'kind_invalid' }]);
    expect(await totals()).toEqual(before);
    expect(await productsOf(f.n1)).toEqual([]);
    expect(await productsOf(f.n2)).toEqual([]);
    expect((await productsOf(f.e))[0]).toMatchObject({ name: 'Old E name', version: 1 });
    const stored = await importRow(body.id);
    expect(stored).toMatchObject({
      status: 'previewed',
      fileKey: `tenants/${w.ta}/product-imports/${body.id}.xlsx`,
      errors: [{ row: 5, code: 'kind_invalid' }],
    });
    const jobs = await rows<{ payload: Record<string, unknown> }>(
      sql`SELECT payload FROM outbox_events WHERE id = ${uuidv5(`${body.id}/purge`, uuidv5.URL)}::uuid`,
    );
    expect(jobs).toHaveLength(1);
    expect(jobs[0]!.payload).toMatchObject({
      tenantId: w.ta,
      type: 'customer.file_purge',
      version: 1,
      data: { kind: 'product_import', id: body.id },
    });
    expect((await statusGet('owner', body.id)).headers['cache-control']).toBe('no-store');
  });

  it('3: confirm applies products and one receipt per warehouse; stock equals the ledger', async () => {
    const reply = await confirm('owner', f.previewId);
    expect(reply.status, reply.text).toBe(200);
    f.confirmed = statusOf(reply);
    expect(f.confirmed).toMatchObject({
      id: f.previewId,
      status: 'completed',
      rowCount: 4,
      processedRows: 4,
      created: 2,
      updated: 1,
      invalid: 1,
      documents: 2,
      stockLines: 3,
      errors: [{ row: 5, code: 'kind_invalid' }],
    });
    expect(f.confirmed.confirmedAt).not.toBeNull();
    expect(f.confirmed.completedAt).not.toBeNull();
    expect(await productsOf(f.bad)).toEqual([]);
    expect((await productsOf(f.e))[0]).toMatchObject({
      name: 'New E name',
      kind: 'retail',
      baseUnit: 'cái',
      price: 100_000,
      version: 2,
    });
    expect(await productsOf(f.n2)).toMatchObject([{ kind: 'retail', price: 250_000 }]);

    const docs = await openingDocs([f.whA.id, f.whB.id]);
    expect(docs).toHaveLength(2);
    expect(docs.map((d) => [d.wh, d.lines]).sort()).toEqual(
      [
        [f.whA.id, 2],
        [f.whB.id, 1],
      ].sort(),
    );
    for (const d of docs)
      expect(d).toMatchObject({ kind: 'receipt', source: 'manual', reason: 'opening_stock' });

    // Per-lot cost and quantity are the file's.
    expect(await lotsOf(f.n1)).toEqual([
      { lot: 'LOT-1', sup: 'LOT-1', cost: 1500, expiry: '2028-12-31' },
    ]);
    expect(await lotsOf(f.n2)).toEqual([
      { lot: `NB-${day()}-001`, sup: null, cost: 2000, expiry: null },
    ]);
    expect(await lotsOf(f.e)).toEqual([
      { lot: `NB-${day()}-001`, sup: null, cost: 3000, expiry: null },
    ]);
    expect(await balancesOf(f.n1)).toEqual([{ wh: f.whA.id, lot: 'LOT-1', qty: 5 }]);
    expect(await balancesOf(f.e)).toEqual([{ wh: f.whA.id, lot: `NB-${day()}-001`, qty: 4.5 }]);
    expect(await ledgerMismatches([f.n1, f.n2, f.e])).toBe(0);
    expect(await auditCount()).toBeGreaterThanOrEqual(3);
  });

  it('4: confirming again answers the stored status and writes nothing', async () => {
    const before = await totals();
    const again = await confirm('owner', f.previewId);
    expect(again.status, again.text).toBe(200);
    expect(statusOf(again)).toEqual(f.confirmed);
    expect(statusOf(await statusGet('owner', f.previewId))).toEqual(f.confirmed);
    expect(await totals()).toEqual(before);
    expect(await openingDocs([f.whA.id, f.whB.id])).toHaveLength(2);
  });

  it('5: the same content re-saved with other bytes: 409 IMPORT_ALREADY_APPLIED, nothing written', async () => {
    // The same four rows plus a blank row in the middle: other bytes, same normalized content.
    const again = await previewOf(
      'owner',
      workbook([
        fresh(f.n1, {
          category: 'Nhóm A',
          wh: f.whA.name,
          qty: '5',
          cost: '1500',
          lot: 'LOT-1',
          expiry: '31/12/2028',
        }),
        BLANK_ROW,
        row({
          code: f.n2,
          name: `Ten ${f.n2}`,
          kind: 'retail',
          unit: 'cái',
          price: '250.000',
          wh: f.whB.name,
          qty: '3',
          cost: '2000',
        }),
        row({
          code: f.e.toUpperCase(),
          name: 'New E name',
          wh: f.whA.name,
          qty: '4.5',
          cost: '3000',
        }),
        row({ code: f.bad, name: 'Bad kind', kind: 'foo', unit: 'ml' }),
      ]),
    );
    expect(again.id).not.toBe(f.previewId);
    const before = await totals();
    expect(codeOf(await confirm('owner', again.id))).toBe('409 IMPORT_ALREADY_APPLIED');
    expect(await totals()).toEqual(before);
    expect((await importRow(again.id))?.status).toBe('previewed');
    expect(await ledgerMismatches([f.n1, f.n2, f.e])).toBe(0);
  });

  it('6: a different file for the same warehouse adds to the stock (Q-94 3a) and the preview warns', async () => {
    const file = workbook([
      row({
        code: f.n1,
        wh: f.whA.name,
        qty: '7',
        cost: '1500',
        lot: 'LOT-1',
        expiry: '31/12/2028',
      }),
    ]);
    const body = await previewOf('owner', file);
    expect(body.summary).toMatchObject({
      valid: 1,
      newProducts: 0,
      existingProducts: 1,
      stockLines: 1,
      documents: 1,
    });
    expect(body.summary.repeatOpeningWarehouses).toBeGreaterThanOrEqual(1);
    const before = await openingDocs([f.whA.id]);
    const done = statusOf(await confirm('owner', body.id));
    expect(done).toMatchObject({ status: 'completed', created: 0, updated: 0, documents: 1 });
    expect(await openingDocs([f.whA.id])).toHaveLength(before.length + 1);
    // Same lot, cost and expiry: merged into LOT-1; the balance is old + new.
    expect(await lotsOf(f.n1)).toHaveLength(1);
    expect(await balancesOf(f.n1)).toEqual([{ wh: f.whA.id, lot: 'LOT-1', qty: 12 }]);
    expect(await ledgerMismatches([f.n1, f.n2, f.e])).toBe(0);
  });
});

describe('7: concurrent confirms of the same content', () => {
  it('two previews of identical content, two parallel confirms: one 200, one 409, one document set', async () => {
    const wh = await warehouse(w.branchA);
    const code = codeOf10('RACE');
    const file = workbook([fresh(code, { wh: wh.name, qty: '2', cost: '900', lot: 'R-1' })]);
    const [a, b] = [await previewOf('owner', file), await previewOf('owner', file)];
    expect(a.id).not.toBe(b.id);
    const [x, y] = await Promise.all([confirm('owner', a.id), confirm('owner', b.id)]);
    expect([x.status, y.status].sort()).toEqual([200, 409]);
    const loser = x.status === 409 ? x : y;
    expect(codeOf(loser)).toBe('409 IMPORT_ALREADY_APPLIED');
    expect(await openingDocs([wh.id])).toHaveLength(1);
    expect(await balancesOf(code)).toEqual([{ wh: wh.id, lot: 'R-1', qty: 2 }]);
    expect(await productsOf(code)).toHaveLength(1);
    expect(await ledgerMismatches([code])).toBe(0);
  });
});

describe('8: existing and archived products', () => {
  it('8: an existing code in another case is updated in place; kind and unit never change', async () => {
    const code = `ab8-${suffix()}`;
    const id = await productViaApi({
      code,
      name: 'Old name',
      kind: 'retail',
      baseUnit: 'cái',
      salePriceVnd: 50_000,
    });
    const [before] = await productsOf(code);
    const file = workbook([row({ code: code.toUpperCase(), name: 'Renamed', price: '60.000' })]);
    const body = await previewOf('owner', file);
    expect(body.summary).toMatchObject({ valid: 1, newProducts: 0, existingProducts: 1 });
    expect(statusOf(await confirm('owner', body.id))).toMatchObject({
      status: 'completed',
      created: 0,
      updated: 1,
    });
    const rowsAfter = await productsOf(code);
    expect(rowsAfter).toHaveLength(1);
    expect(rowsAfter[0]).toMatchObject({
      id,
      code,
      name: 'Renamed',
      kind: 'retail',
      baseUnit: 'cái',
      price: 60_000,
      version: before!.version + 1,
    });
  });

  it('8: another kind or unit, or an archived product, rejects only that row', async () => {
    const x = `x8-${suffix()}`;
    const arch = `arch8-${suffix()}`;
    const ok = codeOf10('OK8');
    await productViaApi({ code: x, name: 'X', kind: 'retail', baseUnit: 'cái' });
    const archId = await productViaApi({
      code: arch,
      name: 'Arch',
      kind: 'consumable',
      baseUnit: 'ml',
    });
    const archived = await w.post('owner', `/inventory/products/${archId}/archive`);
    expect(archived.status, archived.text).toBe(200);
    const [xBefore] = await productsOf(x);
    const body = await previewOf(
      'owner',
      workbook([
        row({ code: x, name: 'Changed', kind: 'consumable' }),
        row({ code: x, unit: 'ml' }),
        row({ code: arch, name: 'Again' }),
        fresh(ok),
      ]),
    );
    expect(body.errors).toEqual([
      { row: 2, code: 'kind_mismatch' },
      { row: 3, code: 'base_unit_mismatch' },
      { row: 4, code: 'product_archived' },
    ]);
    expect(body.summary).toMatchObject({ valid: 1, invalid: 3, newProducts: 1 });
    expect(statusOf(await confirm('owner', body.id))).toMatchObject({
      status: 'completed',
      created: 1,
      updated: 0,
      invalid: 3,
    });
    expect(await productsOf(ok)).toHaveLength(1);
    expect((await productsOf(x))[0]).toMatchObject({
      name: 'X',
      kind: 'retail',
      baseUnit: 'cái',
      version: xBefore!.version,
    });
    expect((await productsOf(arch))[0]).toMatchObject({ name: 'Arch', status: 'archived' });
  });
});

describe('9: warehouses', () => {
  it('an unknown or ambiguous warehouse name rejects its row; valid rows import; none is created', async () => {
    const good = await warehouse(w.branchA);
    const twin = `Kho trung ${suffix()}`;
    await warehouse(w.branchA, twin);
    await warehouse(w.branchB, twin);
    const [ok, unknown, ambiguous] = [codeOf10('W-OK'), codeOf10('W-NF'), codeOf10('W-AMB')];
    const warehouses = () =>
      rows<{ n: number }>(sql`SELECT count(*)::int AS "n" FROM warehouses`).then((r) => r[0]!.n);
    const before = await warehouses();
    const body = await previewOf(
      'owner',
      workbook([
        fresh(ok, { wh: good.name, qty: '1' }),
        fresh(unknown, { wh: `Kho khong co ${suffix()}`, qty: '1' }),
        fresh(ambiguous, { wh: twin, qty: '1' }),
      ]),
    );
    expect(body.errors).toEqual([
      { row: 3, code: 'warehouse_not_found' },
      { row: 4, code: 'warehouse_ambiguous' },
    ]);
    expect(body.summary).toMatchObject({ valid: 1, invalid: 2, stockLines: 1 });
    expect(statusOf(await confirm('owner', body.id))).toMatchObject({
      status: 'completed',
      created: 1,
      invalid: 2,
    });
    expect(await productsOf(ok)).toHaveLength(1);
    expect(await productsOf(unknown)).toEqual([]);
    expect(await productsOf(ambiguous)).toEqual([]);
    expect(await balancesOf(ok)).toMatchObject([{ wh: good.id, qty: 1 }]);
    expect(await warehouses()).toBe(before);
  });
});

describe('10: lot rules', () => {
  it('10: blank lots get NB codes; another cost makes a #2 child; same cost and expiry merges', async () => {
    const wh = await warehouse(w.branchA);
    const [blank, split, merged] = [codeOf10('L-BLANK'), codeOf10('L-SPLIT'), codeOf10('L-MERGE')];
    const body = await previewOf(
      'owner',
      workbook([
        fresh(blank, { wh: wh.name, qty: '1' }),
        fresh(blank, { wh: wh.name, qty: '2' }),
        fresh(split, { wh: wh.name, qty: '1', cost: '1000', lot: 'SUP-1' }),
        fresh(split, { wh: wh.name, qty: '2', cost: '2000', lot: 'SUP-1' }),
        fresh(merged, { wh: wh.name, qty: '1', cost: '1000', lot: 'SUP-2', expiry: '31/12/2028' }),
        fresh(merged, { wh: wh.name, qty: '2', cost: '1000', lot: 'SUP-2', expiry: '31/12/2028' }),
      ]),
    );
    expect(body.summary).toMatchObject({ valid: 6, newProducts: 3, stockLines: 6, documents: 1 });
    expect(statusOf(await confirm('owner', body.id))).toMatchObject({ created: 3, stockLines: 6 });
    const day = lotDatePart(new Date());
    expect((await lotsOf(blank)).map((l) => l.lot)).toEqual([`NB-${day}-001`, `NB-${day}-002`]);
    expect(await balancesOf(blank)).toEqual([
      { wh: wh.id, lot: `NB-${day}-001`, qty: 1 },
      { wh: wh.id, lot: `NB-${day}-002`, qty: 2 },
    ]);
    expect(await lotsOf(split)).toEqual([
      { lot: 'SUP-1', sup: 'SUP-1', cost: 1000, expiry: null },
      { lot: 'SUP-1#2', sup: 'SUP-1', cost: 2000, expiry: null },
    ]);
    expect(await balancesOf(split)).toEqual([
      { wh: wh.id, lot: 'SUP-1', qty: 1 },
      { wh: wh.id, lot: 'SUP-1#2', qty: 2 },
    ]);
    expect(await lotsOf(merged)).toEqual([
      { lot: 'SUP-2', sup: 'SUP-2', cost: 1000, expiry: '2028-12-31' },
    ]);
    expect(await balancesOf(merged)).toEqual([{ wh: wh.id, lot: 'SUP-2', qty: 3 }]);
    expect((await movementsOf(merged)).map((m) => m.qty)).toEqual([1, 2]);
    expect(await ledgerMismatches([blank, split, merged])).toBe(0);
  });
});

describe('11: cost permission', () => {
  it('11: without inventory.cost_view a cost cell is cost_forbidden; no-cost rows import with a null cost', async () => {
    await w.setPermissions(
      'tech2',
      [
        { permission: 'inventory.view', scope: 'all' },
        { permission: 'inventory.manage', scope: 'all' },
      ],
      [w.branchA, w.branchB],
    );
    const wh = await warehouse(w.branchA);
    const [withCost, noCost] = [codeOf10('C-COST'), codeOf10('C-FREE')];
    const body = await previewOf(
      'tech2',
      workbook([
        fresh(withCost, { wh: wh.name, qty: '1', cost: '1000' }),
        fresh(noCost, { wh: wh.name, qty: '2' }),
      ]),
    );
    expect(body.errors).toEqual([{ row: 2, code: 'cost_forbidden' }]);
    expect(body.summary).toMatchObject({ valid: 1, invalid: 1, linesWithoutCost: 1 });
    expect(statusOf(await confirm('tech2', body.id))).toMatchObject({ created: 1, invalid: 1 });
    expect(await productsOf(withCost)).toEqual([]);
    expect(await lotsOf(noCost)).toMatchObject([{ cost: null }]);
    expect((await movementsOf(noCost))[0]).toMatchObject({ cost: null, qty: 2 });
  });

  it('11: cost_view limited to branch A: a cost on a branch A warehouse is fine, on branch B it is cost_forbidden', async () => {
    await w.setPermissions(
      'mgrB',
      [
        { permission: 'inventory.view', scope: 'all' },
        { permission: 'inventory.manage', scope: 'all' },
        { permission: 'inventory.cost_view', scope: 'branch' },
      ],
      [w.branchA],
    );
    const [khoA, khoB] = [await warehouse(w.branchA), await warehouse(w.branchB)];
    const [s1, s2, s3] = [codeOf10('S-A'), codeOf10('S-B'), codeOf10('S-B0')];
    const body = await previewOf(
      'mgrB',
      workbook([
        fresh(s1, { wh: khoA.name, qty: '1', cost: '500' }),
        fresh(s2, { wh: khoB.name, qty: '1', cost: '700' }),
        fresh(s3, { wh: khoB.name, qty: '1' }),
      ]),
    );
    expect(body.errors).toEqual([{ row: 3, code: 'cost_forbidden' }]);
    expect(statusOf(await confirm('mgrB', body.id))).toMatchObject({ created: 2, invalid: 1 });
    expect(await lotsOf(s1)).toMatchObject([{ cost: 500 }]);
    expect(await lotsOf(s3)).toMatchObject([{ cost: null }]);
    expect(await productsOf(s2)).toEqual([]);
  });
});

describe('12: size', () => {
  it('12: 201 stock lines in one warehouse make two receipts (200 + 1)', async () => {
    const wh = await warehouse(w.branchA);
    const prefix = codeOf10('LINES');
    const codes = Array.from({ length: 201 }, (_, i) => `${prefix}-${i}`);
    const body = await previewOf(
      'owner',
      workbook(codes.map((c) => fresh(c, { wh: wh.name, qty: '1', cost: '100' }))),
    );
    expect(body.summary).toMatchObject({ valid: 201, stockLines: 201, documents: 2 });
    expect(statusOf(await confirm('owner', body.id))).toMatchObject({
      created: 201,
      documents: 2,
      stockLines: 201,
    });
    expect((await openingDocs([wh.id])).map((d) => d.lines).sort((a, b) => a - b)).toEqual([
      1, 200,
    ]);
    expect(await ledgerMismatches(codes)).toBe(0);
  }, 120_000);

  it('12: a 5,000 row file (4,800 product-only rows and 200 stock lines) completes', async () => {
    const wh = await warehouse(w.branchA);
    const prefix = codeOf10('B5');
    const data = Array.from({ length: 5000 }, (_, i) =>
      fresh(
        `${prefix}-${i}`,
        i < 200 ? { wh: wh.name, qty: '1', cost: '100', lot: `B5-${i}` } : {},
      ),
    );
    const file = workbook(data);
    expect(file.length).toBeLessThan(MAX);
    const body = await previewOf('owner', file);
    expect(body).toMatchObject({
      rowCount: 5000,
      summary: { valid: 5000, invalid: 0, newProducts: 5000, stockLines: 200, documents: 1 },
    });
    const started = Date.now();
    const reply = await confirm('owner', body.id);
    const elapsed = Date.now() - started;
    console.info(`product import: confirm of 5000 rows took ${elapsed} ms`);
    expect(reply.status, reply.text).toBe(200);
    expect(statusOf(reply)).toMatchObject({
      status: 'completed',
      created: 5000,
      documents: 1,
      stockLines: 200,
    });
    expect(
      (
        await rows<{ n: number }>(
          sql`SELECT count(*)::int AS "n" FROM products WHERE code LIKE ${`${prefix}-%`}`,
        )
      )[0]!.n,
    ).toBe(5000);
    expect((await openingDocs([wh.id])).map((d) => d.lines)).toEqual([200]);
  }, 300_000);
});

describe('13: nothing to apply', () => {
  it('13: all rows invalid: 422 IMPORT_NOTHING_TO_APPLY, the row stays previewed; a corrected file confirms', async () => {
    const code = codeOf10('NOAPPLY');
    const bad = await previewOf(
      'owner',
      workbook([row({ code, name: 'Bad', kind: 'foo', unit: 'ml' })]),
    );
    expect(bad.summary).toMatchObject({ valid: 0, invalid: 1 });
    const before = await totals();
    expect(codeOf(await confirm('owner', bad.id))).toBe('422 IMPORT_NOTHING_TO_APPLY');
    expect((await importRow(bad.id))?.status).toBe('previewed');
    expect(await totals()).toEqual(before);
    const good = await previewOf('owner', workbook([fresh(code)]));
    expect(statusOf(await confirm('owner', good.id))).toMatchObject({
      status: 'completed',
      created: 1,
    });
    expect(await productsOf(code)).toHaveLength(1);
  });
});

describe('14: formulas and text cells', () => {
  it('14: a text cell "=1+1" is a literal name; a formula cell refuses the file with a reason code only', async () => {
    const code = codeOf10('FX');
    const text = await previewOf('owner', workbook([fresh(code, { name: '=1+1' })]));
    expect(statusOf(await confirm('owner', text.id))).toMatchObject({ created: 1 });
    expect((await productsOf(code))[0]).toMatchObject({ name: '=1+1' });

    const put = vi.spyOn(ImportStorage.prototype, 'putObject');
    const before = await importCount();
    const formula = await upload(
      'owner',
      workbook([[codeOf10('FY'), '<c><f>1+1</f><v>2</v></c>', '', 'consumable', 'ml']]),
    );
    expect(codeOf(formula)).toBe('422 IMPORT_FILE_INVALID');
    const { detail } = problemOf(formula.text);
    expect(detail).toMatch(/^formula@R2C\d+$/u);
    expect(formula.text).not.toContain('1+1');
    expect(await importCount()).toBe(before);
    expect(put).not.toHaveBeenCalled();
  });
});

describe('15: limits', () => {
  it('15: a body over 5 MiB is refused, declared and streamed; the media type and an empty body too', async () => {
    const declared = await upload('owner', Buffer.alloc(MAX + 1));
    expect(declared.status).toBe(422);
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
    const wrongType = await upload('owner', Buffer.from('{}'), 'application/json');
    expect(problemOf(wrongType.text)).toMatchObject({
      code: 'IMPORT_FILE_INVALID',
      detail: 'content_type',
    });
    expect(codeOf(await upload('owner', Buffer.alloc(0)))).toBe('422 IMPORT_FILE_INVALID');
    expect(await importCount()).toBe(0);
  });

  it('15: 5,001 data rows and a wrong header row are refused', async () => {
    const many = Array.from({ length: 5001 }, () => ['G', 'Ten', '', 'consumable', 'ml']);
    expect(codeOf(await upload('owner', workbook(many)))).toBe('422 IMPORT_FILE_INVALID');
    expect(codeOf(await upload('owner', workbook([['G', 'Ten']], ['A', 'B', 'C', 'D', 'E'])))).toBe(
      '422 IMPORT_FILE_INVALID',
    );
    expect(await importCount()).toBe(0);
  });

  it('15: the 21st preview of the day: 409 IMPORT_LIMIT, nothing stored', async () => {
    await asOwnerTenant(w.ta, (client) =>
      client.query(
        `INSERT INTO product_imports (id, tenant_id, created_by, file_key, file_bytes,
          content_sha256, row_count, preview, file_expires_at)
        SELECT g, $1::uuid, $2::uuid, 'tenants/' || $1::text || '/product-imports/' || g::text
          || '.xlsx', 1, repeat('a', 64), 0, '{}'::jsonb, now() + interval '7 days'
        FROM (SELECT gen_random_uuid() AS g FROM generate_series(1, 19)) s`,
        [w.ta, w.actors.owner.userId],
      ),
    );
    const twentieth = await upload('owner', workbook([fresh(codeOf10('LIM'))]));
    expect(twentieth.status, twentieth.text).toBe(201);
    const put = vi.spyOn(ImportStorage.prototype, 'putObject');
    expect(codeOf(await upload('owner', workbook([fresh(codeOf10('LIM'))])))).toBe(
      '409 IMPORT_LIMIT',
    );
    expect(put).not.toHaveBeenCalled();
    expect(await importCount()).toBe(20);
  });
});

describe('16: privacy', () => {
  it('16: audit rows hold counts only, one per document; no cell text in any answer, row, outbox, audit or log', async () => {
    const wh = await warehouse(w.branchA);
    const [p1, p2, bad] = [`${MARKER}-A`, `${MARKER}-B`, `${MARKER}-BAD`];
    const file = workbook([
      fresh(p1, {
        name: `Ten ${MARKER}`,
        category: `Nhom ${MARKER}`,
        wh: wh.name,
        qty: '2',
        cost: '100',
        lot: `LOT-${MARKER}`,
      }),
      fresh(p2, { name: `Ten ${MARKER} 2` }),
      row({ code: bad, name: `Ten ${MARKER} 3`, kind: `kind ${MARKER}`, unit: 'ml' }),
    ]);
    const previewReply = await upload('owner', file);
    expect(previewReply.status, previewReply.text).toBe(201);
    const body = productImportPreviewSchema.parse(json(previewReply.text));
    const confirmReply = await confirm('owner', body.id);
    expect(confirmReply.status, confirmReply.text).toBe(200);
    const done = statusOf(confirmReply);
    const statusReply = await statusGet('owner', body.id);

    const docs = await openingDocs([wh.id]);
    expect(docs).toHaveLength(1);
    const audits = await rows<{
      action: string;
      objectType: string;
      objectId: string;
      actorKind: string;
      after: Record<string, unknown>;
      text: string;
    }>(
      sql`SELECT action, object_type AS "objectType", object_id::text AS "objectId",
        actor_kind AS "actorKind", after,
        coalesce(after::text, '') || coalesce(before::text, '') AS "text"
      FROM audit_logs
      WHERE (action = 'inventory.product_catalog_imported' AND object_id = ${body.id}::uuid)
        OR (action = 'inventory.document_posted'
          AND object_id = ANY(${sql.param(docs.map((d) => d.id))}::uuid[]))
      ORDER BY action`,
    );
    expect(audits.map((a) => a.action)).toEqual([
      'inventory.document_posted',
      'inventory.product_catalog_imported',
    ]);
    const [posted, imported] = audits;
    expect(imported).toMatchObject({
      objectType: 'product_import',
      objectId: body.id,
      actorKind: 'user',
      after: {
        status: 'completed',
        created: 2,
        updated: 0,
        invalid: 1,
        documents: 1,
        stockLines: 1,
      },
    });
    expect(Object.keys(imported!.after).sort()).toEqual(
      ['created', 'documents', 'invalid', 'status', 'stockLines', 'updated'].sort(),
    );
    expect(posted).toMatchObject({
      objectType: 'stock_document',
      objectId: docs[0]!.id,
      after: {
        documentId: docs[0]!.id,
        kind: 'receipt',
        source: 'manual',
        lineCount: 1,
        warehouseIds: [wh.id],
      },
    });
    expect(done.errors).toEqual([{ row: 4, code: 'kind_invalid' }]);

    const stored = await rows<{ text: string }>(
      sql`SELECT errors::text || preview::text AS "text" FROM product_imports WHERE id = ${body.id}::uuid`,
    );
    const outbox = await rows<{ n: number }>(
      sql`SELECT count(*)::int AS "n" FROM outbox_events WHERE payload::text LIKE ${`%${MARKER}%`}`,
    );
    const auditAll = await rows<{ n: number }>(
      sql`SELECT count(*)::int AS "n" FROM audit_logs
        WHERE coalesce(after::text, '') LIKE ${`%${MARKER}%`}
          OR coalesce(before::text, '') LIKE ${`%${MARKER}%`}`,
    );
    for (const text of [
      previewReply.text,
      confirmReply.text,
      statusReply.text,
      stored[0]!.text,
      ...audits.map((a) => a.text),
    ])
      expect(text).not.toContain(MARKER);
    expect(outbox[0]!.n).toBe(0);
    expect(auditAll[0]!.n).toBe(0);
    expect(logs.join('\n')).not.toContain(MARKER);
  });
});

describe('17: atomicity', () => {
  it('17: a ledger error in the last step rolls back products, documents, movements and audit', async () => {
    const wh = await warehouse(w.branchA);
    const [p1, p2] = [codeOf10('ATOM1'), codeOf10('ATOM2')];
    const longLot = 'L'.repeat(40);
    // The second P2 line has the same lot and another cost: its child lot `<40 chars>#2` is 42 long.
    const body = await previewOf(
      'owner',
      workbook([
        fresh(p1),
        fresh(p2, { wh: wh.name, qty: '1', cost: '1000', lot: longLot }),
        fresh(p2, { wh: wh.name, qty: '1', cost: '2000', lot: longLot }),
      ]),
    );
    expect(body.summary).toMatchObject({ valid: 3, invalid: 0, newProducts: 2, stockLines: 2 });
    const [totalsBefore, auditsBefore] = [await totals(), await auditCount()];
    expect(codeOf(await confirm('owner', body.id))).toBe('422 LOT_CODE_TOO_LONG');
    expect(await productsOf(p1)).toEqual([]);
    expect(await productsOf(p2)).toEqual([]);
    expect(await openingDocs([wh.id])).toEqual([]);
    expect(await totals()).toEqual(totalsBefore);
    expect(await auditCount()).toBe(auditsBefore);
    expect((await importRow(body.id))?.status).toBe('previewed');
  });
});

describe('permissions', () => {
  const tiny = () => workbook([fresh(codeOf10('PERM'))]);

  it('P1: the owner may use all four routes', async () => {
    expect((await rawGet('owner', `${BASE}/template`)).status).toBe(200);
    const body = await previewOf('owner', tiny());
    expect((await statusGet('owner', body.id)).status).toBe(200);
    expect((await confirm('owner', body.id)).status).toBe(200);
  });

  it('P2: a branch-scope manager, a sale, a doctor and a technician: 403 on all four routes, no import row', async () => {
    const before = await importCount();
    for (const key of ['mgrA', 'sale', 'doctor', 'tech'] as const) {
      // A JSON body type would be 422 content_type had the body been read: 403 comes first.
      const refused = await upload(key, Buffer.from('{}'), 'application/json');
      expect(codeOf(refused), key).toBe('403 PERMISSION_DENIED');
      // The handler refuses the unread body with Connection: close (the guard answers the others).
      if (key === 'mgrA') expect(String(refused.headers.connection).toLowerCase()).toBe('close');
      expect(codeOf(await w.get(key, `${BASE}/template`)), key).toBe('403 PERMISSION_DENIED');
      expect(codeOf(await statusGet(key, uuidv7())), key).toBe('403 PERMISSION_DENIED');
      expect(codeOf(await confirm(key, uuidv7())), key).toBe('403 PERMISSION_DENIED');
    }
    expect(codeOf(await upload('mgrA', tiny()))).toBe('403 PERMISSION_DENIED');
    expect(await importCount()).toBe(before);
  });

  it('P3: another user with manage on all asking for the owner’s import: 404; a malformed id: 404', async () => {
    await w.setPermissions(
      'tech2',
      [
        { permission: 'inventory.view', scope: 'all' },
        { permission: 'inventory.manage', scope: 'all' },
      ],
      [w.branchA, w.branchB],
    );
    const code = codeOf10('P3');
    const { id } = await previewOf('owner', workbook([fresh(code)]));
    expect(codeOf(await statusGet('tech2', id))).toBe('404 NOT_FOUND');
    expect(codeOf(await confirm('tech2', id))).toBe('404 NOT_FOUND');
    for (const key of ['tech2', 'owner'] as const) {
      expect(codeOf(await statusGet(key, 'not-a-uuid')), key).toBe('404 NOT_FOUND');
      expect(codeOf(await confirm(key, 'not-a-uuid')), key).toBe('404 NOT_FOUND');
    }
    expect((await importRow(id))?.status).toBe('previewed');
    expect(await productsOf(code)).toEqual([]);
  });

  it('P4: another tenant’s owner using this tenant’s id: 404, and that tenant holds no such row', async () => {
    const { id } = await previewOf('owner', tiny());
    expect(codeOf(await statusGet('ownerB', id))).toBe('404 NOT_FOUND');
    expect(codeOf(await confirm('ownerB', id))).toBe('404 NOT_FOUND');
    const foreign = await rows<{ n: number }>(
      sql`SELECT count(*)::int AS "n" FROM product_imports WHERE id = ${id}::uuid`,
      w.tb,
    );
    expect(foreign[0]!.n).toBe(0);
    expect((await importRow(id))?.status).toBe('previewed');
  });

  it('P5: a plan without the inventory feature: the owner gets INVENTORY_DISABLED on all four routes, a sale PERMISSION_DENIED', async () => {
    const body = await previewOf('owner', tiny());
    await w.setInventoryEnabled(false);
    try {
      expect(codeOf(await w.get('owner', `${BASE}/template`))).toBe('403 INVENTORY_DISABLED');
      expect(codeOf(await upload('owner', tiny()))).toBe('403 INVENTORY_DISABLED');
      expect(codeOf(await statusGet('owner', body.id))).toBe('403 INVENTORY_DISABLED');
      expect(codeOf(await confirm('owner', body.id))).toBe('403 INVENTORY_DISABLED');
      expect(codeOf(await w.get('sale', `${BASE}/template`))).toBe('403 PERMISSION_DENIED');
      expect(codeOf(await upload('sale', tiny()))).toBe('403 PERMISSION_DENIED');
      expect(codeOf(await statusGet('sale', body.id))).toBe('403 PERMISSION_DENIED');
      expect(codeOf(await confirm('sale', body.id))).toBe('403 PERMISSION_DENIED');
    } finally {
      await w.setInventoryEnabled(true);
    }
    expect((await importRow(body.id))?.status).toBe('previewed');
    expect((await rawGet('owner', `${BASE}/template`)).status).toBe(200);
  });

  it('P6: manage revoked between preview and confirm: 403 and nothing applied', async () => {
    const role = await w.setPermissions(
      'tech2',
      [
        { permission: 'inventory.view', scope: 'all' },
        { permission: 'inventory.manage', scope: 'all' },
      ],
      [w.branchA, w.branchB],
    );
    const code = codeOf10('P6');
    const { id } = await previewOf('tech2', workbook([fresh(code)]));
    await role.revoke('inventory.manage');
    const before = await totals();
    expect(codeOf(await confirm('tech2', id))).toBe('403 PERMISSION_DENIED');
    expect(await productsOf(code)).toEqual([]);
    expect(await totals()).toEqual(before);
    expect((await importRow(id))?.status).toBe('previewed');
  });

  it('P7: previewed by one user, read and confirmed by another: 404; the creator keeps access', async () => {
    await w.setPermissions(
      'tech2',
      [
        { permission: 'inventory.view', scope: 'all' },
        { permission: 'inventory.manage', scope: 'all' },
      ],
      [w.branchA, w.branchB],
    );
    const code = codeOf10('P7');
    const { id } = await previewOf('tech2', workbook([fresh(code)]));
    expect(codeOf(await statusGet('owner', id))).toBe('404 NOT_FOUND');
    expect(codeOf(await confirm('owner', id))).toBe('404 NOT_FOUND');
    expect(await productsOf(code)).toEqual([]);
    expect((await statusGet('tech2', id)).status).toBe(200);
    expect((await confirm('tech2', id)).status).toBe(200);
    expect(await productsOf(code)).toHaveLength(1);
  });
});
