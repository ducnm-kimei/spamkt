// S8-12d; erd.md decisions 55/63: the resolution unique constraint is the only write gate.
import { Inject, Injectable } from '@nestjs/common';
import * as shared from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { z } from 'zod';
import type { Tx } from '../../platform/db/index.js';
import { AppException } from '../../platform/errors/problem.filter.js';
import type { AuditContext } from '../audit/audit-entry.js';
import { AuditWriter } from '../audit/audit-writer.js';
import { PERMISSION_DENIED } from '../rbac/permission.guard.js';
import { scopedNotFound } from '../rbac/scope-sql.js';
import { readFefoLots } from './auto-deduct.repository.js';
import * as access from './inventory-access.js';
import { requireInventoryEnabled } from './inventory-scope.js';
import { mapped as mapLedgerError } from './stock-documents.service.js';
import * as ledger from './stock-ledger.repository.js';

const C = shared.INVENTORY_ERROR_CODES;
const resolved = () => new AppException(409, C.PENDING_ISSUE_RESOLVED);
const listSchema = z.object({
  status: z.enum(['open', 'resolved', 'all']).default('open'),
  warehouseId: z.uuid().optional(),
});
const parse = <T extends z.ZodType>(schema: T, raw: unknown): z.output<T> => {
  const result = schema.safeParse(raw);
  if (!result.success) throw access.badRequest();
  return result.data;
};
const visible = (cov: access.Coverage) => sql`((i.warehouse_id IS NULL AND ${cov.all})
  OR i.warehouse_id IN (SELECT w.id FROM warehouses w WHERE
    ${cov.all ? sql`true` : sql`w.branch_id = ANY(${sql.param(cov.branchIds)}::uuid[])`}))`;
const COLUMNS = sql`i.id::text AS id, i.appointment_id::text AS "appointmentId",
  a.branch_id::text AS "branchId", i.product_id::text AS "productId",
  p.code AS "productCode", p.name AS "productName", p.base_unit AS "baseUnit",
  i.warehouse_id::text AS "warehouseId", i.shortage_quantity::text AS "shortageQuantity",
  i.reason_code AS "reasonCode", i.source_document_id::text AS "sourceDocumentId",
  to_char(i.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "createdAt",
  CASE WHEN r.id IS NULL THEN NULL ELSE jsonb_build_object(
    'outcome', r.outcome, 'documentId', r.document_id::text, 'reason', r.reason,
    'actorUserId', r.actor_user_id::text,
    'createdAt', to_char(r.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')) END AS resolution`;
const FROM = sql`FROM stock_pending_issues i
  JOIN products p ON p.tenant_id = i.tenant_id AND p.id = i.product_id
  JOIN appointments a ON a.tenant_id = i.tenant_id AND a.id = i.appointment_id
  LEFT JOIN stock_pending_issue_resolutions r ON r.tenant_id = i.tenant_id AND r.pending_issue_id = i.id`;
async function find(tx: Tx, id: string, cov: access.Coverage) {
  if (!access.isUuid(id)) return undefined;
  return (
    await access.rowsOf<shared.PendingIssue>(
      tx,
      sql`SELECT ${COLUMNS} ${FROM} WHERE i.id = ${id}::uuid AND ${visible(cov)}`,
    )
  )[0];
}
const mapped = (error: unknown): never => {
  if (
    access.hasPgError(
      error,
      '23505',
      (e) => e.constraint === 'stock_pending_issue_resolutions_pending_issue_key',
    )
  )
    throw resolved();
  return mapLedgerError(error);
};
async function insertResolution(
  tx: Tx,
  actor: access.Actor,
  id: string,
  outcome: 'retried' | 'dismissed',
  documentId: string | null,
  reason: string | null,
) {
  await tx.execute(sql`INSERT INTO stock_pending_issue_resolutions
    (id, tenant_id, pending_issue_id, outcome, document_id, actor_user_id, reason)
    VALUES (${uuidv7()}::uuid, current_setting('app.tenant_id')::uuid, ${id}::uuid,
      ${outcome}, ${documentId}::uuid, ${actor.userId}::uuid, ${reason})`);
}
@Injectable()
export class PendingIssuesService {
  constructor(@Inject(AuditWriter) private readonly audit: AuditWriter) {}
  private run<T>(
    actor: access.Actor,
    write: boolean,
    fn: (tx: Tx, cov: access.Coverage) => Promise<T>,
  ) {
    return access
      .inventoryTx(actor, async (tx, p) => {
        if (write) {
          if (shared.scopeOf(p, 'inventory.manage') === undefined)
            throw new AppException(403, PERMISSION_DENIED);
        } else access.requireReader(p);
        await requireInventoryEnabled(tx);
        const cov = access.coverageOf(
          p,
          write ? ['inventory.manage'] : ['inventory.view', 'inventory.manage'],
        );
        return fn(tx, cov);
      })
      .catch(mapped);
  }
  list(actor: access.Actor, raw: unknown) {
    return this.run(actor, false, async (tx, cov) => {
      const q = parse(listSchema, raw);
      const paging = access.parsePage(raw as Record<string, unknown>);
      if (paging.cursorId && !(await find(tx, paging.cursorId, cov))) throw access.badRequest();
      const status =
        q.status === 'all'
          ? sql`true`
          : sql`${q.status === 'open' ? sql`NOT` : sql``} EXISTS (
            SELECT 1 FROM stock_pending_issue_resolutions s
            WHERE s.tenant_id = i.tenant_id AND s.pending_issue_id = i.id)`;
      const rows = await access.rowsOf<shared.PendingIssue>(
        tx,
        sql`SELECT ${COLUMNS} ${FROM}
        WHERE ${visible(cov)} AND ${status}
          AND (${q.warehouseId ?? null}::uuid IS NULL OR i.warehouse_id = ${q.warehouseId ?? null}::uuid)
          ${
            paging.cursorId
              ? sql`AND (i.created_at, i.id) < (SELECT created_at, id
            FROM stock_pending_issues WHERE id = ${paging.cursorId}::uuid)`
              : sql``
          }
        ORDER BY i.created_at DESC, i.id DESC LIMIT ${paging.limit + 1}`,
      );
      return shared.pendingIssuePageSchema.parse(access.pageOf(rows, paging.limit));
    });
  }
  retry(actor: access.Actor, id: string, context?: AuditContext) {
    return this.run(actor, true, async (tx, cov) => {
      const issue = await find(tx, id, cov);
      if (!issue) throw scopedNotFound();
      if (issue.resolution) throw resolved();
      const warehouseId =
        issue.warehouseId ??
        (
          await access.rowsOf<{ id: string }>(
            tx,
            sql`SELECT id::text AS id FROM warehouses WHERE branch_id = ${issue.branchId}::uuid
              AND is_default AND status = 'active'`,
          )
        )[0]?.id;
      if (!warehouseId) throw new AppException(409, C.DEFAULT_WAREHOUSE_REQUIRED);
      const header: ledger.PostDocumentInput = {
        kind: 'consumption',
        source: 'auto_retry',
        warehouseId,
        destWarehouseId: null,
        appointmentId: issue.appointmentId,
        actorUserId: null,
        idempotencyKey: null,
        requestHash: null,
        reasonCode: null,
        note: null,
        lines: [],
      };
      // The FK target precedes the gate; a losing insert rolls this header back as well.
      const documentId = await ledger.insertDocumentHeader(tx, header);
      await insertResolution(tx, actor, issue.id, 'retried', documentId, null);
      const { today, lots } = await readFefoLots(tx, warehouseId, [issue.productId]);
      const allocation = shared.allocateFefo(issue.shortageQuantity, lots, today);
      if (allocation.shortage !== null) throw new AppException(409, C.INSUFFICIENT_STOCK);
      const lines: ledger.LedgerLine[] = allocation.lines.map((line, index) => ({
        lineNo: index + 1,
        kind: 'consumption',
        warehouseId,
        productId: issue.productId,
        enteredUnit: issue.baseUnit,
        enteredQuantity: line.quantity,
        lotCode: line.lotCode,
        expiryDate: null,
      }));
      await ledger.postDocument(tx, { ...header, documentId, pendingIssueId: issue.id, lines });
      await this.audit.record(tx, {
        action: 'inventory.document_posted',
        actor: { kind: 'user', id: actor.userId },
        objectId: documentId,
        after: {
          documentId,
          kind: 'consumption',
          source: 'auto_retry',
          lineCount: lines.length,
          warehouseIds: [warehouseId],
          appointmentId: issue.appointmentId,
        },
        ...(context === undefined ? {} : { context }),
      });
      await this.record(tx, actor, issue.id, 'retried', context);
      return shared.pendingIssueSchema.parse(await find(tx, issue.id, cov));
    });
  }
  dismiss(actor: access.Actor, id: string, raw: unknown, context?: AuditContext) {
    return this.run(actor, true, async (tx, cov) => {
      const body = parse(shared.pendingIssueDismissBodySchema, raw);
      const issue = await find(tx, id, cov);
      if (!issue) throw scopedNotFound();
      await insertResolution(tx, actor, issue.id, 'dismissed', null, body.reason);
      await this.record(tx, actor, issue.id, 'dismissed', context);
      return shared.pendingIssueSchema.parse(await find(tx, issue.id, cov));
    });
  }
  private record(
    tx: Tx,
    actor: access.Actor,
    id: string,
    outcome: 'retried' | 'dismissed',
    context?: AuditContext,
  ) {
    return this.audit.record(tx, {
      action: 'inventory.pending_issue_resolved',
      actor: { kind: 'user', id: actor.userId },
      objectId: id,
      after: { pendingIssueId: id, outcome },
      ...(context === undefined ? {} : { context }),
    });
  }
}
