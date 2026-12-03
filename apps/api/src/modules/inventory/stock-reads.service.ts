import { Injectable } from '@nestjs/common';
import * as shared from '@spamkt/shared';
import { z } from 'zod';
import type { Tx } from '../../platform/db/index.js';
import { scopedNotFound } from '../rbac/scope-sql.js';
import * as access from './inventory-access.js';
import { requireInventoryEnabled } from './inventory-scope.js';
import { readDocument } from './stock-ledger.repository.js';
import * as repo from './stock-reads.repository.js';
import { findWarehouse } from './warehouses.repository.js';

const warehouse = z.object({ warehouseId: z.uuid().optional() });
const lotCode = z
  .string()
  .refine((s) => shared.isWellFormedText(s) && !s.includes('\u0000') && [...s].length <= 40);
const balancesQuery = warehouse.extend({
  productId: z.uuid().optional(),
  lotCode: lotCode.optional(),
});
const dated = {
  from: z.iso.datetime({ offset: true }).optional(),
  to: z.iso.datetime({ offset: true }).optional(),
};
const ordered = (q: { from?: string | undefined; to?: string | undefined }) =>
  q.from === undefined || q.to === undefined || Date.parse(q.from) <= Date.parse(q.to);
const movementsQuery = warehouse
  .extend({
    productId: z.uuid().optional(),
    kind: z.enum(shared.STOCK_MOVEMENT_KINDS).optional(),
    ...dated,
  })
  .refine(ordered);
const documentsQuery = warehouse
  .extend({ kind: z.enum(shared.STOCK_DOCUMENT_KINDS).optional(), ...dated })
  .refine(ordered);
const balanceCursor = z.tuple([z.uuid(), z.uuid(), lotCode]);
function parsed<T extends z.ZodType>(schema: T, raw: unknown): z.output<T> {
  const result = schema.safeParse(raw);
  if (!result.success) throw access.badRequest();
  return result.data;
}
function afterOf(cursor: unknown) {
  if (cursor === undefined) return undefined;
  if (typeof cursor !== 'string') throw access.badRequest();
  try {
    const after = parsed(
      balanceCursor,
      JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')),
    );
    if (Buffer.from(JSON.stringify(after)).toString('base64url') !== cursor)
      throw access.badRequest();
    return after;
  } catch {
    throw access.badRequest();
  }
}
async function requireWarehouse(tx: Tx, cov: access.Coverage, id?: string) {
  if (id !== undefined && !(await findWarehouse(tx, id, cov))) throw scopedNotFound();
}
@Injectable()
export class StockReadsService {
  private run<T>(actor: access.Actor, fn: (tx: Tx, cov: access.Coverage) => Promise<T>) {
    return access.inventoryTx(actor, async (tx, p) => {
      access.requireReader(p);
      await requireInventoryEnabled(tx);
      return fn(tx, access.coverageOf(p, ['inventory.view', 'inventory.manage']));
    });
  }
  balances(actor: access.Actor, raw: unknown) {
    return this.run(actor, async (tx, cov) => {
      const query = parsed(balancesQuery, raw);
      const input = raw as Record<string, unknown>;
      const { limit } = access.parsePage({ limit: input.limit });
      const after = afterOf(input.cursor);
      await requireWarehouse(tx, cov, query.warehouseId);
      const rows = await repo.listBalances(tx, cov, {
        ...query,
        limit,
        ...(after ? { after } : {}),
      });
      const items = rows.slice(0, limit);
      const last = items.at(-1);
      return shared.stockBalancePageSchema.parse({
        items,
        nextCursor:
          rows.length > limit && last
            ? Buffer.from(
                JSON.stringify([last.warehouseId, last.productId, last.lotCode ?? '']),
              ).toString('base64url')
            : null,
      });
    });
  }
  movements(actor: access.Actor, raw: unknown) {
    return this.run(actor, async (tx, cov) => {
      const query = parsed(movementsQuery, raw);
      const paging = access.parsePage(raw as Record<string, unknown>);
      await requireWarehouse(tx, cov, query.warehouseId);
      return shared.stockMovementPageSchema.parse(
        access.pageOf(await repo.listMovements(tx, cov, { ...query, ...paging }), paging.limit),
      );
    });
  }
  documents(actor: access.Actor, raw: unknown) {
    return this.run(actor, async (tx, cov) => {
      const query = parsed(documentsQuery, raw);
      const paging = access.parsePage(raw as Record<string, unknown>);
      await requireWarehouse(tx, cov, query.warehouseId);
      return shared.stockDocumentPageSchema.parse(
        access.pageOf(await repo.listDocuments(tx, cov, { ...query, ...paging }), paging.limit),
      );
    });
  }
  document(actor: access.Actor, id: string) {
    return this.run(actor, async (tx, cov) => {
      if (!access.isUuid(id) || !(await repo.documentVisible(tx, cov, id))) throw scopedNotFound();
      const document = await readDocument(tx, id, cov);
      if (!document) throw scopedNotFound();
      return document;
    });
  }
}
