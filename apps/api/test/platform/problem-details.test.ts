// S25-03b: AppException.details carries SHIFT_OVERLAP dates or ORDER_INSUFFICIENT_STOCK shortages.
import { describe, expect, it } from 'vitest';
import type { Request } from 'express';
import { AppException, toProblem } from '../../src/platform/errors/problem.filter.js';

const shortage = {
  productId: '0190a3c4-5b6d-7e8f-9a0b-1c2d3e4f5a6b',
  requested: 3,
  available: '1.000',
  otherWarehouses: [
    {
      warehouseId: '0190a3c4-5b6d-7e8f-9a0b-1c2d3e4f5a6c',
      name: 'Kho B',
      branchId: '0190a3c4-5b6d-7e8f-9a0b-1c2d3e4f5a6d',
      available: '5.000',
    },
  ],
};
const valid = { shortages: [shortage] };
const problemOf = (error: AppException) => toProblem(error, {} as Request);
const orderError = (status: number, code: string, details: unknown) =>
  new AppException(status, code, undefined, {}, details as never);

describe('problem details', () => {
  it('keeps SHIFT_OVERLAP dates (regression)', () => {
    const p = problemOf(
      new AppException(409, 'SHIFT_OVERLAP', undefined, {}, { dates: ['2026-12-01'] }),
    );
    expect(p.details?.dates).toEqual(['2026-12-01']);
  });

  it('keeps ORDER_INSUFFICIENT_STOCK shortages', () => {
    const p = problemOf(orderError(422, 'ORDER_INSUFFICIENT_STOCK', valid));
    expect(p.details?.shortages).toEqual(valid.shortages);
  });

  it('drops a malformed shortage payload', () => {
    expect(
      problemOf(orderError(422, 'ORDER_INSUFFICIENT_STOCK', { ...valid, extra: 1 })).details,
    ).toBeUndefined();
    expect(
      problemOf(orderError(422, 'ORDER_INSUFFICIENT_STOCK', { shortages: [] })).details,
    ).toBeUndefined();
  });

  it('drops shortages on another code or status', () => {
    expect(problemOf(orderError(409, 'SHIFT_OVERLAP', valid)).details).toBeUndefined();
    expect(problemOf(orderError(409, 'ORDER_INSUFFICIENT_STOCK', valid)).details).toBeUndefined();
    expect(problemOf(orderError(422, 'ORDER_NOT_FOUND', valid)).details).toBeUndefined();
  });
});
