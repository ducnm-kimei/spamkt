import { describe, expect, it } from 'vitest';
import {
  capAllocations,
  isRetryableAutoDeductError,
} from '../../src/modules/inventory/auto-deduct.repository.js';

const alloc = (productId: string, lines: string[], shortage: string | null = null) => ({
  productId,
  lines: lines.map((quantity, i) => ({ lotCode: `L${i}`, quantity })),
  shortage,
});

describe('capAllocations', () => {
  it('keeps everything when within the limit', () => {
    const input = [alloc('p1', ['1.000', '2.000']), alloc('p2', ['3.000'])];
    expect(capAllocations(input, 3)).toEqual(input);
  });
  it('drops lines past the limit and turns their quantity into shortage', () => {
    const out = capAllocations(
      [alloc('p1', ['1.000', '2.000']), alloc('p2', ['3.000', '0.500'], '1.000')],
      3,
    );
    expect(out[0]).toEqual(alloc('p1', ['1.000', '2.000']));
    expect(out[1]!.lines).toEqual([{ lotCode: 'L0', quantity: '3.000' }]);
    expect(out[1]!.shortage).toBe('1.500');
  });
  it('removes whole products when the limit falls on a product boundary', () => {
    const out = capAllocations([alloc('p1', ['1.000']), alloc('p2', ['2.250'])], 1);
    expect(out[1]).toEqual({ productId: 'p2', lines: [], shortage: '2.250' });
  });
});

describe('isRetryableAutoDeductError', () => {
  it.each([
    [{ code: '40P01' }, true],
    [{ code: '40001' }, true],
    [{ cause: { code: '40P01' } }, true],
    [{ code: '23514', constraint: 'stock_balances_quantity_nonneg' }, true],
    [{ code: '23514', constraint: 'other' }, false],
    [new Error('x'), false],
  ])('%j -> %s', (error, expected) => {
    expect(isRetryableAutoDeductError(error)).toBe(expected);
  });
});
