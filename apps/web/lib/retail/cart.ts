// S25-05: pure model of the retail sale cart (lines, price text, totals, order body, fingerprint).
import {
  MAX_UNIT_PRICE_VND,
  ORDER_ITEMS_MAX,
  ORDER_ITEM_QUANTITY_MAX,
  type CustomerPaymentMethod,
  type OrderItemInput,
  type VoucherOption,
} from '@spamkt/shared';
import { parseVnd } from '@/lib/billing/mutations';
import type { CreateCustomerPackageBodyDto } from '@/lib/packages/model';

export type ProductLine = {
  kind: 'product';
  key: string;
  productId: string;
  code: string;
  name: string;
  unit: string;
  quantity: number;
  priceText: string;
  priceDirty: boolean;
  suggestedVnd: number | null;
};

export type ServiceLine = {
  kind: 'service';
  key: string;
  serviceId: string;
  name: string;
  priceText: string;
  priceDirty: boolean;
  suggestedVnd: number | null;
};

// S25-07c: a catalogue package template. Exclusive in the cart: it is sold through the atomic
// package-sale endpoint, never as an order item.
export type TemplatePackageLine = {
  kind: 'package';
  key: string;
  catalogPackageId: string;
  name: string;
  itemsSummary: string;
  priceText: string;
  priceDirty: boolean;
  suggestedVnd: number | null;
  custom?: undefined;
};

/** S31-02: a package composed at the counter. Its price comes from its lines, never typed here. */
export type CustomPackageLine = {
  kind: 'package';
  key: 'package:custom';
  name: string;
  itemsSummary: string;
  custom: { body: CreateCustomerPackageBodyDto; discountVnd: number; totalVnd: number };
  priceText: string;
  priceDirty: false;
  suggestedVnd: null;
};

export type PackageLine = TemplatePackageLine | CustomPackageLine;

// S32-06c: a prepaid voucher from the catalogue. Price and terms are the catalogue's (never typed)
// and vouchers never share a cart with another line kind.
export type VoucherLine = {
  kind: 'voucher';
  key: string;
  voucherId: string;
  name: string;
  faceValueVnd: number;
  validDays: number | null;
  priceText: string;
  priceDirty: false;
  suggestedVnd: null;
};

export type CartLine = ProductLine | ServiceLine | PackageLine | VoucherLine;
export type Cart = readonly CartLine[];
export const EMPTY_CART: Cart = [];

export type LineIssue = 'priceInvalid' | 'lineTotalTooHigh';
export type CartIssue = 'empty' | 'tooManyLines' | 'lineInvalid';

export function lineKey(kind: CartLine['kind'], refId: string): string {
  return `${kind}:${refId.toLowerCase()}`;
}

function textOfSuggested(suggestedVnd: number | null): string {
  return suggestedVnd === null ? '' : String(suggestedVnd);
}

function suggestedOf(value: number | null | undefined): number | null {
  return value ?? null;
}

export function hasPackage(cart: Cart): boolean {
  return cart.some((line) => line.kind === 'package');
}

export function hasVoucher(cart: Cart): boolean {
  return cart.some((line) => line.kind === 'voucher');
}

export function addProduct(
  cart: Cart,
  p: { id: string; code: string; name: string; baseUnit: string; salePriceVnd?: number | null },
): Cart {
  if (hasPackage(cart) || hasVoucher(cart)) return cart;
  const key = lineKey('product', p.id);
  const existing = cart.find((line) => line.key === key);
  if (existing) {
    if (existing.kind !== 'product') return cart;
    const quantity = Math.min(ORDER_ITEM_QUANTITY_MAX, existing.quantity + 1);
    if (quantity === existing.quantity) return cart;
    return cart.map((line) => (line.key === key ? { ...existing, quantity } : line));
  }
  if (cart.length >= ORDER_ITEMS_MAX) return cart;
  const suggestedVnd = suggestedOf(p.salePriceVnd);
  return [
    ...cart,
    {
      kind: 'product',
      key,
      productId: p.id,
      code: p.code,
      name: p.name,
      unit: p.baseUnit,
      quantity: 1,
      priceText: textOfSuggested(suggestedVnd),
      priceDirty: false,
      suggestedVnd,
    },
  ];
}

export function addService(
  cart: Cart,
  s: { id: string; name: string; priceVnd?: number | null },
): { cart: Cart; key: string; added: boolean } {
  const key = lineKey('service', s.id);
  if (hasPackage(cart) || hasVoucher(cart)) return { cart, key, added: false };
  if (cart.some((line) => line.key === key) || cart.length >= ORDER_ITEMS_MAX) {
    return { cart, key, added: false };
  }
  const suggestedVnd = suggestedOf(s.priceVnd);
  const line: ServiceLine = {
    kind: 'service',
    key,
    serviceId: s.id,
    name: s.name,
    priceText: textOfSuggested(suggestedVnd),
    priceDirty: false,
    suggestedVnd,
  };
  return { cart: [...cart, line], key, added: true };
}

/** A package is the only line of its cart: another package replaces it, any other line blocks it. */
export function addPackage(
  cart: Cart,
  p: { id: string; name: string; itemsSummary: string; referencePriceVnd: number | null },
): { cart: Cart; added: boolean; blocked: boolean } {
  if (cart.some((line) => line.kind !== 'package')) return { cart, added: false, blocked: true };
  const key = lineKey('package', p.id);
  if (cart.some((line) => line.key === key)) return { cart, added: false, blocked: false };
  const suggestedVnd = suggestedOf(p.referencePriceVnd);
  const line: PackageLine = {
    kind: 'package',
    key,
    catalogPackageId: p.id,
    name: p.name,
    itemsSummary: p.itemsSummary,
    priceText: textOfSuggested(suggestedVnd),
    priceDirty: false,
    suggestedVnd,
  };
  return { cart: [line], added: true, blocked: false };
}

/** Like `addPackage`: the only line of its cart, replacing a template or an older custom one. */
export function addCustomPackage(
  cart: Cart,
  p: {
    name: string;
    itemsSummary: string;
    body: CreateCustomerPackageBodyDto;
    discountVnd: number;
    totalVnd: number;
  },
): { cart: Cart; blocked: boolean } {
  if (cart.some((line) => line.kind !== 'package')) return { cart, blocked: true };
  const line: CustomPackageLine = {
    kind: 'package',
    key: 'package:custom',
    name: p.name,
    itemsSummary: p.itemsSummary,
    custom: { body: p.body, discountVnd: p.discountVnd, totalVnd: p.totalVnd },
    priceText: String(p.totalVnd),
    priceDirty: false,
    suggestedVnd: null,
  };
  return { cart: [line], blocked: false };
}

/** Each sale of a voucher is its own line: the same voucher twice makes two lines. */
export function addVoucher(
  cart: Cart,
  option: VoucherOption,
): { cart: Cart; added: boolean; blocked: boolean } {
  if (cart.some((line) => line.kind !== 'voucher')) return { cart, added: false, blocked: true };
  if (cart.length >= ORDER_ITEMS_MAX) return { cart, added: false, blocked: false };
  const base = lineKey('voucher', option.id);
  let n = 1;
  while (cart.some((line) => line.key === `${base}:${n}`)) n += 1;
  const line: VoucherLine = {
    kind: 'voucher',
    key: `${base}:${n}`,
    voucherId: option.id,
    name: option.name,
    faceValueVnd: option.faceValueVnd,
    validDays: option.validDays,
    priceText: String(option.salePriceVnd),
    priceDirty: false,
    suggestedVnd: null,
  };
  return { cart: [...cart, line], added: true, blocked: false };
}

/** Takes the catalogue's current values for voucher lines and drops the ones no longer on sale. */
export function refreshVouchers(cart: Cart, options: readonly VoucherOption[]): Cart {
  if (!hasVoucher(cart)) return cart;
  const byId = new Map(options.map((option) => [option.id, option]));
  return cart.flatMap((line): CartLine[] => {
    if (line.kind !== 'voucher') return [line];
    const option = byId.get(line.voucherId);
    if (!option) return [];
    return [
      {
        ...line,
        name: option.name,
        faceValueVnd: option.faceValueVnd,
        validDays: option.validDays,
        priceText: String(option.salePriceVnd),
      },
    ];
  });
}

export function setQuantity(cart: Cart, key: string, n: number): Cart {
  if (!Number.isFinite(n)) return cart;
  const line = cart.find((item) => item.key === key);
  if (!line || line.kind !== 'product') return cart;
  const quantity = Math.min(ORDER_ITEM_QUANTITY_MAX, Math.max(1, Math.trunc(n)));
  if (quantity === line.quantity) return cart;
  return cart.map((item) => (item.key === key ? { ...line, quantity } : item));
}

export function setPriceText(cart: Cart, key: string, text: string): Cart {
  if (!cart.some((line) => line.key === key)) return cart;
  return cart.map((line) => {
    if (line.key !== key || line.kind === 'voucher' || (line.kind === 'package' && line.custom)) {
      return line;
    }
    return { ...line, priceText: text, priceDirty: true };
  });
}

export function applySuggested(cart: Cart, key: string, vnd: number | null): Cart {
  if (!cart.some((line) => line.key === key)) return cart;
  return cart.map((line) => {
    if (line.key !== key || line.kind === 'package' || line.kind === 'voucher') return line;
    const priceText = line.priceDirty ? line.priceText : textOfSuggested(vnd);
    return { ...line, suggestedVnd: vnd, priceText };
  });
}

export function removeLine(cart: Cart, key: string): Cart {
  if (!cart.some((line) => line.key === key)) return cart;
  return cart.filter((line) => line.key !== key);
}

export function linePrice(line: CartLine): number | null {
  const price = parseVnd(line.priceText);
  if (price === null || price > MAX_UNIT_PRICE_VND) return null;
  return price;
}

export function lineIssue(line: CartLine): LineIssue | null {
  const price = linePrice(line);
  if (price === null) return 'priceInvalid';
  const quantity = line.kind === 'product' ? line.quantity : 1;
  if (price * quantity > MAX_UNIT_PRICE_VND) return 'lineTotalTooHigh';
  return null;
}

export function lineTotal(line: CartLine): number | null {
  if (lineIssue(line) !== null) return null;
  const price = linePrice(line);
  if (price === null) return null;
  const quantity = line.kind === 'product' ? line.quantity : 1;
  return price * quantity;
}

export function cartTotal(cart: Cart): number | null {
  let total = 0;
  for (const line of cart) {
    const totalOfLine = lineTotal(line);
    if (totalOfLine === null) return null;
    total += totalOfLine;
  }
  return total;
}

export function cartIssue(cart: Cart): CartIssue | null {
  if (cart.length === 0) return 'empty';
  if (cart.length > ORDER_ITEMS_MAX) return 'tooManyLines';
  if (cart.some((line) => lineIssue(line) !== null)) return 'lineInvalid';
  return null;
}

export function toOrderItems(cart: Cart): OrderItemInput[] | null {
  if (cartIssue(cart) !== null) return null;
  const items: OrderItemInput[] = [];
  for (const line of cart) {
    const unitPriceVnd = linePrice(line);
    if (unitPriceVnd === null) return null;
    switch (line.kind) {
      case 'product':
        items.push({
          kind: 'product',
          productId: line.productId,
          quantity: line.quantity,
          unitPriceVnd,
        });
        break;
      case 'service':
        items.push({ kind: 'service', serviceId: line.serviceId, unitPriceVnd });
        break;
      case 'package':
        return null;
      case 'voucher':
        items.push({ kind: 'voucher', voucherId: line.voucherId, unitPriceVnd });
        break;
      default:
        throw new Error(`unreachable order line kind: ${String(line satisfies never)}`);
    }
  }
  return items;
}

type PackagePayment = { amountVnd: number; method: CustomerPaymentMethod } | null;

export type PackageSaleRequest =
  | {
      package: { catalogPackageId: string };
      sale: { branchId: string; unitPriceVnd: number };
      payment: PackagePayment;
    }
  | {
      package: CreateCustomerPackageBodyDto;
      sale: { branchId: string; discountVnd: number };
      payment: PackagePayment;
    };

/** Body of POST /customers/{id}/package-sales; null unless the cart is exactly one valid package. */
export function toPackageSaleBody(
  cart: Cart,
  branchId: string,
  pay: { method: CustomerPaymentMethod } | null,
): PackageSaleRequest | null {
  if (cartIssue(cart) !== null || cart.length !== 1) return null;
  const line = cart[0];
  if (line?.kind !== 'package') return null;
  const paymentOf = (amountVnd: number): PackagePayment =>
    pay === null || amountVnd === 0 ? null : { amountVnd, method: pay.method };
  if (line.custom) {
    const { body, discountVnd, totalVnd } = line.custom;
    return { package: body, sale: { branchId, discountVnd }, payment: paymentOf(totalVnd) };
  }
  const unitPriceVnd = linePrice(line);
  if (unitPriceVnd === null) return null;
  return {
    package: { catalogPackageId: line.catalogPackageId },
    sale: { branchId, unitPriceVnd },
    payment: paymentOf(unitPriceVnd),
  };
}

export function intentFingerprint(input: {
  customerId: string;
  branchId: string;
  warehouseId?: string | null;
  items: readonly OrderItemInput[];
}): string {
  const items = input.items.map((item) => {
    switch (item.kind) {
      case 'product':
        return {
          kind: 'product',
          productId: item.productId.toLowerCase(),
          quantity: item.quantity,
          unitPriceVnd: item.unitPriceVnd,
        };
      case 'service':
        return {
          kind: 'service',
          serviceId: item.serviceId.toLowerCase(),
          unitPriceVnd: item.unitPriceVnd,
        };
      case 'package':
        return {
          kind: 'package',
          customerPackageId: item.customerPackageId.toLowerCase(),
          unitPriceVnd: item.unitPriceVnd,
        };
      case 'voucher':
        return {
          kind: 'voucher',
          voucherId: item.voucherId.toLowerCase(),
          unitPriceVnd: item.unitPriceVnd,
        };
      default:
        throw new Error(`unreachable order item kind: ${String(item satisfies never)}`);
    }
  });
  return JSON.stringify({
    customerId: input.customerId.toLowerCase(),
    branchId: input.branchId.toLowerCase(),
    warehouseId: input.warehouseId?.toLowerCase() ?? null,
    items,
  });
}
