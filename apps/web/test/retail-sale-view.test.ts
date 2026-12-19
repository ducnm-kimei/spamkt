// S25-05: pure model of the retail sale screen block reasons, checked in display order.
import { describe, expect, it } from 'vitest';
import { EMPTY_CART, addProduct, lineKey, type Cart, type CartLine } from '../lib/retail/cart';
import { saleBlockReason } from '../lib/retail/sale-view';

const P1 = '0190b2c0-0000-7000-8000-000000000001';

const productInput = (over: Partial<Parameters<typeof addProduct>[1]> = {}) => ({
  id: P1,
  code: 'SP01',
  name: 'Kem dưỡng',
  baseUnit: 'Chai',
  salePriceVnd: 150_000,
  ...over,
});

const productLine = (n: number): CartLine => ({
  kind: 'product',
  key: lineKey('product', `0190b2c0-0000-7000-8000-${String(n).padStart(12, '0')}`),
  productId: `0190b2c0-0000-7000-8000-${String(n).padStart(12, '0')}`,
  code: `SP${n}`,
  name: `Sản phẩm ${n}`,
  unit: 'Chai',
  quantity: 1,
  priceText: '1000',
  priceDirty: true,
  suggestedVnd: null,
});

const validCart = addProduct(EMPTY_CART, productInput());
const validKey = validCart[0]!.key;

describe('saleBlockReason', () => {
  it('returns noCustomer before empty', () => {
    expect(
      saleBlockReason({ hasCustomer: false, cart: EMPTY_CART, lockedKeys: new Set<string>() }),
    ).toBe('noCustomer');
  });

  it('returns empty for an empty cart with a customer', () => {
    expect(
      saleBlockReason({ hasCustomer: true, cart: EMPTY_CART, lockedKeys: new Set<string>() }),
    ).toBe('empty');
  });

  it('returns tooMany for 21 lines', () => {
    const cart: Cart = Array.from({ length: 21 }, (_, i) => productLine(i + 1));
    expect(cart).toHaveLength(21);
    expect(saleBlockReason({ hasCustomer: true, cart, lockedKeys: new Set<string>() })).toBe(
      'tooMany',
    );
  });

  it('returns price before locked when a line has an invalid price', () => {
    const invalid = addProduct(EMPTY_CART, productInput({ salePriceVnd: null }));
    expect(
      saleBlockReason({
        hasCustomer: true,
        cart: invalid,
        lockedKeys: new Set([invalid[0]!.key]),
      }),
    ).toBe('price');
  });

  it('returns locked when a valid cart has a locked line', () => {
    expect(
      saleBlockReason({
        hasCustomer: true,
        cart: validCart,
        lockedKeys: new Set([validKey]),
      }),
    ).toBe('locked');
  });

  it('returns null for a valid cart without locked lines', () => {
    expect(
      saleBlockReason({ hasCustomer: true, cart: validCart, lockedKeys: new Set<string>() }),
    ).toBeNull();
  });
});
