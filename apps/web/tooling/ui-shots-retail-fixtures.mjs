// Fake retail ("Bán lẻ") responses for screenshots only; never imported by product runtime code.
/** @param {string} suffix */
const id = (suffix) => `0199f000-0000-7000-8000-00000000${suffix}`;
export const RETAIL_FIXTURE_PATTERNS = [
  '**/api/customers**',
  '**/api/inventory/**',
  '**/api/services**',
  '**/api/orders**',
];

/**
 * @template T
 * @param {T[]} list
 * @param {number} index
 * @returns {T}
 */
const at = (list, index) => {
  const found = list[index];
  if (found === undefined) throw new Error(`ui-shots retail fixture index ${index} is missing`);
  return found;
};

const CREATED_AT = '2026-11-03T02:00:00.000Z';
const BRANCH_ID = id('f001');
const BRANCH_NAME = 'Cơ sở mẫu';
const STAFF_ID = id('f002');
const STAFF_NAME = 'Nhân viên mẫu';
const WAREHOUSE_ID = id('f101');
const OTHER_WAREHOUSE_ID = id('f102');
const SERVICE_PEEL_ID = id('f301');
const SERVICE_ADVICE_ID = id('f302');

const customers = ['A', 'B', 'C'].map((letter, index) => ({
  id: id(`f20${index + 1}`),
  name: `Khách mẫu ${letter}`,
  avatarName: `Khách mẫu ${letter}`,
  phone: '09xx xxx 123',
  tags: [],
  source: 'zalo',
  tier: 'new',
  stage: 'consulting',
  createdAt: CREATED_AT,
  avatarUrl: null,
  saleAssignees: [],
}));

/** @param {string} suffix @param {string} code @param {string} name @param {number | null} price */
const product = (suffix, code, name, price) => ({
  id: id(suffix),
  code,
  name,
  category: null,
  kind: 'retail',
  baseUnit: 'chai',
  salePriceVnd: price,
  units: [],
  imageUrl: null,
  hasImage: false,
  status: 'active',
  archivedAt: null,
  version: 1,
  createdAt: CREATED_AT,
  updatedAt: CREATED_AT,
});
const products = [
  product('f401', 'SP-001', 'Serum mẫu', 450000),
  product('f402', 'SP-002', 'Kem dưỡng mẫu', 320000),
  product('f403', 'SP-003', 'Sữa rửa mặt mẫu', 180000),
  product('f404', 'SP-004', 'Mặt nạ mẫu', null),
];

/** @param {number} index @param {string} warehouseId @param {string | null} lotCode @param {string | null} expiryDate @param {string} quantity */
const balance = (index, warehouseId, lotCode, expiryDate, quantity) => {
  const one = at(products, index);
  return {
    warehouseId,
    productId: one.id,
    productCode: one.code,
    productName: one.name,
    baseUnit: 'chai',
    lotCode,
    expiryDate,
    supplierLotCode: null,
    unitCostVnd: null,
    quantity,
    updatedAt: CREATED_AT,
  };
};
const balances = [
  balance(0, WAREHOUSE_ID, 'LO-01', '2030-01-31', '12'),
  balance(0, WAREHOUSE_ID, 'LO-00', '2020-01-31', '5'),
  balance(1, WAREHOUSE_ID, null, null, '3'),
  balance(2, WAREHOUSE_ID, null, null, '0'),
];
const otherBalances = [
  balance(0, WAREHOUSE_ID, 'LO-01', '2030-01-31', '12'),
  balance(0, OTHER_WAREHOUSE_ID, 'LO-02', '2030-06-30', '8'),
];
const warehouse = (
  /** @type {string} */ warehouseId,
  /** @type {string} */ name,
  /** @type {boolean} */ isDefault,
) => ({
  id: warehouseId,
  branchId: BRANCH_ID,
  name,
  isDefault,
  status: 'active',
  archivedAt: null,
  version: 1,
  createdAt: CREATED_AT,
  updatedAt: CREATED_AT,
});

/** @param {number} index @param {'active' | 'cancelled'} status @param {number} hour */
const recentOrder = (index, status, hour) => {
  const customer = at(customers, index);
  const firstProduct = at(products, 0);
  const unitPriceVnd = 450000;
  return {
    id: id(`f50${index + 1}`),
    branchId: BRANCH_ID,
    branchName: BRANCH_NAME,
    status,
    cancelReason: status === 'cancelled' ? 'Khách đổi ý' : null,
    version: 1,
    createdBy: STAFF_ID,
    createdByName: STAFF_NAME,
    createdAt: `2026-11-03T0${hour}:00:00.000Z`,
    totalVnd: unitPriceVnd,
    items: [
      {
        id: id(`f60${index + 1}`),
        kind: 'product',
        serviceId: null,
        serviceName: null,
        customerPackageId: null,
        packageTitle: null,
        voucherId: null,
        voucherName: null,
        faceValueVnd: null,
        validDays: null,
        unitPriceVnd,
        quantity: 1,
        productId: firstProduct.id,
        productName: firstProduct.name,
      },
    ],
    customerId: customer.id,
    customerName: customer.name,
  };
};
const recentOrders = [
  recentOrder(0, 'active', 3),
  recentOrder(1, 'cancelled', 2),
  recentOrder(2, 'active', 1),
];

const productName = (/** @type {string} */ productId) =>
  products.find((one) => one.id === productId)?.name ?? 'Sản phẩm mẫu';

/** @param {unknown} body */
function buildOrder(body) {
  const input = /** @type {{ branchId?: string, items?: any[] }} */ (body ?? {});
  const lines = Array.isArray(input.items) ? input.items : [];
  const items = lines.map((line, index) => {
    const isProduct = line.kind === 'product';
    return {
      id: id(`f7${String(index).padStart(2, '0')}`),
      kind: line.kind,
      serviceId: isProduct ? null : (line.serviceId ?? null),
      serviceName: isProduct ? null : 'Peel da mẫu',
      customerPackageId: null,
      packageTitle: null,
      voucherId: null,
      voucherName: null,
      faceValueVnd: null,
      validDays: null,
      unitPriceVnd: line.unitPriceVnd,
      quantity: isProduct ? line.quantity : 1,
      productId: isProduct ? line.productId : null,
      productName: isProduct ? productName(line.productId) : null,
    };
  });
  return {
    id: id('f801'),
    branchId: input.branchId ?? BRANCH_ID,
    branchName: BRANCH_NAME,
    status: 'active',
    cancelReason: null,
    version: 1,
    createdBy: STAFF_ID,
    createdByName: STAFF_NAME,
    createdAt: CREATED_AT,
    totalVnd: items.reduce((sum, item) => sum + item.unitPriceVnd * item.quantity, 0),
    items,
  };
}

/** @param {string} path @param {string} method @param {unknown} [body] */
export function retailFixture(path, method, body) {
  const url = new URL(path, 'http://ui-shots.local');
  const pathname = url.pathname;
  const notFound = { status: 404, body: { code: 'UI_SHOTS_NOT_FOUND' } };
  if (method === 'POST') {
    const orderMatch = /^\/api\/customers\/[^/]+\/orders$/.exec(pathname);
    if (orderMatch) return { status: 201, body: buildOrder(body) };
    const paymentMatch = /^\/api\/customers\/[^/]+\/payments$/.exec(pathname);
    if (paymentMatch) {
      const input =
        /** @type {{ amountVnd?: number, method?: string, orderId?: string | null }} */ (
          body ?? {}
        );
      return {
        status: 201,
        body: {
          id: id('f901'),
          orderId: input.orderId ?? null,
          branchId: BRANCH_ID,
          branchName: BRANCH_NAME,
          amountVnd: input.amountVnd ?? 1,
          method: input.method ?? 'cash',
          kind: 'payment',
          reversesPaymentId: null,
          reason: null,
          actorUserId: STAFF_ID,
          actorName: STAFF_NAME,
          createdAt: CREATED_AT,
          reversed: false,
        },
      };
    }
    return { status: 409, body: { code: 'UI_SHOTS_READ_ONLY' } };
  }
  if (method !== 'GET') return { status: 409, body: { code: 'UI_SHOTS_READ_ONLY' } };
  if (pathname === '/api/customers') {
    return { status: 200, body: { items: customers, nextCursor: null } };
  }
  if (pathname === '/api/inventory/warehouses') {
    return {
      status: 200,
      body: {
        items: [
          warehouse(WAREHOUSE_ID, 'Kho mẫu', true),
          warehouse(OTHER_WAREHOUSE_ID, 'Kho phụ mẫu', false),
        ],
        nextCursor: null,
      },
    };
  }
  if (pathname === '/api/inventory/products') {
    return { status: 200, body: { items: products, nextCursor: null } };
  }
  if (pathname === '/api/inventory/balances') {
    const items = url.searchParams.has('productId') ? otherBalances : balances;
    return { status: 200, body: { items, nextCursor: null } };
  }
  if (pathname === '/api/services') {
    return {
      status: 200,
      body: {
        items: [
          { id: SERVICE_PEEL_ID, name: 'Peel da mẫu', priceVnd: 300000 },
          { id: SERVICE_ADVICE_ID, name: 'Tư vấn mẫu', priceVnd: null },
        ],
      },
    };
  }
  if (pathname === '/api/orders') {
    return { status: 200, body: { items: recentOrders, nextCursor: null } };
  }
  return notFound;
}
