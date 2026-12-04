// S8-09: appointment-scoped options and consumption share permission and plan gates.
import { Inject, Injectable } from '@nestjs/common';
import * as shared from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { createHash } from 'node:crypto';
import type { Tx } from '../../platform/db/index.js';
import { AppException } from '../../platform/errors/problem.filter.js';
import type { AuditContext } from '../audit/audit-entry.js';
import { AuditWriter } from '../audit/audit-writer.js';
import { AppointmentLookupService } from '../booking/appointment-lookup.service.js';
import { PERMISSION_DENIED } from '../rbac/permission.guard.js';
import { scopedNotFound } from '../rbac/scope-sql.js';
import * as repository from './consumption.repository.js';
import * as access from './inventory-access.js';
import { requireInventoryEnabled } from './inventory-scope.js';
import { readNormSet } from './norms.repository.js';
import { parse as parseBody, mapped } from './stock-documents.service.js';
import * as ledger from './stock-ledger.repository.js';

export function assertInService(
  status: shared.AppointmentStatus,
): asserts status is shared.ConsumptionOptions['status'] {
  if (status !== 'checked_in' && status !== 'in_progress' && status !== 'completed')
    throw new AppException(409, shared.INVENTORY_ERROR_CODES.APPOINTMENT_NOT_IN_SERVICE);
}

function parseOptionsQuery(raw: unknown): shared.ConsumptionOptionsQuery {
  const result = shared.consumptionOptionsQuerySchema.safeParse(raw ?? {});
  if (!result.success) throw access.badRequest();
  return result.data;
}

@Injectable()
export class ConsumptionService {
  constructor(
    @Inject(AppointmentLookupService) private readonly lookup: AppointmentLookupService,
    @Inject(AuditWriter) private readonly audit: AuditWriter,
  ) {}

  async gate(tx: Tx, permissions: shared.EffectivePermissions): Promise<shared.Scope> {
    const scope = shared.scopeOf(permissions, 'inventory.consume');
    if (scope === undefined) throw new AppException(403, PERMISSION_DENIED);
    await requireInventoryEnabled(tx);
    return scope;
  }

  async locate(tx: Tx, actor: access.Actor, scope: shared.Scope, appointmentId: string) {
    const appointment = await this.lookup.findInScope(tx, {
      id: appointmentId,
      userId: actor.userId,
      scope,
    });
    if (appointment === undefined) throw scopedNotFound();
    const restricted = !(
      scope.all ||
      scope.branchIds.some((id) => id.toLowerCase() === appointment.branchId.toLowerCase())
    );
    return { appointment, restricted };
  }

  availability(actor: access.Actor) {
    return access.inventoryTx(actor, async (tx, permissions) => {
      await this.gate(tx, permissions);
      return shared.consumptionAvailabilitySchema.parse({ enabled: true });
    });
  }

  deduction(actor: access.Actor, appointmentId: string) {
    return access.inventoryTx(actor, async (tx, permissions) => {
      const consumeScope = shared.scopeOf(permissions, 'inventory.consume');
      if (consumeScope === undefined) access.requireReader(permissions);
      await requireInventoryEnabled(tx);
      // Only reader branch/all coverage can bypass the consumption status gate.
      // Never combine it with assigned consume scope before locating the appointment.
      const readerCoverage = access.coverageOf(permissions, ['inventory.view', 'inventory.manage']);
      const readerAppointment =
        readerCoverage.all || readerCoverage.branchIds.length > 0
          ? await this.lookup.findInScope(tx, {
              id: appointmentId,
              userId: actor.userId,
              scope: { ...readerCoverage, assigned: false, own: false },
            })
          : undefined;
      const appointment =
        readerAppointment ??
        (consumeScope === undefined
          ? undefined
          : await this.lookup.findInScope(tx, {
              id: appointmentId,
              userId: actor.userId,
              scope: consumeScope,
            }));
      if (appointment === undefined) throw scopedNotFound();
      if (readerAppointment === undefined) assertInService(appointment.status);
      return shared.consumptionDeductionSchema.parse({
        appointmentId: appointment.id,
        status: await repository.readDeductionStatus(tx, appointment.id),
      });
    });
  }

  post(
    actor: access.Actor,
    appointmentId: string,
    raw: unknown,
    rawKey: unknown,
    context?: AuditContext,
  ) {
    return access
      .inventoryTx(actor, async (tx, permissions) => {
        const scope = await this.gate(tx, permissions);
        if (typeof rawKey !== 'string' || !/^[\x21-\x7e]{1,100}$/.test(rawKey))
          throw access.badRequest();
        const b = parseBody(shared.stockConsumptionBodySchema, raw);
        const { appointment, restricted } = await this.locate(tx, actor, scope, appointmentId);
        const hash = createHash('sha256')
          .update(
            JSON.stringify({
              u: actor.userId.toLowerCase(),
              k: 'consumption',
              a: appointment.id.toLowerCase(),
              w: b.warehouseId.toLowerCase(),
              r: b.reasonCode ?? null,
              n: b.note ?? null,
              l: b.lines.map((line) => [
                line.productId.toLowerCase(),
                line.enteredUnit,
                line.enteredQuantity,
                line.lotCode ?? '',
                line.expiryDate ?? null,
              ]),
            }),
          )
          .digest('hex');
        await tx.execute(
          sql`SELECT pg_advisory_xact_lock(hashtextextended(${actor.tenantId + ':stock-doc:' + rawKey}, 0))`,
        );
        const prior = await ledger.findByIdempotencyKey(tx, rawKey);
        if (prior) {
          if (prior.requestHash !== hash)
            throw new AppException(409, shared.INVENTORY_ERROR_CODES.IDEMPOTENCY_KEY_REUSED);
          const document = await ledger.readDocument(tx, prior.id);
          if (!document) throw new Error('stock document replay target missing');
          return { document, replayed: true };
        }
        assertInService(appointment.status);
        if (!(await repository.findBranchWarehouse(tx, b.warehouseId, appointment.branchId)))
          throw scopedNotFound();
        if (restricted) {
          const normIds = new Set(
            (await repository.normProductIds(tx, appointment.serviceId)).map((id) =>
              id.toLowerCase(),
            ),
          );
          if (b.lines.some((line) => !normIds.has(line.productId.toLowerCase())))
            throw new AppException(422, shared.INVENTORY_ERROR_CODES.PRODUCT_NOT_IN_NORM);
        }
        const documentId = await ledger.postDocument(tx, {
          kind: 'consumption',
          source: 'manual',
          warehouseId: b.warehouseId,
          destWarehouseId: null,
          appointmentId: appointment.id,
          actorUserId: actor.userId,
          idempotencyKey: rawKey,
          requestHash: hash,
          reasonCode: b.reasonCode ?? null,
          note: b.note ?? null,
          lines: b.lines.map((line, index) => ({
            lineNo: index + 1,
            kind: 'consumption',
            warehouseId: b.warehouseId,
            productId: line.productId,
            enteredUnit: line.enteredUnit,
            enteredQuantity: line.enteredQuantity,
            lotCode: line.lotCode ?? '',
            expiryDate: line.expiryDate ?? null,
          })),
        });
        const document = await ledger.readDocument(tx, documentId);
        if (!document) throw new Error('posted stock document missing');
        await this.audit.record(tx, {
          action: 'inventory.document_posted',
          actor: { kind: 'user', id: actor.userId },
          objectId: document.id,
          after: {
            documentId: document.id,
            kind: 'consumption',
            source: 'manual',
            lineCount: document.lines.length,
            warehouseIds: [b.warehouseId.toLowerCase()],
            appointmentId: appointment.id,
          },
          ...(context === undefined ? {} : { context }),
        });
        return { document, replayed: false };
      })
      .catch(mapped);
  }

  options(actor: access.Actor, appointmentId: string, rawQuery: unknown = {}) {
    return access.inventoryTx(actor, async (tx, permissions) => {
      const scope = await this.gate(tx, permissions);
      const query = parseOptionsQuery(rawQuery);
      const includeExtra = query.includeExtra === 'true';
      const { appointment, restricted } = await this.locate(tx, actor, scope, appointmentId);
      assertInService(appointment.status);
      let extraMaterials: shared.ConsumptionExtraMaterials | undefined;
      if (includeExtra) {
        const branchCovered = scope.branchIds.some(
          (id) => id.toLowerCase() === appointment.branchId.toLowerCase(),
        );
        if (!scope.all && !branchCovered) throw new AppException(403, PERMISSION_DENIED);
        const paging = access.parsePage({ limit: query.limit ?? '20', cursor: query.cursor });
        extraMaterials = await repository.listExtraMaterials(tx, {
          q: query.q,
          ...paging,
        });
      }
      const norm = await readNormSet(tx, appointment.serviceId);
      const warehouses = await repository.listBranchWarehouses(tx, appointment.branchId);
      const normProductIds = norm.lines.map((line) => line.productId);
      const productIds = [
        ...new Set(
          [...normProductIds, ...(extraMaterials?.items.map((item) => item.productId) ?? [])].map(
            (id) => id.toLowerCase(),
          ),
        ),
      ];
      const units = await repository.listUnitNames(tx, normProductIds);
      const lots = await repository.listLots(
        tx,
        warehouses.map((warehouse) => warehouse.id),
        productIds,
      );
      return shared.consumptionOptionsSchema.parse({
        appointmentId: appointment.id,
        branchId: appointment.branchId,
        serviceId: appointment.serviceId,
        status: appointment.status,
        restrictedToNorm: restricted,
        norm: norm.lines.map((line) => ({
          ...line,
          units: [
            line.baseUnit,
            ...units.filter((unit) => unit.productId === line.productId).map((unit) => unit.name),
          ],
        })),
        warehouses,
        lots,
        ...(extraMaterials === undefined ? {} : { extraMaterials }),
      });
    });
  }
}
