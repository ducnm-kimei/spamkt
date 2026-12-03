// S8-09a1: permission and plan gates precede the scoped, read-only options lookup.
import { Inject, Injectable } from '@nestjs/common';
import * as shared from '@spamkt/shared';
import type { Tx } from '../../platform/db/index.js';
import { AppException } from '../../platform/errors/problem.filter.js';
import { AppointmentLookupService } from '../booking/appointment-lookup.service.js';
import { PERMISSION_DENIED } from '../rbac/permission.guard.js';
import { scopedNotFound } from '../rbac/scope-sql.js';
import * as repository from './consumption.repository.js';
import * as access from './inventory-access.js';
import { requireInventoryEnabled } from './inventory-scope.js';
import { readNormSet } from './norms.repository.js';

export function assertInService(
  status: shared.AppointmentStatus,
): asserts status is shared.ConsumptionOptions['status'] {
  if (status !== 'checked_in' && status !== 'in_progress' && status !== 'completed')
    throw new AppException(409, shared.INVENTORY_ERROR_CODES.APPOINTMENT_NOT_IN_SERVICE);
}

@Injectable()
export class ConsumptionService {
  constructor(
    @Inject(AppointmentLookupService) private readonly lookup: AppointmentLookupService,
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

  options(actor: access.Actor, appointmentId: string) {
    return access.inventoryTx(actor, async (tx, permissions) => {
      const scope = await this.gate(tx, permissions);
      const { appointment, restricted } = await this.locate(tx, actor, scope, appointmentId);
      assertInService(appointment.status);
      const norm = await readNormSet(tx, appointment.serviceId);
      const warehouses = await repository.listBranchWarehouses(tx, appointment.branchId);
      const productIds = norm.lines.map((line) => line.productId);
      const units = await repository.listUnitNames(tx, productIds);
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
      });
    });
  }
}
