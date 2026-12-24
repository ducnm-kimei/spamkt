// S25-05h: the pure parts of the recent-orders list (filters, display time, line summary).
import { describe, expect, it } from 'vitest';
import { filtersInvalid, itemSummary, orderTime, type BranchOrder } from '../lib/retail/orders';

const filters = (from: string, to: string) => ({ from, to, createdBy: '' });
const line = (over: Partial<BranchOrder['items'][number]>): BranchOrder['items'][number] => ({
  id: 'i',
  kind: 'product',
  productId: null,
  productName: null,
  quantity: 1,
  unitPriceVnd: 1,
  serviceId: null,
  serviceName: null,
  customerPackageId: null,
  packageTitle: null,
  voucherId: null,
  voucherName: null,
  faceValueVnd: null,
  validDays: null,
  ...over,
});

describe('filtersInvalid', () => {
  it.each([
    ['2026-12-20', '2026-12-19', true],
    ['2026-12-19', '2026-12-19', false],
    ['2026-12-18', '2026-12-19', false],
    ['', '2026-12-19', false],
    ['2026-12-20', '', false],
    ['', '', false],
  ])('from=%s to=%s -> %s', (from, to, expected) => {
    expect(filtersInvalid(filters(from, to))).toBe(expected);
  });
});

describe('orderTime', () => {
  it('shows dd/MM HH:mm in the display time zone', () => {
    expect(orderTime('2026-12-19T17:30:00Z')).toBe('20/12 00:30');
    expect(orderTime('2026-12-19T02:05:00Z')).toBe('19/12 09:05');
  });
});

describe('itemSummary', () => {
  const order = {
    items: [
      line({ productName: 'Kem' }),
      line({ kind: 'service', serviceName: 'Peel da' }),
      line({ kind: 'package', packageTitle: 'Liệu trình 5 buổi' }),
      line({ productName: 'Sữa rửa mặt' }),
    ],
  };
  it('names the first two lines and counts the rest', () => {
    expect(itemSummary(order)).toEqual({ names: ['Kem', 'Peel da'], more: 2 });
  });
  it('uses the package title and honours max', () => {
    expect(itemSummary(order, 3)).toEqual({
      names: ['Kem', 'Peel da', 'Liệu trình 5 buổi'],
      more: 1,
    });
  });
  it('has no overflow when the order is short', () => {
    expect(itemSummary({ items: [line({ productName: 'Kem' })] })).toEqual({
      names: ['Kem'],
      more: 0,
    });
  });
});
