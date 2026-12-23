// S25-03d: canonical sha256 of an order create request, compared on an Idempotency-Key replay.
// Line order does not matter; ids are lower-cased; nothing here is logged or stored but the hash.
import { createHash } from 'node:crypto';
import type * as shared from '@spamkt/shared';

export function orderRequestHash(
  userId: string,
  customerId: string,
  body: {
    branchId: string;
    warehouseId?: string | undefined;
    items: readonly shared.OrderItemInput[];
  },
): string {
  const items = body.items
    .map((item): readonly [string, string, number, number] => [
      item.kind,
      (item.kind === 'service'
        ? item.serviceId
        : item.kind === 'package'
          ? item.customerPackageId
          : item.kind === 'voucher'
            ? item.voucherId
            : item.productId
      ).toLowerCase(),
      item.kind === 'product' ? item.quantity : 1,
      item.unitPriceVnd,
    ])
    .sort((a, b) => {
      const [left, right] = [JSON.stringify(a), JSON.stringify(b)];
      return left < right ? -1 : left > right ? 1 : 0;
    });
  return createHash('sha256')
    .update(
      JSON.stringify({
        u: userId.toLowerCase(),
        c: customerId.toLowerCase(),
        b: body.branchId.toLowerCase(),
        w: body.warehouseId?.toLowerCase() ?? null,
        i: items,
      }),
    )
    .digest('hex');
}
