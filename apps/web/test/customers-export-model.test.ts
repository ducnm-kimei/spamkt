import type { CustomerExportRequest, CustomerExportStatus } from '@spamkt/shared';
import { describe, expect, it } from 'vitest';
import { ApiError } from '../lib/api/client';
import type { CustomerListFilters } from '../lib/customers/queries';
import { exportProblem, exportRequestOf, isExportFinished } from '../lib/customers/export';

describe('customer export model', () => {
  it.each<[CustomerListFilters, CustomerExportRequest]>([
    [{}, {}],
    [
      { q: 'an', tagId: 'T', source: 'zalo', tier: '', stage: 'booked', assigneeUserId: 'U' },
      { tagId: ['T'], source: 'zalo', stage: 'booked', assigneeUserId: 'U' },
    ],
    [{ tagId: '' }, {}],
  ])('builds the strict request body from %j', (filters, expected) => {
    expect(exportRequestOf(filters)).toEqual(expected);
  });

  it.each([
    [new ApiError(409, null, '', 'EXPORT_LIMIT'), 'limit'],
    [new ApiError(503, null, ''), 'unavailable'],
    [new ApiError(403, null, ''), 'forbidden'],
    [new ApiError(404, null, ''), 'forbidden'],
    [new ApiError(500, null, ''), 'generic'],
    [new Error('offline'), 'generic'],
  ])('maps %s to %s', (error, expected) => {
    expect(exportProblem(error)).toBe(expected);
  });

  it.each<[CustomerExportStatus['status'], boolean]>([
    ['pending', false],
    ['running', false],
    ['ready', true],
    ['failed', true],
    ['expired', true],
  ])('recognizes %s as finished: %s', (status, expected) => {
    expect(isExportFinished(status)).toBe(expected);
  });
});
