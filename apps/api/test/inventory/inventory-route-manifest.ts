// Independent acceptance oracle: permissions.md §2/§7.10, not controller/guard metadata.
export const inventoryRoles = ['owner', 'manager', 'doctor', 'sale', 'technician'] as const;
export type InventoryRole = (typeof inventoryRoles)[number];
export const actorByRole = {
  owner: 'owner',
  manager: 'mgrA',
  doctor: 'doctor',
  sale: 'sale',
  technician: 'tech',
} as const;

// Status columns follow inventoryRoles. Targets are valid, active and in Branch A;
// the technician's appointment is assigned to that technician.
export const policies = {
  reader: [200, 200, 200, 403, 403],
  globalWrite: [200, 403, 403, 403, 403],
  manage: [200, 200, 403, 403, 403],
  consume: [200, 200, 403, 403, 200],
  deduction: [200, 200, 200, 403, 200],
  extra: [200, 200, 403, 403, 403],
} as const;
export type InventoryPolicy = keyof typeof policies;

export const inventoryRoutes = [
  { method: 'GET', path: '/inventory/products', policy: 'reader' },
  { method: 'GET', path: '/inventory/products/{id}', policy: 'reader' },
  { method: 'POST', path: '/inventory/products', policy: 'globalWrite' },
  { method: 'PATCH', path: '/inventory/products/{id}', policy: 'globalWrite' },
  { method: 'POST', path: '/inventory/products/{id}/archive', policy: 'globalWrite' },
  { method: 'POST', path: '/inventory/products/{id}/restore', policy: 'globalWrite' },
  { method: 'GET', path: '/inventory/suppliers', policy: 'reader' },
  { method: 'GET', path: '/inventory/suppliers/{id}', policy: 'reader' },
  { method: 'POST', path: '/inventory/suppliers', policy: 'globalWrite' },
  { method: 'PATCH', path: '/inventory/suppliers/{id}', policy: 'globalWrite' },
  { method: 'POST', path: '/inventory/suppliers/{id}/archive', policy: 'globalWrite' },
  { method: 'POST', path: '/inventory/suppliers/{id}/restore', policy: 'globalWrite' },
  { method: 'GET', path: '/inventory/warehouses', policy: 'reader' },
  { method: 'POST', path: '/inventory/warehouses', policy: 'manage' },
  { method: 'PATCH', path: '/inventory/warehouses/{id}', policy: 'manage' },
  { method: 'POST', path: '/inventory/warehouses/{id}/archive', policy: 'manage' },
  { method: 'POST', path: '/inventory/warehouses/{id}/restore', policy: 'manage' },
  { method: 'POST', path: '/inventory/warehouses/{id}/default', policy: 'manage' },
  { method: 'GET', path: '/inventory/services', policy: 'reader' },
  { method: 'GET', path: '/inventory/services/{serviceId}/norms', policy: 'reader' },
  { method: 'PUT', path: '/inventory/services/{serviceId}/norms', policy: 'globalWrite' },
  { method: 'GET', path: '/inventory/settings', policy: 'reader' },
  { method: 'PUT', path: '/inventory/settings', policy: 'globalWrite' },
  { method: 'GET', path: '/inventory/min-levels', policy: 'reader' },
  { method: 'PUT', path: '/inventory/min-levels', policy: 'manage' },
  { method: 'GET', path: '/inventory/alerts', policy: 'reader' },
  { method: 'GET', path: '/inventory/balances', policy: 'reader' },
  { method: 'GET', path: '/inventory/movements', policy: 'reader' },
  { method: 'GET', path: '/inventory/documents', policy: 'reader' },
  { method: 'GET', path: '/inventory/documents/{id}', policy: 'reader' },
  { method: 'POST', path: '/inventory/documents', policy: 'manage' },
  { method: 'POST', path: '/inventory/documents/{id}/reversal', policy: 'manage' },
  { method: 'GET', path: '/inventory/purchase-orders', policy: 'reader' },
  { method: 'GET', path: '/inventory/purchase-orders/{id}', policy: 'reader' },
  { method: 'POST', path: '/inventory/purchase-orders', policy: 'manage' },
  { method: 'PATCH', path: '/inventory/purchase-orders/{id}', policy: 'manage' },
  { method: 'POST', path: '/inventory/purchase-orders/{id}/approve', policy: 'manage' },
  { method: 'POST', path: '/inventory/purchase-orders/{id}/cancel', policy: 'manage' },
  { method: 'POST', path: '/inventory/purchase-orders/{id}/close', policy: 'manage' },
  { method: 'POST', path: '/inventory/purchase-orders/{id}/receipts', policy: 'manage' },
  { method: 'GET', path: '/inventory/purchase-orders/{id}/receipt-lot', policy: 'manage' },
  { method: 'GET', path: '/inventory/appointments/availability', policy: 'consume' },
  {
    method: 'GET',
    path: '/inventory/appointments/{appointmentId}/consumption-options',
    policy: 'consume',
  },
  {
    method: 'POST',
    path: '/inventory/appointments/{appointmentId}/consumption',
    policy: 'consume',
  },
  { method: 'GET', path: '/inventory/appointments/{appointmentId}/deduction', policy: 'deduction' },
  { method: 'GET', path: '/inventory/pending-issues', policy: 'reader' },
  { method: 'POST', path: '/inventory/pending-issues/{id}/retry', policy: 'manage' },
  { method: 'POST', path: '/inventory/pending-issues/{id}/dismiss', policy: 'manage' },
] as const satisfies readonly { method: string; path: string; policy: InventoryPolicy }[];
export type InventoryRoute = (typeof inventoryRoutes)[number];

// Variants do not increase the operation count. Consumption has its own appointment route;
// the generic document write accepts exactly these four kinds.
export const documentVariants = ['receipt', 'disposal', 'stocktake', 'transfer'] as const;
export const optionsVariants = [
  { query: '', policy: 'consume' },
  { query: '?includeExtra=false', policy: 'consume' },
  { query: '?includeExtra=true', policy: 'extra' },
] as const;

export const materialLine = (productId: string, enteredQuantity = '1') => ({
  productId,
  enteredUnit: 'ea',
  enteredQuantity,
});
export const productBody = (code: string) => ({
  code,
  name: `Matrix ${code}`,
  kind: 'consumable',
  baseUnit: 'ea',
  units: [],
});
export const documentBody = (
  productId: string,
  warehouseId: string,
  kind: (typeof documentVariants)[number] = 'receipt',
  destWarehouseId?: string,
) => ({
  kind,
  warehouseId,
  ...(kind === 'transfer' ? { destWarehouseId } : {}),
  lines:
    kind === 'stocktake'
      ? [{ productId, countedQuantity: '3' }]
      : [{ ...materialLine(productId), lotCode: 'MATRIX' }],
});

// S28-02b: the product image routes. Kept out of `inventoryRoutes`: the five-role matrix needs an
// owner success per route, and these need object storage; their gates are covered by
// permission-specs.ts (four cases each) and test/inventory/product-image-http.test.ts.
export const inventoryImageRoutes = [
  { method: 'POST', path: '/inventory/products/image-uploads', policy: 'globalWrite' },
  { method: 'POST', path: '/inventory/products/{id}/image', policy: 'globalWrite' },
  { method: 'POST', path: '/inventory/products/{id}/image/remove', policy: 'globalWrite' },
] as const satisfies readonly { method: string; path: string; policy: InventoryPolicy }[];
