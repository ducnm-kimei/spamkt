// S8-07b: only manage coverage authorizes writes; all readers share view/manage coverage.
import { Inject, Injectable } from '@nestjs/common';
import * as shared from '@spamkt/shared';
import { z } from 'zod';
import type { Tx } from '../../platform/db/index.js';
import { AppException } from '../../platform/errors/problem.filter.js';
import type { AuditContext } from '../audit/audit-entry.js';
import { AuditWriter } from '../audit/audit-writer.js';
import { PERMISSION_DENIED } from '../rbac/permission.guard.js';
import { scopedNotFound } from '../rbac/scope-sql.js';
import * as access from './inventory-access.js';
import { requireInventoryEnabled } from './inventory-scope.js';
import * as repo from './warehouses.repository.js';

const C = shared.INVENTORY_ERROR_CODES;
const conflict = () => new AppException(409, C.VERSION_CONFLICT);
const listSchema = z.object({
  status: z.enum(['active', 'archived', 'all']).default('active'),
  branchId: z.uuid().optional(),
});
function parsed<T extends z.ZodType>(schema: T, raw: unknown): z.output<T> {
  const r = schema.safeParse(raw);
  if (!r.success) throw access.badRequest();
  return r.data;
}
const mapped = (e: unknown): never => {
  if (access.hasPgError(e, '23505', (x) => x.constraint === 'warehouses_name_key'))
    throw new AppException(409, C.WAREHOUSE_NAME_TAKEN);
  throw e;
};
async function requireActiveBranch(tx: Tx, branchId: string | null) {
  if (branchId === null) return;
  const status = await repo.branchStatus(tx, branchId);
  if (status === undefined) throw scopedNotFound();
  if (status === 'archived') throw new AppException(422, C.BRANCH_ARCHIVED);
}
@Injectable()
export class WarehousesService {
  constructor(@Inject(AuditWriter) private readonly audit: AuditWriter) {}
  private run<T>(
    actor: access.Actor,
    write: boolean,
    fn: (tx: Tx, p: shared.EffectivePermissions) => Promise<T>,
  ) {
    return access.inventoryTx(actor, async (tx, p) => {
      if (write) {
        if (shared.scopeOf(p, 'inventory.manage') === undefined)
          throw new AppException(403, PERMISSION_DENIED);
      } else access.requireReader(p);
      await requireInventoryEnabled(tx);
      return fn(tx, p);
    });
  }
  list(actor: access.Actor, raw: unknown) {
    return this.run(actor, false, async (tx, p) => {
      const query = parsed(listSchema, raw);
      const paging = access.parsePage(raw as Record<string, unknown>);
      const cov = access.coverageOf(p, ['inventory.view', 'inventory.manage']);
      return shared.warehousePageSchema.parse(
        access.pageOf(await repo.listWarehouses(tx, cov, { ...query, ...paging }), paging.limit),
      );
    });
  }
  create(actor: access.Actor, raw: unknown, context?: AuditContext) {
    return this.run(actor, true, async (tx, p) => {
      const b = parsed(shared.warehouseCreateSchema, raw);
      const cov = access.coverageOf(p, ['inventory.manage']);
      if (!access.covers(cov, b.branchId)) throw scopedNotFound();
      await requireActiveBranch(tx, b.branchId);
      const row = await repo.insertWarehouse(tx, cov, b);
      await this.record(tx, actor, row, 'create', context);
      return shared.warehouseSchema.parse(row);
    }).catch(mapped);
  }
  update(actor: access.Actor, id: string, raw: unknown, context?: AuditContext) {
    return this.run(actor, true, async (tx, p) => {
      const b = parsed(shared.warehouseUpdateSchema, raw);
      const cov = access.coverageOf(p, ['inventory.manage']);
      const cur = await repo.findWarehouse(tx, id, cov, true);
      if (!cur) throw scopedNotFound();
      if (cur.version !== b.expectedVersion) throw conflict();
      if (cur.name === b.name) return shared.warehouseSchema.parse(cur);
      if (!(await repo.updateWarehouse(tx, cur.id, b.expectedVersion, cov, { name: b.name })))
        throw conflict();
      await this.record(tx, actor, cur, 'update', context);
      return shared.warehouseSchema.parse(await repo.findWarehouse(tx, cur.id, cov));
    }).catch(mapped);
  }
  setArchived(actor: access.Actor, id: string, archived: boolean, context?: AuditContext) {
    return this.run(actor, true, async (tx, p) => {
      const cov = access.coverageOf(p, ['inventory.manage']);
      const cur = await repo.findWarehouse(tx, id, cov, true);
      if (!cur) throw scopedNotFound();
      const status = archived ? 'archived' : 'active';
      if (cur.status === status) return shared.warehouseSchema.parse(cur);
      if (archived && (await repo.hasStock(tx, cur.id)))
        throw new AppException(409, C.WAREHOUSE_NOT_EMPTY);
      if (!archived) await requireActiveBranch(tx, cur.branchId);
      if (!(await repo.updateWarehouse(tx, cur.id, cur.version, cov, { status }))) throw conflict();
      await this.record(tx, actor, cur, archived ? 'archive' : 'restore', context);
      return shared.warehouseSchema.parse(await repo.findWarehouse(tx, cur.id, cov));
    }).catch(mapped);
  }
  setDefault(actor: access.Actor, id: string, raw: unknown, context?: AuditContext) {
    return this.run(actor, true, async (tx, p) => {
      const b = parsed(shared.warehouseUpdateSchema.pick({ expectedVersion: true }), raw);
      const cov = access.coverageOf(p, ['inventory.manage']);
      const cur = await repo.findWarehouse(tx, id, cov);
      if (!cur) throw scopedNotFound();
      if (cur.branchId === null) throw access.badRequest();
      if (cur.status === 'archived') throw new AppException(422, C.WAREHOUSE_ARCHIVED);
      await requireActiveBranch(tx, cur.branchId);
      if (cur.version !== b.expectedVersion) throw conflict();
      if (cur.isDefault) return shared.warehouseSchema.parse(cur);
      if (!(await repo.setBranchDefault(tx, cur.id, cur.branchId, b.expectedVersion)))
        throw conflict();
      await this.record(tx, actor, cur, 'set_default', context);
      return shared.warehouseSchema.parse(await repo.findWarehouse(tx, cur.id, cov));
    });
  }
  private record(
    tx: Tx,
    actor: access.Actor,
    row: shared.Warehouse,
    action: 'create' | 'update' | 'archive' | 'restore' | 'set_default',
    context?: AuditContext,
  ) {
    return this.audit.record(tx, {
      action: 'inventory.warehouse_changed',
      actor: { kind: 'user', id: actor.userId },
      objectId: row.id,
      after: { action, branchId: row.branchId },
      ...(context === undefined ? {} : { context }),
    });
  }
}
