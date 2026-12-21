// @vitest-environment node
import { afterEach, assert, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  bookingSetupChecklistSchema,
  inventorySettingsSchema,
  stockBalancePageSchema,
  stockDocumentPageSchema,
  minLevelPageSchema,
  alertPageSchema,
  pendingIssuePageSchema,
  normSetSchema,
  purchaseOrderPageSchema,
  purchaseOrderReceiptLotSchema,
  purchaseOrderSchema,
  supplierPageSchema,
  warehousePageSchema,
} from '@spamkt/shared';
import type { components, operations } from '../lib/api/schema';
import { appointmentsFixture } from './ui-shots-appointments-fixtures.mjs';
import { SETTINGS_FIXTURE_PATTERNS, settingsFixture } from './ui-shots-settings-fixtures.mjs';

type Dto = components['schemas'];
type SupplierChoicePage = Pick<Dto['SupplierPageDto'], 'nextCursor'> & {
  items: Pick<Dto['SupplierDto'], 'id' | 'name' | 'status'>[];
};
// Screenshot choices expose only the supplier fields needed by the order form.
const supplierChoicesSchema = supplierPageSchema
  .extend({
    items: supplierPageSchema.shape.items.element
      .pick({ id: true, name: true, status: true })
      .strict()
      .array(),
  })
  .strict();
const firstId = '0199f000-0000-7000-8000-00000000c501';
const branchPath = (branchId: string, resource: string) => `/api/branches/${branchId}/${resource}`;
const productId = '0199f000-0000-7000-8000-00000000c541';
const purchaseOrdersPath = '/api/inventory/purchase-orders';
const orderIds = {
  draft: '0199f000-0000-7000-8000-00000000c701',
  partially_received: '0199f000-0000-7000-8000-00000000c702',
  approved: '0199f000-0000-7000-8000-00000000c703',
  completed: '0199f000-0000-7000-8000-00000000c704',
  cancelled: '0199f000-0000-7000-8000-00000000c705',
} as const;
const centralWarehouse: Dto['WarehouseDto'] = {
  id: '0199f000-0000-7000-8000-00000000c721',
  branchId: null,
  name: 'Kho tổng mẫu',
  isDefault: true,
  status: 'active',
  archivedAt: null,
  createdAt: '2026-11-01T00:00:00.000Z',
  updatedAt: '2026-11-01T00:00:00.000Z',
  version: 1,
};
const receiptLotPath = (orderId: string, selectedProductId: string, lotCode: string) =>
  `${purchaseOrdersPath}/${orderId}/receipt-lot?${new URLSearchParams({
    productId: selectedProductId,
    lotCode,
  })}`;

type Balances = operations['listStockBalances']['responses'][200]['content']['application/json'];
type Minima = operations['listMinLevels']['responses'][200]['content']['application/json'];
type Alerts = operations['listInventoryAlerts']['responses'][200]['content']['application/json'];
type Pending = operations['listPendingIssues']['responses'][200]['content']['application/json'];
type Settings = operations['getInventorySettings']['responses'][200]['content']['application/json'];
// Future optional argument on the REAL import; no fallback implementation.
const scenarioFixture = settingsFixture as (
  path: string,
  method: string,
  scenario?: { settingsEnabled?: boolean },
) => ReturnType<typeof settingsFixture>;
const W = centralWarehouse.id;
const E = '0199f000-0000-7000-8000-00000000c722';
const P2 = '0199f000-0000-7000-8000-00000000c542';
const P3 = '0199f000-0000-7000-8000-00000000c543';
const P51 = '0199f000-0000-7000-8000-00000000c573';
const inventoryPath = (resource: string, query: Record<string, string> = {}) =>
  `/api/inventory/${resource}?${new URLSearchParams(query)}`;
const readBody = (path: string) => {
  const response = settingsFixture(path, 'GET');
  assert(response, `Expected real settings fixture response: ${path}`);
  expect(response.status).toBe(200);
  return response.body;
};
const balances = (query: Record<string, string> = {}): Balances =>
  stockBalancePageSchema.parse(readBody(inventoryPath('balances', query)));
const minima = (query: Record<string, string> = {}): Minima =>
  minLevelPageSchema.parse(readBody(inventoryPath('min-levels', query)));
const alerts = (query: Record<string, string> = {}): Alerts =>
  alertPageSchema.parse(readBody(inventoryPath('alerts', query)));
const pending = (query: Record<string, string> = {}): Pending =>
  pendingIssuePageSchema.parse(readBody(inventoryPath('pending-issues', query)));
const globalCounts = { lowStock: 2, expiring: 2, expired: 2, pendingIssues: 2 };
const warehouseCounts = { ...globalCounts, pendingIssues: 1 };
const emptyCounts = { lowStock: 0, expiring: 0, expired: 0, pendingIssues: 0 };
const metadata = [
  {
    warehouseId: W,
    productId,
    productCode: 'VT-001',
    productName: 'Serum phục hồi',
    baseUnit: 'ml',
  },
  {
    warehouseId: W,
    productId: P2,
    productCode: 'VT-002',
    productName: 'Bông tẩy trang',
    baseUnit: 'miếng',
  },
  {
    warehouseId: W,
    productId: P3,
    productCode: 'VT-003',
    productName: 'Mặt nạ dưỡng ẩm',
    baseUnit: 'g',
  },
  {
    warehouseId: W,
    productId: P51,
    productCode: 'VT-051',
    productName: 'Vật tư mẫu 51',
    baseUnit: 'ml',
  },
];
const encodeAnchor = (value: unknown) =>
  Buffer.from(JSON.stringify(value), 'utf8').toString('base64url');
const decodeAnchor = (cursor: string) =>
  JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as unknown;

describe('ui-shots settings fixture', () => {
  describe('stock document list', () => {
    const documents = (query: Record<string, string> = {}) =>
      stockDocumentPageSchema.parse(readBody(inventoryPath('documents', query)));

    it('returns five schema-valid summaries newest first', () => {
      const page = documents();
      expect(page.items.map(({ id }) => id.slice(-4))).toEqual([
        'c785',
        'c784',
        'c783',
        'c782',
        'c781',
      ]);
      expect(page.nextCursor).toBeNull();
    });

    it('follows two cursors through descending pages of two', () => {
      const first = documents({ limit: '2' });
      expect(first.items.map(({ id }) => id.slice(-4))).toEqual(['c785', 'c784']);
      assert(first.nextCursor);
      const second = documents({ limit: '2', cursor: first.nextCursor });
      expect(second.items.map(({ id }) => id.slice(-4))).toEqual(['c783', 'c782']);
      assert(second.nextCursor);
      const third = documents({ limit: '2', cursor: second.nextCursor });
      expect(third.items.map(({ id }) => id.slice(-4))).toEqual(['c781']);
      expect(third.nextCursor).toBeNull();
    });

    it.each([{ kind: 'transfer' }, { warehouseId: E }] as Record<string, string>[])(
      'filters summaries by kind or destination warehouse: %j',
      (query) => {
        const page = documents(query);
        expect(page.items.map(({ id }) => id.slice(-4))).toEqual(['c783']);
        expect(page.nextCursor).toBeNull();
      },
    );

    it('returns an empty page for reversal documents', () => {
      expect(documents({ kind: 'reversal' })).toEqual({ items: [], nextCursor: null });
    });

    it('rejects document writes', () => {
      expect(settingsFixture('/api/inventory/documents', 'POST')).toEqual({
        status: 409,
        body: { code: 'UI_SHOTS_READ_ONLY' },
      });
    });

    it('keeps document detail GETs unavailable', () => {
      expect(
        settingsFixture('/api/inventory/documents/0199f000-0000-7000-8000-00000000c781', 'GET'),
      ).toEqual({ status: 404, body: { code: 'UI_SHOTS_NOT_FOUND' } });
    });
  });

  // Accepted vectors/cursors: .cook2/S8-16/capture-tests-handoff.md:63-85.
  // Existing dispatch/settings: ui-shots-settings-fixtures.mjs:284-321;
  // catalog and legacy UUID cursor contracts:108-196,244-257,361-385.
  describe('Group V real inventory GET contracts', () => {
    beforeEach(() => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-12-05T02:00:00.000Z'));
    });
    afterEach(() => vi.useRealTimers());

    it('defaults the unchanged two-argument settings dispatch to enabled version 2', () => {
      const body: Settings = inventorySettingsSchema.parse(readBody('/api/inventory/settings'));
      expect(body).toEqual({
        autoDeductEnabled: true,
        autoDeductEnabledAt: '2026-12-02T02:00:00.000Z',
        expiryAlertDays: 45,
        requireSecondApprover: true,
        version: 2,
      });
      expect(readBody('/api/inventory/settings')).toEqual(body);
      expect(scenarioFixture('/api/inventory/settings', 'GET', {})).toEqual({ status: 200, body });
      const off = scenarioFixture('/api/inventory/settings', 'GET', { settingsEnabled: false });
      expect(off).toEqual({
        status: 200,
        body: {
          autoDeductEnabled: false,
          autoDeductEnabledAt: null,
          expiryAlertDays: 30,
          requireSecondApprover: false,
          version: 1,
        },
      });
      expect(scenarioFixture('/api/inventory/settings', 'GET', { settingsEnabled: true })).toEqual({
        status: 200,
        body,
      });
      expect(readBody('/api/inventory/settings')).toEqual(body);
    });

    it('returns full balance rows without synthetic zeros or leaking extra keys', () => {
      const path = '/api/inventory/balances';
      const page = balances();
      expect(readBody(path)).toEqual(page); // The non-strict shared balance schema must not hide keys.
      expect(Object.keys(readBody(path)).sort()).toEqual(['items', 'nextCursor']);
      expect(page.items).toHaveLength(5);
      expect(page.nextCursor).toBeNull();
      const serum = page.items.filter((item) => item.productId === productId);
      expect(serum).toHaveLength(4);
      expect(
        [...serum].sort((a, b) => (a.expiryDate ?? '').localeCompare(b.expiryDate ?? '')),
      ).toEqual([
        {
          ...metadata[0],
          lotCode: 'LOT-EXPIRED-A',
          expiryDate: '2026-12-03',
          quantity: '10.000',
          updatedAt: expect.any(String),
        },
        {
          ...metadata[0],
          lotCode: 'LOT-EXPIRED-B',
          expiryDate: '2026-12-04',
          quantity: '15.000',
          updatedAt: expect.any(String),
        },
        {
          ...metadata[0],
          lotCode: 'LOT-EXPIRING-A',
          expiryDate: '2026-12-15',
          quantity: '40.000',
          updatedAt: expect.any(String),
        },
        {
          ...metadata[0],
          lotCode: 'LOT-EXPIRING-B',
          expiryDate: '2027-01-14',
          quantity: '60.000',
          updatedAt: expect.any(String),
        },
      ]);
      expect(new Set(serum.map(({ lotCode }) => lotCode)).size).toBe(4);
      expect(page.items.filter((item) => item.productId === P2)).toEqual([
        {
          ...metadata[1],
          lotCode: null,
          expiryDate: null,
          quantity: '10.000',
          updatedAt: expect.any(String),
        },
      ]);
      expect(page.items.some(({ productId: id }) => id === P3 || id === P51)).toBe(false);
      for (const item of page.items)
        expect(Object.keys(item).sort()).toEqual([
          'baseUnit',
          'expiryDate',
          'lotCode',
          'productCode',
          'productId',
          'productName',
          'quantity',
          'updatedAt',
          'warehouseId',
        ]);
      expect(balances({ warehouseId: E })).toEqual({ items: [], nextCursor: null });
      expect(balances({ warehouseId: W, productId: P2, lotCode: '' })).toEqual({
        items: page.items.filter(({ productId: id }) => id === P2),
        nextCursor: null,
      });
      expect(balances({ warehouseId: W, productId, lotCode: '' })).toEqual({
        items: [],
        nextCursor: null,
      });
      for (const item of serum) {
        assert(item.lotCode);
        expect(balances({ warehouseId: W, productId, lotCode: item.lotCode })).toEqual({
          items: [item],
          nextCursor: null,
        });
        expect(balances({ warehouseId: E, productId, lotCode: item.lotCode })).toEqual({
          items: [],
          nextCursor: null,
        });
        expect(balances({ warehouseId: W, productId, lotCode: `${item.lotCode} ` })).toEqual({
          items: [],
          nextCursor: null,
        });
      }
      expect(balances({ productId })).toEqual({ items: serum, nextCursor: null });
    });

    it('returns exact pair metadata and minimum versions including unstocked page-two material', () => {
      const page = minima();
      expect(page).toEqual({
        items: metadata.map((item, index) => ({
          ...item,
          minQuantity: ['200.000', '10.000', '0.000', '5.000'][index],
          version: 1,
        })),
        nextCursor: null,
      });
      expect(readBody('/api/inventory/min-levels')).toEqual(page);
      expect(minima({ warehouseId: W })).toEqual(page);
      expect(minima({ warehouseId: E })).toEqual({ items: [], nextCursor: null });
      const catalog = readBody(
        '/api/inventory/products?kind=consumable&status=active&cursor=0199f000-0000-7000-8000-00000000c572',
      ) as Dto['ProductPageDto'];
      expect(catalog.items).toContainEqual(
        expect.objectContaining({ id: P51, code: 'VT-051', baseUnit: 'ml' }),
      );
      for (const item of page.items)
        expect(Object.keys(item).sort()).toEqual([
          'baseUnit',
          'minQuantity',
          'productCode',
          'productId',
          'productName',
          'version',
          'warehouseId',
        ]);
    });

    it('aggregates low stock including expired lots and computes unsaved draft deficits in base units using GETs', () => {
      const page = alerts();
      expect(page).toEqual({
        counts: globalCounts,
        items: [
          { ...metadata[0], kind: 'low_stock', quantity: '125.000', minQuantity: '200.000' },
          { ...metadata[3], kind: 'low_stock', quantity: '0.000', minQuantity: '5.000' },
        ],
        nextCursor: null,
      });
      expect(alerts({ kind: 'low_stock' })).toEqual(page);
      expect(readBody('/api/inventory/alerts')).toEqual(page);
      expect(
        page.items.map((item) => {
          assert(item.kind === 'low_stock');
          return {
            productId: item.productId,
            baseUnit: item.baseUnit,
            deficit: (Number(item.minQuantity) - Number(item.quantity)).toFixed(3),
          };
        }),
      ).toEqual([
        { productId, baseUnit: 'ml', deficit: '75.000' },
        { productId: P51, baseUnit: 'ml', deficit: '5.000' },
      ]);
      // Page focus kind=pending uses pending-issues, never an alerts API kind.
      const before = structuredClone(settingsFixture(purchaseOrdersPath, 'GET'));
      for (const path of [
        '/api/inventory/settings',
        '/api/inventory/warehouses?status=all',
        '/api/inventory/suppliers?status=active',
        '/api/inventory/alerts?kind=low_stock',
        `/api/inventory/min-levels?warehouseId=${W}`,
        '/api/inventory/products?kind=consumable&status=active',
      ])
        readBody(path);
      expect(settingsFixture(purchaseOrdersPath, 'GET')).toEqual(before);
    });

    it.each([
      ['expired', ['2026-12-03', '2026-12-04'], [-2, -1], ['10.000', '15.000']],
      ['expiring', ['2026-12-15', '2027-01-14'], [10, 40], ['40.000', '60.000']],
    ] as const)(
      'returns both %s lots with Vietnam-day offsets and enabled 45-day horizon',
      (kind, dates, days, quantities) => {
        const page = alerts({ kind });
        expect(page).toEqual({
          counts: globalCounts,
          items: dates.map((expiryDate, index) => ({
            ...metadata[0],
            kind,
            lotCode: expect.any(String),
            expiryDate,
            quantity: quantities[index],
            daysLeft: days[index],
          })),
          nextCursor: null,
        });
        expect(readBody(inventoryPath('alerts', { kind }))).toEqual(page);
        const stock = balances({ warehouseId: W, productId }).items;
        for (const item of page.items) {
          assert(item.kind !== 'low_stock');
          expect(stock).toContainEqual({
            ...metadata[0],
            lotCode: item.lotCode,
            expiryDate: item.expiryDate,
            quantity: item.quantity,
            updatedAt: expect.any(String),
          });
        }
      },
    );

    it('derives expiry dates from Vietnam today on every call, including across UTC midnight', () => {
      const first = alerts({ kind: 'expiring' });
      vi.setSystemTime(new Date('2026-12-05T18:00:00.000Z')); // Dec 6 in Vietnam.
      const second = alerts({ kind: 'expiring' });
      expect(
        second.items.map((item) => item.kind === 'expiring' && [item.expiryDate, item.daysLeft]),
      ).toEqual([
        ['2026-12-16', 10],
        ['2027-01-15', 40],
      ]);
      expect(
        balances()
          .items.filter(({ expiryDate }) => expiryDate !== null)
          .map(({ expiryDate }) => expiryDate)
          .sort(),
      ).toEqual(['2026-12-04', '2026-12-05', '2026-12-16', '2027-01-15']);
      vi.setSystemTime(new Date('2026-12-05T02:00:00.000Z'));
      expect(alerts({ kind: 'expiring' })).toEqual(first);
    });

    it.each(['low_stock', 'expiring', 'expired'])(
      'keeps %s counts independent of kind, cursor and limit within warehouse scope',
      (kind) => {
        for (const [warehouseId, counts] of [
          [undefined, globalCounts],
          [W, warehouseCounts],
          [E, emptyCounts],
        ] as const) {
          const query = { kind, ...(warehouseId ? { warehouseId } : {}) };
          expect(alerts(query).counts).toEqual(counts);
          const first = alerts({ ...query, limit: '1' });
          expect(first.counts).toEqual(counts);
          if (warehouseId === E)
            expect(first).toEqual({ counts: emptyCounts, items: [], nextCursor: null });
          else {
            assert(first.nextCursor);
            expect(alerts({ ...query, limit: '1', cursor: first.nextCursor }).counts).toEqual(
              counts,
            );
          }
        }
      },
    );

    it.each([
      ['balances', {}],
      ['balances', { warehouseId: W }],
      ['balances', { warehouseId: W, productId }],
      ['balances', { warehouseId: W, productId, lotCode: 'LOT-EXPIRED-A' }],
      ['balances', { warehouseId: W, productId: P2, lotCode: '' }],
      ['min-levels', {}],
      ['min-levels', { warehouseId: W }],
      ['alerts', { kind: 'low_stock' }],
      ['alerts', { kind: 'expiring' }],
      ['alerts', { kind: 'expired' }],
      ['alerts', { kind: 'low_stock', warehouseId: W }],
      ['alerts', { kind: 'expiring', warehouseId: W }],
      ['alerts', { kind: 'expired', warehouseId: W }],
    ] as [string, Record<string, string>][])(
      'paginates %s %j with canonical tuple anchors and retained filters',
      (resource, filter) => {
        const readPage = (query: Record<string, string>) =>
          resource === 'balances'
            ? balances(query)
            : resource === 'min-levels'
              ? minima(query)
              : alerts(query);
        const all = readPage(filter);
        expect(readPage({ ...filter, limit: '50' })).toEqual(all);
        expect(all.nextCursor).toBeNull();
        const anchor = (item: (typeof all.items)[number]) => {
          if ('kind' in item && item.kind !== 'low_stock')
            return [item.expiryDate, item.warehouseId, item.productId, item.lotCode];
          if ('updatedAt' in item) return [item.warehouseId, item.productId, item.lotCode ?? ''];
          return [item.warehouseId, item.productId];
        };
        const anchors = all.items.map((item) => JSON.stringify(anchor(item)));
        expect(anchors).toEqual([...anchors].sort());
        for (const limit of [1, 2]) {
          const collected: (typeof all.items)[number][] = [];
          let cursor: string | null = null;
          for (let index = 0; index < all.items.length; index += limit) {
            const page = readPage({
              ...filter,
              limit: String(limit),
              ...(cursor ? { cursor } : {}),
            });
            expect(page.items).toEqual(all.items.slice(index, index + limit));
            collected.push(...page.items);
            const last = page.items.at(-1);
            assert(last);
            if (index + limit < all.items.length) {
              assert(page.nextCursor);
              expect(decodeAnchor(page.nextCursor)).toEqual(anchor(last));
              expect(page.nextCursor).toBe(encodeAnchor(anchor(last)));
            } else expect(page.nextCursor).toBeNull();
            cursor = page.nextCursor;
          }
          expect(collected).toEqual(all.items);
          expect(new Set(collected.map((item) => JSON.stringify(anchor(item)))).size).toBe(
            all.items.length,
          );
        }
        const last = all.items.at(-1);
        assert(last);
        const exhausted = readPage({ ...filter, cursor: encodeAnchor(anchor(last)), limit: '1' });
        expect(exhausted.items).toEqual([]);
        expect(exhausted.nextCursor).toBeNull();
        if ('counts' in exhausted)
          expect(exhausted.counts).toEqual(filter.warehouseId ? warehouseCounts : globalCounts);
      },
    );

    it.each(['open', 'resolved', 'all'])(
      'uses independent UTF8-id cursors for %s pending rows in descending order',
      (status) => {
        const filters: Record<string, string>[] = [{ status }, { status, warehouseId: W }];
        for (const filter of filters) {
          const all = pending(filter);
          expect(pending({ ...filter, limit: '50' })).toEqual(all);
          for (const limit of [1, 2]) {
            const collected: Pending['items'] = [];
            let cursor: string | null = null;
            for (let index = 0; index < all.items.length; index += limit) {
              const page = pending({
                ...filter,
                limit: String(limit),
                ...(cursor ? { cursor } : {}),
              });
              expect(page.items).toEqual(all.items.slice(index, index + limit));
              collected.push(...page.items);
              const last = page.items.at(-1);
              assert(last);
              if (index + limit < all.items.length) {
                assert(page.nextCursor);
                expect(Buffer.from(page.nextCursor, 'base64url').toString('utf8')).toBe(last.id);
                expect(page.nextCursor).toBe(Buffer.from(last.id, 'utf8').toString('base64url'));
              } else expect(page.nextCursor).toBeNull();
              cursor = page.nextCursor;
            }
            expect(collected).toEqual(all.items);
            expect(new Set(collected.map(({ id }) => id)).size).toBe(all.items.length);
          }
          const last = all.items.at(-1);
          if (last)
            expect(
              pending({ ...filter, cursor: Buffer.from(last.id, 'utf8').toString('base64url') }),
            ).toEqual({ items: [], nextCursor: null });
        }
        const first = pending({ status: 'all', limit: '1' });
        assert(first.nextCursor);
        expect(first.nextCursor).not.toBe(alerts({ limit: '1' }).nextCursor);
      },
    );

    it.each(['POST', 'PUT', 'PATCH', 'DELETE'])(
      'rejects new inventory writes and action GETs without mutating any read after %s',
      (method) => {
        const paths = [
          '/api/inventory/balances',
          '/api/inventory/min-levels',
          '/api/inventory/settings',
          '/api/inventory/alerts',
          '/api/inventory/alerts?kind=expiring',
          '/api/inventory/alerts?kind=expired',
          '/api/inventory/pending-issues',
          '/api/inventory/pending-issues?status=all',
          `/api/inventory/alerts?kind=expired&warehouseId=${E}`,
          '/api/inventory/products',
          '/api/inventory/warehouses',
          '/api/inventory/suppliers',
          purchaseOrdersPath,
          `${purchaseOrdersPath}/${orderIds.partially_received}`,
          receiptLotPath(orderIds.partially_received, productId, 'LOT-2026-01'),
        ];
        const before = structuredClone(paths.map((path) => settingsFixture(path, 'GET')));
        for (const response of before) expect(response?.status).toBe(200);
        const issues = pending({ status: 'all' }).items;
        const actions = issues.flatMap(({ id }) => [
          `/api/inventory/pending-issues/${id}/retry`,
          `/api/inventory/pending-issues/${id}/dismiss`,
        ]);
        const blocked = { status: 409, body: { code: 'UI_SHOTS_READ_ONLY' } };
        for (const path of [
          ...paths,
          ...actions,
          `/api/inventory/min-levels/${W}`,
          '/api/inventory/pending-issues/missing/retry',
          '/api/inventory/pending-issues/missing/dismiss',
        ]) {
          expect(settingsFixture(path, method)).toEqual(blocked);
          expect(paths.map((readPath) => settingsFixture(readPath, 'GET'))).toEqual(before);
        }
        for (const path of [
          ...actions,
          '/api/inventory/pending-issues/missing/retry',
          '/api/inventory/pending-issues/missing/dismiss',
        ]) {
          expect(settingsFixture(path, 'GET')).toEqual(blocked);
          expect(paths.map((readPath) => settingsFixture(readPath, 'GET'))).toEqual(before);
        }
      },
    );

    it.each([
      'balances/missing',
      'min-levels/missing',
      'alerts/missing',
      'pending-issues/missing',
      'settings/missing',
      'unknown',
    ])('snapshots unknown inventory GET %s as 404', (resource) => {
      expect(settingsFixture(`/api/inventory/${resource}`, 'GET')).toEqual({
        status: 404,
        body: { code: 'UI_SHOTS_NOT_FOUND' },
      });
    });

    it('snapshots the empty expired warehouse and unknown order GET responses', () => {
      expect(settingsFixture(`/api/inventory/alerts?kind=expired&warehouseId=${E}`, 'GET')).toEqual(
        { status: 200, body: { counts: emptyCounts, items: [], nextCursor: null } },
      );
      expect(
        settingsFixture(`${purchaseOrdersPath}/0199f000-0000-7000-8000-00000000ffff`, 'GET'),
      ).toEqual({ status: 404, body: { code: 'UI_SHOTS_NOT_FOUND' } });
    });

    it('returns open and resolved pending rows with exact privacy-safe keys and warehouse filtering', () => {
      const open = pending();
      const all = pending({ status: 'all' });
      const resolved = pending({ status: 'resolved' });
      expect(open).toEqual(pending({ status: 'open' }));
      expect(open.items).toHaveLength(2);
      expect(resolved.items).toHaveLength(1);
      expect(all.items).toHaveLength(3);
      expect(open.nextCursor).toBeNull();
      expect(all.nextCursor).toBeNull();
      expect(resolved.nextCursor).toBeNull();
      expect(open.items.map(({ reasonCode }) => reasonCode).sort()).toEqual([
        'insufficient_stock',
        'no_default_warehouse',
      ]);
      expect(open.items.every(({ resolution }) => resolution === null)).toBe(true);
      expect(
        open.items.find(({ reasonCode }) => reasonCode === 'insufficient_stock')?.warehouseId,
      ).toBe(W);
      expect(
        open.items.find(({ reasonCode }) => reasonCode === 'no_default_warehouse')?.warehouseId,
      ).toBeNull();
      expect(
        open.items.find(({ reasonCode }) => reasonCode === 'insufficient_stock'),
      ).toMatchObject({
        productId,
        productCode: 'VT-001',
        baseUnit: 'ml',
        sourceDocumentId: null,
        resolution: null,
      });
      expect(
        open.items.find(({ reasonCode }) => reasonCode === 'no_default_warehouse'),
      ).toMatchObject({
        productId: P51,
        productCode: 'VT-051',
        baseUnit: 'ml',
        sourceDocumentId: null,
        resolution: null,
      });
      expect(resolved.items[0]?.resolution).not.toBeNull();
      expect(resolved.items[0]).toMatchObject({
        warehouseId: W,
        resolution: {
          outcome: 'dismissed',
          documentId: null,
          reason: expect.any(String),
          actorUserId: expect.stringMatching(/^0199f000-0000-7000-8000-/),
          createdAt: expect.any(String),
        },
      });
      expect(all.items.filter(({ resolution }) => resolution === null)).toEqual(open.items);
      expect(all.items.filter(({ resolution }) => resolution !== null)).toEqual(resolved.items);
      expect(readBody('/api/inventory/pending-issues?status=all')).toEqual(all);
      for (const status of ['open', 'resolved', 'all']) {
        const page = pending({ status });
        expect(pending({ status, warehouseId: W })).toEqual({
          items: page.items.filter(({ warehouseId }) => warehouseId === W),
          nextCursor: null,
        });
        expect(pending({ status, warehouseId: E })).toEqual({ items: [], nextCursor: null });
      }
      for (const item of all.items) {
        expect(Object.keys(item).sort()).toEqual([
          'appointmentId',
          'baseUnit',
          'branchId',
          'createdAt',
          'id',
          'productCode',
          'productId',
          'productName',
          'reasonCode',
          'resolution',
          'shortageQuantity',
          'sourceDocumentId',
          'warehouseId',
        ]);
        for (const id of [item.id, item.appointmentId, item.branchId, item.productId])
          expect(id).toMatch(/^0199f000-0000-7000-8000-/);
        expect(item.shortageQuantity).toMatch(/^\d+\.\d{3}$/);
        if (item.resolution)
          expect(Object.keys(item.resolution).sort()).toEqual([
            'actorUserId',
            'createdAt',
            'documentId',
            'outcome',
            'reason',
          ]);
      }
      const ordering = all.items.map(({ createdAt, id }) => `${createdAt}/${id}`);
      expect(ordering).toEqual([...ordering].sort().reverse());
      expect(JSON.stringify(all)).not.toMatch(/customer|contact|phone|0[1-9]\d{8}|\+84/i);
    });
  });

  it.each(['warehouses', 'suppliers'])(
    'treats status=all as omitted on both legacy %s UUID pages',
    (resource) => {
      const path = `/api/inventory/${resource}`;
      const first = readBody(`${path}?limit=1`) as {
        items: { id: string }[];
        nextCursor: string | null;
      };
      expect(readBody(`${path}?status=all&limit=1`)).toEqual(first);
      expect(first.items).toHaveLength(1);
      expect(first.nextCursor).toBe(first.items[0]?.id);
      assert(first.nextCursor);
      const second = readBody(`${path}?cursor=${first.nextCursor}&limit=1`) as typeof first;
      expect(readBody(`${path}?status=all&cursor=${first.nextCursor}&limit=1`)).toEqual(second);
      expect(second.items).toHaveLength(1);
      expect(second.nextCursor).toBeNull();
      expect(second.items[0]?.id).not.toBe(first.items[0]?.id);
      expect(readBody(`${path}?cursor=${second.items[0]?.id}`)).toEqual({
        items: [],
        nextCursor: null,
      });
    },
  );

  it('applies warehouse branchId filtering without adding or changing permitted central warehouses', () => {
    const all = warehousePageSchema.parse(readBody('/api/inventory/warehouses'));
    expect(all.items.map(({ id, branchId }) => ({ id, branchId }))).toEqual([
      { id: W, branchId: null },
      { id: E, branchId: null },
    ]);
    for (const branchId of [firstId, '0199f000-0000-7000-8000-00000000c502']) {
      expect(
        settingsFixture(`/api/inventory/warehouses?status=all&branchId=${branchId}&limit=1`, 'GET'),
      ).toEqual({ status: 200, body: { items: [], nextCursor: null } });
    }
  });

  it.each(['warehouses', 'suppliers'])(
    'retains trimmed case-insensitive %s name search with legacy cursor filters',
    (resource) => {
      const path = `/api/inventory/${resource}`;
      const all = readBody(path) as {
        items: { id: string; name: string; status: string }[];
        nextCursor: string | null;
      };
      const first = all.items[0];
      assert(first);
      const query = new URLSearchParams({
        q: `  ${first.name.toUpperCase()}  `,
        status: 'active',
        limit: '1',
      });
      expect(readBody(`${path}?${query}`)).toEqual({ items: [first], nextCursor: null });
      query.set('cursor', first.id);
      expect(readBody(`${path}?${query}`)).toEqual({ items: [], nextCursor: null });
      expect(readBody(`${path}?q=does-not-exist&status=all`)).toEqual({
        items: [],
        nextCursor: null,
      });
    },
  );

  it('returns tenant booking settings with six templates and reminder fields', () => {
    const result = settingsFixture('/api/tenant/booking', 'GET');
    expect(result?.status).toBe(200);
    expect(result?.body).toMatchObject({
      publicEnabled: true,
      consentTextVersion: 'v1',
      overlapPolicy: 'block',
      reminders: { reminder_24h: true, reminder_2h: true },
      messageTemplates: {
        confirmed: expect.objectContaining({ isDefault: true }),
        proposed: expect.objectContaining({ isDefault: true }),
        received: expect.objectContaining({ isDefault: true }),
        rejected: expect.objectContaining({ isDefault: false }),
        reminder_24h: expect.objectContaining({ isDefault: true }),
        reminder_2h: expect.objectContaining({ isDefault: true }),
      },
    });
    expect(
      Object.keys((result?.body as { messageTemplates: object }).messageTemplates),
    ).toHaveLength(6);
  });

  it('echoes branch ids while keeping branch settings otherwise identical', () => {
    const first = settingsFixture(branchPath(firstId, 'booking-settings'), 'GET');
    const secondId = '0199f000-0000-7000-8000-00000000c502';
    const second = settingsFixture(branchPath(secondId, 'booking-settings'), 'GET');
    expect(first?.status).toBe(200);
    expect(second?.status).toBe(200);
    const firstSettings = first?.body as Dto['BranchBookingSettingsDto'];
    expect(firstSettings.branchId).toBe(firstId);
    expect(second?.body).toEqual({ ...firstSettings, branchId: secondId });

    expect(firstSettings.openingHours).toEqual(
      [1, 2, 3, 4, 5, 6].map((weekday) => ({ weekday, opensAt: '08:00', closesAt: '20:00' })),
    );
    expect(firstSettings).toMatchObject({
      closures: [expect.objectContaining({ date: expect.any(String), reason: expect.any(String) })],
      maxAdvanceDays: 30,
      minLeadMinutes: 60,
      slotStepMinutes: 30,
      version: 1,
    });
  });

  it('returns a schema-valid checklist for each requested branch', () => {
    const basic = {
      id: '0199f000-0000-7000-8000-00000000c511',
      name: 'Chăm sóc da cơ bản',
    };
    const consultation = {
      id: '0199f000-0000-7000-8000-00000000c512',
      name: 'Tư vấn da chuyên sâu',
    };
    for (const branchId of [firstId, '0199f000-0000-7000-8000-00000000c502']) {
      const result = settingsFixture(branchPath(branchId, 'booking-settings/checklist'), 'GET');
      expect(result?.status).toBe(200);
      const checklist = bookingSetupChecklistSchema.parse(result?.body);
      expect(checklist.branchId).toBe(branchId);
      expect(checklist.items).toEqual([
        { code: 'no_resource', resourceKind: 'bed', services: [basic] },
        { code: 'no_performer', resourceKind: null, services: [basic] },
        { code: 'no_shift', resourceKind: null, services: [consultation] },
      ]);
    }
  });

  it('returns services with archived and doctor-required cases and three active staff entries', () => {
    const services = settingsFixture('/api/services?includeArchived=true', 'GET');
    const skills = settingsFixture(branchPath(firstId, 'staff-skills'), 'GET');
    expect(services?.status).toBe(200);
    const serviceItems = (services?.body as Dto['BookingServiceListDto']).items;
    expect(serviceItems).toHaveLength(4);
    expect(serviceItems.filter(({ status }) => status === 'archived')).toHaveLength(1);
    expect(serviceItems.filter(({ requiresDoctor }) => requiresDoctor)).toHaveLength(1);
    expect(serviceItems.filter(({ priceVnd }) => priceVnd !== null)).toHaveLength(2);
    expect(skills?.status).toBe(200);
    const staff = (skills?.body as Dto['StaffSkillsListDto']).items;
    expect(staff).toHaveLength(3);
    expect(staff.every(({ status }) => status === 'active')).toBe(true);
    expect(staff.filter(({ isDoctor }) => isDoctor)).toHaveLength(1);
    const branchServices = settingsFixture(branchPath(firstId, 'services'), 'GET');
    const branchServiceIds = new Set(
      (branchServices?.body as Dto['BranchServiceListDto']).items.map(({ service }) => service.id),
    );
    expect(
      staff.every(
        ({ serviceIds }) =>
          serviceIds.length > 0 && serviceIds.every((id) => branchServiceIds.has(id)),
      ),
    ).toBe(true);
  });

  it.each(['services', 'resources'] as const)(
    'delegates branch %s to the appointments fixture',
    (resource) => {
      const path = branchPath(firstId, resource);
      expect(settingsFixture(path, 'GET')).toEqual(appointmentsFixture(path, 'GET'));
    },
  );

  it.each([
    ['/api/tenant/booking', 'PATCH'],
    [branchPath(firstId, 'booking-settings'), 'PUT'],
    [branchPath(firstId, 'booking-settings/checklist'), 'POST'],
    ['/api/services', 'POST'],
    ['/api/inventory/services', 'POST'],
    ['/api/inventory/services/0199f000-0000-7000-8000-00000000c511/norms', 'PUT'],
    ['/api/inventory/warehouses', 'DELETE'],
  ])('rejects non-GET requests with a fixed read-only response: %s %s', (path, method) => {
    expect(settingsFixture(path, method)).toEqual({
      status: 409,
      body: { code: 'UI_SHOTS_READ_ONLY' },
    });
  });

  it('returns not found for unmatched GET paths and exposes the fixture request patterns', () => {
    expect(settingsFixture('/api/tenant/unknown', 'GET')).toEqual({
      status: 404,
      body: { code: 'UI_SHOTS_NOT_FOUND' },
    });
    expect(SETTINGS_FIXTURE_PATTERNS).toEqual([
      '**/api/tenant/booking',
      '**/api/branches/*/booking-settings',
      '**/api/branches/*/booking-settings/checklist',
      '**/api/branches/*/staff-skills',
      '**/api/services**',
      '**/api/branches/*/services',
      '**/api/branches/*/resources',
      '**/api/inventory/**',
    ]);
  });

  it('returns only inventory service fields with search, archived status and UUID pagination', () => {
    const first = settingsFixture('/api/inventory/services?limit=1', 'GET');
    assert(first, 'Expected inventory services fixture');
    expect(first.status).toBe(200);
    const body = first.body as Dto['InventoryServicesDto'];
    expect(body).toEqual({
      items: [
        {
          id: '0199f000-0000-7000-8000-00000000c511',
          name: 'Chăm sóc da cơ bản',
          status: 'active',
        },
      ],
      nextCursor: '0199f000-0000-7000-8000-00000000c511',
    });
    const rest = settingsFixture(`/api/inventory/services?cursor=${body.nextCursor}`, 'GET');
    assert(rest, 'Expected next inventory services page');
    const remaining = rest.body as Dto['InventoryServicesDto'];
    expect(remaining.items).toHaveLength(3);
    expect(remaining.items.at(-1)?.status).toBe('archived');
    expect(remaining.nextCursor).toBeNull();
    const searched = settingsFixture(
      `/api/inventory/services?q=${encodeURIComponent(' DA NÂNG CAO ')}`,
      'GET',
    );
    assert(searched, 'Expected filtered inventory services fixture');
    expect((searched.body as Dto['InventoryServicesDto']).items).toEqual([
      {
        id: '0199f000-0000-7000-8000-00000000c514',
        name: 'Chăm sóc da nâng cao',
        status: 'archived',
      },
    ]);
  });

  it('provides deterministic API-shaped recipes and the inventory availability probe', () => {
    const path = '/api/inventory/services/0199f000-0000-7000-8000-00000000c511/norms';
    const recipe = settingsFixture(path, 'GET');
    assert(recipe, 'Expected inventory recipe fixture');
    expect(recipe.status).toBe(200);
    expect(normSetSchema.parse(recipe.body)).toMatchObject({
      serviceId: '0199f000-0000-7000-8000-00000000c511',
      version: 1,
      lines: [expect.objectContaining({ productName: 'Serum phục hồi', quantity: '5.000' })],
    });
    expect(settingsFixture(path, 'GET')).toEqual(recipe);
    expect(settingsFixture('/api/inventory/warehouses?limit=1', 'GET')).toEqual({
      status: 200,
      body: { items: [centralWarehouse], nextCursor: centralWarehouse.id },
    });
    const missing = settingsFixture('/api/inventory/services/missing/norms', 'GET');
    assert(missing, 'Expected missing inventory recipe response');
    expect(missing.status).toBe(404);
  });

  it('returns a complete product DTO for the existing recipe line and its catalog lookup', () => {
    const catalog = settingsFixture('/api/inventory/products', 'GET');
    assert(catalog, 'Expected product catalog fixture');
    expect(catalog.status).toBe(200);
    const body = catalog.body as Dto['ProductPageDto'];
    const product: Dto['ProductDto'] = {
      id: '0199f000-0000-7000-8000-00000000c541',
      code: 'VT-001',
      name: 'Serum phục hồi',
      kind: 'consumable',
      imageUrl: null,
      hasImage: false,
      status: 'active',
      baseUnit: 'ml',
      category: 'Chăm sóc da',
      units: [
        {
          id: '0199f000-0000-7000-8000-00000000c641',
          name: 'chai',
          factor: '100.000000',
        },
      ],
      archivedAt: null,
      createdAt: '2026-11-01T00:00:00.000Z',
      updatedAt: '2026-11-01T00:00:00.000Z',
      version: 1,
    };
    expect(body.items.find(({ id }) => id === product.id)).toEqual(product);
    expect(settingsFixture(`/api/inventory/products/${product.id}`, 'GET')).toEqual({
      status: 200,
      body: product,
    });
    const recipeResponse = settingsFixture(
      '/api/inventory/services/0199f000-0000-7000-8000-00000000c511/norms',
      'GET',
    );
    assert(recipeResponse, 'Expected inventory recipe response');
    const recipe = normSetSchema.parse(recipeResponse.body);
    expect(recipe.lines[0]).toMatchObject({
      productId: product.id,
      productCode: product.code,
      productName: product.name,
      productStatus: product.status,
      baseUnit: product.baseUnit,
    });
    expect(settingsFixture('/api/inventory/products', 'GET')).toEqual(catalog);
  });

  it.each([
    ['q', '  vT-001  ', ['VT-001']],
    ['q', '  sErUm PHỤC HỒI  ', ['VT-001']],
    ['q', '  SERUM  ', ['VT-001', 'SP-001', 'VT-OLD']],
    ['q', '  không tồn tại  ', []],
    ['code', '  vT-001  ', ['VT-001']],
    ['name', '  PHỤC HỒI  ', ['VT-001']],
  ] as const)(
    'filters catalog %s using trimmed code and name searches: %s',
    (key, query, codes) => {
      const result = settingsFixture(
        `/api/inventory/products?${new URLSearchParams({ [key]: query })}`,
        'GET',
      );
      assert(result, 'Expected filtered product catalog fixture');
      expect(result.status).toBe(200);
      const body = result.body as Dto['ProductPageDto'];
      expect(body.items.map(({ code }) => code)).toEqual(codes);
      expect(body.nextCursor).toBeNull();
    },
  );

  it('caps active consumable pages at 50 and excludes retail and archived products on page two', () => {
    const path = '/api/inventory/products?kind=consumable&status=active';
    const result = settingsFixture(`${path}&limit=999`, 'GET');
    assert(result, 'Expected first active consumables page');
    expect(result.status).toBe(200);
    const first = result.body as Dto['ProductPageDto'];
    expect(first.items).toHaveLength(50);
    expect(first.nextCursor).toBe(first.items.at(-1)?.id);
    expect(settingsFixture(path, 'GET')).toEqual(result);
    expect(settingsFixture(`${path}&q=%20%20`, 'GET')).toEqual(result);

    const next = settingsFixture(`${path}&cursor=${first.nextCursor}&limit=999`, 'GET');
    assert(next, 'Expected second active consumables page');
    expect(next.status).toBe(200);
    const second = next.body as Dto['ProductPageDto'];
    expect(second.items).toHaveLength(1);
    expect(second.items[0]?.id).toBe('0199f000-0000-7000-8000-00000000c573');
    expect(second.nextCursor).toBeNull();
    const items = [...first.items, ...second.items];
    expect(items.every(({ kind, status }) => kind === 'consumable' && status === 'active')).toBe(
      true,
    );
    expect(new Set(items.map(({ id }) => id)).size).toBe(51);
    expect(items.map(({ code }) => code)).not.toContain('SP-001');
    expect(items.map(({ code }) => code)).not.toContain('VT-OLD');
    expect(settingsFixture(`${path}&cursor=${second.items[0]?.id}`, 'GET')).toEqual({
      status: 200,
      body: { items: [], nextCursor: null },
    });
  });

  it('keeps search filters on the second UUID cursor page', () => {
    const path = '/api/inventory/products?kind=consumable&status=active&q=%20vT-%20&limit=2';
    const firstResponse = settingsFixture(path, 'GET');
    assert(firstResponse, 'Expected first filtered product page');
    const first = firstResponse.body as Dto['ProductPageDto'];
    expect(first.items.map(({ code }) => code)).toEqual(['VT-001', 'VT-002']);
    expect(first.nextCursor).toBe('0199f000-0000-7000-8000-00000000c542');
    const secondResponse = settingsFixture(`${path}&cursor=${first.nextCursor}`, 'GET');
    assert(secondResponse, 'Expected second filtered product page');
    const second = secondResponse.body as Dto['ProductPageDto'];
    expect(second.items.map(({ code }) => code)).toEqual(['VT-003', 'VT-004']);
    expect(second.nextCursor).toBe('0199f000-0000-7000-8000-00000000c544');
  });

  it('treats status=all as omitted on the first and cursor product pages', () => {
    const firstPath = '/api/inventory/products?limit=50';
    const allFirstPath = '/api/inventory/products?status=all&limit=50';
    const first = settingsFixture(firstPath, 'GET');
    const allFirst = settingsFixture(allFirstPath, 'GET');
    assert(first, 'Expected first unfiltered product page');
    assert(allFirst, 'Expected first status=all product page');
    expect(first.status).toBe(200);
    expect(allFirst.status).toBe(200);
    expect(allFirst.body).toEqual(first.body);

    const firstBody = first.body as Dto['ProductPageDto'];
    const currentProduct = firstBody.items.find(
      ({ id }) => id === '0199f000-0000-7000-8000-00000000c541',
    );
    assert(currentProduct, 'Expected the existing chai product on the first page');
    expect(currentProduct.units).toContainEqual({
      id: '0199f000-0000-7000-8000-00000000c641',
      name: 'chai',
      factor: '100.000000',
    });
    assert(firstBody.nextCursor, 'Expected a cursor after the first product page');

    const cursorQuery = new URLSearchParams({ cursor: firstBody.nextCursor, limit: '50' });
    const second = settingsFixture(`/api/inventory/products?${cursorQuery}`, 'GET');
    const allSecond = settingsFixture(`/api/inventory/products?status=all&${cursorQuery}`, 'GET');
    assert(second, 'Expected the next unfiltered product page');
    assert(allSecond, 'Expected the next status=all product page');
    expect(second.status).toBe(200);
    expect(allSecond.status).toBe(200);
    expect(allSecond.body).toEqual(second.body);
    expect((second.body as Dto['ProductPageDto']).items).toContainEqual(
      expect.objectContaining({ code: 'VT-OLD', status: 'archived' }),
    );
  });

  it.each([
    ['retail', 'active', 'SP-001'],
    ['consumable', 'archived', 'VT-OLD'],
  ])('keeps a complete %s / %s catalog entry available', (kind, status, code) => {
    const result = settingsFixture(`/api/inventory/products?kind=${kind}&status=${status}`, 'GET');
    assert(result, 'Expected filtered product catalog fixture');
    expect(result.status).toBe(200);
    const body = result.body as Dto['ProductPageDto'];
    expect(body.items).toHaveLength(1);
    expect(body.items[0]).toEqual({
      id: expect.any(String),
      code,
      name: expect.any(String),
      kind,
      status,
      baseUnit: expect.any(String),
      category: expect.any(String),
      units: expect.any(Array),
      imageUrl: null,
      hasImage: false,
      archivedAt: status === 'archived' ? '2026-11-02T00:00:00.000Z' : null,
      createdAt: '2026-11-01T00:00:00.000Z',
      updatedAt: expect.any(String),
      version: 1,
    });
    expect(body.nextCursor).toBeNull();
  });

  it.each(['missing', '0199f000-0000-7000-8000-00000000ffff'])(
    'returns 404 for missing product GETs: %s',
    (productId) => {
      expect(settingsFixture(`/api/inventory/products/${productId}`, 'GET')).toEqual({
        status: 404,
        body: { code: 'UI_SHOTS_NOT_FOUND' },
      });
    },
  );

  it.each(['POST', 'PUT', 'PATCH', 'DELETE'])(
    'rejects every product write method: %s',
    (method) => {
      for (const path of [
        '/api/inventory/products',
        '/api/inventory/products/0199f000-0000-7000-8000-00000000c541',
        '/api/inventory/products/missing',
      ]) {
        expect(settingsFixture(path, method)).toEqual({
          status: 409,
          body: { code: 'UI_SHOTS_READ_ONLY' },
        });
      }
    },
  );

  it('returns deterministic supplier choices without contact or phone fields', () => {
    const path = '/api/inventory/suppliers?status=active&limit=50';
    const response = settingsFixture(path, 'GET');
    assert(response, 'Expected supplier catalog fixture');
    expect(response.status).toBe(200);
    const body: SupplierChoicePage = supplierChoicesSchema.parse(response.body);
    expect(body.items.length).toBeGreaterThan(1);
    expect(body.nextCursor).toBeNull();
    expect(new Set(body.items.map(({ id }) => id)).size).toBe(body.items.length);
    for (const supplier of body.items) {
      expect(supplier.status).toBe('active');
      expect(Object.keys(supplier).sort()).toEqual(['id', 'name', 'status']);
    }
    expect(settingsFixture(path, 'GET')).toEqual(response);
  });

  it('returns active central warehouses for the screenshot owner with all scope', () => {
    const path = '/api/inventory/warehouses?status=active&limit=50';
    const response = settingsFixture(path, 'GET');
    assert(response, 'Expected warehouse catalog fixture');
    expect(response.status).toBe(200);
    const body: Dto['WarehousePageDto'] = warehousePageSchema.parse(response.body);
    expect(body.items.length).toBeGreaterThan(1);
    expect(body.items[0]).toEqual(centralWarehouse);
    expect(body.nextCursor).toBeNull();
    expect(new Set(body.items.map(({ id }) => id)).size).toBe(body.items.length);
    expect(
      body.items.every(
        ({ branchId, status, archivedAt }) =>
          branchId === null && status === 'active' && archivedAt === null,
      ),
    ).toBe(true);
    expect(settingsFixture(path, 'GET')).toEqual(response);
  });

  it('returns deterministic inventory settings validated by the shared schema', () => {
    const path = '/api/inventory/settings';
    const response = scenarioFixture(path, 'GET', { settingsEnabled: false });
    assert(response, 'Expected inventory settings fixture');
    expect(response.status).toBe(200);
    expect(inventorySettingsSchema.parse(response.body)).toEqual({
      autoDeductEnabled: false,
      autoDeductEnabledAt: null,
      expiryAlertDays: 30,
      requireSecondApprover: false,
      version: 1,
    });
    expect(scenarioFixture(path, 'GET', { settingsEnabled: false })).toEqual(response);
  });

  it('returns a deterministic five-state purchase-order page with valid catalog references', () => {
    const response = settingsFixture(purchaseOrdersPath, 'GET');
    const suppliers = settingsFixture('/api/inventory/suppliers', 'GET');
    const warehouses = settingsFixture('/api/inventory/warehouses', 'GET');
    assert(response, 'Expected purchase-order page fixture');
    assert(suppliers, 'Expected supplier catalog fixture');
    assert(warehouses, 'Expected warehouse catalog fixture');
    expect(response.status).toBe(200);
    expect(suppliers.status).toBe(200);
    expect(warehouses.status).toBe(200);
    const body = purchaseOrderPageSchema.parse(response.body);
    const supplierIds = new Set(
      supplierChoicesSchema.parse(suppliers.body).items.map(({ id }) => id),
    );
    const warehouseIds = new Set(
      warehousePageSchema.parse(warehouses.body).items.map(({ id }) => id),
    );
    expect(body.items.map(({ id, status }) => ({ id, status }))).toEqual(
      Object.entries(orderIds).map(([status, id]) => ({ id, status })),
    );
    expect(body.nextCursor).toBeNull();
    for (const order of body.items) {
      expect(supplierIds.has(order.supplierId)).toBe(true);
      expect(warehouseIds.has(order.warehouseId)).toBe(true);
      expect(order.lineCount).toBeGreaterThan(0);
    }
    expect(settingsFixture(purchaseOrdersPath, 'GET')).toEqual(response);
  });

  it('filters orders by status, valid supplier and warehouse records, including combined filters', () => {
    const response = settingsFixture(purchaseOrdersPath, 'GET');
    const suppliers = settingsFixture('/api/inventory/suppliers', 'GET');
    const warehouses = settingsFixture('/api/inventory/warehouses', 'GET');
    assert(response, 'Expected purchase-order page fixture');
    assert(suppliers, 'Expected supplier catalog fixture');
    assert(warehouses, 'Expected warehouse catalog fixture');
    const all = purchaseOrderPageSchema.parse(response.body).items;
    const supplierIds = supplierChoicesSchema.parse(suppliers.body).items.map(({ id }) => id);
    const warehouseIds = warehousePageSchema.parse(warehouses.body).items.map(({ id }) => id);
    const filters: Record<string, string>[] = [
      ...Object.keys(orderIds).map((status) => ({ status })),
      ...supplierIds.map((supplierId) => ({ supplierId })),
      ...warehouseIds.map((warehouseId) => ({ warehouseId })),
      ...all.map(({ status, supplierId, warehouseId }) => ({ status, supplierId, warehouseId })),
    ];
    for (const filter of filters) {
      const path = `${purchaseOrdersPath}?${new URLSearchParams(filter)}`;
      const filtered = settingsFixture(path, 'GET');
      assert(filtered, `Expected filtered purchase orders for ${path}`);
      expect(filtered.status).toBe(200);
      const expected = all.filter((order) =>
        Object.entries(filter).every(([key, value]) => order[key as keyof typeof order] === value),
      );
      expect(purchaseOrderPageSchema.parse(filtered.body)).toEqual({
        items: expected,
        nextCursor: null,
      });
      expect(settingsFixture(path, 'GET')).toEqual(filtered);
    }
  });

  it('paginates orders with UUID cursors and preserves filters on subsequent pages', () => {
    const response = settingsFixture(purchaseOrdersPath, 'GET');
    assert(response, 'Expected purchase-order page fixture');
    const all = purchaseOrderPageSchema.parse(response.body).items;
    const firstOrder = all[0];
    assert(firstOrder, 'Expected an order for filtered pagination');
    const filters: Record<string, string>[] = [
      {},
      { supplierId: firstOrder.supplierId },
      { warehouseId: firstOrder.warehouseId },
      { status: 'partially_received' },
    ];
    for (const filter of filters) {
      const expected = all.filter((order) =>
        Object.entries(filter).every(([key, value]) => order[key as keyof typeof order] === value),
      );
      const collected: typeof all = [];
      let cursor: string | null = null;
      for (let index = 0; index < expected.length; index += 1) {
        const query = new URLSearchParams({ ...filter, limit: '1', ...(cursor ? { cursor } : {}) });
        const pageResponse = settingsFixture(`${purchaseOrdersPath}?${query}`, 'GET');
        assert(pageResponse, 'Expected purchase-order cursor page');
        expect(pageResponse.status).toBe(200);
        const page = purchaseOrderPageSchema.parse(pageResponse.body);
        expect(page.items).toEqual([expected[index]]);
        expect(page.nextCursor).toBe(index < expected.length - 1 ? expected[index]?.id : null);
        collected.push(...page.items);
        cursor = page.nextCursor;
      }
      expect(collected).toEqual(expected);
      const lastOrder = expected.at(-1);
      assert(lastOrder, 'Expected a final order on the filtered page');
      const query = new URLSearchParams({ ...filter, cursor: lastOrder.id, limit: '1' });
      expect(settingsFixture(`${purchaseOrdersPath}?${query}`, 'GET')).toEqual({
        status: 200,
        body: { items: [], nextCursor: null },
      });
    }
  });

  it.each(['draft', 'partially_received'] as const)(
    'returns the selected %s order with decimal-string line snapshots',
    (status) => {
      const path = `${purchaseOrdersPath}/${orderIds[status]}`;
      const response = settingsFixture(path, 'GET');
      const list = settingsFixture(purchaseOrdersPath, 'GET');
      const productResponse = settingsFixture(`/api/inventory/products/${productId}`, 'GET');
      assert(response, 'Expected selected purchase-order detail fixture');
      assert(list, 'Expected purchase-order page fixture');
      assert(productResponse, 'Expected existing product fixture');
      expect(response.status).toBe(200);
      expect(productResponse.status).toBe(200);
      const { lines, ...summary } = purchaseOrderSchema.parse(response.body);
      expect(summary).toEqual(
        purchaseOrderPageSchema.parse(list.body).items.find(({ id }) => id === orderIds[status]),
      );
      expect(summary.status).toBe(status);
      expect(lines).toHaveLength(summary.lineCount);
      const line = lines.find((item) => item.productId === productId);
      assert(line, 'Expected the existing serum product in the order');
      const product = productResponse.body as Dto['ProductDto'];
      expect(product).toMatchObject({ id: productId, baseUnit: 'ml' });
      expect(product.units).toContainEqual({
        id: '0199f000-0000-7000-8000-00000000c641',
        name: 'chai',
        factor: '100.000000',
      });
      expect(line.orderedUnit).toBe('chai');
      for (const item of lines) {
        expect(item.orderedUnitFactor).toMatch(/^\d+\.\d{6}$/);
        for (const quantity of [
          item.orderedEnteredQuantity,
          item.orderedQuantity,
          item.receivedQuantity,
        ]) {
          expect(quantity).toMatch(/^\d+\.\d{3}$/);
        }
        expect(Number(item.orderedEnteredQuantity)).toBeGreaterThan(0);
        expect(Number(item.orderedUnitFactor)).toBeGreaterThan(0);
        expect(Number(item.orderedQuantity)).toBe(
          Number(item.orderedEnteredQuantity) * Number(item.orderedUnitFactor),
        );
        if (status === 'draft') expect(item.receivedQuantity).toBe('0.000');
      }
      if (status === 'partially_received') {
        expect(Number(line.receivedQuantity)).toBeGreaterThan(0);
        expect(Number(line.orderedQuantity) - Number(line.receivedQuantity)).toBeGreaterThan(0);
      }
      expect(settingsFixture(path, 'GET')).toEqual(response);
    },
  );

  it.each([
    ['LOT-2026-01', { exists: true, expiryDate: '2027-06-30' }],
    ['LOT-NO-EXPIRY', { exists: true, expiryDate: null }],
    ['LOT-NEW', { exists: false, expiryDate: null }],
    ['lot-2026-01', { exists: false, expiryDate: null }],
    [' LOT-2026-01', { exists: false, expiryDate: null }],
    ['LOT-2026-01 ', { exists: false, expiryDate: null }],
    ['LOT-2026', { exists: false, expiryDate: null }],
  ] as const)('returns exact receipt-lot metadata for lot code %j', (lotCode, expected) => {
    const path = receiptLotPath(orderIds.partially_received, productId, lotCode);
    const response = settingsFixture(path, 'GET');
    assert(response, 'Expected purchase-order receipt-lot fixture');
    expect(response.status).toBe(200);
    const body: Dto['PurchaseOrderReceiptLotDto'] = purchaseOrderReceiptLotSchema.parse(
      response.body,
    );
    expect(body).toEqual(expected);
    expect(settingsFixture(path, 'GET')).toEqual(response);
  });

  it.each(['missing', '0199f000-0000-7000-8000-00000000ffff'])(
    'returns 404 for unknown order and receipt-lot order or product ids: %s',
    (missingId) => {
      for (const path of [
        `${purchaseOrdersPath}/${missingId}`,
        receiptLotPath(missingId, productId, 'LOT-2026-01'),
        receiptLotPath(orderIds.partially_received, missingId, 'LOT-2026-01'),
      ]) {
        expect(settingsFixture(path, 'GET')).toEqual({
          status: 404,
          body: { code: 'UI_SHOTS_NOT_FOUND' },
        });
      }
    },
  );

  it.each(['POST', 'PUT', 'PATCH', 'DELETE'])(
    'keeps purchase orders and their supporting catalogs read-only after every %s request',
    (method) => {
      const readPaths = [
        '/api/inventory/suppliers',
        '/api/inventory/warehouses',
        '/api/inventory/settings',
        `/api/inventory/products/${productId}`,
        purchaseOrdersPath,
        ...[orderIds.draft, orderIds.partially_received].map((id) => `${purchaseOrdersPath}/${id}`),
        ...['LOT-2026-01', 'LOT-NO-EXPIRY', 'LOT-NEW'].map((lotCode) =>
          receiptLotPath(orderIds.partially_received, productId, lotCode),
        ),
      ];
      const before = structuredClone(
        readPaths.map((path) => {
          const response = settingsFixture(path, 'GET');
          assert(response, `Expected deterministic read fixture for ${path}`);
          expect(response.status).toBe(200);
          return response;
        }),
      );
      const suppliers = settingsFixture('/api/inventory/suppliers', 'GET');
      assert(suppliers, 'Expected supplier catalog fixture');
      const supplier = supplierChoicesSchema.parse(suppliers.body).items[0];
      assert(supplier, 'Expected a valid supplier record for blocked writes');
      for (const path of [
        purchaseOrdersPath,
        `${purchaseOrdersPath}/${orderIds.draft}`,
        `${purchaseOrdersPath}/${orderIds.partially_received}`,
        `${purchaseOrdersPath}/${orderIds.draft}/approve`,
        `${purchaseOrdersPath}/${orderIds.draft}/cancel`,
        `${purchaseOrdersPath}/${orderIds.partially_received}/close`,
        `${purchaseOrdersPath}/${orderIds.partially_received}/receipts`,
        receiptLotPath(orderIds.partially_received, productId, 'LOT-2026-01'),
        '/api/inventory/settings',
        '/api/inventory/suppliers',
        `/api/inventory/suppliers/${supplier.id}`,
        `/api/inventory/suppliers/${supplier.id}/archive`,
        `/api/inventory/suppliers/${supplier.id}/restore`,
        '/api/inventory/warehouses',
        `/api/inventory/warehouses/${centralWarehouse.id}`,
        `/api/inventory/warehouses/${centralWarehouse.id}/archive`,
        `/api/inventory/warehouses/${centralWarehouse.id}/default`,
        `/api/inventory/warehouses/${centralWarehouse.id}/restore`,
      ]) {
        expect(settingsFixture(path, method)).toEqual({
          status: 409,
          body: { code: 'UI_SHOTS_READ_ONLY' },
        });
        expect(readPaths.map((readPath) => settingsFixture(readPath, 'GET'))).toEqual(before);
      }
    },
  );

  it('contains no unmasked phone numbers in fixture responses', () => {
    const bodies = [
      '/api/tenant/booking',
      '/api/services?includeArchived=true',
      '/api/inventory/suppliers',
      '/api/inventory/warehouses',
      '/api/inventory/settings',
      purchaseOrdersPath,
      ...[orderIds.draft, orderIds.partially_received].map((id) => `${purchaseOrdersPath}/${id}`),
      ...['booking-settings', 'staff-skills', 'services', 'resources'].map((resource) =>
        branchPath(firstId, resource),
      ),
    ].map((path) => settingsFixture(path, 'GET')?.body);
    expect(JSON.stringify(bodies)).not.toMatch(/0[1-9]\d{8}|\+84/);
  });
});
