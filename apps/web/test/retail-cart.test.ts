// S25-05: pure model of the "Bán lẻ" cart (lines, price text, totals, order body, fingerprint).
import { describe, expect, it } from 'vitest';
import { orderItemsSchema, type OrderItemInput } from '@spamkt/shared';
import {
  EMPTY_CART,
  addCustomPackage,
  addPackage,
  addProduct,
  addService,
  addVoucher,
  applySuggested,
  cartIssue,
  cartTotal,
  hasPackage,
  hasVoucher,
  intentFingerprint,
  lineIssue,
  lineKey,
  linePrice,
  lineTotal,
  refreshVouchers,
  removeLine,
  setPriceText,
  setQuantity,
  toOrderItems,
  toPackageSaleBody,
  type Cart,
  type CartLine,
} from '../lib/retail/cart';

const P1_ID = '0190b2c0-0000-7000-8000-000000000001';
const P2_ID = '0190b2c0-0000-7000-8000-000000000002';
const S1_ID = '0190b2c0-0000-7000-8000-000000000003';
const CP1_ID = '0190b2c0-0000-7000-8000-000000000004';
const uuid = (n: number) => `0190b2c0-0000-7000-8000-${String(n).padStart(12, '0')}`;

const productInput = (over: Partial<Parameters<typeof addProduct>[1]> = {}) => ({
  id: P1_ID,
  code: 'SP01',
  name: 'Kem dưỡng',
  baseUnit: 'Chai',
  salePriceVnd: 150_000,
  ...over,
});

const serviceInput = (over: Partial<Parameters<typeof addService>[1]> = {}) => ({
  id: S1_ID,
  name: 'Massage 90 phút',
  priceVnd: 100_000,
  ...over,
});

const packageInput = (over: Partial<Parameters<typeof addPackage>[1]> = {}) => ({
  id: CP1_ID,
  name: 'Gói peel da',
  itemsSummary: 'Peel da × 5',
  referencePriceVnd: 4_000_000 as number | null,
  ...over,
});

const customInput = () => ({
  name: 'Gói riêng',
  itemsSummary: 'Peel da × 2',
  body: { title: 'Gói riêng', items: [] } as unknown as Parameters<
    typeof addCustomPackage
  >[1]['body'],
  discountVnd: 0,
  totalVnd: 500_000,
});

const productLine = (n: number): CartLine => ({
  kind: 'product',
  key: lineKey('product', uuid(n)),
  productId: uuid(n),
  code: `SP${n}`,
  name: `Sản phẩm ${n}`,
  unit: 'Chai',
  quantity: 1,
  priceText: '1000',
  priceDirty: true,
  suggestedVnd: null,
});

describe('retail cart model', () => {
  describe('addProduct', () => {
    it('adds a product once and increments the same line on repeat', () => {
      let cart: Cart = EMPTY_CART;
      cart = addProduct(cart, productInput());
      cart = addProduct(cart, productInput());
      expect(cart).toHaveLength(1);
      expect(cart[0]).toEqual({
        kind: 'product',
        key: `product:${P1_ID}`,
        productId: P1_ID,
        code: 'SP01',
        name: 'Kem dưỡng',
        unit: 'Chai',
        quantity: 2,
        priceText: '150000',
        priceDirty: false,
        suggestedVnd: 150_000,
      });
    });

    it('lowercases the id in the line key but keeps the display fields', () => {
      const cart = addProduct(EMPTY_CART, productInput({ id: P1_ID.toUpperCase() }));
      expect(cart).toHaveLength(1);
      expect(cart[0]?.key).toBe(`product:${P1_ID}`);
      expect(cart[0]?.name).toBe('Kem dưỡng');
    });

    it('stops increasing quantity at 999', () => {
      let cart = addProduct(EMPTY_CART, productInput());
      for (let i = 0; i < 1004; i += 1) cart = addProduct(cart, productInput());
      expect(cart).toHaveLength(1);
      expect(cart[0]).toMatchObject({ quantity: 999 });
    });

    it('leaves an edited price text untouched when adding again', () => {
      const added = addProduct(EMPTY_CART, productInput());
      const key = added[0]!.key;
      const edited = setPriceText(added, key, '160000');
      const again = addProduct(edited, productInput());
      expect(again[0]).toMatchObject({
        quantity: 2,
        priceText: '160000',
        priceDirty: true,
        suggestedVnd: 150_000,
      });
    });

    it('uses an empty price text when salePriceVnd is missing', () => {
      const cart = addProduct(EMPTY_CART, productInput({ salePriceVnd: null }));
      expect(cart[0]).toMatchObject({ priceText: '', priceDirty: false, suggestedVnd: null });
      expect(linePrice(cart[0]!)).toBeNull();
      expect(lineIssue(cart[0]!)).toBe('priceInvalid');
      expect(toOrderItems(cart)).toBeNull();
    });

    it('keeps zero as a real suggested price', () => {
      const cart = addProduct(EMPTY_CART, productInput({ salePriceVnd: 0 }));
      expect(cart[0]).toMatchObject({ priceText: '0', suggestedVnd: 0 });
      expect(linePrice(cart[0]!)).toBe(0);
      expect(lineIssue(cart[0]!)).toBeNull();
    });

    it('ignores a 21st distinct line but still increments an existing one', () => {
      let cart: Cart = EMPTY_CART;
      for (let i = 1; i <= 20; i += 1) {
        cart = addProduct(cart, productInput({ id: uuid(i), code: `SP${i}` }));
      }
      expect(cart).toHaveLength(20);
      const ignored = addProduct(cart, productInput({ id: uuid(21), code: 'SP21' }));
      expect(ignored).toBe(cart);
      expect(ignored).toHaveLength(20);
      const incremented = addProduct(cart, productInput({ id: uuid(1), code: 'SP1' }));
      expect(incremented).toHaveLength(20);
      expect(incremented[0]).toMatchObject({ quantity: 2 });
    });
  });

  describe('addService', () => {
    it('adds one line per service and reports added false on a second add', () => {
      const first = addService(EMPTY_CART, serviceInput());
      expect(first.added).toBe(true);
      expect(first.key).toBe(`service:${S1_ID}`);
      expect(first.cart).toHaveLength(1);
      expect(first.cart[0]).toEqual({
        kind: 'service',
        key: `service:${S1_ID}`,
        serviceId: S1_ID,
        name: 'Massage 90 phút',
        priceText: '100000',
        priceDirty: false,
        suggestedVnd: 100_000,
      });
      const second = addService(first.cart, serviceInput({ priceVnd: 999 }));
      expect(second.added).toBe(false);
      expect(second.cart).toBe(first.cart);
      expect(second.key).toBe(first.key);
      expect(second.cart).toHaveLength(1);
    });
  });

  describe('setQuantity', () => {
    it('truncates and clamps product quantities to 1..999', () => {
      const cart = addProduct(EMPTY_CART, productInput());
      const key = cart[0]!.key;
      expect(setQuantity(cart, key, 0)[0]).toMatchObject({ quantity: 1 });
      expect(setQuantity(cart, key, -3)[0]).toMatchObject({ quantity: 1 });
      expect(setQuantity(cart, key, 1000)[0]).toMatchObject({ quantity: 999 });
      expect(setQuantity(cart, key, 2.7)[0]).toMatchObject({ quantity: 2 });
    });

    it('ignores non-finite quantities', () => {
      const cart = addProduct(addProduct(EMPTY_CART, productInput()), productInput());
      const key = cart[0]!.key;
      expect(setQuantity(cart, key, Number.NaN)).toBe(cart);
      expect(setQuantity(cart, key, Number.POSITIVE_INFINITY)).toBe(cart);
      expect(setQuantity(cart, key, Number.NEGATIVE_INFINITY)).toBe(cart);
      expect(setQuantity(cart, key, Number.NaN)[0]).toMatchObject({ quantity: 2 });
    });

    it('leaves a service line unchanged', () => {
      const added = addService(EMPTY_CART, serviceInput());
      expect(setQuantity(added.cart, added.key, 5)).toBe(added.cart);
    });
  });

  describe('prices', () => {
    it('parses whole dong with dot or space grouping and rejects other text', () => {
      const base = addProduct(EMPTY_CART, productInput({ salePriceVnd: null }));
      const key = base[0]!.key;
      const cases: [string, number | null][] = [
        ['150.000', 150_000],
        ['1 500 000', 1_500_000],
        ['12a', null],
        ['1,5', null],
        ['', null],
        ['0', 0],
        ['2147483647', 2147483647],
        ['2147483648', null],
      ];
      for (const [text, expected] of cases) {
        const edited = setPriceText(base, key, text);
        const line = edited[0]!;
        expect(line.priceText).toBe(text);
        expect(line.priceDirty).toBe(true);
        expect(linePrice(line), text).toBe(expected);
      }
    });

    it('applies a suggested price only while the price was not typed by hand', () => {
      const base = addProduct(EMPTY_CART, productInput({ salePriceVnd: 150_000 }));
      const key = base[0]!.key;
      const dirty = setPriceText(base, key, '160000');
      const kept = applySuggested(dirty, key, 200_000);
      expect(kept[0]).toMatchObject({
        priceText: '160000',
        priceDirty: true,
        suggestedVnd: 200_000,
      });

      const empty = addProduct(EMPTY_CART, productInput({ salePriceVnd: null }));
      const refreshed = applySuggested(empty, key, 120_000);
      expect(refreshed[0]).toMatchObject({
        priceText: '120000',
        priceDirty: false,
        suggestedVnd: 120_000,
      });
      const cleared = applySuggested(refreshed, key, null);
      expect(cleared[0]).toMatchObject({ priceText: '', suggestedVnd: null });
    });

    it('removes a line by key and returns the same cart for an unknown key', () => {
      const cart = addProduct(
        addProduct(EMPTY_CART, productInput()),
        productInput({ id: P2_ID, code: 'SP02' }),
      );
      const removed = removeLine(cart, `product:${P1_ID}`);
      expect(removed).toHaveLength(1);
      expect(removed[0]?.key).toBe(`product:${P2_ID}`);
      expect(removeLine(cart, 'product:missing')).toBe(cart);
    });
  });

  describe('totals and issues', () => {
    it('sums line totals and uses quantity 1 for a service', () => {
      const twoProducts = addProduct(
        addProduct(EMPTY_CART, productInput({ salePriceVnd: 150_000 })),
        productInput({ salePriceVnd: 150_000 }),
      );
      const withService = addService(twoProducts, serviceInput({ priceVnd: 100_000 })).cart;
      expect(lineTotal(twoProducts[0]!)).toBe(300_000);
      expect(lineTotal(withService[1]!)).toBe(100_000);
      expect(cartTotal(withService)).toBe(400_000);
      expect(cartTotal(EMPTY_CART)).toBe(0);
    });

    it('returns null total when any line is invalid', () => {
      const invalid = addProduct(EMPTY_CART, productInput({ salePriceVnd: null }));
      expect(lineIssue(invalid[0]!)).toBe('priceInvalid');
      expect(lineTotal(invalid[0]!)).toBeNull();
      expect(cartTotal(invalid)).toBeNull();
    });

    it('flags a price above the maximum and a line total above the maximum', () => {
      const base = addProduct(EMPTY_CART, productInput({ salePriceVnd: null }));
      const key = base[0]!.key;
      const atMax = setPriceText(base, key, '2147483647');
      expect(lineIssue(atMax[0]!)).toBeNull();
      expect(lineTotal(atMax[0]!)).toBe(2147483647);

      const timesTwo = setQuantity(atMax, key, 2);
      expect(lineIssue(timesTwo[0]!)).toBe('lineTotalTooHigh');
      expect(lineTotal(timesTwo[0]!)).toBeNull();
      expect(cartTotal(timesTwo)).toBeNull();

      const aboveMax = setPriceText(base, key, '2147483648');
      expect(lineIssue(aboveMax[0]!)).toBe('priceInvalid');
    });

    it('classifies an empty cart, too many lines and an invalid line', () => {
      expect(cartIssue(EMPTY_CART)).toBe('empty');
      expect(cartIssue(addProduct(EMPTY_CART, productInput()))).toBeNull();
      expect(cartIssue(addProduct(EMPTY_CART, productInput({ salePriceVnd: null })))).toBe(
        'lineInvalid',
      );
      const tooMany = Array.from({ length: 21 }, (_, i) => productLine(i + 1));
      expect(tooMany).toHaveLength(21);
      expect(cartIssue(tooMany)).toBe('tooManyLines');
    });
  });

  describe('toOrderItems', () => {
    it('maps product and service lines to the exact order shapes', () => {
      const cart = addService(
        addProduct(
          addProduct(EMPTY_CART, productInput({ salePriceVnd: 150_000 })),
          productInput({ salePriceVnd: 150_000 }),
        ),
        serviceInput({ priceVnd: 100_000 }),
      ).cart;
      const items = toOrderItems(cart);
      expect(items).toEqual([
        { kind: 'product', productId: P1_ID, quantity: 2, unitPriceVnd: 150_000 },
        { kind: 'service', serviceId: S1_ID, unitPriceVnd: 100_000 },
      ]);
      expect(items?.[1]).not.toHaveProperty('quantity');
      expect(orderItemsSchema.safeParse(items).success).toBe(true);
    });

    it('never maps a package line to order items', () => {
      const { cart } = addPackage(EMPTY_CART, packageInput());
      expect(toOrderItems(cart)).toBeNull();
    });

    it('returns null for empty, invalid and too many lines', () => {
      expect(toOrderItems(EMPTY_CART)).toBeNull();
      expect(toOrderItems(addProduct(EMPTY_CART, productInput({ salePriceVnd: null })))).toBeNull();
      const tooMany = Array.from({ length: 21 }, (_, i) => productLine(i + 1));
      expect(toOrderItems(tooMany)).toBeNull();
    });
  });

  describe('intentFingerprint', () => {
    type ProductOrderItem = Extract<OrderItemInput, { kind: 'product' }>;
    type ServiceOrderItem = Extract<OrderItemInput, { kind: 'service' }>;
    const productItem: ProductOrderItem = {
      kind: 'product',
      productId: P1_ID,
      quantity: 2,
      unitPriceVnd: 150_000,
    };
    const serviceItem: ServiceOrderItem = {
      kind: 'service',
      serviceId: S1_ID,
      unitPriceVnd: 100_000,
    };
    const base = {
      customerId: '0190B2C0-0000-7000-8000-0000000000AA',
      branchId: '0190B2C0-0000-7000-8000-0000000000BB',
      warehouseId: '0190B2C0-0000-7000-8000-0000000000CC',
      items: [productItem, serviceItem],
    };

    it('is equal for equal input in a fixed key order', () => {
      const a = intentFingerprint(base);
      const b = intentFingerprint({ ...base, items: [productItem, serviceItem] });
      expect(a).toBe(b);
      const parsed = JSON.parse(
        intentFingerprint({ customerId: 'c', branchId: 'b', items: [productItem] }),
      ) as object;
      expect(Object.keys(parsed)).toEqual(['customerId', 'branchId', 'warehouseId', 'items']);
    });

    it('lowercases ids everywhere', () => {
      const withUpperItems: OrderItemInput[] = [
        { ...productItem, productId: P1_ID.toUpperCase() },
        { ...serviceItem, serviceId: S1_ID.toUpperCase() },
      ];
      const parsed = JSON.parse(intentFingerprint({ ...base, items: withUpperItems })) as {
        customerId: string;
        branchId: string;
        warehouseId: string;
        items: { productId?: string; serviceId?: string }[];
      };
      expect(parsed.customerId).toBe(base.customerId.toLowerCase());
      expect(parsed.branchId).toBe(base.branchId.toLowerCase());
      expect(parsed.warehouseId).toBe(base.warehouseId.toLowerCase());
      expect(parsed.items[0]?.productId).toBe(P1_ID);
      expect(parsed.items[1]?.serviceId).toBe(S1_ID);
    });

    it('changes with quantity, price, warehouse, customer or branch', () => {
      const fp = intentFingerprint(base);
      expect(
        intentFingerprint({ ...base, items: [{ ...productItem, quantity: 3 }, serviceItem] }),
      ).not.toBe(fp);
      expect(
        intentFingerprint({
          ...base,
          items: [{ ...productItem, unitPriceVnd: 150_001 }, serviceItem],
        }),
      ).not.toBe(fp);
      expect(intentFingerprint({ ...base, warehouseId: 'w2' })).not.toBe(fp);
      expect(intentFingerprint({ ...base, customerId: 'c2' })).not.toBe(fp);
      expect(intentFingerprint({ ...base, branchId: 'b2' })).not.toBe(fp);
    });

    it('keeps cart order', () => {
      const second: OrderItemInput = {
        kind: 'product',
        productId: P2_ID,
        quantity: 1,
        unitPriceVnd: 10_000,
      };
      const first = intentFingerprint({ ...base, items: [productItem, second] });
      const reversed = intentFingerprint({ ...base, items: [second, productItem] });
      expect(first).not.toBe(reversed);
    });
  });
  describe('package line (S25-07c)', () => {
    it('adds a package to an empty cart with the reference price prefilled', () => {
      const result = addPackage(EMPTY_CART, packageInput());
      expect(result).toMatchObject({ added: true, blocked: false });
      expect(result.cart).toEqual([
        {
          kind: 'package',
          key: lineKey('package', CP1_ID),
          catalogPackageId: CP1_ID,
          name: 'Gói peel da',
          itemsSummary: 'Peel da × 5',
          priceText: '4000000',
          priceDirty: false,
          suggestedVnd: 4_000_000,
        },
      ]);
      expect(hasPackage(result.cart)).toBe(true);
      expect(hasPackage(EMPTY_CART)).toBe(false);
    });

    it('leaves the price empty when the template has no reference price', () => {
      const { cart } = addPackage(EMPTY_CART, packageInput({ referencePriceVnd: null }));
      expect(cart[0]).toMatchObject({ priceText: '', suggestedVnd: null });
    });

    it('ignores the same template and replaces another one', () => {
      const first = addPackage(EMPTY_CART, packageInput()).cart;
      const same = addPackage(first, packageInput());
      expect(same).toEqual({ cart: first, added: false, blocked: false });
      const other = addPackage(first, packageInput({ id: uuid(9), name: 'Gói khác' }));
      expect(other).toMatchObject({ added: true, blocked: false });
      expect(other.cart).toHaveLength(1);
      expect(other.cart[0]).toMatchObject({ catalogPackageId: uuid(9), name: 'Gói khác' });
    });

    it('is blocked by a service or product line and leaves the cart unchanged', () => {
      const withService = addService(EMPTY_CART, serviceInput()).cart;
      expect(addPackage(withService, packageInput())).toEqual({
        cart: withService,
        added: false,
        blocked: true,
      });
      const withProduct = addProduct(EMPTY_CART, productInput());
      expect(addPackage(withProduct, packageInput())).toEqual({
        cart: withProduct,
        added: false,
        blocked: true,
      });
    });

    it('refuses products and services while a package is in the cart', () => {
      const { cart } = addPackage(EMPTY_CART, packageInput());
      expect(addProduct(cart, productInput())).toBe(cart);
      expect(addService(cart, serviceInput())).toEqual({
        cart,
        key: lineKey('service', S1_ID),
        added: false,
      });
    });

    it('builds the package-sale body without a package branch', () => {
      const { cart } = addPackage(EMPTY_CART, packageInput());
      const unpaid = toPackageSaleBody(cart, 'branch-1', null);
      expect(unpaid).toEqual({
        package: { catalogPackageId: CP1_ID },
        sale: { branchId: 'branch-1', unitPriceVnd: 4_000_000 },
        payment: null,
      });
      expect(unpaid?.package).not.toHaveProperty('branchId');
      expect(toPackageSaleBody(cart, 'branch-1', { method: 'cash' })?.payment).toEqual({
        amountVnd: 4_000_000,
        method: 'cash',
      });
    });

    it('uses the edited price and skips the payment of a free package', () => {
      const { cart } = addPackage(EMPTY_CART, packageInput());
      const edited = setPriceText(cart, cart[0]!.key, '3500000');
      expect(toPackageSaleBody(edited, 'b', { method: 'transfer' })).toMatchObject({
        sale: { unitPriceVnd: 3_500_000 },
        payment: { amountVnd: 3_500_000, method: 'transfer' },
      });
      const free = setPriceText(cart, cart[0]!.key, '0');
      expect(toPackageSaleBody(free, 'b', { method: 'cash' })).toMatchObject({
        sale: { unitPriceVnd: 0 },
        payment: null,
      });
    });

    it('returns null for an empty or invalid price, other carts and several lines', () => {
      const { cart } = addPackage(EMPTY_CART, packageInput());
      expect(toPackageSaleBody(setPriceText(cart, cart[0]!.key, ''), 'b', null)).toBeNull();
      expect(toPackageSaleBody(setPriceText(cart, cart[0]!.key, 'abc'), 'b', null)).toBeNull();
      expect(toPackageSaleBody(EMPTY_CART, 'b', null)).toBeNull();
      expect(toPackageSaleBody(addProduct(EMPTY_CART, productInput()), 'b', null)).toBeNull();
      expect(toPackageSaleBody([...cart, ...cart], 'b', null)).toBeNull();
    });
  });
});

// S31-02: the custom package line, priced per service line and sold with its own body.
describe('custom package line', () => {
  const body = {
    title: 'Gói riêng',
    branchId: null,
    expiresOn: null,
    internalNote: null,
    items: [{ serviceId: S1_ID, sessionsIncluded: 3, priceVnd: 900_000 }],
  };
  const custom = (discountVnd = 100_000, totalVnd = 800_000) => ({
    name: 'Gói riêng',
    itemsSummary: 'Peel da × 3',
    body,
    discountVnd,
    totalVnd,
  });
  const template = { id: CP1_ID, name: 'Mẫu', itemsSummary: 'x', referencePriceVnd: 1000 };

  it('builds the body with line prices and the discount, never a unit price', () => {
    const { cart, blocked } = addCustomPackage(EMPTY_CART, custom());
    expect(blocked).toBe(false);
    expect(cartTotal(cart)).toBe(800_000);
    expect(toPackageSaleBody(cart, 'b', null)).toEqual({
      package: body,
      sale: { branchId: 'b', discountVnd: 100_000 },
      payment: null,
    });
    expect(toPackageSaleBody(cart, 'b', { method: 'cash' })?.payment).toEqual({
      amountVnd: 800_000,
      method: 'cash',
    });
  });

  it('collects nothing for a zero total', () => {
    const { cart } = addCustomPackage(EMPTY_CART, custom(900_000, 0));
    expect(toPackageSaleBody(cart, 'b', { method: 'cash' })?.payment).toBeNull();
  });

  it('ignores price edits and suggestions', () => {
    const { cart } = addCustomPackage(EMPTY_CART, custom());
    const key = cart[0]!.key;
    expect(setPriceText(cart, key, '5')).toEqual(cart);
    expect(applySuggested(cart, key, 5)).toEqual(cart);
  });

  it('replaces a template or an older custom line, and is replaced by a template', () => {
    const withTemplate = addPackage(EMPTY_CART, template).cart;
    const first = addCustomPackage(withTemplate, custom()).cart;
    expect(first).toHaveLength(1);
    expect(first[0]).toMatchObject({ key: 'package:custom' });
    const second = addCustomPackage(first, custom(0, 900_000)).cart;
    expect(second).toHaveLength(1);
    expect(cartTotal(second)).toBe(900_000);
    const back = addPackage(second, template).cart;
    expect(back).toHaveLength(1);
    expect(back[0]).toMatchObject({ catalogPackageId: CP1_ID });
  });

  it('is blocked by products or services and blocks them', () => {
    for (const other of [
      addProduct(EMPTY_CART, { id: P1_ID, code: 'P', name: 'P', baseUnit: 'chai' }),
      addService(EMPTY_CART, { id: S1_ID, name: 'S' }).cart,
    ]) {
      const result = addCustomPackage(other, custom());
      expect(result.blocked).toBe(true);
      expect(result.cart).toBe(other);
    }
    const { cart } = addCustomPackage(EMPTY_CART, custom());
    expect(addProduct(cart, { id: P1_ID, code: 'P', name: 'P', baseUnit: 'chai' })).toBe(cart);
    expect(addService(cart, { id: S1_ID, name: 'S' }).added).toBe(false);
  });
});

const V1_ID = '0190b2c0-0000-7000-8000-000000000005';
const V2_ID = '0190b2c0-0000-7000-8000-000000000006';

const voucherInput = (over: Partial<Parameters<typeof addVoucher>[1]> = {}) => ({
  id: V1_ID,
  name: 'Voucher 1 triệu',
  faceValueVnd: 1_000_000,
  salePriceVnd: 800_000,
  validDays: 90 as number | null,
  ...over,
});

const withVoucher = () => addVoucher(EMPTY_CART, voucherInput()).cart;

describe('retail cart vouchers', () => {
  it('adds a voucher to an empty cart with its sale price', () => {
    const result = addVoucher(EMPTY_CART, voucherInput());
    expect(result).toMatchObject({ added: true, blocked: false });
    expect(result.cart).toEqual([
      {
        kind: 'voucher',
        key: `voucher:${V1_ID}:1`,
        voucherId: V1_ID,
        name: 'Voucher 1 triệu',
        faceValueVnd: 1_000_000,
        validDays: 90,
        priceText: '800000',
        priceDirty: false,
        suggestedVnd: null,
      },
    ]);
    expect(hasVoucher(result.cart)).toBe(true);
    expect(hasVoucher(EMPTY_CART)).toBe(false);
  });

  it('adds the same voucher as a new line and never reuses a key after a removal', () => {
    let cart = addVoucher(withVoucher(), voucherInput()).cart;
    expect(cart.map((line) => line.key)).toEqual([`voucher:${V1_ID}:1`, `voucher:${V1_ID}:2`]);
    cart = removeLine(cart, `voucher:${V1_ID}:1`);
    cart = addVoucher(cart, voucherInput()).cart;
    cart = addVoucher(cart, voucherInput()).cart;
    expect(new Set(cart.map((line) => line.key)).size).toBe(3);
  });

  it('is exclusive in both directions with every other line kind', () => {
    const product = addProduct(EMPTY_CART, productInput());
    const service = addService(EMPTY_CART, serviceInput()).cart;
    const template = addPackage(EMPTY_CART, packageInput()).cart;
    const custom = addCustomPackage(EMPTY_CART, customInput()).cart;
    for (const other of [product, service, template, custom]) {
      expect(addVoucher(other, voucherInput())).toEqual({
        cart: other,
        added: false,
        blocked: true,
      });
    }
    const vouchers = withVoucher();
    expect(addProduct(vouchers, productInput())).toBe(vouchers);
    expect(addService(vouchers, serviceInput())).toMatchObject({ cart: vouchers, added: false });
    expect(addPackage(vouchers, packageInput())).toMatchObject({ cart: vouchers, blocked: true });
    expect(addCustomPackage(vouchers, customInput())).toMatchObject({
      cart: vouchers,
      blocked: true,
    });
  });

  it('stops at the order line limit', () => {
    let cart: Cart = EMPTY_CART;
    for (let n = 0; n < 20; n += 1) cart = addVoucher(cart, voucherInput()).cart;
    expect(cart).toHaveLength(20);
    expect(addVoucher(cart, voucherInput())).toEqual({ cart, added: false, blocked: false });
  });

  it('keeps the catalogue price and a single quantity', () => {
    const cart = withVoucher();
    const key = cart[0]!.key;
    expect(setPriceText(cart, key, '1')).toEqual(cart);
    expect(applySuggested(cart, key, 5)).toEqual(cart);
    expect(setQuantity(cart, key, 4)).toEqual(cart);
  });

  it('builds a voucher order body and no package sale', () => {
    const cart = addVoucher(withVoucher(), voucherInput({ id: V2_ID, salePriceVnd: 5 })).cart;
    const items = toOrderItems(cart);
    expect(items).toEqual([
      { kind: 'voucher', voucherId: V1_ID, unitPriceVnd: 800_000 },
      { kind: 'voucher', voucherId: V2_ID, unitPriceVnd: 5 },
    ]);
    expect(orderItemsSchema.safeParse(items).success).toBe(true);
    expect(cartTotal(cart)).toBe(800_005);
    expect(toPackageSaleBody(cart, uuid(9), null)).toBeNull();
  });

  it('refreshes voucher lines from the options and drops the missing ones', () => {
    const cart = addVoucher(withVoucher(), voucherInput({ id: V2_ID })).cart;
    const next = refreshVouchers(cart, [
      voucherInput({
        name: 'Tên mới',
        salePriceVnd: 900_000,
        faceValueVnd: 1_200_000,
        validDays: null,
      }),
    ]);
    expect(next).toEqual([
      {
        ...cart[0],
        name: 'Tên mới',
        priceText: '900000',
        faceValueVnd: 1_200_000,
        validDays: null,
      },
    ]);
  });

  it('leaves a cart without vouchers untouched on refresh', () => {
    const cart = addProduct(EMPTY_CART, productInput());
    expect(refreshVouchers(cart, [])).toBe(cart);
  });
});
