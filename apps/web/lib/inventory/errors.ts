'use client';

import { INVENTORY_ERROR_CODES } from '@spamkt/shared';
import { useTranslations } from 'use-intl';
import { ApiError } from '@/lib/api/client';

export type InventoryErrorKey =
  | 'productCodeTaken'
  | 'unitNameDuplicate'
  | 'versionConflict'
  | 'baseUnitLocked'
  | 'productArchived'
  | 'imageInvalid'
  | 'imageNotUploaded'
  | 'branchArchived'
  | 'warehouseNameTaken'
  | 'purchaseOrderOpen'
  | 'warehouseNotEmpty'
  | 'insufficientStock'
  | 'lotExpiryMismatch'
  | 'lotCostMismatch'
  | 'idempotencyKeyReused'
  | 'transferSameWarehouse'
  | 'warehouseArchived'
  | 'quantityInvalid'
  | 'reversalNotAllowed'
  | 'alreadyReversed'
  | 'normInvalid'
  | 'normDuplicateProduct'
  | 'normTooManyLines'
  | 'defaultWarehouseRequired'
  | 'pendingIssueResolved'
  | 'expiryDaysInvalid'
  | 'purchaseOrderNotEditable'
  | 'invalidTransition'
  | 'secondApproverRequired'
  | 'supplierArchived'
  | 'receiveExceedsOrdered'
  | 'disabled'
  | 'invalid'
  | 'forbidden'
  | 'notFound'
  | 'conflict'
  | 'generic';

const BY_CODE: Readonly<Record<string, InventoryErrorKey>> = {
  INVENTORY_DISABLED: 'disabled',
  [INVENTORY_ERROR_CODES.PRODUCT_CODE_TAKEN]: 'productCodeTaken',
  [INVENTORY_ERROR_CODES.UNIT_NAME_DUPLICATE]: 'unitNameDuplicate',
  [INVENTORY_ERROR_CODES.VERSION_CONFLICT]: 'versionConflict',
  [INVENTORY_ERROR_CODES.BASE_UNIT_LOCKED]: 'baseUnitLocked',
  [INVENTORY_ERROR_CODES.PRODUCT_ARCHIVED]: 'productArchived',
  [INVENTORY_ERROR_CODES.PRODUCT_IMAGE_INVALID]: 'imageInvalid',
  [INVENTORY_ERROR_CODES.PRODUCT_IMAGE_NOT_UPLOADED]: 'imageNotUploaded',
  [INVENTORY_ERROR_CODES.BRANCH_ARCHIVED]: 'branchArchived',
  [INVENTORY_ERROR_CODES.WAREHOUSE_NAME_TAKEN]: 'warehouseNameTaken',
  [INVENTORY_ERROR_CODES.INSUFFICIENT_STOCK]: 'insufficientStock',
  [INVENTORY_ERROR_CODES.LOT_EXPIRY_MISMATCH]: 'lotExpiryMismatch',
  [INVENTORY_ERROR_CODES.LOT_COST_MISMATCH]: 'lotCostMismatch',
  [INVENTORY_ERROR_CODES.IDEMPOTENCY_KEY_REUSED]: 'idempotencyKeyReused',
  [INVENTORY_ERROR_CODES.TRANSFER_SAME_WAREHOUSE]: 'transferSameWarehouse',
  [INVENTORY_ERROR_CODES.WAREHOUSE_ARCHIVED]: 'warehouseArchived',
  [INVENTORY_ERROR_CODES.QUANTITY_INVALID]: 'quantityInvalid',
  [INVENTORY_ERROR_CODES.REVERSAL_NOT_ALLOWED]: 'reversalNotAllowed',
  [INVENTORY_ERROR_CODES.ALREADY_REVERSED]: 'alreadyReversed',
  [INVENTORY_ERROR_CODES.NORM_INVALID]: 'normInvalid',
  [INVENTORY_ERROR_CODES.NORM_DUPLICATE_PRODUCT]: 'normDuplicateProduct',
  [INVENTORY_ERROR_CODES.NORM_TOO_MANY_LINES]: 'normTooManyLines',
  [INVENTORY_ERROR_CODES.DEFAULT_WAREHOUSE_REQUIRED]: 'defaultWarehouseRequired',
  [INVENTORY_ERROR_CODES.PENDING_ISSUE_RESOLVED]: 'pendingIssueResolved',
  [INVENTORY_ERROR_CODES.EXPIRY_DAYS_INVALID]: 'expiryDaysInvalid',
  [INVENTORY_ERROR_CODES.PURCHASE_ORDER_NOT_EDITABLE]: 'purchaseOrderNotEditable',
  [INVENTORY_ERROR_CODES.INVALID_TRANSITION]: 'invalidTransition',
  [INVENTORY_ERROR_CODES.SECOND_APPROVER_REQUIRED]: 'secondApproverRequired',
  [INVENTORY_ERROR_CODES.SUPPLIER_ARCHIVED]: 'supplierArchived',
  [INVENTORY_ERROR_CODES.RECEIVE_EXCEEDS_ORDERED]: 'receiveExceedsOrdered',
  PURCHASE_ORDER_OPEN: 'purchaseOrderOpen',
  WAREHOUSE_NOT_EMPTY: 'warehouseNotEmpty',
};

const BY_STATUS: Readonly<Record<number, InventoryErrorKey>> = {
  400: 'invalid',
  403: 'forbidden',
  404: 'notFound',
  409: 'conflict',
};

export function inventoryErrorKey(error: unknown): InventoryErrorKey {
  if (!(error instanceof ApiError)) return 'generic';
  return (
    (Object.hasOwn(BY_CODE, error.code) ? BY_CODE[error.code] : undefined) ??
    BY_STATUS[error.status] ??
    'generic'
  );
}

export function errorLineNo(error: unknown): number | undefined {
  return error instanceof ApiError ? error.problem?.lineNo : undefined;
}

export function useInventoryErrorText(): (error: unknown) => string {
  const t = useTranslations('inventory.errors');
  return (error) => t(inventoryErrorKey(error));
}
