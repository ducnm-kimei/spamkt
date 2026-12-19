// @vitest-environment jsdom
import { File as NodeFile } from 'node:buffer';
import {
  CUSTOMER_IMPORT_ERROR_CODES,
  PRODUCT_IMPORT_ERROR_CODES,
  PRODUCT_IMPORT_ROW_ERRORS,
} from '@spamkt/shared';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../lib/api/client';
import { messages } from '../lib/i18n';
import {
  groupProductRowErrors,
  productImportProblem,
  type ProductImportProblem,
} from '../lib/inventory/product-import';
import { polyfillDialog } from './helpers/api-harness';

vi.mock('@/lib/realtime/realtime-provider', () => ({
  useRealtimeSync: () => undefined,
  useRealtimeEvent: () => undefined,
}));

const NativeRequest = Request;
const NativeURL = URL;
const createObjectURL = vi.fn(() => 'blob:product-import-template');
const revokeObjectURL = vi.fn();
const downloads: { href: string; download: string }[] = [];
beforeAll(polyfillDialog);
beforeEach(() => {
  vi.stubGlobal('File', NodeFile);
  vi.stubGlobal(
    'Request',
    class extends NativeRequest {
      constructor(input: RequestInfo | URL, init?: RequestInit) {
        super(
          typeof input === 'string' ? new NativeURL(input, window.location.origin) : input,
          init,
        );
      }
    },
  );
  vi.stubGlobal(
    'URL',
    class extends NativeURL {
      static override createObjectURL = createObjectURL;
      static override revokeObjectURL = revokeObjectURL;
    },
  );
  createObjectURL.mockClear();
  revokeObjectURL.mockClear();
  downloads.length = 0;
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (
    this: HTMLAnchorElement,
  ) {
    downloads.push({ href: this.href, download: this.download });
  });
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const err = (status: number, code: string) => new ApiError(status, null, 'r', code as never);

describe('productImportProblem', () => {
  it('maps the two confirm conflicts of the product import', () => {
    expect(productImportProblem(err(409, PRODUCT_IMPORT_ERROR_CODES.IMPORT_ALREADY_APPLIED))).toBe(
      'alreadyApplied',
    );
    expect(productImportProblem(err(409, PRODUCT_IMPORT_ERROR_CODES.IMPORT_NOTHING_TO_APPLY))).toBe(
      'nothingToApply',
    );
  });

  it('delegates the shared file, limit, expiry and in-progress codes', () => {
    expect(productImportProblem(err(422, CUSTOMER_IMPORT_ERROR_CODES.IMPORT_FILE_INVALID))).toBe(
      'fileInvalid',
    );
    expect(productImportProblem(err(409, CUSTOMER_IMPORT_ERROR_CODES.IMPORT_LIMIT))).toBe('limit');
    expect(productImportProblem(err(409, CUSTOMER_IMPORT_ERROR_CODES.IMPORT_EXPIRED))).toBe(
      'expired',
    );
    expect(productImportProblem(err(409, CUSTOMER_IMPORT_ERROR_CODES.IMPORT_IN_PROGRESS))).toBe(
      'inProgress',
    );
  });

  it('falls back by status and to generic', () => {
    expect(productImportProblem(err(403, 'PERMISSION_DENIED'))).toBe('forbidden');
    expect(productImportProblem(err(404, 'NOT_FOUND'))).toBe('forbidden');
    expect(productImportProblem(new Error('offline'))).toBe('generic');
    expect(productImportProblem(err(409, 'LOT_COST_MISMATCH'))).toBe('generic');
  });
});

describe('groupProductRowErrors', () => {
  it('counts per code in the declared order', () => {
    const grouped = groupProductRowErrors([
      { row: 3, code: 'code_invalid' },
      { row: 5, code: 'code_invalid' },
      { row: 7, code: 'lot_invalid' },
    ]);
    expect(grouped).toEqual([
      { code: 'code_invalid', count: 2 },
      { code: 'lot_invalid', count: 1 },
    ]);
    expect(PRODUCT_IMPORT_ROW_ERRORS.indexOf('code_invalid')).toBeLessThan(
      PRODUCT_IMPORT_ROW_ERRORS.indexOf('lot_invalid'),
    );
  });

  it('returns no groups without row errors', () => {
    expect(groupProductRowErrors([])).toEqual([]);
  });
});

describe('product import messages', () => {
  it('covers all 19 row error codes', () => {
    const rowError = messages.inventory.products.import.rowError;
    expect(PRODUCT_IMPORT_ROW_ERRORS).toHaveLength(19);
    for (const code of PRODUCT_IMPORT_ROW_ERRORS) {
      expect(rowError[code].trim().length, `rowError.${code}`).toBeGreaterThan(0);
    }
  });

  it('covers all 8 import problems', () => {
    const error = messages.inventory.products.import.error;
    const problems: ProductImportProblem[] = [
      'fileInvalid',
      'limit',
      'expired',
      'inProgress',
      'forbidden',
      'alreadyApplied',
      'nothingToApply',
      'generic',
    ];
    for (const problem of problems) {
      expect(error[problem].trim().length, `error.${problem}`).toBeGreaterThan(0);
    }
  });

  it('keeps the booking package and customer import namespaces intact', () => {
    expect(messages.settings.booking.packages.import.error.fileInvalid).toBe(
      'File không đọc được. Hãy dùng file .xlsx theo mẫu, tối đa 5 MB.',
    );
    expect(messages.settings.booking.packages.import.rowError.service_not_found).toBe(
      'Không tìm thấy dịch vụ',
    );
    expect(messages.customers.import.error.limit).toBe(
      'Đã đạt giới hạn nhập hôm nay. Hãy thử lại vào ngày mai.',
    );
    expect(messages.customers.import.rowError.phone_invalid).toBe('SĐT không hợp lệ');
  });
});
