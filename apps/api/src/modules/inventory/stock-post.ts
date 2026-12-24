// S25-04c: the idempotent post step shared by the manual stock document post and the product
// import (opening stock). One advisory lock per (tenant, idempotency key), then replay or post.
import * as shared from '@spamkt/shared';
import { sql } from 'drizzle-orm';
import { createHash } from 'node:crypto';
import type { Tx } from '../../platform/db/index.js';
import { AppException } from '../../platform/errors/problem.filter.js';
import * as ledger from './stock-ledger.repository.js';

export function requestHash(
  userId: string,
  kind: 'receipt' | 'disposal' | 'stocktake' | 'transfer',
  b: {
    warehouseId: string;
    destWarehouseId?: string | undefined;
    reasonCode?: string | undefined;
    note?: string | undefined;
    lines: readonly {
      productId: string;
      enteredUnit?: string | undefined;
      enteredQuantity?: string | undefined;
      countedQuantity?: string | undefined;
      lotCode?: string | undefined;
      expiryDate?: string | undefined;
      unitCostVnd?: number | null | undefined;
    }[];
  },
) {
  const canonical = {
    u: userId.toLowerCase(),
    k: kind,
    w: b.warehouseId.toLowerCase(),
    d: b.destWarehouseId?.toLowerCase() ?? null,
    r: b.reasonCode ?? null,
    n: b.note ?? null,
    l: b.lines.map((line) => [
      line.productId.toLowerCase(),
      line.enteredUnit ?? null,
      line.enteredQuantity ?? line.countedQuantity ?? null,
      line.lotCode ?? '',
      line.expiryDate ?? null,
      line.unitCostVnd ?? null,
    ]),
  };
  return createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
}

/**
 * Posts the document unless one with the same idempotency key exists: the same request hash
 * replays it (`replayed: true`, nothing written), another hash is a 409 IDEMPOTENCY_KEY_REUSED.
 * The advisory lock serialises two concurrent posts of one key within the tenant.
 */
export async function postOrReplay(
  tx: Tx,
  tenantId: string,
  input: ledger.PostDocumentInput & { idempotencyKey: string; requestHash: string },
): Promise<{ documentId: string; replayed: boolean }> {
  await tx.execute(
    sql`SELECT pg_advisory_xact_lock(hashtextextended(${tenantId + ':stock-doc:' + input.idempotencyKey}, 0))`,
  );
  const prior = await ledger.findByIdempotencyKey(tx, input.idempotencyKey);
  if (prior) {
    if (prior.requestHash !== input.requestHash)
      throw new AppException(409, shared.INVENTORY_ERROR_CODES.IDEMPOTENCY_KEY_REUSED);
    return { documentId: prior.id, replayed: true };
  }
  return { documentId: await ledger.postDocument(tx, input), replayed: false };
}
