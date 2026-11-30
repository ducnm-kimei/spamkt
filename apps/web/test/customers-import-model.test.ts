import type { CustomerImportStatus } from '@spamkt/shared';
import { describe, expect, it } from 'vitest';
import { ApiError } from '../lib/api/client';
import {
  checkImportFile,
  groupRowErrors,
  importProblem,
  IMPORT_MAX_BYTES,
  isImportFinished,
} from '../lib/customers/import';

describe('customer import model', () => {
  it.each([
    [new ApiError(422, null, '', 'IMPORT_FILE_INVALID'), 'fileInvalid'],
    [new ApiError(409, null, '', 'IMPORT_LIMIT'), 'limit'],
    [new ApiError(409, null, '', 'IMPORT_EXPIRED'), 'expired'],
    [new ApiError(409, null, '', 'IMPORT_IN_PROGRESS'), 'inProgress'],
    [new ApiError(403, null, ''), 'forbidden'],
    [new ApiError(404, null, ''), 'forbidden'],
    [new ApiError(500, null, ''), 'generic'],
    [new Error('offline'), 'generic'],
    [new ApiError(403, null, '', 'IMPORT_EXPIRED'), 'expired'],
  ])('maps %s to %s, preferring the business code', (error, expected) => {
    expect(importProblem(error)).toBe(expected);
  });

  it.each([
    [{ name: 'a.XLSX', size: 1 }, null],
    [{ name: 'a.csv', size: 1 }, 'fileInvalid'],
    [{ name: 'a.xlsx.csv', size: 1 }, 'fileInvalid'],
    [{ name: 'a.xlsx', size: 0 }, 'fileInvalid'],
    [{ name: 'a.xlsx', size: 5 * 1024 * 1024 }, null],
    [{ name: 'a.xlsx', size: 5 * 1024 * 1024 + 1 }, 'fileInvalid'],
  ])('checks file metadata %j', (file, expected) => {
    expect(checkImportFile(file)).toBe(expected);
    expect(IMPORT_MAX_BYTES).toBe(5 * 1024 * 1024);
  });

  it('groups row errors in shared order, including an empty list', () => {
    expect(
      groupRowErrors([
        { row: 2, code: 'phone_exists' },
        { row: 3, code: 'name_required' },
        { row: 4, code: 'phone_exists' },
      ]),
    ).toEqual([
      { code: 'name_required', count: 1 },
      { code: 'phone_exists', count: 2 },
    ]);
    expect(groupRowErrors([])).toEqual([]);
  });

  it.each<[CustomerImportStatus['status'], boolean]>([
    ['previewed', false],
    ['running', false],
    ['completed', true],
    ['failed', true],
    ['expired', true],
  ])('recognizes %s as finished: %s', (status, expected) => {
    expect(isImportFinished(status)).toBe(expected);
  });
});
