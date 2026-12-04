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
import { armInventoryAlert } from './inventory-alert.schedule.js';
import { requireInventoryEnabled } from './inventory-scope.js';
import * as repo from './min-levels.repository.js';
import { findWarehouse } from './warehouses.repository.js';

const C = shared.INVENTORY_ERROR_CODES;
const conflict = () => new AppException(409, C.VERSION_CONFLICT);
const querySchema = z.strictObject({
  warehouseId: z.uuid().optional(),
  cursor: z.string().optional(),
  limit: z.string().optional(),
});
const cursorSchema = z.tuple([z.uuid(), z.uuid()]);

function parsed<T extends z.ZodType>(schema: T, raw: unknown): z.output<T> {
  const result = schema.safeParse(raw);
  if (!result.success) throw access.badRequest();
  return result.data;
}

function afterOf(cursor: unknown): [string, string] | undefined {
  if (cursor === undefined) return undefined;
  if (typeof cursor !== 'string') throw access.badRequest();
  try {
    const after = parsed(
      cursorSchema,
      JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')),
    );
    if (Buffer.from(JSON.stringify(after)).toString('base64url') !== cursor)
      throw access.badRequest();
    return after;
  } catch {
    throw access.badRequest();
  }
}

@Injectable()
export class MinLevelsService {
  constructor(@Inject(AuditWriter) private readonly audit: AuditWriter) {}

  private run<T>(
    actor: access.Actor,
    write: boolean,
    fn: (tx: Tx, cov: access.Coverage) => Promise<T>,
  ) {
    return access.inventoryTx(actor, async (tx, permissions) => {
      if (write) {
        if (shared.scopeOf(permissions, 'inventory.manage') === undefined)
          throw new AppException(403, PERMISSION_DENIED);
      } else access.requireReader(permissions);
      await requireInventoryEnabled(tx);
      return fn(
        tx,
        access.coverageOf(
          permissions,
          write ? ['inventory.manage'] : ['inventory.view', 'inventory.manage'],
        ),
      );
    });
  }

  list(actor: access.Actor, raw: unknown) {
    return this.run(actor, false, async (tx, cov) => {
      const query = parsed(querySchema, raw);
      const paging = access.parsePage({ limit: query.limit });
      const after = afterOf(query.cursor);
      if (query.warehouseId && !(await findWarehouse(tx, query.warehouseId, cov)))
        throw scopedNotFound();
      const rows = await repo.listLevels(tx, cov, {
        ...query,
        limit: paging.limit,
        ...(after ? { after } : {}),
      });
      const items = rows.slice(0, paging.limit);
      const last = items.at(-1);
      return shared.minLevelPageSchema.parse({
        items,
        nextCursor:
          rows.length > paging.limit && last
            ? Buffer.from(JSON.stringify([last.warehouseId, last.productId])).toString('base64url')
            : null,
      });
    });
  }

  put(actor: access.Actor, raw: unknown, context?: AuditContext) {
    return this.run(actor, true, async (tx, cov) => {
      const result = shared.minLevelsPutBodySchema.safeParse(raw);
      if (!result.success) throw access.badRequest();
      const body = result.data;
      const productIds = body.levels.map((line) => line.productId.toLowerCase());
      if (new Set(productIds).size !== productIds.length) throw access.badRequest();

      const warehouse = await findWarehouse(tx, body.warehouseId, cov, true);
      if (!warehouse) throw scopedNotFound();
      if (warehouse.status === 'archived') throw new AppException(422, C.WAREHOUSE_ARCHIVED);

      const sortedIds = [...productIds].sort();
      const products = await repo.lockProducts(tx, sortedIds);
      if (products.length !== sortedIds.length) throw scopedNotFound();
      const byId = new Map(products.map((product) => [product.id.toLowerCase(), product]));
      if (
        body.levels.some(
          (line) =>
            line.minQuantity !== null &&
            byId.get(line.productId.toLowerCase())?.status === 'archived',
        )
      )
        throw new AppException(422, C.PRODUCT_ARCHIVED);

      const saved: shared.MinLevel[] = [];
      const removedProductIds: string[] = [];
      const levels = [...body.levels].sort((a, b) =>
        a.productId.toLowerCase().localeCompare(b.productId.toLowerCase()),
      );
      for (const line of levels) {
        const productId = line.productId.toLowerCase();
        const current = await repo.lockLevel(tx, body.warehouseId, productId);
        let next: repo.SavedLevel | undefined;
        if (line.minQuantity === null) {
          if (!current || current.version !== line.expectedVersion) throw conflict();
          next = await repo.deleteLevel(tx, body.warehouseId, productId, line.expectedVersion);
          if (!next) throw conflict();
          removedProductIds.push(productId);
          continue;
        }
        if (line.expectedVersion === 0) {
          if (current) throw conflict();
          next = await repo.insertLevel(
            tx,
            body.warehouseId,
            productId,
            line.minQuantity,
            actor.userId,
          );
        } else {
          if (!current || current.version !== line.expectedVersion) throw conflict();
          next = await repo.updateLevel(
            tx,
            body.warehouseId,
            productId,
            line.expectedVersion,
            line.minQuantity,
            actor.userId,
          );
        }
        if (!next) throw conflict();
        const product = byId.get(productId)!;
        saved.push({
          warehouseId: next.warehouseId,
          productId: next.productId,
          productCode: product.code,
          productName: product.name,
          baseUnit: product.baseUnit,
          minQuantity: next.minQuantity,
          version: next.version,
        });
      }

      await this.audit.record(tx, {
        action: 'inventory.min_levels_changed',
        actor: { kind: 'user', id: actor.userId },
        objectId: body.warehouseId,
        after: { warehouseId: body.warehouseId, count: body.levels.length },
        ...(context === undefined ? {} : { context }),
      });
      await armInventoryAlert(tx, Date.now());
      return shared.minLevelsPutResultSchema.parse({ items: saved, removedProductIds });
    });
  }
}
