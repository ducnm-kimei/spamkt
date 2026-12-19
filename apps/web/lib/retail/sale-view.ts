// S25-05: pure model of the retail sale screen block reasons, checked in display order.
import { cartIssue, lineIssue, type Cart } from '@/lib/retail/cart';

export type BlockReason = 'noCustomer' | 'empty' | 'tooMany' | 'price' | 'locked';

export function saleBlockReason({
  hasCustomer,
  cart,
  lockedKeys,
}: {
  hasCustomer: boolean;
  cart: Cart;
  lockedKeys: ReadonlySet<string>;
}): BlockReason | null {
  if (!hasCustomer) return 'noCustomer';
  const issue = cartIssue(cart);
  if (issue === 'empty') return 'empty';
  if (issue === 'tooManyLines') return 'tooMany';
  if (cart.some((line) => lineIssue(line) !== null)) return 'price';
  if (cart.some((line) => lockedKeys.has(line.key))) return 'locked';
  return null;
}
