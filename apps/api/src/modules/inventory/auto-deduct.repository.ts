// S8-12b; erd.md decisions 55, 62. Claim, ledger, shortages and audit commit together.
import { allocateFefo, campaignTickSlot, nextCampaignTickSlot } from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import type { Tx } from '../../platform/db/index.js';
import { AuditWriter } from '../audit/audit-writer.js';
import { hasPgError, rowsOf } from './inventory-access.js';
import { armInventoryAlert } from './inventory-alert.schedule.js';
import { enqueueInventoryReconcile } from './inventory-reconcile.schedule.js';
import { inventoryEnabled } from './inventory-scope.js';
import { postDocument, type LedgerLine } from './stock-ledger.repository.js';

const audit = new AuditWriter();
// stock_movements.line_no is CHECKed to 1..200; a norm can split over several lots.
const LEDGER_LINES_MAX = 200;
const toScaled = (value: string) => {
  const [whole = '0', fraction = ''] = value.split('.');
  return BigInt(whole + fraction.padEnd(3, '0').slice(0, 3));
};
const fromScaled = (value: bigint) =>
  `${value / 1000n}.${(value % 1000n).toString().padStart(3, '0')}`;

type Allocation = {
  productId: string;
  lines: { lotCode: string; quantity: string }[];
  shortage: string | null;
};
/** Keeps at most `max` ledger lines; the quantity of dropped lines becomes pending shortage. */
export function capAllocations<T extends Allocation>(allocations: T[], max: number): T[] {
  let left = max;
  return allocations.map((allocation) => {
    const kept = allocation.lines.slice(0, Math.max(left, 0));
    left -= kept.length;
    const dropped = allocation.lines.slice(kept.length);
    if (dropped.length === 0) return allocation;
    const extra = dropped.reduce((sum, line) => sum + toScaled(line.quantity), 0n);
    const shortage = fromScaled(extra + (allocation.shortage ? toScaled(allocation.shortage) : 0n));
    return { ...allocation, lines: kept, shortage };
  });
}

export function isRetryableAutoDeductError(error: unknown) {
  return (
    hasPgError(error, '40P01', () => true) ||
    hasPgError(error, '40001', () => true) ||
    hasPgError(error, '23514', (e) => e.constraint === 'stock_balances_quantity_nonneg')
  );
}
type AutoDeductResult = 'skipped' | 'claimed_elsewhere' | 'done';

export async function readFefoLots(tx: Tx, warehouseId: string, productIds: string[]) {
  const [day] = await rowsOf<{ today: string }>(
    tx,
    sql`SELECT to_char(timezone('Asia/Ho_Chi_Minh', now()), 'YYYY-MM-DD') AS today`,
  );
  const lots = await rowsOf<{
    productId: string;
    lotCode: string;
    expiryDate: string | null;
    quantity: string;
  }>(
    tx,
    sql`SELECT b.product_id::text AS "productId", b.lot_code AS "lotCode",
      l.expiry_date::text AS "expiryDate", b.quantity::text AS quantity
    FROM stock_balances b LEFT JOIN stock_lots l ON l.tenant_id = b.tenant_id
      AND l.product_id = b.product_id AND l.lot_code = b.lot_code
    WHERE b.warehouse_id = ${warehouseId}::uuid
      AND b.product_id = ANY(${sql.param(productIds)}::uuid[]) AND b.quantity > 0`,
  );
  return { today: day!.today, lots };
}

async function insertPendingIssues(
  tx: Tx,
  appointmentId: string,
  pending: { productId: string; quantity: string }[],
  warehouseId: string | null,
  documentId: string | null,
) {
  if (pending.length === 0) return;
  await tx.execute(sql`INSERT INTO stock_pending_issues
    (id, tenant_id, appointment_id, product_id, shortage_quantity, reason_code, warehouse_id, source_document_id)
    VALUES ${sql.join(
      pending.map(
        (line) => sql`(${uuidv7()}::uuid,
      current_setting('app.tenant_id')::uuid, ${appointmentId}::uuid, ${line.productId}::uuid,
      ${line.quantity}::numeric, ${warehouseId === null ? 'no_default_warehouse' : 'insufficient_stock'},
      ${warehouseId}::uuid, ${documentId}::uuid)`,
      ),
      sql`, `,
    )}`);
  await armInventoryAlert(tx, Date.now());
}

export async function autoDeduct(
  tx: Tx,
  appointmentId: string,
  now: () => number = Date.now,
): Promise<AutoDeductResult> {
  const [appointment] = await rowsOf<{ branchId: string; serviceId: string }>(
    tx,
    sql`
    SELECT a.branch_id::text AS "branchId", a.service_id::text AS "serviceId"
    FROM appointments a JOIN inventory_settings s ON s.tenant_id = a.tenant_id AND s.auto_deduct_enabled
    WHERE a.id = ${appointmentId}::uuid AND a.status = 'completed'
      AND EXISTS (SELECT 1 FROM appointment_status_history h WHERE h.tenant_id = a.tenant_id
        AND h.appointment_id = a.id AND h.to_status = 'completed'
        AND h.created_at >= s.auto_deduct_enabled_at)`,
  );
  if (!appointment) return 'skipped';
  const planEnabled = await inventoryEnabled(tx);
  const claim = await rowsOf<{ appointment_id: string }>(
    tx,
    sql`
    INSERT INTO stock_auto_deduction_claims (tenant_id, appointment_id)
    VALUES (current_setting('app.tenant_id')::uuid, ${appointmentId}::uuid)
    ON CONFLICT DO NOTHING RETURNING appointment_id`,
  );
  // Eligible completions during a plan lapse stay claimed so reconciliation cannot backfill them.
  if (!planEnabled) return 'skipped';
  if (claim.length === 0) return 'claimed_elsewhere';
  const [existing] = await rowsOf<{ processed: boolean }>(
    tx,
    sql`SELECT
    EXISTS (SELECT 1 FROM stock_documents WHERE appointment_id = ${appointmentId}::uuid
      AND source = 'auto_deduct') OR
    EXISTS (SELECT 1 FROM stock_pending_issues WHERE appointment_id = ${appointmentId}::uuid) AS processed`,
  );
  if (existing!.processed) return 'claimed_elsewhere';

  const norms = await rowsOf<{ productId: string; quantity: string; baseUnit: string }>(
    tx,
    sql`
    SELECT p.id::text AS "productId", n.quantity::text AS quantity, p.base_unit AS "baseUnit"
    FROM service_material_norms n JOIN products p ON p.tenant_id = n.tenant_id AND p.id = n.product_id
    WHERE n.service_id = ${appointment.serviceId}::uuid ORDER BY p.id`,
  );
  const record = async (
    documentId: string | null,
    reasonCode: 'no_default_warehouse' | null,
    deductedCount: number,
    pendingCount: number,
  ) => {
    await audit.record(tx, {
      action: 'inventory.auto_deducted',
      actor: { kind: 'system' },
      objectId: appointmentId,
      after: {
        appointmentId,
        documentId,
        reasonCode,
        lineCount: norms.length,
        deductedCount,
        pendingCount,
      },
    });
    await enqueueInventoryReconcile(tx, nextCampaignTickSlot(campaignTickSlot(now())));
  };
  if (norms.length === 0) {
    await record(null, null, 0, 0);
    return 'done';
  }
  const [warehouse] = await rowsOf<{ id: string }>(
    tx,
    sql`SELECT id::text AS id FROM warehouses
    WHERE branch_id = ${appointment.branchId}::uuid AND is_default AND status = 'active'`,
  );
  if (!warehouse) {
    await insertPendingIssues(tx, appointmentId, norms, null, null);
    await record(null, 'no_default_warehouse', 0, norms.length);
    return 'done';
  }
  const { today, lots } = await readFefoLots(
    tx,
    warehouse.id,
    norms.map((norm) => norm.productId),
  );
  const allocations = capAllocations(
    norms.map((norm) => ({
      ...norm,
      ...allocateFefo(
        norm.quantity,
        lots.filter((lot) => lot.productId === norm.productId),
        today,
      ),
    })),
    LEDGER_LINES_MAX,
  );
  const lines: LedgerLine[] = allocations
    .flatMap((norm) =>
      norm.lines.map((line) => ({
        kind: 'consumption' as const,
        warehouseId: warehouse.id,
        productId: norm.productId,
        enteredUnit: norm.baseUnit,
        enteredQuantity: line.quantity,
        lotCode: line.lotCode,
        expiryDate: null,
      })),
    )
    .map((line, index) => ({ ...line, lineNo: index + 1 }));
  const documentId = await postDocument(tx, {
    kind: 'consumption',
    source: 'auto_deduct',
    warehouseId: warehouse.id,
    appointmentId,
    actorUserId: null,
    destWarehouseId: null,
    idempotencyKey: null,
    requestHash: null,
    reasonCode: null,
    note: null,
    lines,
  });
  const pending = allocations.flatMap((norm) =>
    norm.shortage === null ? [] : [{ productId: norm.productId, quantity: norm.shortage }],
  );
  await insertPendingIssues(tx, appointmentId, pending, warehouse.id, documentId);
  // The phase contract counts fully satisfied norm lines.
  await record(documentId, null, norms.length - pending.length, pending.length);
  return 'done';
}

export async function autoDeductWithRetry(
  inTenant: <T>(fn: (tx: Tx) => Promise<T>) => Promise<T>,
  appointmentId: string,
  now: () => number = Date.now,
): Promise<AutoDeductResult> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await inTenant((tx) => autoDeduct(tx, appointmentId, now));
    } catch (error) {
      if (attempt >= 2 || !isRetryableAutoDeductError(error)) throw error;
    }
  }
}
