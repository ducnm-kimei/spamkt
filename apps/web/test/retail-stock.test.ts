// S25-05: client-side stock hints for the "Bán lẻ" screen.
import { describe, expect, it } from 'vitest';
import { ApiError } from '../lib/api/client';
import {
  floorOfDecimalSum,
  otherWarehouses,
  sellableByProduct,
  sellableOfRows,
  shortagesFromError,
  stockState,
  todayInVn,
  type LotRow,
} from '../lib/retail/stock';

const lot = (over: Partial<LotRow> = {}): LotRow => ({
  productId: 'p1',
  warehouseId: 'w1',
  lotCode: 'L1',
  quantity: '1',
  expiryDate: null,
  ...over,
});

describe('retail stock model', () => {
  describe('todayInVn', () => {
    it('uses the Vietnam calendar day', () => {
      expect(todayInVn(new Date('2026-12-19T17:30:00Z'))).toBe('2026-12-20');
      expect(todayInVn(new Date('2026-12-19T16:59:59Z'))).toBe('2026-12-19');
    });
  });

  describe('floorOfDecimalSum', () => {
    it('floors a decimal sum without floating point drift', () => {
      expect(floorOfDecimalSum(['0.4', '0.7'])).toBe(1);
      expect(floorOfDecimalSum(['0.999'])).toBe(0);
      expect(floorOfDecimalSum(['12.500'])).toBe(12);
      expect(floorOfDecimalSum(['0.1', '0.2'])).toBe(0);
    });

    it('ignores negative, empty and malformed values', () => {
      expect(floorOfDecimalSum([])).toBe(0);
      expect(floorOfDecimalSum(['-1', '-0.5', '', 'abc', '1e2', ' 2', '1,5', '.5', '2.'])).toBe(0);
      expect(floorOfDecimalSum(['0.4', 'bad', '0.7'])).toBe(1);
    });

    it('caps at MAX_SAFE_INTEGER', () => {
      expect(floorOfDecimalSum(['999999999999999999999999999'])).toBe(Number.MAX_SAFE_INTEGER);
    });
  });

  describe('sellable rows', () => {
    const today = '2026-12-19';

    it('keeps today and no-expiry lots and excludes expired lots', () => {
      const rows = [
        lot({ quantity: '2.5', expiryDate: today }),
        lot({ quantity: '1.2', expiryDate: null }),
        lot({ quantity: '3', expiryDate: '2026-12-18' }),
        lot({ quantity: '0.4', expiryDate: '2026-12-30' }),
      ];
      expect(sellableOfRows(rows, today)).toBe(4);
      expect(sellableOfRows([lot({ quantity: '9', expiryDate: '2026-12-18' })], today)).toBe(0);
    });

    it('groups sellable quantities by product', () => {
      const rows = [
        lot({ productId: 'p1', quantity: '0.4' }),
        lot({ productId: 'p1', quantity: '0.7' }),
        lot({ productId: 'p2', quantity: '5', expiryDate: '2026-12-18' }),
        lot({ productId: 'p3', quantity: '2', expiryDate: today }),
      ];
      const byProduct = sellableByProduct(rows, today);
      expect(byProduct.get('p1')).toBe(1);
      expect(byProduct.get('p2')).toBe(0);
      expect(byProduct.get('p3')).toBe(2);
    });
  });

  describe('otherWarehouses', () => {
    const today = '2026-12-19';

    it('drops the default warehouse, expired lots and zero stock, sorted by name then id', () => {
      const rows = [
        lot({ warehouseId: 'w1', quantity: '100' }),
        lot({ warehouseId: 'w2', quantity: '12' }),
        lot({ warehouseId: 'w3', quantity: '2.5' }),
        lot({ warehouseId: 'w3', quantity: '0.4' }),
        lot({ warehouseId: 'w4', quantity: '1' }),
        lot({ warehouseId: 'w5', quantity: '5', expiryDate: '2026-12-18' }),
        lot({ warehouseId: 'w6', quantity: '0' }),
      ];
      const names = new Map([
        ['w1', 'Kho A'],
        ['w2', 'Kho B'],
        ['w3', 'Kho A'],
      ]);
      expect(otherWarehouses(rows, 'w1', today, names)).toEqual([
        { warehouseId: 'w4', name: '', sellable: 1 },
        { warehouseId: 'w3', name: 'Kho A', sellable: 2 },
        { warehouseId: 'w2', name: 'Kho B', sellable: 12 },
      ]);
    });

    it('breaks name ties by warehouse id', () => {
      const rows = [
        lot({ warehouseId: 'wb', quantity: '1' }),
        lot({ warehouseId: 'wa', quantity: '1' }),
      ];
      const names = new Map([
        ['wa', 'Kho A'],
        ['wb', 'Kho A'],
      ]);
      expect(otherWarehouses(rows, 'w1', today, names).map((o) => o.warehouseId)).toEqual([
        'wa',
        'wb',
      ]);
    });
  });

  describe('stockState', () => {
    it('locks only when quantity exceeds a known sellable amount', () => {
      expect(stockState(3, 2)).toBe('locked');
      expect(stockState(2, 2)).toBe('ok');
      expect(stockState(5, null)).toBe('ok');
      expect(stockState(0, 0)).toBe('ok');
    });
  });

  describe('shortagesFromError', () => {
    const productId = '0190b2c0-0000-7000-8000-000000000001';
    const warehouseId = '0190b2c0-0000-7000-8000-000000000002';
    const branchId = '0190b2c0-0000-7000-8000-000000000003';
    const shortageDetails = {
      shortages: [
        {
          productId,
          requested: 5,
          available: '2.500',
          otherWarehouses: [{ warehouseId, name: 'Kho B', branchId, available: '12' }],
        },
      ],
    };

    it('maps a 422 ORDER_INSUFFICIENT_STOCK with floored quantities', () => {
      const error = new ApiError(
        422,
        {
          type: 'about:blank',
          title: 'x',
          status: 422,
          code: 'ORDER_INSUFFICIENT_STOCK',
          instance: '/',
          requestId: 'r',
          details: shortageDetails,
        },
        'r',
      );
      expect(shortagesFromError(error)).toEqual([
        {
          productId,
          requested: 5,
          available: 2,
          others: [{ warehouseId, name: 'Kho B', branchId, available: 12 }],
        },
      ]);
    });

    it('returns [] for a 409, another 422 code and a non-ApiError', () => {
      const conflict = new ApiError(
        409,
        {
          type: 'about:blank',
          title: 'x',
          status: 409,
          code: 'INSUFFICIENT_STOCK',
          instance: '/',
          requestId: 'r',
          details: shortageDetails,
        },
        'r',
      );
      expect(shortagesFromError(conflict)).toEqual([]);

      const otherCode = new ApiError(
        422,
        {
          type: 'about:blank',
          title: 'x',
          status: 422,
          code: 'ORDER_WAREHOUSE_REQUIRED',
          instance: '/',
          requestId: 'r',
          details: shortageDetails,
        },
        'r',
      );
      expect(shortagesFromError(otherCode)).toEqual([]);

      expect(shortagesFromError(new ApiError(422, null, 'r', 'ORDER_INSUFFICIENT_STOCK'))).toEqual(
        [],
      );
      expect(shortagesFromError(new Error('boom'))).toEqual([]);
      expect(shortagesFromError({ status: 422, code: 'ORDER_INSUFFICIENT_STOCK' })).toEqual([]);
    });
  });
});
