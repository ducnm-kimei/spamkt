// S8-08a: the append-only stock ledger writer; balances are maintained only by DB triggers.
import {
  convertToBaseQuantity,
  INVENTORY_ERROR_CODES,
  lotDatePart,
  resolveReceiptLot,
  stockDocumentCode,
  stockDocumentSchema,
  type LotCandidate,
  type StockDocument,
  type StockDocumentKind,
  type StockMovementKind,
} from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { randomBytes } from 'node:crypto';
import { v7 as uuidv7 } from 'uuid';
import type { Tx } from '../../platform/db/index.js';
import { AppException } from '../../platform/errors/problem.filter.js';
import { scopedNotFound } from '../rbac/scope-sql.js';
import { armInventoryAlert, armInventoryAlertIfRelevant } from './inventory-alert.schedule.js';
import { badRequest, type Coverage, rowsOf } from './inventory-access.js';

export type LedgerLine = {
  lineNo: number;
  kind: StockMovementKind;
  warehouseId: string;
  productId: string;
  enteredUnit?: string;
  enteredQuantity: string;
  lotCode: string;
  expiryDate: string | null;
  unitCostVnd?: number | null;
  supplierLotCode?: string | null;
  countedQuantity?: string | null;
  purchaseOrderLineId?: string;
};
export type PostDocumentInput = {
  kind: StockDocumentKind;
  source: 'manual' | 'purchase_receipt' | 'auto_deduct' | 'auto_retry';
  warehouseId: string;
  destWarehouseId: string | null;
  appointmentId?: string | null;
  customerOrderId?: string | null;
  actorUserId: string | null;
  pendingIssueId?: string | null;
  documentId?: string;
  idempotencyKey: string | null;
  requestHash: string | null;
  reasonCode: string | null;
  note: string | null;
  lines: LedgerLine[];
};
type PreparedLine = Omit<LedgerLine, 'enteredUnit'> & {
  enteredUnit: string;
  quantity: string;
  unitFactor: string;
};
/** Movement kinds that add stock; a `sale_return` goes back to the sold lot and never carries a cost. */
const INBOUND_KINDS: ReadonlySet<StockMovementKind> = new Set([
  'receipt',
  'transfer_in',
  'sale_return',
]);
const fail = (status: number, code: string) => new AppException(status, code);
const costAllowed = (cov: Coverage) =>
  cov.all ? sql`true` : sql`w.branch_id = ANY(${sql.param(cov.branchIds)}::uuid[])`;

async function resolveReceiptLots(tx: Tx, prepared: PreparedLine[]) {
  const now = new Date();
  const datePart = lotDatePart(now);
  const groups = new Map<
    string,
    { productId: string; explicit: string | null; lines: PreparedLine[] }
  >();
  for (const line of prepared) {
    if (line.kind !== 'receipt') continue;
    const explicit = line.lotCode === '' ? null : line.lotCode;
    const base = explicit ?? `NB-${datePart}-`;
    const key = `${line.productId}:${base}`;
    const group = groups.get(key);
    if (group) group.lines.push(line);
    else groups.set(key, { productId: line.productId, explicit, lines: [line] });
  }
  for (const key of [...groups.keys()].sort()) {
    const group = groups.get(key)!;
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(hashtextextended(current_setting('app.tenant_id') || ':lot:' || ${key}, 0))`,
    );
    const candidates = await rowsOf<LotCandidate>(
      tx,
      group.explicit === null
        ? sql`SELECT lot_code AS "lotCode", supplier_lot_code AS "supplierLotCode",
            expiry_date::text AS "expiryDate", unit_cost_vnd::int AS "unitCostVnd"
          FROM stock_lots WHERE product_id = ${group.productId}::uuid
            AND lot_code LIKE ${`NB-${datePart}-%`}`
        : sql`SELECT lot_code AS "lotCode", supplier_lot_code AS "supplierLotCode",
            expiry_date::text AS "expiryDate", unit_cost_vnd::int AS "unitCostVnd"
          FROM stock_lots WHERE product_id = ${group.productId}::uuid
            AND (lot_code = ${group.explicit} OR supplier_lot_code = ${group.explicit}
              OR starts_with(lot_code, ${`${group.explicit}#`}))`,
    );
    for (const line of group.lines.sort((a, b) => a.lineNo - b.lineNo)) {
      let resolved;
      try {
        resolved = resolveReceiptLot({
          lotCode: line.lotCode === '' ? null : line.lotCode,
          expiryDate: line.expiryDate,
          unitCostVnd: line.unitCostVnd ?? null,
          candidates,
          datePart,
        });
      } catch (error) {
        if (error instanceof Error && error.message === 'LOT_CODE_TOO_LONG')
          throw fail(422, INVENTORY_ERROR_CODES.LOT_CODE_TOO_LONG);
        throw error;
      }
      line.lotCode = resolved.lotCode;
      line.supplierLotCode = resolved.supplierLotCode;
      if (resolved.created) {
        candidates.push({
          lotCode: resolved.lotCode,
          supplierLotCode: resolved.supplierLotCode,
          expiryDate: line.expiryDate,
          unitCostVnd: line.unitCostVnd ?? null,
        });
      }
    }
  }
}

export async function insertDocumentHeader(
  tx: Tx,
  input: Omit<PostDocumentInput, 'lines'>,
): Promise<string> {
  let documentId: string | undefined;
  for (let attempt = 0; attempt < 3 && !documentId; attempt++) {
    const id = uuidv7();
    const code = stockDocumentCode(input.kind, new Date(), randomBytes(3));
    documentId = (
      await rowsOf<{ id: string }>(
        tx,
        sql`
      INSERT INTO stock_documents (id, tenant_id, code, kind, source, warehouse_id,
        dest_warehouse_id, appointment_id, customer_order_id, idempotency_key, request_hash, actor_kind, created_by, reason_code, note)
      VALUES (${id}::uuid, current_setting('app.tenant_id')::uuid, ${code}, ${input.kind},
        ${input.source}, ${input.warehouseId}::uuid, ${input.destWarehouseId}::uuid,
        ${input.appointmentId ?? null}::uuid, ${input.customerOrderId ?? null}::uuid,
        ${input.idempotencyKey}, ${input.requestHash}, ${input.actorUserId === null ? 'system' : 'user'}, ${input.actorUserId}::uuid,
        ${input.reasonCode}, ${input.note})
      ON CONFLICT ON CONSTRAINT stock_documents_code_key DO NOTHING RETURNING id::text AS id`,
      )
    )[0]?.id;
  }
  if (!documentId) throw new Error('stock document code allocation failed');
  return documentId;
}

export async function postDocument(tx: Tx, input: PostDocumentInput): Promise<string> {
  const warehouseIds = [
    ...new Set(
      [input.warehouseId, ...(input.destWarehouseId ? [input.destWarehouseId] : [])].map((id) =>
        id.toLowerCase(),
      ),
    ),
  ];
  const warehouses = await rowsOf<{ id: string; status: string }>(
    tx,
    sql`
    SELECT id::text AS id, status FROM warehouses WHERE id = ANY(${sql.param(warehouseIds)}::uuid[])
    ORDER BY id FOR SHARE`,
  );
  if (warehouses.length !== warehouseIds.length) throw scopedNotFound();
  if (warehouses.some((row) => row.status === 'archived'))
    throw fail(422, INVENTORY_ERROR_CODES.WAREHOUSE_ARCHIVED);

  const productIds = [...new Set(input.lines.map((line) => line.productId.toLowerCase()))];
  // Stocktakes exclude concurrent ledger writers so the archived-product balance check stays valid.
  const products = await rowsOf<{ id: string; status: string; baseUnit: string }>(
    tx,
    sql`
    SELECT id::text AS id, status, base_unit AS "baseUnit" FROM products
    WHERE id = ANY(${sql.param(productIds)}::uuid[]) ORDER BY id
    ${input.kind === 'stocktake' ? sql`FOR NO KEY UPDATE` : sql`FOR SHARE`}`,
  );
  if (products.length !== productIds.length) throw scopedNotFound();
  const archivedProductIds = new Set(
    products.filter((row) => row.status === 'archived').map((row) => row.id.toLowerCase()),
  );
  if (
    input.lines.some(
      (line) =>
        archivedProductIds.has(line.productId.toLowerCase()) && INBOUND_KINDS.has(line.kind),
    )
  )
    throw fail(422, INVENTORY_ERROR_CODES.PRODUCT_ARCHIVED);
  const units = await rowsOf<{ productId: string; name: string; factor: string }>(
    tx,
    sql`
    SELECT product_id::text AS "productId", name, factor::text AS factor FROM product_units
    WHERE product_id = ANY(${sql.param(productIds)}::uuid[])`,
  );
  const baseUnits = new Map(products.map((row) => [row.id.toLowerCase(), row.baseUnit]));
  const factors = new Map(
    units.map((unit) => [`${unit.productId.toLowerCase()}:${unit.name}`, unit.factor]),
  );
  const prepared: PreparedLine[] = input.lines.map((line) => {
    const productId = line.productId.toLowerCase();
    if (line.kind === 'stocktake') {
      const baseUnit = baseUnits.get(productId);
      const countedQuantity = line.countedQuantity;
      if (baseUnit === undefined || countedQuantity == null)
        throw fail(422, INVENTORY_ERROR_CODES.QUANTITY_INVALID);
      return {
        ...line,
        warehouseId: line.warehouseId.toLowerCase(),
        productId,
        enteredUnit: baseUnit,
        enteredQuantity: countedQuantity,
        quantity: '1',
        unitFactor: '1',
      };
    }
    const enteredUnit = line.enteredUnit;
    if (enteredUnit === undefined) throw fail(422, INVENTORY_ERROR_CODES.QUANTITY_INVALID);
    const factor =
      enteredUnit === baseUnits.get(productId) ? '1' : factors.get(`${productId}:${enteredUnit}`);
    if (factor === undefined) throw fail(422, INVENTORY_ERROR_CODES.QUANTITY_INVALID);
    const converted = convertToBaseQuantity(line.enteredQuantity, factor);
    if (!converted.ok) throw fail(422, INVENTORY_ERROR_CODES.QUANTITY_INVALID);
    return {
      ...line,
      warehouseId: line.warehouseId.toLowerCase(),
      productId,
      enteredUnit,
      quantity: INBOUND_KINDS.has(line.kind) ? converted.quantity : `-${converted.quantity}`,
      unitFactor: factor,
    };
  });
  await resolveReceiptLots(tx, prepared);

  const seen = new Set<string>();
  for (const line of prepared) {
    const key = `${line.warehouseId}:${line.productId}:${line.lotCode}`;
    if (seen.has(key)) throw badRequest();
    seen.add(key);
  }
  // Archived products may only keep or reduce stock, including stocktake and reversal adjustments.
  const archivedCounts = prepared.filter(
    (line) => line.kind === 'stocktake' && archivedProductIds.has(line.productId),
  );
  if (archivedCounts.length > 0) {
    const counts = archivedCounts.map(
      (line) => sql`(${line.warehouseId}::uuid, ${line.productId}::uuid,
        ${line.lotCode}::text, ${line.countedQuantity}::numeric)`,
    );
    const [check] = await rowsOf<{ increases: boolean }>(
      tx,
      sql`SELECT EXISTS (
        SELECT 1 FROM (VALUES ${sql.join(counts, sql`, `)})
          AS counted(warehouse_id, product_id, lot_code, quantity)
        LEFT JOIN stock_balances b USING (warehouse_id, product_id, lot_code)
        WHERE counted.quantity > coalesce(b.quantity, 0)
      ) AS increases`,
    );
    if (check?.increases) throw fail(422, INVENTORY_ERROR_CODES.PRODUCT_ARCHIVED);
  }
  const lotPairsByKey = new Map<string, { productId: string; lotCode: string }>();
  for (const line of prepared) {
    if (line.lotCode !== '') {
      lotPairsByKey.set(JSON.stringify([line.productId, line.lotCode]), {
        productId: line.productId,
        lotCode: line.lotCode,
      });
    }
  }
  const lotPairs = [...lotPairsByKey.values()];
  const lotsByKey = new Map<string, { expiryDate: string | null }>();
  if (lotPairs.length > 0) {
    const pairs = lotPairs.map(
      ({ productId, lotCode }) => sql`(product_id = ${productId}::uuid AND lot_code = ${lotCode})`,
    );
    const lots = await rowsOf<{
      productId: string;
      lotCode: string;
      expiryDate: string | null;
    }>(
      tx,
      sql`SELECT product_id::text AS "productId", lot_code AS "lotCode",
        expiry_date::text AS "expiryDate" FROM stock_lots
        WHERE ${sql.join(pairs, sql` OR `)}`,
    );
    for (const lot of lots) {
      lotsByKey.set(JSON.stringify([lot.productId.toLowerCase(), lot.lotCode]), lot);
    }
  }
  for (const line of prepared) {
    if (line.lotCode === '') continue;
    const lot = lotsByKey.get(JSON.stringify([line.productId, line.lotCode]));
    if (!lot) continue;
    const requestedExpiry = line.expiryDate ?? null;
    if (requestedExpiry !== null && requestedExpiry !== lot.expiryDate)
      throw fail(409, INVENTORY_ERROR_CODES.LOT_EXPIRY_MISMATCH);
    line.expiryDate = lot.expiryDate;
  }

  const documentId = input.documentId ?? (await insertDocumentHeader(tx, input));

  const ordered = [...prepared].sort((a, b) =>
    a.warehouseId < b.warehouseId
      ? -1
      : a.warehouseId > b.warehouseId
        ? 1
        : a.productId < b.productId
          ? -1
          : a.productId > b.productId
            ? 1
            : a.lotCode < b.lotCode
              ? -1
              : a.lotCode > b.lotCode
                ? 1
                : a.kind < b.kind
                  ? -1
                  : a.kind > b.kind
                    ? 1
                    : 0,
  );
  if (ordered.length === 0) return documentId;
  await tx.execute(sql`INSERT INTO stock_movements (id, tenant_id, document_id, line_no,
    warehouse_id, product_id, kind, source, quantity, counted_quantity, lot_code, expiry_date,
    entered_unit, entered_quantity, unit_factor, appointment_id, pending_issue_id, created_by,
    purchase_order_line_id, unit_cost_vnd, supplier_lot_code)
    VALUES ${sql.join(
      ordered.map(
        (line) => sql`(${uuidv7()}::uuid,
      current_setting('app.tenant_id')::uuid, ${documentId}::uuid, ${line.lineNo},
      ${line.warehouseId}::uuid, ${line.productId}::uuid, ${line.kind}, ${input.source},
      ${line.quantity}::numeric, ${line.countedQuantity ?? null}::numeric, ${line.lotCode},
      ${line.expiryDate}::date, ${line.enteredUnit}, ${line.enteredQuantity}::numeric,
      ${line.unitFactor}::numeric,
      ${input.source === 'manual' ? null : (input.appointmentId ?? null)}::uuid,
      ${input.pendingIssueId ?? null}::uuid, ${input.actorUserId}::uuid,
      ${line.purchaseOrderLineId ?? null}::uuid,
      ${line.kind === 'receipt' ? (line.unitCostVnd ?? null) : null}::bigint,
      ${line.kind === 'receipt' ? (line.supplierLotCode ?? null) : null})`,
      ),
      sql`, `,
    )}`);
  await armInventoryAlertIfRelevant(tx, Date.now(), {
    hasExpiry: input.lines.some((line) => line.expiryDate !== null),
    warehouseIds,
    productIds,
  });
  return documentId;
}

export type PostReversalInput = {
  original: StockDocument;
  actorUserId: string;
  reasonCode: string | null;
  note: string | null;
};

export async function postReversal(tx: Tx, input: PostReversalInput): Promise<string> {
  const warehouseIds = [
    ...new Set(input.original.lines.map((line) => line.warehouseId.toLowerCase())),
  ].sort();
  if (warehouseIds.length === 0) throw fail(409, INVENTORY_ERROR_CODES.REVERSAL_NOT_ALLOWED);
  const warehouses = await rowsOf<{ id: string; status: string }>(
    tx,
    sql`SELECT id::text AS id, status FROM warehouses
      WHERE id = ANY(${sql.param(warehouseIds)}::uuid[]) ORDER BY id FOR SHARE`,
  );
  if (warehouses.length !== warehouseIds.length) throw scopedNotFound();
  if (warehouses.some((warehouse) => warehouse.status === 'archived'))
    throw fail(422, INVENTORY_ERROR_CODES.WAREHOUSE_ARCHIVED);

  const productIds = [
    ...new Set(input.original.lines.map((line) => line.productId.toLowerCase())),
  ].sort();
  const products = await rowsOf<{ id: string; status: string }>(
    tx,
    sql`SELECT id::text AS id, status FROM products
      WHERE id = ANY(${sql.param(productIds)}::uuid[]) ORDER BY id FOR SHARE`,
  );
  if (products.length !== productIds.length) throw scopedNotFound();
  const archivedProductIds = new Set(
    products.filter((row) => row.status === 'archived').map((row) => row.id.toLowerCase()),
  );
  // An archived product reversal may reduce stock but must never restore an original outflow.
  if (
    input.original.lines.some(
      (line) =>
        archivedProductIds.has(line.productId.toLowerCase()) && line.quantity.startsWith('-'),
    )
  )
    throw fail(422, INVENTORY_ERROR_CODES.PRODUCT_ARCHIVED);

  let documentId: string | undefined;
  for (let attempt = 0; attempt < 3 && !documentId; attempt++) {
    const id = uuidv7();
    const code = stockDocumentCode('reversal', new Date(), randomBytes(3));
    documentId = (
      await rowsOf<{ id: string }>(
        tx,
        sql`INSERT INTO stock_documents (id, tenant_id, code, kind, source, warehouse_id,
          dest_warehouse_id, reverses_document_id, actor_kind, created_by, reason_code, note)
        VALUES (${id}::uuid, current_setting('app.tenant_id')::uuid, ${code}, 'reversal', 'manual',
          ${input.original.warehouseId}::uuid, NULL, ${input.original.id}::uuid, 'user',
          ${input.actorUserId}::uuid, ${input.reasonCode}, ${input.note})
        ON CONFLICT ON CONSTRAINT stock_documents_code_key DO NOTHING RETURNING id::text AS id`,
      )
    )[0]?.id;
  }
  if (!documentId) throw new Error('stock reversal code allocation failed');

  const reversalLines = input.original.lines.map((line, index) => ({
    lineNo: index + 1,
    warehouseId: line.warehouseId.toLowerCase(),
    productId: line.productId.toLowerCase(),
    lotCode: line.lotCode ?? '',
    expiryDate: line.expiryDate,
    enteredUnit: line.enteredUnit,
    enteredQuantity: line.enteredQuantity,
    unitFactor: line.unitFactor,
    kind: 'reversal' as const,
    quantity: line.quantity.startsWith('-') ? line.quantity.slice(1) : `-${line.quantity}`,
    reversesMovementId: line.id,
  }));
  const ordered = [...reversalLines].sort((a, b) =>
    a.warehouseId < b.warehouseId
      ? -1
      : a.warehouseId > b.warehouseId
        ? 1
        : a.productId < b.productId
          ? -1
          : a.productId > b.productId
            ? 1
            : a.lotCode < b.lotCode
              ? -1
              : a.lotCode > b.lotCode
                ? 1
                : a.kind < b.kind
                  ? -1
                  : a.kind > b.kind
                    ? 1
                    : 0,
  );
  await tx.execute(sql`INSERT INTO stock_movements (id, tenant_id, document_id, line_no,
    warehouse_id, product_id, kind, source, quantity, counted_quantity, lot_code, expiry_date,
    entered_unit, entered_quantity, unit_factor, reverses_movement_id, created_by)
    VALUES ${sql.join(
      ordered.map(
        (line) => sql`(${uuidv7()}::uuid, current_setting('app.tenant_id')::uuid,
          ${documentId}::uuid, ${line.lineNo}, ${line.warehouseId}::uuid,
          ${line.productId}::uuid, 'reversal', 'manual', ${line.quantity}::numeric, NULL,
          ${line.lotCode}, ${line.expiryDate}::date, ${line.enteredUnit},
          ${line.enteredQuantity}::numeric, ${line.unitFactor}::numeric,
          ${line.reversesMovementId}::uuid, ${input.actorUserId}::uuid)`,
      ),
      sql`, `,
    )}`);
  await armInventoryAlert(tx, Date.now());
  return documentId;
}

export async function findByIdempotencyKey(tx: Tx, key: string) {
  return (
    await rowsOf<{ id: string; requestHash: string }>(
      tx,
      sql`
    SELECT id::text AS id, request_hash AS "requestHash" FROM stock_documents
    WHERE idempotency_key = ${key} LIMIT 1`,
    )
  )[0];
}

export async function readDocument(
  tx: Tx,
  id: string,
  lineCoverage?: Coverage,
  costCov: Coverage | null = null,
): Promise<StockDocument | undefined> {
  const row = (
    await rowsOf<Record<string, unknown>>(
      tx,
      sql`
    SELECT id::text AS id, code, kind, source, warehouse_id::text AS "warehouseId",
      dest_warehouse_id::text AS "destWarehouseId", appointment_id::text AS "appointmentId",
      reverses_document_id::text AS "reversesDocumentId", reason_code AS "reasonCode", note,
      created_by::text AS "createdBy",
      to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "createdAt"
    FROM stock_documents WHERE id = ${id}::uuid`,
    )
  )[0];
  if (!row) return undefined;
  const lines = (
    await rowsOf<Record<string, unknown>>(
      tx,
      sql`
    SELECT m.id::text AS id, m.line_no AS "lineNo", m.kind,
      m.warehouse_id::text AS "warehouseId", m.product_id::text AS "productId",
      m.quantity::text AS quantity, m.counted_quantity::text AS "countedQuantity",
      NULLIF(m.lot_code, '') AS "lotCode", m.expiry_date::text AS "expiryDate",
      l.supplier_lot_code AS "supplierLotCode",${
        costCov === null
          ? sql``
          : sql` l.unit_cost_vnd::int AS "unitCostVnd", CASE WHEN ${costAllowed(costCov)} THEN true ELSE false END AS "__costAllowed",`
      }
      m.entered_unit AS "enteredUnit", m.entered_quantity::text AS "enteredQuantity",
      m.unit_factor::text AS "unitFactor", m.reverses_movement_id::text AS "reversesMovementId"
    FROM stock_movements m
    LEFT JOIN stock_lots l ON l.tenant_id = m.tenant_id AND l.product_id = m.product_id
      AND l.lot_code = m.lot_code
    ${costCov === null ? sql`` : sql`LEFT JOIN warehouses w ON w.id = m.warehouse_id AND w.tenant_id = m.tenant_id`}
    WHERE m.document_id = ${id}::uuid
      ${
        lineCoverage
          ? sql`AND m.warehouse_id IN (SELECT w.id FROM warehouses w WHERE ${
              lineCoverage.all
                ? sql`true`
                : sql`w.branch_id = ANY(${sql.param(lineCoverage.branchIds)}::uuid[])`
            })`
          : sql``
      }
    ORDER BY m.line_no, m.kind`,
    )
  ).map((line) => {
    const allowed = line.__costAllowed === true;
    delete line.__costAllowed;
    if (costCov !== null && !allowed) delete line.unitCostVnd;
    return line;
  });
  return stockDocumentSchema.parse({ ...row, lines }) as StockDocument;
}
