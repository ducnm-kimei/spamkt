// Fake settings and inventory responses for screenshots only; never imported by product runtime code.
import { appointmentsFixture } from './ui-shots-appointments-fixtures.mjs';

export const SETTINGS_FIXTURE_PATTERNS = [
  '**/api/tenant/booking',
  '**/api/branches/*/booking-settings',
  '**/api/branches/*/booking-settings/checklist',
  '**/api/branches/*/staff-skills',
  '**/api/services**',
  '**/api/branches/*/services',
  '**/api/branches/*/resources',
  '**/api/inventory/**',
];

/** @param {string} suffix */
const id = (suffix) => `0199f000-0000-7000-8000-00000000${suffix}`;

/** @type {import('../lib/api/schema').components['schemas']['BookingSettingsDto']} */
const tenantBooking = {
  consentTextVersion: 'v1',
  messageTemplates: {
    confirmed: { isDefault: true, text: 'Lịch hẹn của bạn đã được xác nhận.' },
    proposed: { isDefault: true, text: 'Spa xin đề xuất thời gian khác cho lịch hẹn.' },
    received: { isDefault: true, text: 'Spa đã nhận yêu cầu đặt lịch của bạn.' },
    rejected: { isDefault: false, text: 'Rất tiếc, spa chưa thể nhận lịch hẹn này.' },
    reminder_24h: { isDefault: true, text: 'Spa xin nhắc lịch hẹn của bạn vào ngày mai.' },
    reminder_2h: { isDefault: true, text: 'Spa xin nhắc lịch hẹn của bạn sắp bắt đầu.' },
  },
  overlapPolicy: 'block',
  publicEnabled: true,
  reminders: { reminder_24h: true, reminder_2h: true },
  startMode: 'step',
};

/** @param {string} branchId */
function branchBookingSettings(branchId) {
  return {
    branchId,
    closures: [{ date: '2026-12-24', reason: 'Nghỉ lễ mẫu' }],
    maxAdvanceDays: 30,
    minLeadMinutes: 60,
    openingHours: [1, 2, 3, 4, 5, 6].map((weekday) => ({
      weekday,
      opensAt: '08:00',
      closesAt: '20:00',
    })),
    slotStepMinutes: 30,
    version: 1,
  };
}

const services = [
  {
    id: id('c511'),
    name: 'Chăm sóc da cơ bản',
    category: 'Chăm sóc da',
    description: 'Liệu trình chăm sóc da mẫu.',
    durationMinutes: 60,
    cleanupMinutes: 15,
    priceVnd: 350000,
    requiresDoctor: false,
    resourceKind: 'room',
    imageUrl: null,
    hasImage: false,
    sortOrder: 1,
    status: 'active',
    version: 1,
    updatedAt: '2026-11-01T00:00:00.000Z',
  },
  {
    id: id('c512'),
    name: 'Tư vấn da chuyên sâu',
    category: 'Tư vấn',
    description: null,
    durationMinutes: 45,
    cleanupMinutes: 10,
    priceVnd: null,
    requiresDoctor: true,
    resourceKind: 'room',
    imageUrl: null,
    hasImage: false,
    sortOrder: 2,
    status: 'active',
    version: 1,
    updatedAt: '2026-11-01T00:00:00.000Z',
  },
  {
    id: id('c513'),
    name: 'Massage thư giãn',
    category: 'Chăm sóc cơ thể',
    description: null,
    durationMinutes: 60,
    cleanupMinutes: 10,
    priceVnd: 500000,
    requiresDoctor: false,
    resourceKind: 'bed',
    imageUrl: null,
    hasImage: false,
    sortOrder: 3,
    status: 'active',
    version: 1,
    updatedAt: '2026-11-01T00:00:00.000Z',
  },
  {
    id: id('c514'),
    name: 'Chăm sóc da nâng cao',
    category: 'Chăm sóc da',
    description: null,
    durationMinutes: 90,
    cleanupMinutes: 15,
    priceVnd: null,
    requiresDoctor: false,
    resourceKind: 'room',
    imageUrl: null,
    hasImage: false,
    sortOrder: 4,
    status: 'archived',
    version: 1,
    updatedAt: '2026-11-01T00:00:00.000Z',
  },
];

// More than one editor page, even at the maximum 50-item limit.
/** @type {import('../lib/api/schema').components['schemas']['ProductDto'][]} */
const products = [
  ...Array.from(
    { length: 51 },
    /** @returns {import('../lib/api/schema').components['schemas']['ProductDto']} */
    (_, index) => ({
      id: id((0xc541 + index).toString(16)),
      code: `VT-${String(index + 1).padStart(3, '0')}`,
      name:
        ['Serum phục hồi', 'Bông tẩy trang', 'Mặt nạ dưỡng ẩm'][index] ?? `Vật tư mẫu ${index + 1}`,
      kind: 'consumable',
      imageUrl: null,
      hasImage: false,
      status: 'active',
      baseUnit: ['ml', 'miếng', 'g'][index] ?? 'ml',
      category: 'Chăm sóc da',
      units: index === 0 ? [{ id: id('c641'), name: 'chai', factor: '100.000000' }] : [],
      archivedAt: null,
      createdAt: '2026-11-01T00:00:00.000Z',
      updatedAt: '2026-11-01T00:00:00.000Z',
      version: 1,
    }),
  ),
  {
    id: id('c581'),
    code: 'SP-001',
    name: 'Serum bán lẻ',
    kind: 'retail',
    imageUrl: null,
    hasImage: false,
    status: 'active',
    baseUnit: 'chai',
    category: 'Bán lẻ',
    units: [],
    archivedAt: null,
    createdAt: '2026-11-01T00:00:00.000Z',
    updatedAt: '2026-11-01T00:00:00.000Z',
    version: 1,
  },
  {
    id: id('c582'),
    code: 'VT-OLD',
    name: 'Serum cũ',
    kind: 'consumable',
    imageUrl: null,
    hasImage: false,
    status: 'archived',
    baseUnit: 'ml',
    category: 'Chăm sóc da',
    units: [],
    archivedAt: '2026-11-02T00:00:00.000Z',
    createdAt: '2026-11-01T00:00:00.000Z',
    updatedAt: '2026-11-02T00:00:00.000Z',
    version: 1,
  },
];

// Supplier choices intentionally contain no contact or phone data.
const suppliers = [
  { id: id('c711'), name: 'Nhà cung cấp vật tư mẫu', status: 'active' },
  { id: id('c712'), name: 'Nhà cung cấp chăm sóc da mẫu', status: 'active' },
];
/** @type {import('../lib/api/schema').components['schemas']['WarehouseDto'][]} */
const warehouses = [
  {
    id: id('c721'),
    branchId: null,
    name: 'Kho tổng mẫu',
    isDefault: true,
    status: 'active',
    archivedAt: null,
    createdAt: '2026-11-01T00:00:00.000Z',
    updatedAt: '2026-11-01T00:00:00.000Z',
    version: 1,
  },
  {
    id: id('c722'),
    branchId: null,
    name: 'Kho dự trữ mẫu',
    isDefault: false,
    status: 'active',
    archivedAt: null,
    createdAt: '2026-11-01T00:00:00.000Z',
    updatedAt: '2026-11-01T00:00:00.000Z',
    version: 1,
  },
];
/** @type {import('../lib/api/schema').operations['getInventorySettings']['responses'][200]['content']['application/json']} */
const inventorySettings = {
  autoDeductEnabled: false,
  autoDeductEnabledAt: null,
  expiryAlertDays: 30,
  requireSecondApprover: false,
  version: 1,
};

/** @type {import('../lib/api/schema').operations['getInventorySettings']['responses'][200]['content']['application/json']} */
const enabledInventorySettings = {
  autoDeductEnabled: true,
  autoDeductEnabledAt: '2026-12-02T02:00:00.000Z',
  expiryAlertDays: 45,
  requireSecondApprover: true,
  version: 2,
};

// Project only inventory metadata, never sales or supplier contact fields.
const inventoryMetadata = [0, 1, 2, 50].map((index) => {
  const product = products[index];
  if (!product) throw new Error('Missing screenshot inventory product');
  return {
    warehouseId: id('c721'),
    productId: product.id,
    productCode: product.code,
    productName: product.name,
    baseUnit: product.baseUnit,
  };
});

/** @type {import('../lib/api/schema').operations['listMinLevels']['responses'][200]['content']['application/json']['items']} */
const minLevels = inventoryMetadata.map((metadata, index) => ({
  ...metadata,
  minQuantity: ['200.000', '10.000', '0.000', '5.000'][index] ?? '0.000',
  version: 1,
}));

/** @type {import('../lib/api/schema').operations['listPendingIssues']['responses'][200]['content']['application/json']['items']} */
const pendingIssues = [0, 1, 2].map((index) => {
  const metadata = inventoryMetadata[index === 1 ? 3 : 0];
  if (!metadata) throw new Error('Missing screenshot pending product');
  return {
    ...metadata,
    id: id(`c75${index + 1}`),
    appointmentId: id(`c76${index + 1}`),
    branchId: id('c501'),
    warehouseId: index === 1 ? null : metadata.warehouseId,
    shortageQuantity: index === 1 ? '5.000' : '75.000',
    reasonCode: index === 1 ? 'no_default_warehouse' : 'insufficient_stock',
    sourceDocumentId: null,
    createdAt: `2026-12-0${5 - index}T02:00:00.000Z`,
    resolution:
      index === 2
        ? {
            outcome: 'dismissed',
            documentId: null,
            reason: 'Đã kiểm tra vật tư mẫu',
            actorUserId: id('c731'),
            createdAt: '2026-12-04T03:00:00.000Z',
          }
        : null,
  };
});

/** @type {import('@spamkt/shared').StockDocumentSummary[]} */
const stockDocuments = [
  {
    id: id('c781'),
    code: 'PN-261201-MAUA',
    kind: 'receipt',
    source: 'purchase_receipt',
    warehouseId: id('c721'),
    destWarehouseId: null,
    appointmentId: null,
    reversesDocumentId: null,
    reasonCode: null,
    note: 'Phiếu nhập mẫu',
    createdBy: id('c731'),
    createdAt: '2026-12-01T02:00:00.000Z',
    lineCount: 3,
  },
  {
    id: id('c782'),
    code: 'XT-261202-MAUB',
    kind: 'consumption',
    source: 'auto_deduct',
    warehouseId: id('c721'),
    destWarehouseId: null,
    appointmentId: id('c761'),
    reversesDocumentId: null,
    reasonCode: null,
    note: null,
    createdBy: null,
    createdAt: '2026-12-02T02:00:00.000Z',
    lineCount: 2,
  },
  {
    id: id('c783'),
    code: 'CK-261203-MAUC',
    kind: 'transfer',
    source: 'manual',
    warehouseId: id('c721'),
    destWarehouseId: id('c722'),
    appointmentId: null,
    reversesDocumentId: null,
    reasonCode: null,
    note: 'Chuyển kho mẫu',
    createdBy: id('c731'),
    createdAt: '2026-12-03T02:00:00.000Z',
    lineCount: 1,
  },
  {
    id: id('c784'),
    code: 'KK-261204-MAUD',
    kind: 'stocktake',
    source: 'manual',
    warehouseId: id('c721'),
    destWarehouseId: null,
    appointmentId: null,
    reversesDocumentId: null,
    reasonCode: null,
    note: 'Kiểm kê mẫu',
    createdBy: id('c731'),
    createdAt: '2026-12-04T02:00:00.000Z',
    lineCount: 4,
  },
  {
    id: id('c785'),
    code: 'HU-261205-MAUE',
    kind: 'disposal',
    source: 'manual',
    warehouseId: id('c721'),
    destWarehouseId: null,
    appointmentId: null,
    reversesDocumentId: null,
    reasonCode: null,
    note: 'Hủy vật tư mẫu',
    createdBy: id('c731'),
    createdAt: '2026-12-05T02:00:00.000Z',
    lineCount: 1,
  },
];

/** @returns {import('../lib/api/schema').operations['listStockBalances']['responses'][200]['content']['application/json']['items']} */
function stockBalances() {
  // Shift the current instant to Vietnam's calendar day on every request.
  const today = new Date(Date.now() + 7 * 60 * 60 * 1000).toISOString().slice(0, 10);
  const midnight = Date.parse(`${today}T00:00:00.000Z`);
  const serum = inventoryMetadata[0];
  const cotton = inventoryMetadata[1];
  if (!serum || !cotton) throw new Error('Missing screenshot stock products');
  return [
    ...[-2, -1, 10, 40].map((days, index) => ({
      ...serum,
      lotCode: ['LOT-EXPIRED-A', 'LOT-EXPIRED-B', 'LOT-EXPIRING-A', 'LOT-EXPIRING-B'][index] ?? '',
      expiryDate: new Date(midnight + days * 86400000).toISOString().slice(0, 10),
      quantity: ['10.000', '15.000', '40.000', '60.000'][index] ?? '0.000',
      updatedAt: '2026-12-02T02:00:00.000Z',
    })),
    {
      ...cotton,
      lotCode: null,
      expiryDate: null,
      quantity: '10.000',
      updatedAt: '2026-12-02T02:00:00.000Z',
    },
  ];
}

/** @template T @param {T[]} records @param {URLSearchParams} query @param {(record: T) => string} anchor @param {boolean} [descending] @param {(record: T) => string} [orderKey] */
function inventoryPage(records, query, anchor, descending = false, orderKey = anchor) {
  const requestedLimit = Number(query.get('limit') ?? 50);
  const limit = Number.isFinite(requestedLimit)
    ? Math.max(1, Math.min(50, Math.trunc(requestedLimit)))
    : 50;
  const cursor = query.get('cursor');
  const decoded = cursor ? Buffer.from(cursor, 'base64url').toString('utf8') : null;
  const sorted = [...records].sort((a, b) => {
    const left = orderKey(a);
    const right = orderKey(b);
    return (left < right ? -1 : left > right ? 1 : 0) * (descending ? -1 : 1);
  });
  const found = sorted.filter((record) => {
    if (decoded === null) return true;
    if (descending) {
      const previous = records.find((item) => anchor(item) === decoded);
      return previous !== undefined && orderKey(record) < orderKey(previous);
    }
    return anchor(record) > decoded;
  });
  const items = found.slice(0, limit);
  const last = items.at(-1);
  return {
    items,
    nextCursor:
      found.length > limit && last ? Buffer.from(anchor(last), 'utf8').toString('base64url') : null,
  };
}
/** @type {import('@spamkt/shared').PurchaseOrder[]} */
const purchaseOrders = ['draft', 'partially_received', 'approved', 'completed', 'cancelled'].map(
  (status, index) => ({
    id: id(`c70${index + 1}`),
    tenantId: id('c700'),
    code: `PO-2026-${String(index + 1).padStart(3, '0')}`,
    supplierId: id(index < 3 ? 'c711' : 'c712'),
    warehouseId: id(index < 3 ? 'c721' : 'c722'),
    status: /** @type {import('@spamkt/shared').PurchaseOrder['status']} */ (status),
    note: 'Đơn đặt vật tư mẫu',
    createdBy: id('c731'),
    approvedBy: ['partially_received', 'approved', 'completed'].includes(status)
      ? id('c732')
      : null,
    approvedAt: ['partially_received', 'approved', 'completed'].includes(status)
      ? '2026-11-02T00:00:00.000Z'
      : null,
    cancelledBy: status === 'cancelled' ? id('c731') : null,
    cancelledAt: status === 'cancelled' ? '2026-11-03T00:00:00.000Z' : null,
    cancelReason: status === 'cancelled' ? 'Không còn nhu cầu mẫu' : null,
    closedShort: false,
    closeReason: null,
    completedAt: status === 'completed' ? '2026-11-03T00:00:00.000Z' : null,
    version: 1,
    createdAt: '2026-11-01T00:00:00.000Z',
    updatedAt: '2026-11-03T00:00:00.000Z',
    lineCount: 1,
    lines: [
      {
        id: id(`c74${index + 1}`),
        lineNo: 1,
        productId: id('c541'),
        orderedUnit: 'chai',
        orderedUnitFactor: '100.000000',
        orderedEnteredQuantity: '3.000',
        orderedQuantity: '300.000',
        receivedQuantity:
          status === 'completed'
            ? '300.000'
            : status === 'partially_received'
              ? '100.000'
              : '0.000',
      },
    ],
  }),
);

/** @template {{id: string}} T @param {T[]} records @param {URLSearchParams} query */
function cursorPage(records, query) {
  const cursor = (query.get('cursor') ?? '').trim();
  const requestedLimit = Number(query.get('limit') ?? 50);
  const limit = Number.isFinite(requestedLimit)
    ? Math.max(1, Math.min(50, Math.trunc(requestedLimit)))
    : 50;
  const found = records.filter((record) => record.id > cursor);
  const items = found.slice(0, limit);
  return {
    status: 200,
    body: { items, nextCursor: found.length > limit ? (items.at(-1)?.id ?? null) : null },
  };
}

// The skills panel looks up these IDs in the delegated branch services list.
const staffSkills = [
  {
    userId: id('c521'),
    displayName: 'Kỹ thuật viên Lan mẫu',
    isDoctor: false,
    status: 'active',
    serviceIds: [id('a551')],
  },
  {
    userId: id('c522'),
    displayName: 'Kỹ thuật viên Mai mẫu',
    isDoctor: false,
    status: 'active',
    serviceIds: [id('a551')],
  },
  {
    userId: id('c523'),
    displayName: 'Bác sỹ Minh mẫu',
    isDoctor: true,
    status: 'active',
    serviceIds: [id('a552')],
  },
];

/** @param {string} path @param {string} method @param {{settingsEnabled?: boolean}} [scenario] */
export function settingsFixture(path, method, scenario = {}) {
  const url = new URL(path, 'http://ui-shots.local');
  if (
    method !== 'GET' ||
    /^\/api\/inventory\/(?:purchase-orders\/[^/]+\/(?:approve|cancel|close|receipts)|pending-issues\/[^/]+\/(?:retry|dismiss)|(?:suppliers|warehouses)\/[^/]+\/(?:archive|restore|default))$/.test(
      url.pathname,
    )
  ) {
    return { status: 409, body: { code: 'UI_SHOTS_READ_ONLY' } };
  }
  const checklistMatch = /^\/api\/branches\/([^/]+)\/booking-settings\/checklist$/.exec(
    url.pathname,
  );
  if (checklistMatch) {
    const basic = { id: id('c511'), name: 'Chăm sóc da cơ bản' };
    const consultation = { id: id('c512'), name: 'Tư vấn da chuyên sâu' };
    return {
      status: 200,
      body: {
        branchId: checklistMatch[1],
        items: [
          { code: 'no_resource', resourceKind: 'bed', services: [basic] },
          { code: 'no_performer', resourceKind: null, services: [basic] },
          { code: 'no_shift', resourceKind: null, services: [consultation] },
        ],
      },
    };
  }
  const branchMatch =
    /^\/api\/branches\/([^/]+)\/(booking-settings|staff-skills|services|resources)$/.exec(
      url.pathname,
    );

  if (branchMatch?.[2] === 'services' || branchMatch?.[2] === 'resources') {
    return appointmentsFixture(path, method);
  }
  if (method === 'GET') {
    if (url.pathname === '/api/inventory/settings') {
      return {
        status: 200,
        body: scenario.settingsEnabled === false ? inventorySettings : enabledInventorySettings,
      };
    }
    if (url.pathname === '/api/inventory/balances') {
      const query = url.searchParams;
      const records = stockBalances().filter(
        (row) =>
          (!query.get('warehouseId') || row.warehouseId === query.get('warehouseId')) &&
          (!query.get('productId') || row.productId === query.get('productId')) &&
          (!query.has('lotCode') || (row.lotCode ?? '') === query.get('lotCode')),
      );
      return {
        status: 200,
        body: inventoryPage(records, query, (row) =>
          JSON.stringify([row.warehouseId, row.productId, row.lotCode ?? '']),
        ),
      };
    }
    if (url.pathname === '/api/inventory/min-levels') {
      const query = url.searchParams;
      return {
        status: 200,
        body: inventoryPage(
          minLevels.filter(
            (row) => !query.get('warehouseId') || row.warehouseId === query.get('warehouseId'),
          ),
          query,
          (row) => JSON.stringify([row.warehouseId, row.productId]),
        ),
      };
    }
    if (url.pathname === '/api/inventory/documents') {
      const query = url.searchParams;
      const records = stockDocuments.filter(
        (row) =>
          (!query.get('kind') || row.kind === query.get('kind')) &&
          (!query.get('warehouseId') ||
            row.warehouseId === query.get('warehouseId') ||
            row.destWarehouseId === query.get('warehouseId')),
      );
      return {
        status: 200,
        body: inventoryPage(
          records,
          query,
          (row) => row.id,
          true,
          (row) => `${row.createdAt}/${row.id}`,
        ),
      };
    }
    if (url.pathname === '/api/inventory/pending-issues') {
      const query = url.searchParams;
      const status = query.get('status') ?? 'open';
      const records = pendingIssues.filter(
        (row) =>
          (!query.get('warehouseId') || row.warehouseId === query.get('warehouseId')) &&
          (status === 'all' ||
            (status === 'resolved' ? row.resolution !== null : row.resolution === null)),
      );
      return {
        status: 200,
        body: inventoryPage(
          records,
          query,
          (row) => row.id,
          true,
          (row) => `${row.createdAt}/${row.id}`,
        ),
      };
    }
    if (url.pathname === '/api/inventory/alerts') {
      const query = url.searchParams;
      const warehouseId = query.get('warehouseId');
      const stock = stockBalances().filter(
        (row) => !warehouseId || row.warehouseId === warehouseId,
      );
      /** @type {import('../lib/api/schema').operations['listInventoryAlerts']['responses'][200]['content']['application/json']['items']} */
      const low = minLevels
        .filter((row) => !warehouseId || row.warehouseId === warehouseId)
        .flatMap((minimum) => {
          const { warehouseId, productId, productCode, productName, baseUnit, minQuantity } =
            minimum;
          const quantity = stock
            .filter((row) => row.productId === productId && row.warehouseId === warehouseId)
            .reduce((total, row) => total + Number(row.quantity), 0);
          return quantity < Number(minQuantity)
            ? [
                {
                  warehouseId,
                  productId,
                  productCode,
                  productName,
                  baseUnit,
                  kind: 'low_stock',
                  quantity: quantity.toFixed(3),
                  minQuantity,
                },
              ]
            : [];
        });
      const today = new Date(Date.now() + 7 * 60 * 60 * 1000).toISOString().slice(0, 10);
      const settings =
        scenario.settingsEnabled === false ? inventorySettings : enabledInventorySettings;
      /** @type {import('../lib/api/schema').operations['listInventoryAlerts']['responses'][200]['content']['application/json']['items']} */
      const lots = stock.flatMap((row) => {
        if (row.expiryDate === null || row.lotCode === null) return [];
        const daysLeft = (Date.parse(row.expiryDate) - Date.parse(today)) / 86400000;
        if (daysLeft > settings.expiryAlertDays) return [];
        return [
          {
            warehouseId: row.warehouseId,
            productId: row.productId,
            productCode: row.productCode,
            productName: row.productName,
            baseUnit: row.baseUnit,
            lotCode: row.lotCode,
            expiryDate: row.expiryDate,
            quantity: row.quantity,
            kind: daysLeft < 0 ? 'expired' : 'expiring',
            daysLeft,
          },
        ];
      });
      const kind = query.get('kind') ?? 'low_stock';
      const records = kind === 'low_stock' ? low : lots.filter((row) => row.kind === kind);
      return {
        status: 200,
        body: {
          counts: {
            lowStock: low.length,
            expiring: lots.filter((row) => row.kind === 'expiring').length,
            expired: lots.filter((row) => row.kind === 'expired').length,
            pendingIssues: pendingIssues.filter(
              (row) => row.resolution === null && (!warehouseId || row.warehouseId === warehouseId),
            ).length,
          },
          ...inventoryPage(records, query, (row) =>
            JSON.stringify(
              row.kind === 'low_stock'
                ? [row.warehouseId, row.productId]
                : [row.expiryDate, row.warehouseId, row.productId, row.lotCode],
            ),
          ),
        },
      };
    }
    if (
      url.pathname === '/api/inventory/warehouses' ||
      url.pathname === '/api/inventory/suppliers'
    ) {
      const status = url.searchParams.get('status');
      const branchId = url.searchParams.get('branchId');
      const q = (url.searchParams.get('q') ?? '').trim().toLowerCase();
      /** @type {{id: string, name: string, status: string}[]} */
      const records = url.pathname.endsWith('/warehouses') ? warehouses : suppliers;
      return cursorPage(
        records.filter(
          (record) =>
            (!status || status === 'all' || record.status === status) &&
            record.name.toLowerCase().includes(q) &&
            (!branchId ||
              !url.pathname.endsWith('/warehouses') ||
              warehouses.some(
                (warehouse) => warehouse.id === record.id && warehouse.branchId === branchId,
              )),
        ),
        url.searchParams,
      );
    }
    if (url.pathname === '/api/inventory/purchase-orders') {
      const found = purchaseOrders.filter((order) =>
        ['status', 'supplierId', 'warehouseId'].every((key) => {
          const value = url.searchParams.get(key);
          return (
            !value || order[/** @type {'status' | 'supplierId' | 'warehouseId'} */ (key)] === value
          );
        }),
      );
      return cursorPage(
        found.map((order) => {
          /** @type {import('@spamkt/shared').PurchaseOrderSummary & {lines?: import('@spamkt/shared').PurchaseOrder['lines']}} */
          const summary = { ...order };
          delete summary.lines;
          return summary;
        }),
        url.searchParams,
      );
    }
    const orderMatch = /^\/api\/inventory\/purchase-orders\/([^/]+)(\/receipt-lot)?$/.exec(
      url.pathname,
    );
    const order = orderMatch && purchaseOrders.find(({ id }) => id === orderMatch[1]);
    if (order && !orderMatch?.[2]) return { status: 200, body: order };
    if (
      order &&
      orderMatch?.[2] &&
      order.lines.some(({ productId }) => productId === url.searchParams.get('productId'))
    ) {
      const lotCode = url.searchParams.get('lotCode');
      return {
        status: 200,
        body: {
          exists: lotCode === 'LOT-2026-01' || lotCode === 'LOT-NO-EXPIRY',
          expiryDate: lotCode === 'LOT-2026-01' ? '2027-06-30' : null,
        },
      };
    }
    if (url.pathname === '/api/inventory/products') {
      const q = (url.searchParams.get('q') ?? '').trim().toLowerCase();
      const code = (url.searchParams.get('code') ?? '').trim().toLowerCase();
      const name = (url.searchParams.get('name') ?? '').trim().toLowerCase();
      const kind = (url.searchParams.get('kind') ?? '').trim();
      const status = (url.searchParams.get('status') ?? '').trim();
      const cursor = (url.searchParams.get('cursor') ?? '').trim();
      const requestedLimit = Number(url.searchParams.get('limit') ?? 50);
      const limit = Number.isFinite(requestedLimit)
        ? Math.max(1, Math.min(50, Math.trunc(requestedLimit)))
        : 50;
      const found = products.filter(
        (product) =>
          (product.code.toLowerCase().includes(q) || product.name.toLowerCase().includes(q)) &&
          product.code.toLowerCase().includes(code) &&
          product.name.toLowerCase().includes(name) &&
          (!kind || product.kind === kind) &&
          (!status || status === 'all' || product.status === status) &&
          product.id > cursor,
      );
      const items = found.slice(0, limit);
      return {
        status: 200,
        body: { items, nextCursor: found.length > limit ? (items.at(-1)?.id ?? null) : null },
      };
    }
    const productMatch = /^\/api\/inventory\/products\/([^/]+)$/.exec(url.pathname);
    const product = productMatch && products.find(({ id }) => id === productMatch[1]);
    if (product) return { status: 200, body: product };
    if (url.pathname === '/api/inventory/services') {
      const q = (url.searchParams.get('q') ?? '').trim().toLowerCase();
      const cursor = url.searchParams.get('cursor') ?? '';
      const limit = Math.min(50, Number(url.searchParams.get('limit') ?? 50));
      const found = services.filter(
        (service) => service.name.toLowerCase().includes(q) && service.id > cursor,
      );
      const items = found.slice(0, limit).map(({ id, name, status }) => ({ id, name, status }));
      return {
        status: 200,
        body: { items, nextCursor: found.length > limit ? (items.at(-1)?.id ?? null) : null },
      };
    }
    const norms = /^\/api\/inventory\/services\/([^/]+)\/norms$/.exec(url.pathname);
    if (norms && services.some((service) => service.id === norms[1])) {
      return {
        status: 200,
        body: {
          serviceId: norms[1],
          version: 1,
          lines: [
            {
              productId: id('c541'),
              productCode: 'VT-001',
              productName: 'Serum phục hồi',
              productStatus: 'active',
              baseUnit: 'ml',
              quantity: '5.000',
            },
          ],
        },
      };
    }
  }
  if (method !== 'GET') return { status: 409, body: { code: 'UI_SHOTS_READ_ONLY' } };

  if (url.pathname === '/api/tenant/booking') return { status: 200, body: tenantBooking };
  if (branchMatch?.[1] && branchMatch[2] === 'booking-settings') {
    return { status: 200, body: branchBookingSettings(branchMatch[1]) };
  }
  if (branchMatch?.[2] === 'staff-skills') {
    return { status: 200, body: { items: staffSkills } };
  }
  if (url.pathname === '/api/services') return { status: 200, body: { items: services } };
  return { status: 404, body: { code: 'UI_SHOTS_NOT_FOUND' } };
}
