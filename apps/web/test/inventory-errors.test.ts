import { INVENTORY_ERROR_CODES } from '@spamkt/shared';
import { describe, expect, it } from 'vitest';
import { messages } from '../lib/i18n';
import { ApiError } from '../lib/api/client';
import { inventoryErrorKey } from '../lib/inventory/errors';

const apiError = (status: number, code: string) => new ApiError(status, null, 'r', code);

describe('inventoryErrorKey', () => {
  it.each([
    [403, 'INVENTORY_DISABLED', 'disabled'],
    [409, INVENTORY_ERROR_CODES.PRODUCT_CODE_TAKEN, 'productCodeTaken'],
    [409, INVENTORY_ERROR_CODES.UNIT_NAME_DUPLICATE, 'unitNameDuplicate'],
    [409, INVENTORY_ERROR_CODES.VERSION_CONFLICT, 'versionConflict'],
    [409, INVENTORY_ERROR_CODES.BASE_UNIT_LOCKED, 'baseUnitLocked'],
    [409, INVENTORY_ERROR_CODES.PRODUCT_ARCHIVED, 'productArchived'],
    [400, INVENTORY_ERROR_CODES.PRODUCT_IMAGE_INVALID, 'imageInvalid'],
    [409, INVENTORY_ERROR_CODES.PRODUCT_IMAGE_NOT_UPLOADED, 'imageNotUploaded'],
    [409, INVENTORY_ERROR_CODES.BRANCH_ARCHIVED, 'branchArchived'],
    [409, INVENTORY_ERROR_CODES.WAREHOUSE_NAME_TAKEN, 'warehouseNameTaken'],
    [409, 'PURCHASE_ORDER_OPEN', 'purchaseOrderOpen'],
    [409, 'WAREHOUSE_NOT_EMPTY', 'warehouseNotEmpty'],
    [422, INVENTORY_ERROR_CODES.NORM_INVALID, 'normInvalid'],
    [422, INVENTORY_ERROR_CODES.NORM_DUPLICATE_PRODUCT, 'normDuplicateProduct'],
    [422, INVENTORY_ERROR_CODES.NORM_TOO_MANY_LINES, 'normTooManyLines'],
    [422, INVENTORY_ERROR_CODES.PRODUCT_ARCHIVED, 'productArchived'],
    [422, 'DEFAULT_WAREHOUSE_REQUIRED', 'defaultWarehouseRequired'],
    [409, 'PENDING_ISSUE_RESOLVED', 'pendingIssueResolved'],
    [422, 'EXPIRY_DAYS_INVALID', 'expiryDaysInvalid'],
    [409, 'PURCHASE_ORDER_NOT_EDITABLE', 'purchaseOrderNotEditable'],
    [409, 'INVALID_TRANSITION', 'invalidTransition'],
    [409, 'SECOND_APPROVER_REQUIRED', 'secondApproverRequired'],
    [409, 'SUPPLIER_ARCHIVED', 'supplierArchived'],
    [422, 'RECEIVE_EXCEEDS_ORDERED', 'receiveExceedsOrdered'],
    [409, INVENTORY_ERROR_CODES.LOT_COST_MISMATCH, 'lotCostMismatch'],
  ])('maps %s %s to %s', (status, code, key) => {
    expect(inventoryErrorKey(apiError(status, code))).toBe(key);
  });

  it.each([
    [400, 'BAD_REQUEST', 'invalid'],
    [403, 'PERMISSION_DENIED', 'forbidden'],
    [404, 'NOT_FOUND', 'notFound'],
    [409, 'OTHER_CONFLICT', 'conflict'],
    [422, 'UNKNOWN_NORM_ERROR', 'generic'],
    [500, 'INTERNAL', 'generic'],
  ])('uses the status fallback for %s %s', (status, code, key) => {
    expect(inventoryErrorKey(apiError(status, code))).toBe(key);
  });

  it('treats non-API errors as generic', () => {
    expect(inventoryErrorKey(new Error('offline'))).toBe('generic');
  });

  it.each([
    ['forbidden', 'Bạn không có quyền thực hiện thao tác này.'],
    ['notFound', 'Không tìm thấy dữ liệu.'],
    ['conflict', 'Dữ liệu vừa thay đổi. Tải lại rồi thử lại.'],
  ] as const)('provides a Vietnamese message for %s errors', (key, text) => {
    expect(messages.inventory.errors[key]).toBe(text);
  });

  it('uses the required inventory conflict messages', () => {
    expect(messages.inventory.errors.baseUnitLocked).toBe(
      'Sản phẩm đã có sổ kho, không đổi được đơn vị gốc.',
    );
    expect(messages.inventory.errors.versionConflict).toBe(
      'Dữ liệu vừa thay đổi ở nơi khác. Tải lại rồi thử lại.',
    );
    expect(messages.inventory.errors.warehouseNotEmpty).toBe('Kho còn hàng, chưa lưu trữ được.');
    expect(messages.inventory.errors.purchaseOrderOpen).toBe(
      'Còn đơn đặt hàng đang mở tham chiếu sản phẩm hoặc kho này.',
    );
    expect(messages.inventory.errors.lotCostMismatch).toBe(
      'Giá vốn khác giá vốn đã ghi của lô này. Hãy nhập mã lô khác hoặc để trống để tách lô mới.',
    );
  });

  it.each([
    ['imageInvalid', 'Ảnh không hợp lệ hoặc quá nhỏ.'],
    ['imageNotUploaded', 'Ảnh chưa được tải lên. Hãy thử lại.'],
  ] as const)('explains product image error %s in Vietnamese', (key, text) => {
    expect(messages.inventory.errors[key]).toBe(text);
  });

  it.each([
    ['defaultWarehouseRequired', 'Cần cấu hình kho mặc định cho cơ sở trước khi trừ lại.'],
    ['pendingIssueResolved', 'Mục này đã được xử lý.'],
    ['expiryDaysInvalid', 'Ngưỡng hạn dùng từ 7 đến 180 ngày.'],
  ])('explains %s in Vietnamese', (key, text) => {
    const errors: Record<string, string> = messages.inventory.errors;
    expect(errors[key]).toBe(text);
  });
});
