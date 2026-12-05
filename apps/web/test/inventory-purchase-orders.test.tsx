// @vitest-environment jsdom
import { QueryClient } from '@tanstack/react-query';
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Page from '../app/(main)/(app)/kho/don-dat-hang/page';
import SettingsPage from '../app/(main)/(app)/kho/cai-dat/page';
import { PurchaseOrderFormDialog } from '../components/inventory/purchase-order-form-dialog';
import type { components, operations } from '../lib/api/schema';
import { useAuthSession } from '../lib/auth/auth-provider';
import type { Me } from '../lib/auth/use-me';
import {
  PURCHASE_ORDERS_KEY,
  usePurchaseOrderApprovalSettings,
} from '../lib/inventory/purchase-orders';
import {
  json,
  mockApi,
  ownerMe,
  polyfillDialog,
  problem,
  renderScreen,
  uid,
  type Call,
} from './helpers/api-harness';

const navigation = vi.hoisted(() => ({ search: '', router: { replace: vi.fn() } }));
vi.mock('next/navigation', () => ({
  usePathname: () => '/kho/don-dat-hang',
  useSearchParams: () => new URLSearchParams(navigation.search),
  useRouter: () => navigation.router,
}));

type OrderPage = operations['listPurchaseOrders']['responses'][200]['content']['application/json'];
type Order = OrderPage['items'][number];
type OrderDetail = operations['getPurchaseOrder']['responses'][200]['content']['application/json'];
type InventorySettings =
  operations['getInventorySettings']['responses'][200]['content']['application/json'];
type PurchaseOrderApproval =
  operations['approvePurchaseOrder']['requestBody']['content']['application/json'];
type PurchaseOrderCancellation =
  operations['cancelPurchaseOrder']['requestBody']['content']['application/json'];
type PurchaseOrderClose =
  operations['closePurchaseOrder']['requestBody']['content']['application/json'];
type ReceiptLotQuery = operations['getPurchaseOrderReceiptLot']['parameters']['query'];
type ReceiptLot =
  operations['getPurchaseOrderReceiptLot']['responses'][200]['content']['application/json'];
type PurchaseOrderReceipt =
  operations['receivePurchaseOrder']['requestBody']['content']['application/json'];
type PurchaseOrderReceiptResult =
  operations['receivePurchaseOrder']['responses'][200]['content']['application/json'];
type ProductPage = operations['listProducts']['responses'][200]['content']['application/json'];
const ALL = { all: true, branchIds: [], assigned: false, own: false };
const BRANCH = { all: false, branchIds: [uid(2)], assigned: false, own: false };
const owner: Me = {
  ...ownerMe,
  memberships: [{ branch: null, role: { ...ownerMe.memberships[0]!.role, systemKey: 'owner' } }],
  permissions: { 'inventory.view': ALL, 'inventory.manage': ALL },
};
const viewer: Me = {
  ...owner,
  isOwner: false,
  memberships: [{ branch: null, role: { id: uid(31), name: 'Xem kho', systemKey: null } }],
  permissions: { 'inventory.view': ALL },
};
const manager: Me = {
  ...owner,
  user: { ...owner.user, id: uid(50), fullName: 'Quản lý' },
  isOwner: false,
  memberships: [
    {
      branch: { id: uid(2), name: 'Cơ sở Q1' },
      role: { ...owner.memberships[0]!.role, id: uid(51), name: 'Quản lý', systemKey: 'manager' },
    },
  ],
  permissions: { 'inventory.view': BRANCH, 'inventory.manage': BRANCH },
};
const creator: Me = {
  ...manager,
  user: { ...manager.user, id: uid(52), fullName: 'Người tạo' },
};
const createdAt = '2026-12-01T01:00:00Z';
const supplier: components['schemas']['SupplierDto'] = {
  id: uid(10),
  name: 'Vật tư An Tâm',
  status: 'active',
  contactName: null,
  email: null,
  phoneE164: null,
  note: null,
  archivedAt: null,
  version: 1,
  createdAt,
  updatedAt: createdAt,
};
const warehouse: components['schemas']['WarehouseDto'] = {
  id: uid(20),
  branchId: uid(2),
  name: 'Kho Q1',
  status: 'active',
  isDefault: false,
  archivedAt: null,
  version: 1,
  createdAt,
  updatedAt: createdAt,
};
const draft: Order = {
  id: uid(40),
  tenantId: uid(9),
  code: 'DH-261201-AAAA',
  supplierId: supplier.id,
  warehouseId: warehouse.id,
  status: 'draft',
  lineCount: 3,
  note: null,
  closedShort: false,
  closeReason: null,
  cancelReason: null,
  approvedAt: null,
  approvedBy: null,
  cancelledAt: null,
  cancelledBy: null,
  completedAt: null,
  createdBy: owner.user.id,
  createdAt,
  updatedAt: createdAt,
  version: 1,
};
const approved: Order = {
  ...draft,
  id: uid(41),
  code: 'DH-261201-BBBB',
  status: 'approved',
  approvedAt: createdAt,
  approvedBy: owner.user.id,
  version: 2,
};
const orders: Order[] = [
  draft,
  approved,
  { ...approved, id: uid(42), code: 'DH-261201-CCCC', status: 'partially_received' },
  {
    ...approved,
    id: uid(43),
    code: 'DH-261201-DDDD',
    status: 'completed',
    completedAt: createdAt,
    closedShort: true,
    closeReason: 'Nhà cung cấp hết hàng',
  },
  {
    ...draft,
    id: uid(44),
    code: 'DH-261201-EEEE',
    status: 'cancelled',
    cancelledAt: createdAt,
    cancelledBy: owner.user.id,
    cancelReason: 'Không còn nhu cầu',
    version: 2,
  },
];
const selectedOrderDetail: OrderDetail = {
  ...approved,
  lineCount: 1,
  note: 'Giao vào buổi sáng',
  lines: [
    {
      id: uid(45),
      lineNo: 1,
      orderedEnteredQuantity: '7.125',
      orderedQuantity: '28.500',
      orderedUnit: 'thùng',
      orderedUnitFactor: '4.000',
      productId: uid(46),
      receivedQuantity: '3.250',
    },
  ],
};
const draftDetail: OrderDetail = {
  ...draft,
  createdBy: creator.user.id,
  version: 7,
  lineCount: 1,
  note: 'Giao vào buổi sáng',
  lines: [
    {
      id: uid(45),
      lineNo: 1,
      orderedEnteredQuantity: '7.125',
      orderedQuantity: '28.500',
      orderedUnit: 'thùng',
      orderedUnitFactor: '4.000',
      productId: uid(46),
      receivedQuantity: '0.000',
    },
  ],
};
const approvedDetail: OrderDetail = {
  ...selectedOrderDetail,
  version: 9,
  lines: selectedOrderDetail.lines.map((line) => ({ ...line, receivedQuantity: '0.000' })),
};
const partiallyReceivedDetail: OrderDetail = {
  ...selectedOrderDetail,
  id: orders[2]!.id,
  code: orders[2]!.code,
  status: 'partially_received',
  version: 11,
};
const receiptProduct: ProductPage['items'][number] = {
  id: approvedDetail.lines[0]!.productId,
  code: 'VT-NHAN-01',
  name: 'Dung dịch nhận hàng',
  kind: 'consumable',
  category: null,
  baseUnit: 'chai',
  status: 'active',
  archivedAt: null,
  units: [
    { id: uid(60), name: 'thùng', factor: '3.000000' },
    { id: uid(61), name: 'hộp', factor: '0.100000' },
    { id: uid(62), name: 'kiện', factor: '100.000000' },
  ],
  version: 2,
  createdAt,
  updatedAt: createdAt,
};
const receiptProducts: ProductPage = {
  items: [
    { ...receiptProduct, id: uid(47), code: 'VT-KHAC', name: 'Sản phẩm ngoài đơn' },
    receiptProduct,
  ],
  nextCursor: null,
};
const inventorySettings: InventorySettings = {
  autoDeductEnabled: false,
  autoDeductEnabledAt: null,
  expiryAlertDays: 30,
  requireSecondApprover: false,
  version: 1,
};

function setup(
  options: {
    me?: Me;
    list?: (call: Call) => Response | Promise<Response>;
    order?: (call: Call) => Response | Promise<Response>;
    settings?: (call: Call) => Response | Promise<Response>;
    settingsWrite?: (call: Call) => Response | Promise<Response>;
    approve?: (call: Call) => Response | Promise<Response>;
    cancel?: (call: Call) => Response | Promise<Response>;
    close?: (call: Call) => Response | Promise<Response>;
    receiptLot?: (call: Call) => Response | Promise<Response>;
    receipt?: (call: Call) => Response | Promise<Response>;
    suppliers?: (call: Call) => Response;
    warehouses?: (call: Call) => Response;
  } = {},
) {
  return mockApi((call) => {
    if (call.path === '/me') return json(options.me ?? owner);
    if (call.path === '/inventory/warehouses') {
      if (new URLSearchParams(call.search).get('limit') === '1')
        return json({ items: [warehouse], nextCursor: null });
      return options.warehouses?.(call) ?? json({ items: [warehouse], nextCursor: null });
    }
    if (call.path === '/inventory/suppliers')
      return options.suppliers?.(call) ?? json({ items: [supplier], nextCursor: null });
    if (call.method === 'GET' && call.path === '/inventory/products') return json(receiptProducts);
    if (call.method === 'GET' && call.path === '/inventory/settings')
      return options.settings?.(call) ?? json(inventorySettings);
    if (call.method === 'PUT' && call.path === '/inventory/settings')
      return options.settingsWrite?.(call) ?? problem(404, 'NOT_FOUND');
    if (call.method === 'GET' && call.path === '/inventory/min-levels')
      return json({ items: [], nextCursor: null });
    if (call.method === 'GET' && call.path === '/inventory/alerts')
      return json({
        items: [],
        nextCursor: null,
        counts: { lowStock: 0, expiring: 0, expired: 0, pendingIssues: 0 },
      });
    if (call.path === '/inventory/purchase-orders')
      return options.list?.(call) ?? json({ items: orders, nextCursor: null } satisfies OrderPage);
    if (call.method === 'POST' && /^\/inventory\/purchase-orders\/[^/]+\/approve$/.test(call.path))
      return options.approve?.(call) ?? problem(404, 'NOT_FOUND');
    if (call.method === 'POST' && /^\/inventory\/purchase-orders\/[^/]+\/cancel$/.test(call.path))
      return options.cancel?.(call) ?? problem(404, 'NOT_FOUND');
    if (call.method === 'POST' && /^\/inventory\/purchase-orders\/[^/]+\/close$/.test(call.path))
      return options.close?.(call) ?? problem(404, 'NOT_FOUND');
    if (
      call.method === 'GET' &&
      /^\/inventory\/purchase-orders\/[^/]+\/receipt-lot$/.test(call.path)
    )
      return (
        options.receiptLot?.(call) ?? json({ exists: false, expiryDate: null } satisfies ReceiptLot)
      );
    if (call.method === 'POST' && /^\/inventory\/purchase-orders\/[^/]+\/receipts$/.test(call.path))
      return options.receipt?.(call) ?? problem(404, 'NOT_FOUND');
    if (call.path.startsWith('/inventory/purchase-orders/'))
      return options.order?.(call) ?? problem(404, 'NOT_FOUND');
    return problem(404, 'NOT_FOUND');
  });
}
const listCalls = (calls: Call[]) =>
  calls.filter((call) => call.path === '/inventory/purchase-orders');
const orderCalls = (calls: Call[]) =>
  calls.filter((call) => call.path.startsWith('/inventory/purchase-orders/'));
const detailCalls = (calls: Call[], id: string) =>
  calls.filter((call) => call.method === 'GET' && call.path === `/inventory/purchase-orders/${id}`);
const approvalCalls = (calls: Call[], id: string) =>
  calls.filter(
    (call) => call.method === 'POST' && call.path === `/inventory/purchase-orders/${id}/approve`,
  );
const writeCalls = (calls: Call[]) => calls.filter((call) => call.method !== 'GET');
const orderList = () => screen.getByRole('list', { name: 'Danh sách đơn đặt hàng' });

function ReopenablePurchaseOrderPage() {
  const [open, setOpen] = useState(true);
  return open ? (
    <>
      <button onClick={() => setOpen(false)}>Close selected purchase order</button>
      <Page />
    </>
  ) : (
    <button onClick={() => setOpen(true)}>Reopen selected purchase order</button>
  );
}

beforeEach(() => {
  navigation.search = '';
  navigation.router.replace.mockClear();
  navigation.router.replace.mockImplementation((href: string) => {
    navigation.search = href.split('?')[1] ?? '';
  });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('purchase-order list', () => {
  it.each([
    ['view-only user', viewer],
    ['owner', owner],
  ] as const)(
    '%s sees all statuses and order identities without write controls',
    async (_name, me) => {
      const calls = setup({ me });
      renderScreen(<Page />);
      const list = within(await screen.findByRole('list', { name: 'Danh sách đơn đặt hàng' }));
      for (const order of orders) expect(list.getByText(order.code)).toBeTruthy();
      for (const status of [
        'Nháp',
        'Đã duyệt',
        'Nhận một phần',
        'Hoàn tất',
        'Đã hủy',
        'Đóng thiếu',
      ])
        expect(list.getByText(status)).toBeTruthy();
      expect(list.getAllByText('3 dòng sản phẩm')).toHaveLength(5);
      expect(list.getAllByText(supplier.name)).toHaveLength(5);
      expect(list.getAllByText(warehouse.name)).toHaveLength(5);
      expect(screen.getByRole('table', { name: 'Danh sách đơn đặt hàng' })).toBeTruthy();
      expect(screen.queryByRole('button', { name: /Tạo|Sửa|Duyệt|Hủy|Đóng|Nhận hàng/ })).toBeNull();
      expect(calls.every((call) => call.method === 'GET')).toBe(true);
      expect(calls.some((call) => call.path.startsWith('/inventory/purchase-orders/'))).toBe(false);
    },
  );

  it('requests the generated list with server limit 50 and no implicit status filter', async () => {
    const calls = setup();
    renderScreen(<Page />);
    await screen.findByRole('list', { name: 'Danh sách đơn đặt hàng' });
    expect(Object.fromEntries(new URLSearchParams(listCalls(calls)[0]!.search))).toEqual({
      limit: '50',
    });
  });

  it('applies status, supplier and warehouse filters and resets the cursor when filters change', async () => {
    const user = userEvent.setup();
    const calls = setup({
      list: (call) =>
        json({
          items: [draft],
          nextCursor: new URLSearchParams(call.search).has('cursor') ? null : 'next',
        }),
    });
    renderScreen(<Page />);
    await screen.findByRole('list', { name: 'Danh sách đơn đặt hàng' });
    await user.selectOptions(screen.getByRole('combobox', { name: 'Trạng thái' }), 'approved');
    await user.selectOptions(screen.getByRole('combobox', { name: 'Nhà cung cấp' }), supplier.id);
    await user.selectOptions(screen.getByRole('combobox', { name: 'Kho' }), warehouse.id);
    await user.click(screen.getByRole('button', { name: 'Áp dụng' }));
    await waitFor(() => expect(listCalls(calls)).toHaveLength(2));
    await user.click(await screen.findByRole('button', { name: 'Xem thêm' }));
    await waitFor(() => expect(listCalls(calls)).toHaveLength(3));
    expect(Object.fromEntries(new URLSearchParams(listCalls(calls)[2]!.search))).toEqual({
      limit: '50',
      status: 'approved',
      supplierId: supplier.id,
      warehouseId: warehouse.id,
      cursor: 'next',
    });
    await user.selectOptions(screen.getByRole('combobox', { name: 'Trạng thái' }), 'completed');
    await user.click(screen.getByRole('button', { name: 'Áp dụng' }));
    await waitFor(() => expect(listCalls(calls)).toHaveLength(4));
    expect(new URLSearchParams(listCalls(calls)[3]!.search).has('cursor')).toBe(false);
    expect(new URLSearchParams(listCalls(calls)[3]!.search).get('status')).toBe('completed');
  });

  it('loads the next cursor once while pending and deduplicates overlapping orders in both layouts', async () => {
    const user = userEvent.setup();
    let release!: (response: Response) => void;
    const calls = setup({
      list: (call) =>
        new URLSearchParams(call.search).has('cursor')
          ? new Promise<Response>((resolve) => {
              release = resolve;
            })
          : json({ items: [draft], nextCursor: 'next' }),
    });
    renderScreen(<Page />);
    const more = await screen.findByRole('button', { name: 'Xem thêm' });
    await user.click(more);
    await screen.findByRole('button', { name: 'Đang tải thêm đơn đặt hàng…' });
    fireEvent.click(more);
    await waitFor(() => expect(listCalls(calls)).toHaveLength(2));
    expect(more.getAttribute('aria-disabled')).toBe('true');
    release(json({ items: [draft, approved], nextCursor: null } satisfies OrderPage));
    await within(orderList()).findByText(approved.code);
    expect(within(orderList()).getAllByRole('listitem')).toHaveLength(2);
    const table = within(screen.getByRole('table', { name: 'Danh sách đơn đặt hàng' }));
    expect(table.getAllByRole('row')).toHaveLength(3);
    expect(screen.queryByRole('button', { name: 'Xem thêm' })).toBeNull();
  });

  it('loads every lookup page, retains archived choices and falls back to referenced IDs', async () => {
    const archivedSupplier = {
      ...supplier,
      id: uid(11),
      name: 'Nhà cung cấp cũ',
      status: 'archived',
      archivedAt: createdAt,
    } satisfies typeof supplier;
    const archivedWarehouse = {
      ...warehouse,
      id: uid(21),
      name: 'Kho cũ',
      status: 'archived',
      archivedAt: createdAt,
    } satisfies typeof warehouse;
    const calls = setup({
      suppliers: (call) =>
        json(
          new URLSearchParams(call.search).has('cursor')
            ? { items: [archivedSupplier], nextCursor: null }
            : { items: [supplier], nextCursor: 'suppliers-2' },
        ),
      warehouses: (call) =>
        json(
          new URLSearchParams(call.search).has('cursor')
            ? { items: [archivedWarehouse], nextCursor: null }
            : { items: [warehouse], nextCursor: 'warehouses-2' },
        ),
      list: () =>
        json({
          items: [
            { ...draft, supplierId: archivedSupplier.id, warehouseId: archivedWarehouse.id },
            { ...approved, supplierId: uid(98), warehouseId: uid(99) },
          ],
          nextCursor: null,
        }),
    });
    renderScreen(<Page />);
    await screen.findByRole('option', { name: 'Nhà cung cấp cũ (đã lưu trữ)' });
    await screen.findByRole('option', { name: 'Kho cũ (đã lưu trữ)' });
    expect(within(orderList()).getByText(archivedSupplier.name)).toBeTruthy();
    expect(within(orderList()).getByText(archivedWarehouse.name)).toBeTruthy();
    expect(within(orderList()).getByText(`Nhà cung cấp · ${uid(98)}`)).toBeTruthy();
    expect(within(orderList()).getByText(`Kho · ${uid(99)}`)).toBeTruthy();
    for (const call of calls.filter(
      (call) =>
        ['/inventory/suppliers', '/inventory/warehouses'].includes(call.path) &&
        new URLSearchParams(call.search).get('limit') === '50',
    ))
      expect(new URLSearchParams(call.search).get('status')).toBe('all');
  });

  it('links to the documented id context and marks the deep-linked order selected', async () => {
    navigation.search = `id=${approved.id}`;
    setup();
    renderScreen(<Page />);
    const list = within(await screen.findByRole('list', { name: 'Danh sách đơn đặt hàng' }));
    const selected = list.getByRole('link', { name: `Chọn đơn ${approved.code}` });
    expect(selected.getAttribute('href')).toBe(`/kho/don-dat-hang?id=${approved.id}`);
    expect(selected.getAttribute('aria-current')).toBe('true');
    expect(
      list.getByRole('link', { name: `Chọn đơn ${draft.code}` }).getAttribute('aria-current'),
    ).toBeNull();
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('retries a failed next page with the same cursor while retaining loaded orders', async () => {
    const user = userEvent.setup();
    let failNext = true;
    const calls = setup({
      list: (call) => {
        if (!new URLSearchParams(call.search).has('cursor'))
          return json({ items: [draft], nextCursor: 'next' } satisfies OrderPage);
        return failNext
          ? problem(503, 'SERVICE_UNAVAILABLE')
          : json({ items: [approved], nextCursor: null } satisfies OrderPage);
      },
    });
    renderScreen(<Page />);
    await user.click(await screen.findByRole('button', { name: 'Xem thêm' }));
    const alert = await screen.findByRole('alert');
    expect(within(orderList()).getByText(draft.code)).toBeTruthy();
    failNext = false;
    await user.click(within(alert).getByRole('button', { name: 'Thử lại' }));
    await within(orderList()).findByText(approved.code);
    expect(listCalls(calls)).toHaveLength(3);
    expect(new URLSearchParams(listCalls(calls)[2]!.search).get('cursor')).toBe('next');
    expect(within(orderList()).getAllByRole('listitem')).toHaveLength(2);
  });

  it('cancels obsolete filter requests and ignores their late response', async () => {
    const user = userEvent.setup();
    let release!: (response: Response) => void;
    const calls = setup({
      list: (call) =>
        new URLSearchParams(call.search).get('status') === 'approved'
          ? new Promise<Response>((resolve) => {
              release = resolve;
            })
          : json({ items: [draft], nextCursor: null } satisfies OrderPage),
    });
    const fetch = globalThis.fetch;
    const requests: Request[] = [];
    vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      requests.push(request);
      return fetch(request);
    });
    renderScreen(<Page />);
    await screen.findByRole('list', { name: 'Danh sách đơn đặt hàng' });
    await user.selectOptions(screen.getByRole('combobox', { name: 'Trạng thái' }), 'approved');
    await user.click(screen.getByRole('button', { name: 'Áp dụng' }));
    await waitFor(() => expect(listCalls(calls)).toHaveLength(2));
    await user.selectOptions(screen.getByRole('combobox', { name: 'Trạng thái' }), 'draft');
    await user.click(screen.getByRole('button', { name: 'Áp dụng' }));
    await screen.findByRole('list', { name: 'Danh sách đơn đặt hàng' });
    expect(
      requests.find((request) => new URL(request.url).searchParams.get('status') === 'approved')
        ?.signal.aborted,
    ).toBe(true);
    await act(async () => {
      release(json({ items: [approved], nextCursor: null } satisfies OrderPage));
    });
    await waitFor(() => expect(within(orderList()).queryByText(approved.code)).toBeNull());
    expect(within(orderList()).getByText(draft.code)).toBeTruthy();
  });

  it('resets filters, cursor and URL selection on identity change and ignores the old response', async () => {
    const user = userEvent.setup();
    let changedIdentity = false;
    let release!: (response: Response) => void;
    function SwitchIdentity() {
      const session = useAuthSession();
      return <button onClick={() => session.establish('next-test-session')}>Đổi phiên</button>;
    }
    navigation.search = `id=${draft.id}`;
    const calls = setup({
      list: (call) => {
        if (changedIdentity)
          return json({ items: [approved], nextCursor: null } satisfies OrderPage);
        if (new URLSearchParams(call.search).has('status'))
          return new Promise<Response>((resolve) => {
            release = resolve;
          });
        return json({ items: [draft], nextCursor: null } satisfies OrderPage);
      },
    });
    renderScreen(
      <>
        <SwitchIdentity />
        <Page />
      </>,
    );
    await screen.findByRole('list', { name: 'Danh sách đơn đặt hàng' });
    await user.selectOptions(screen.getByRole('combobox', { name: 'Trạng thái' }), 'approved');
    await user.click(screen.getByRole('button', { name: 'Áp dụng' }));
    await waitFor(() => expect(listCalls(calls)).toHaveLength(2));
    changedIdentity = true;
    await user.click(screen.getByRole('button', { name: 'Đổi phiên' }));
    await screen.findByRole('list', { name: 'Danh sách đơn đặt hàng' });
    expect(navigation.router.replace).toHaveBeenCalledWith('/kho/don-dat-hang', { scroll: false });
    expect(Object.fromEntries(new URLSearchParams(listCalls(calls).at(-1)!.search))).toEqual({
      limit: '50',
    });
    expect((screen.getByRole('combobox', { name: 'Trạng thái' }) as HTMLSelectElement).value).toBe(
      '',
    );
    await act(async () => {
      release(json({ items: [draft], nextCursor: null } satisfies OrderPage));
    });
    await waitFor(() => expect(within(orderList()).queryByText(draft.code)).toBeNull());
    expect(within(orderList()).getByText(approved.code)).toBeTruthy();
  });

  it('announces loading before rendering the list', async () => {
    let release!: (response: Response) => void;
    const calls = setup({
      list: () =>
        new Promise<Response>((resolve) => {
          release = resolve;
        }),
    });
    renderScreen(<Page />);
    await waitFor(() => expect(listCalls(calls)).toHaveLength(1));
    expect(screen.getByRole('status', { name: 'Đang tải đơn đặt hàng…' })).toBeTruthy();
    expect(screen.queryByText('Chưa có đơn đặt hàng')).toBeNull();
    release(json({ items: [draft], nextCursor: null } satisfies OrderPage));
    await screen.findByRole('list', { name: 'Danh sách đơn đặt hàng' });
  });

  it('renders empty and filtered empty states and clears applied filters', async () => {
    const user = userEvent.setup();
    const calls = setup({ list: () => json({ items: [], nextCursor: null } satisfies OrderPage) });
    renderScreen(<Page />);
    await screen.findByRole('heading', { name: 'Chưa có đơn đặt hàng' });
    await user.selectOptions(screen.getByRole('combobox', { name: 'Trạng thái' }), 'cancelled');
    await user.click(screen.getByRole('button', { name: 'Áp dụng' }));
    await screen.findByRole('heading', { name: 'Không có đơn phù hợp' });
    await user.click(screen.getByRole('button', { name: 'Xóa bộ lọc' }));
    await screen.findByRole('heading', { name: 'Chưa có đơn đặt hàng' });
    expect((screen.getByRole('combobox', { name: 'Trạng thái' }) as HTMLSelectElement).value).toBe(
      '',
    );
    await waitFor(() =>
      expect(new URLSearchParams(listCalls(calls).at(-1)!.search).has('status')).toBe(false),
    );
  });

  it.each(['server', 'network'] as const)(
    'renders a %s request error and retries explicitly',
    async (kind) => {
      const user = userEvent.setup();
      let failed = true;
      const calls = setup({
        list: () => {
          if (!failed) return json({ items: [draft], nextCursor: null } satisfies OrderPage);
          if (kind === 'network') throw new TypeError('Failed to fetch');
          return problem(503, 'SERVICE_UNAVAILABLE');
        },
      });
      renderScreen(<Page />);
      const alert = await screen.findByRole('alert');
      expect(alert.textContent).toContain('Chưa tải được đơn đặt hàng.');
      expect(alert.textContent).toContain('Đã xảy ra lỗi. Vui lòng thử lại.');
      expect(listCalls(calls)).toHaveLength(1);
      failed = false;
      await user.click(within(alert).getByRole('button', { name: 'Thử lại' }));
      await screen.findByRole('list', { name: 'Danh sách đơn đặt hàng' });
      expect(listCalls(calls)).toHaveLength(2);
    },
  );

  it.each([403, 404])(
    'hides previously visible rows after a %s and refreshes access on 403',
    async (status) => {
      let denied = false;
      const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      const calls = setup({
        list: () =>
          denied
            ? problem(status, status === 403 ? 'PERMISSION_DENIED' : 'NOT_FOUND')
            : json({ items: [draft], nextCursor: null } satisfies OrderPage),
      });
      renderScreen(<Page />, client);
      await screen.findByRole('list', { name: 'Danh sách đơn đặt hàng' });
      const meCalls = calls.filter((call) => call.path === '/me').length;
      const gateCalls = calls.filter(
        (call) =>
          call.path === '/inventory/warehouses' &&
          new URLSearchParams(call.search).get('limit') === '1',
      ).length;
      denied = true;
      await client.invalidateQueries({ queryKey: PURCHASE_ORDERS_KEY });
      await screen.findByRole('alert');
      expect(screen.queryByText(draft.code)).toBeNull();
      if (status === 403) {
        await waitFor(() =>
          expect(calls.filter((call) => call.path === '/me').length).toBeGreaterThan(meCalls),
        );
        expect(
          calls.filter(
            (call) =>
              call.path === '/inventory/warehouses' &&
              new URLSearchParams(call.search).get('limit') === '1',
          ).length,
        ).toBeGreaterThan(gateCalls);
      }
    },
  );

  it('opens the selected order detail for a view-only user without making writes', async () => {
    navigation.search = `id=${selectedOrderDetail.id}`;
    const calls = setup({ me: viewer, order: () => json(selectedOrderDetail) });
    renderScreen(<Page />);

    const list = within(await screen.findByRole('list', { name: 'Danh sách đơn đặt hàng' }));
    expect(
      list
        .getByRole('link', { name: `Chọn đơn ${selectedOrderDetail.code}` })
        .getAttribute('aria-current'),
    ).toBe('true');

    await waitFor(() => expect(orderCalls(calls)).toHaveLength(1));
    expect(orderCalls(calls)[0]).toMatchObject({
      method: 'GET',
      path: `/inventory/purchase-orders/${selectedOrderDetail.id}`,
    });
    const detail = within(await screen.findByRole('region', { name: 'Chi tiết đơn đặt hàng' }));
    expect(detail.getByRole('heading', { name: selectedOrderDetail.code })).toBeTruthy();
    expect(detail.getByText('Đã duyệt')).toBeTruthy();
    expect(detail.getByText(selectedOrderDetail.note!)).toBeTruthy();
    expect(detail.getByText(/7(?:[.,]125)?\s*thùng/)).toBeTruthy();
    expect(detail.getByText(/28(?:[.,]500)?/)).toBeTruthy();
    expect(detail.getByText(/3(?:[.,]250)?/)).toBeTruthy();

    expect(calls.every((call) => call.method === 'GET')).toBe(true);
    expect(screen.queryByRole('button', { name: /Tạo|Sửa|Duyệt|Hủy|Đóng|Nhận hàng/ })).toBeNull();
  });
});

describe('purchase-order draft approval', () => {
  beforeEach(() => {
    navigation.search = `id=${draftDetail.id}`;
  });

  it('lets a different manager explicitly approve once with only the current version and refreshes the detail', async () => {
    const updated: OrderDetail = {
      ...draftDetail,
      status: 'approved',
      approvedAt: createdAt,
      approvedBy: manager.user.id,
      version: draftDetail.version + 1,
    };
    let currentDetail = draftDetail;
    const calls = setup({
      me: manager,
      settings: () => json({ ...inventorySettings, requireSecondApprover: true }),
      order: () => json(currentDetail),
      approve: () => {
        currentDetail = updated;
        return json(updated);
      },
    });
    const user = userEvent.setup();
    renderScreen(<Page />);

    const detail = within(await screen.findByRole('region', { name: 'Chi tiết đơn đặt hàng' }));
    await detail.findByRole('heading', { name: draftDetail.code });
    expect(detailCalls(calls, draftDetail.id)).toHaveLength(1);
    expect(approvalCalls(calls, draftDetail.id)).toHaveLength(0);

    await user.click(await detail.findByRole('button', { name: /duyệt/i }));
    await waitFor(() => expect(approvalCalls(calls, draftDetail.id)).toHaveLength(1));
    expect(approvalCalls(calls, draftDetail.id)[0]!.body).toEqual({
      expectedVersion: draftDetail.version,
    } satisfies PurchaseOrderApproval);
    await waitFor(() => expect(detailCalls(calls, draftDetail.id)).toHaveLength(2));
    expect(detailCalls(calls, draftDetail.id)[1]!.method).toBe('GET');
    expect(detail.getByText('Đã duyệt')).toBeTruthy();
  });

  it('explains why the creator cannot approve when a second approver is required', async () => {
    const calls = setup({
      me: creator,
      settings: () => json({ ...inventorySettings, requireSecondApprover: true }),
      order: () => json(draftDetail),
    });
    renderScreen(<Page />);

    const detail = within(await screen.findByRole('region', { name: 'Chi tiết đơn đặt hàng' }));
    expect(await detail.findByText(/Người tạo đơn không được tự duyệt\./i)).toBeTruthy();
    const approve = detail.queryByRole('button', { name: /duyệt/i });
    expect(
      approve === null ||
        (approve as HTMLButtonElement).disabled ||
        approve.getAttribute('aria-disabled') === 'true',
    ).toBe(true);
    expect(approvalCalls(calls, draftDetail.id)).toHaveLength(0);
  });

  it('refreshes approval settings when the creator reopens the selected draft', async () => {
    let settingsRequests = 0;
    const calls = setup({
      me: creator,
      settings: () => {
        settingsRequests += 1;
        return json({
          ...inventorySettings,
          requireSecondApprover: settingsRequests > 1,
        });
      },
      order: () => json(draftDetail),
    });
    const user = userEvent.setup();
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    renderScreen(<ReopenablePurchaseOrderPage />, client);

    const firstDetail = within(
      await screen.findByRole('region', { name: 'Chi tiết đơn đặt hàng' }),
    );
    expect(await firstDetail.findByRole('button', { name: /duyệt/i })).toBeTruthy();
    expect(firstDetail.queryByText('Người tạo đơn không được tự duyệt.')).toBeNull();
    expect(
      calls.filter((call) => call.method === 'GET' && call.path === '/inventory/settings'),
    ).toHaveLength(1);

    await user.click(screen.getByRole('button', { name: 'Close selected purchase order' }));
    await user.click(await screen.findByRole('button', { name: 'Reopen selected purchase order' }));
    const reopenedDetail = within(
      await screen.findByRole('region', { name: 'Chi tiết đơn đặt hàng' }),
    );
    await waitFor(() =>
      expect(
        calls.filter((call) => call.method === 'GET' && call.path === '/inventory/settings'),
      ).toHaveLength(2),
    );
    expect(await reopenedDetail.findByText('Người tạo đơn không được tự duyệt.')).toBeTruthy();
    expect(reopenedDetail.queryByRole('button', { name: /duyệt/i })).toBeNull();
    expect(
      calls.filter((call) => call.method === 'GET' && call.path === '/inventory/settings'),
    ).toHaveLength(2);
    expect(approvalCalls(calls, draftDetail.id)).toHaveLength(0);
  });

  it('fails closed while settings load or fail and retries settings only after an explicit action', async () => {
    let releaseSettings!: (response: Response) => void;
    let settingsAttempts = 0;
    const calls = setup({
      me: manager,
      order: () => json(draftDetail),
      settings: () => {
        settingsAttempts += 1;
        return settingsAttempts === 1
          ? new Promise<Response>((resolve) => {
              releaseSettings = resolve;
            })
          : json(inventorySettings);
      },
    });
    const user = userEvent.setup();
    renderScreen(<Page />);

    const detail = within(await screen.findByRole('region', { name: 'Chi tiết đơn đặt hàng' }));
    await waitFor(() =>
      expect(
        calls.filter((call) => call.method === 'GET' && call.path === '/inventory/settings'),
      ).toHaveLength(1),
    );
    const loadingApproval = detail.queryByRole('button', { name: /duyệt/i });
    expect(
      loadingApproval === null ||
        (loadingApproval as HTMLButtonElement).disabled ||
        loadingApproval.getAttribute('aria-disabled') === 'true',
    ).toBe(true);
    releaseSettings(problem(503, 'SERVICE_UNAVAILABLE'));

    const alert = await screen.findByRole('alert');
    expect(within(alert).getByRole('button', { name: 'Thử lại' })).toBeTruthy();
    const failedApproval = detail.queryByRole('button', { name: /duyệt/i });
    expect(
      failedApproval === null ||
        (failedApproval as HTMLButtonElement).disabled ||
        failedApproval.getAttribute('aria-disabled') === 'true',
    ).toBe(true);
    expect(approvalCalls(calls, draftDetail.id)).toHaveLength(0);

    await user.click(within(alert).getByRole('button', { name: 'Thử lại' }));
    await detail.findByRole('button', { name: /duyệt/i });
    expect(
      calls.filter((call) => call.method === 'GET' && call.path === '/inventory/settings'),
    ).toHaveLength(2);
  });
});

function LegacyApprovalConsumer({ enabled = true }: { enabled?: boolean }) {
  const session = useAuthSession();
  const generation = session.identityGeneration();
  const settings = usePurchaseOrderApprovalSettings(generation, enabled);
  return (
    <>
      <output aria-label="Legacy approval setting" data-generation={generation}>
        {settings.isError
          ? 'unavailable'
          : settings.data
            ? settings.data.requireSecondApprover
              ? 'second approver required'
              : 'self approval allowed'
            : 'loading'}
      </output>
      <button onClick={() => void settings.refetch()}>Retry legacy approval settings</button>
    </>
  );
}

function SettingsAndPurchaseDraft() {
  const [settingsOpen, setSettingsOpen] = useState(false);
  return (
    <>
      <LegacyApprovalConsumer />
      <button onClick={() => setSettingsOpen(true)}>Open inventory settings</button>
      <button onClick={() => setSettingsOpen(false)}>Return to purchase draft</button>
      {settingsOpen ? <SettingsPage /> : <Page />}
    </>
  );
}

describe('configuration save and existing purchase-order consumers', () => {
  beforeEach(() => {
    polyfillDialog();
    navigation.search = `id=${draftDetail.id}`;
  });

  it('updates the warm legacy consumer and forbids creator approval after a real settings save in the same session and QueryClient', async () => {
    const me: Me = { ...creator, permissions: { 'inventory.view': ALL, 'inventory.manage': ALL } };
    let stored = inventorySettings;
    let failSettings = false;
    const calls = setup({
      me,
      order: () => json(draftDetail),
      settings: () => (failSettings ? problem(503, 'SERVICE_UNAVAILABLE') : json(stored)),
      settingsWrite: () => {
        stored = { ...inventorySettings, requireSecondApprover: true, version: 2 };
        return json(stored);
      },
    });
    const user = userEvent.setup();
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    renderScreen(<SettingsAndPurchaseDraft />, client);
    const detail = within(await screen.findByRole('region', { name: 'Chi tiết đơn đặt hàng' }));
    expect(await detail.findByRole('button', { name: /duyệt/i })).toBeTruthy();
    await waitFor(() =>
      expect(screen.getByLabelText('Legacy approval setting').textContent).toBe(
        'self approval allowed',
      ),
    );
    const generation = Number(
      screen.getByLabelText('Legacy approval setting').getAttribute('data-generation'),
    );
    expect(
      client.getQueryData<InventorySettings>(['inventory', 'approval-settings', generation])
        ?.requireSecondApprover,
    ).toBe(false);
    await user.click(screen.getByRole('button', { name: 'Open inventory settings' }));
    const toggle = await screen.findByRole('checkbox', {
      name: /(?:người duyệt thứ hai|người thứ hai|hai người duyệt)/i,
    });
    await user.click(toggle);
    await user.click(screen.getByRole('button', { name: /^Lưu (?:cấu hình|cài đặt)$/i }));
    await waitFor(() => expect(writeCalls(calls)).toHaveLength(1));
    expect(writeCalls(calls)[0]).toEqual({
      method: 'PUT',
      path: '/inventory/settings',
      search: '',
      body: {
        autoDeductEnabled: false,
        expiryAlertDays: 30,
        requireSecondApprover: true,
        expectedVersion: 1,
      },
    });
    await waitFor(() =>
      expect(screen.getByLabelText('Legacy approval setting').textContent).toBe(
        'second approver required',
      ),
    );
    expect(
      client.getQueryData<InventorySettings>(['inventory', 'approval-settings', generation])
        ?.requireSecondApprover,
    ).toBe(true);
    await user.click(screen.getByRole('button', { name: 'Return to purchase draft' }));
    const reopened = within(await screen.findByRole('region', { name: 'Chi tiết đơn đặt hàng' }));
    expect(await reopened.findByText('Người tạo đơn không được tự duyệt.')).toBeTruthy();
    expect(reopened.queryByRole('button', { name: /duyệt/i })).toBeNull();
    expect(approvalCalls(calls, draftDetail.id)).toHaveLength(0);
    failSettings = true;
    await act(async () => {
      await client.invalidateQueries({ queryKey: ['inventory', 'approval-settings', generation] });
    });
    await waitFor(() =>
      expect(screen.getByLabelText('Legacy approval setting').textContent).toBe('unavailable'),
    );
    const approval = reopened.queryByRole('button', { name: /duyệt/i });
    expect(
      approval === null ||
        (approval as HTMLButtonElement).disabled ||
        approval.getAttribute('aria-disabled') === 'true',
    ).toBe(true);
    expect(approvalCalls(calls, draftDetail.id)).toHaveLength(0);
    expect(writeCalls(calls)).toHaveLength(1);
  });

  it('retains enabled/generation signature, terminal errors and explicit retry on the legacy key', async () => {
    let failed = false;
    const calls = setup({
      settings: () => (failed ? problem(503, 'SERVICE_UNAVAILABLE') : json(inventorySettings)),
    });
    function ToggleConsumer() {
      const [enabled, setEnabled] = useState(false);
      return (
        <>
          <button onClick={() => setEnabled((value) => !value)}>Toggle approval consumer</button>
          <LegacyApprovalConsumer enabled={enabled} />
        </>
      );
    }
    const client = new QueryClient({ defaultOptions: { queries: { retry: 3, retryDelay: 0 } } });
    const user = userEvent.setup();
    renderScreen(<ToggleConsumer />, client);
    const reads = () =>
      calls.filter((call) => call.method === 'GET' && call.path === '/inventory/settings');
    expect(reads()).toEqual([]);
    await user.click(screen.getByRole('button', { name: 'Toggle approval consumer' }));
    await waitFor(() =>
      expect(screen.getByLabelText('Legacy approval setting').textContent).toBe(
        'self approval allowed',
      ),
    );
    const generation = Number(
      screen.getByLabelText('Legacy approval setting').getAttribute('data-generation'),
    );
    expect(client.getQueryData(['inventory', 'approval-settings', generation])).toEqual(
      inventorySettings,
    );
    failed = true;
    await user.click(screen.getByRole('button', { name: 'Retry legacy approval settings' }));
    await waitFor(() =>
      expect(screen.getByLabelText('Legacy approval setting').textContent).toBe('unavailable'),
    );
    expect(reads()).toHaveLength(2);
    await user.click(screen.getByRole('button', { name: 'Toggle approval consumer' }));
    await user.click(screen.getByRole('button', { name: 'Toggle approval consumer' }));
    expect(reads()).toHaveLength(2);
    failed = false;
    await user.click(screen.getByRole('button', { name: 'Retry legacy approval settings' }));
    await waitFor(() =>
      expect(screen.getByLabelText('Legacy approval setting').textContent).toBe(
        'self approval allowed',
      ),
    );
    expect(reads()).toHaveLength(3);
    expect(writeCalls(calls)).toEqual([]);
  });

  it('preserves an edited purchase draft when approval settings and order data refetch', async () => {
    let requireSecondApprover = false;
    const calls = setup({
      me: creator,
      order: () => json(draftDetail),
      settings: () => json({ ...inventorySettings, requireSecondApprover }),
    });
    function DraftHost() {
      const [open, setOpen] = useState(true);
      return (
        <>
          <LegacyApprovalConsumer />
          <PurchaseOrderFormDialog open={open} onOpenChange={setOpen} order={draftDetail} />
        </>
      );
    }
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    renderScreen(<DraftHost />, client);
    const form = within(await screen.findByRole('dialog'));
    const note = form.getByRole('textbox', { name: /ghi chú/i }) as HTMLTextAreaElement;
    fireEvent.change(note, { target: { value: 'Nội dung mua hàng đang sửa' } });
    const generation = Number(
      screen.getByLabelText('Legacy approval setting').getAttribute('data-generation'),
    );
    requireSecondApprover = true;
    await act(async () => {
      await client.invalidateQueries({ queryKey: ['inventory', 'approval-settings', generation] });
      await client.invalidateQueries({ queryKey: PURCHASE_ORDERS_KEY });
    });
    await waitFor(() =>
      expect(screen.getByLabelText('Legacy approval setting').textContent).toBe(
        'second approver required',
      ),
    );
    expect(note.value).toBe('Nội dung mua hàng đang sửa');
    expect(screen.getByRole('dialog')).toBeTruthy();
    expect(writeCalls(calls)).toEqual([]);
  });
});

describe('purchase-order cancellation and closing short', () => {
  const actions = [
    {
      action: 'cancel',
      label: /hủy đơn/i,
      confirmation: /xác nhận hủy/i,
      order: draftDetail,
    },
    {
      action: 'close',
      label: /đóng thiếu/i,
      confirmation: /xác nhận đóng/i,
      order: partiallyReceivedDetail,
    },
  ] as const;

  beforeEach(polyfillDialog);

  async function openConfirmation(user: ReturnType<typeof userEvent.setup>, label: RegExp) {
    const detail = within(await screen.findByRole('region', { name: 'Chi tiết đơn đặt hàng' }));
    await user.click(await detail.findByRole('button', { name: label }));
    return within(await screen.findByRole('dialog', { name: label }));
  }

  it.each([draftDetail, approvedDetail])(
    'cancels a selected $status once after explicit confirmation with its current version and refetches detail and list',
    async (order) => {
      navigation.search = `id=${order.id}`;
      const reason = 'Không còn nhu cầu:  đổi kế hoạch mua hàng.';
      const cancelled: OrderDetail = {
        ...order,
        status: 'cancelled',
        cancelReason: reason,
        cancelledAt: createdAt,
        cancelledBy: manager.user.id,
        version: order.version + 1,
      };
      let currentDetail = order;
      let currentListOrder = orders.find((item) => item.id === order.id)!;
      let release!: (response: Response) => void;
      const calls = setup({
        me: manager,
        list: () => json({ items: [currentListOrder], nextCursor: null } satisfies OrderPage),
        order: () => json(currentDetail),
        cancel: () =>
          new Promise<Response>((resolve) => {
            release = resolve;
          }),
      });
      const user = userEvent.setup();
      renderScreen(<Page />);

      const dialog = await openConfirmation(user, /hủy đơn/i);
      if (order.status === 'draft') {
        const detail = within(screen.getByRole('region', { name: 'Chi tiết đơn đặt hàng' }));
        expect(detail.queryByRole('button', { name: /đóng thiếu/i })).toBeNull();
      }
      expect(writeCalls(calls)).toHaveLength(0);
      await user.type(dialog.getByRole('textbox', { name: /lý do/i }), reason);
      expect(writeCalls(calls)).toHaveLength(0);
      const confirm = dialog.getByRole('button', { name: /xác nhận hủy/i });
      fireEvent.click(confirm);
      fireEvent.click(confirm);
      await waitFor(() => expect(writeCalls(calls)).toHaveLength(1));
      expect(writeCalls(calls)).toEqual([
        {
          method: 'POST',
          path: `/inventory/purchase-orders/${order.id}/cancel`,
          search: '',
          body: { reason, expectedVersion: order.version } satisfies PurchaseOrderCancellation,
        },
      ]);
      expect(detailCalls(calls, order.id)).toHaveLength(1);
      expect(listCalls(calls)).toHaveLength(1);

      currentDetail = cancelled;
      currentListOrder = cancelled;
      await act(async () => release(json(cancelled)));
      await waitFor(() => {
        expect(detailCalls(calls, order.id)).toHaveLength(2);
        expect(listCalls(calls)).toHaveLength(2);
      });
      const detail = within(screen.getByRole('region', { name: 'Chi tiết đơn đặt hàng' }));
      expect(await detail.findByText('Đã hủy')).toBeTruthy();
      expect(await within(orderList()).findByText('Đã hủy')).toBeTruthy();
      expect(detail.queryByRole('button', { name: /hủy đơn|đóng thiếu/i })).toBeNull();
      expect(writeCalls(calls)).toHaveLength(1);
    },
  );

  it.each([approvedDetail, partiallyReceivedDetail])(
    'closes a selected $status short once after warning about the remainder and refetches detail and list',
    async (order) => {
      navigation.search = `id=${order.id}`;
      const reason = 'Nhà cung cấp hết hàng; giữ số lượng đã nhận.';
      const closed: OrderDetail = {
        ...order,
        status: 'completed',
        closedShort: true,
        closeReason: reason,
        completedAt: createdAt,
        version: order.version + 1,
      };
      let currentDetail = order;
      let currentListOrder = orders.find((item) => item.id === order.id)!;
      let release!: (response: Response) => void;
      const calls = setup({
        me: manager,
        list: () => json({ items: [currentListOrder], nextCursor: null } satisfies OrderPage),
        order: () => json(currentDetail),
        close: () =>
          new Promise<Response>((resolve) => {
            release = resolve;
          }),
      });
      const user = userEvent.setup();
      renderScreen(<Page />);

      const dialog = await openConfirmation(user, /đóng thiếu/i);
      if (order.status === 'partially_received') {
        const detail = within(screen.getByRole('region', { name: 'Chi tiết đơn đặt hàng' }));
        expect(detail.queryByRole('button', { name: /hủy đơn/i })).toBeNull();
      }
      expect(dialog.getByText(/còn lại.*không.*nhận/i)).toBeTruthy();
      expect(writeCalls(calls)).toHaveLength(0);
      await user.type(dialog.getByRole('textbox', { name: /lý do/i }), reason);
      expect(writeCalls(calls)).toHaveLength(0);
      const confirm = dialog.getByRole('button', { name: /xác nhận đóng/i });
      fireEvent.click(confirm);
      fireEvent.click(confirm);
      await waitFor(() => expect(writeCalls(calls)).toHaveLength(1));
      expect(writeCalls(calls)).toEqual([
        {
          method: 'POST',
          path: `/inventory/purchase-orders/${order.id}/close`,
          search: '',
          body: { reason, expectedVersion: order.version } satisfies PurchaseOrderClose,
        },
      ]);
      expect(detailCalls(calls, order.id)).toHaveLength(1);
      expect(listCalls(calls)).toHaveLength(1);

      currentDetail = closed;
      currentListOrder = closed;
      await act(async () => release(json(closed)));
      await waitFor(() => {
        expect(detailCalls(calls, order.id)).toHaveLength(2);
        expect(listCalls(calls)).toHaveLength(2);
      });
      const detail = within(screen.getByRole('region', { name: 'Chi tiết đơn đặt hàng' }));
      expect(await detail.findByText('Hoàn tất')).toBeTruthy();
      expect(detail.getByText('Đóng thiếu')).toBeTruthy();
      expect(await within(orderList()).findByText('Hoàn tất')).toBeTruthy();
      expect(within(orderList()).getByText('Đóng thiếu')).toBeTruthy();
      expect(detail.queryByRole('button', { name: /hủy đơn|đóng thiếu/i })).toBeNull();
      expect(writeCalls(calls)).toHaveLength(1);
    },
  );

  it.each(actions)(
    '$action requires a labelled native reason, rejects blank and 501 characters, and accepts 500 characters',
    async ({ action, label, confirmation, order }) => {
      navigation.search = `id=${order.id}`;
      const calls = setup({
        me: manager,
        order: () => json(order),
        cancel: () => problem(409, 'VERSION_CONFLICT'),
        close: () => problem(409, 'VERSION_CONFLICT'),
      });
      const user = userEvent.setup();
      renderScreen(<Page />);
      const dialog = await openConfirmation(user, label);
      const reasonInput = dialog.getByRole('textbox', { name: /lý do/i }) as
        HTMLInputElement | HTMLTextAreaElement;
      expect(['INPUT', 'TEXTAREA']).toContain(reasonInput.tagName);

      for (const reason of ['', '   ', 'x'.repeat(501)]) {
        fireEvent.change(reasonInput, { target: { value: reason } });
        await user.click(dialog.getByRole('button', { name: confirmation }));
        expect(writeCalls(calls), `invalid reason length ${reason.length}`).toHaveLength(0);
      }

      const reason = 'x'.repeat(500);
      fireEvent.change(reasonInput, { target: { value: reason } });
      await user.click(dialog.getByRole('button', { name: confirmation }));
      await waitFor(() => expect(writeCalls(calls)).toHaveLength(1));
      expect(writeCalls(calls)[0]).toEqual({
        method: 'POST',
        path: `/inventory/purchase-orders/${order.id}/${action}`,
        search: '',
        body: { reason, expectedVersion: order.version } satisfies PurchaseOrderCancellation &
          PurchaseOrderClose,
      });
    },
  );

  it.each(actions)(
    'dismisses $action confirmation without sending a request even when a reason is filled',
    async ({ label, order }) => {
      navigation.search = `id=${order.id}`;
      const calls = setup({ me: manager, order: () => json(order) });
      const user = userEvent.setup();
      renderScreen(<Page />);
      const dialog = await openConfirmation(user, label);
      await user.type(dialog.getByRole('textbox', { name: /lý do/i }), 'Chưa quyết định.');
      await user.click(dialog.getByRole('button', { name: /^(quay lại|hủy|bỏ qua)$/i }));
      await waitFor(() => expect(screen.queryByRole('dialog', { name: label })).toBeNull());
      expect(writeCalls(calls)).toHaveLength(0);
      expect(detailCalls(calls, order.id)).toHaveLength(1);
      expect(listCalls(calls)).toHaveLength(1);
    },
  );

  describe.each(actions)('$action failure', ({ action, label, confirmation, order }) => {
    it.each([
      [503, 'SERVICE_UNAVAILABLE', 'Đã xảy ra lỗi. Vui lòng thử lại.'],
      [409, 'VERSION_CONFLICT', 'Dữ liệu vừa thay đổi ở nơi khác. Tải lại rồi thử lại.'],
    ] as const)(
      'keeps a %s error and the reason visible without replaying the write on a query refresh',
      async (status, code, message) => {
        navigation.search = `id=${order.id}`;
        const client = new QueryClient({
          defaultOptions: {
            queries: { retry: false },
            mutations: { retry: 3, retryDelay: 0 },
          },
        });
        const calls = setup({
          me: manager,
          order: () => json(order),
          cancel: () => problem(status, code),
          close: () => problem(status, code),
        });
        const user = userEvent.setup();
        renderScreen(<Page />, client);
        const dialog = await openConfirmation(user, label);
        const reason = 'Giữ nguyên lý do đã nhập sau lỗi.';
        await user.type(dialog.getByRole('textbox', { name: /lý do/i }), reason);
        await user.click(dialog.getByRole('button', { name: confirmation }));
        expect((await dialog.findByRole('alert')).textContent).toContain(message);
        expect(writeCalls(calls)).toEqual([
          {
            method: 'POST',
            path: `/inventory/purchase-orders/${order.id}/${action}`,
            search: '',
            body: { reason, expectedVersion: order.version },
          },
        ]);

        const previousReads = detailCalls(calls, order.id).length;
        await act(async () => {
          await client.invalidateQueries({ queryKey: PURCHASE_ORDERS_KEY });
        });
        await waitFor(() =>
          expect(detailCalls(calls, order.id).length).toBeGreaterThan(previousReads),
        );
        expect(dialog.getByRole('alert').textContent).toContain(message);
        expect((dialog.getByRole('textbox', { name: /lý do/i }) as HTMLTextAreaElement).value).toBe(
          reason,
        );
        expect(writeCalls(calls)).toHaveLength(1);
      },
    );
  });

  it.each([orders[3]!, orders[4]!])(
    'keeps a selected $status order read-only for an in-scope manager',
    async (order) => {
      navigation.search = `id=${order.id}`;
      const terminalDetail: OrderDetail = { ...selectedOrderDetail, ...order, lineCount: 1 };
      const calls = setup({ me: manager, order: () => json(terminalDetail) });
      renderScreen(<Page />);
      const detail = within(await screen.findByRole('region', { name: 'Chi tiết đơn đặt hàng' }));
      await detail.findByRole('heading', { name: order.code });
      await screen.findByRole('option', { name: warehouse.name });
      expect(
        detail.queryByRole('button', { name: /Sửa|Duyệt|Hủy đơn|Đóng thiếu|Nhận hàng/i }),
      ).toBeNull();
      expect(screen.queryByRole('dialog')).toBeNull();
      expect(writeCalls(calls)).toHaveLength(0);
    },
  );

  describe.each([
    { name: 'view-only user', me: viewer, receivingWarehouse: warehouse },
    {
      name: 'manager of another branch',
      me: {
        ...manager,
        permissions: {
          'inventory.view': ALL,
          'inventory.manage': { ...BRANCH, branchIds: [uid(3)] },
        },
      } satisfies Me,
      receivingWarehouse: warehouse,
    },
    {
      name: 'branch manager viewing a central warehouse',
      me: manager,
      receivingWarehouse: { ...warehouse, branchId: null, name: 'Kho tổng' },
    },
  ])('$name', ({ me, receivingWarehouse }) => {
    it.each([draftDetail, approvedDetail, partiallyReceivedDetail])(
      'has no write controls or writes for the selected $status order',
      async (order) => {
        navigation.search = `id=${order.id}`;
        const calls = setup({
          me,
          order: () => json(order),
          warehouses: () => json({ items: [receivingWarehouse], nextCursor: null }),
        });
        renderScreen(<Page />);
        const detail = within(await screen.findByRole('region', { name: 'Chi tiết đơn đặt hàng' }));
        await detail.findByRole('heading', { name: order.code });
        await screen.findByRole('option', { name: receivingWarehouse.name });
        expect(
          detail.queryByRole('button', { name: /Sửa|Duyệt|Hủy đơn|Đóng thiếu|Nhận hàng/i }),
        ).toBeNull();
        expect(screen.queryByRole('dialog')).toBeNull();
        expect(writeCalls(calls)).toHaveLength(0);
      },
    );
  });
});

describe('purchase-order receiving', () => {
  beforeEach(polyfillDialog);

  const lotCalls = (calls: Call[]) =>
    calls.filter(
      (call) =>
        call.method === 'GET' &&
        /^\/inventory\/purchase-orders\/[^/]+\/receipt-lot$/.test(call.path),
    );
  const receiptCalls = (calls: Call[]) =>
    calls.filter(
      (call) =>
        call.method === 'POST' && /^\/inventory\/purchase-orders\/[^/]+\/receipts$/.test(call.path),
    );
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

  async function openReceipt(user: ReturnType<typeof userEvent.setup>) {
    const detail = within(await screen.findByRole('region', { name: 'Chi tiết đơn đặt hàng' }));
    await user.click(await detail.findByRole('button', { name: /^nhận hàng$/i }));
    const dialog = within(await screen.findByRole('dialog', { name: /nhận hàng/i }));
    const unit = await dialog.findByRole('combobox', { name: /^đơn vị/i });
    await within(unit).findByRole('option', { name: /chai/ });
    return dialog;
  }

  function receiptFields(dialog: ReturnType<typeof within>, index = 0) {
    return {
      quantity: dialog.getAllByLabelText(/^số lượng/i)[index] as HTMLInputElement,
      unit: dialog.getAllByRole('combobox', { name: /^đơn vị/i })[index] as HTMLSelectElement,
      lot: dialog.getAllByRole('textbox', { name: /^số lô/i })[index] as HTMLInputElement,
      expiry: dialog.getAllByLabelText(/^hạn dùng/i)[index] as HTMLInputElement,
    };
  }

  const submitReceipt = (dialog: ReturnType<typeof within>) =>
    dialog.getByRole('button', { name: /^(xác nhận nhận hàng|nhận hàng|ghi phiếu)$/i });
  const locked = (input: HTMLInputElement | HTMLTextAreaElement) =>
    input.disabled || input.readOnly;

  function captureReceiptRequests() {
    const fetch = globalThis.fetch;
    const requests: Request[] = [];
    vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      if (
        request.method === 'POST' &&
        /^\/api\/inventory\/purchase-orders\/[^/]+\/receipts$/.test(new URL(request.url).pathname)
      )
        requests.push(request.clone());
      return fetch(request);
    });
    return requests;
  }

  function receiptResult(
    order: OrderDetail,
    lines?: PurchaseOrderReceiptResult['document']['lines'],
  ): PurchaseOrderReceiptResult {
    const documentLines = lines ?? [
      {
        id: uid(81),
        lineNo: 1,
        kind: 'receipt' as const,
        warehouseId: order.warehouseId,
        productId: receiptProduct.id,
        enteredQuantity: '0.100',
        enteredUnit: 'thùng',
        unitFactor: '3.000000',
        quantity: '0.300',
        countedQuantity: null,
        lotCode: null,
        expiryDate: null,
        reversesMovementId: null,
      },
    ];
    return {
      order,
      document: {
        id: uid(80),
        code: 'PN-261205-NHAN',
        kind: 'receipt' as const,
        source: 'purchase_receipt',
        warehouseId: order.warehouseId,
        destWarehouseId: null,
        appointmentId: null,
        reversesDocumentId: null,
        reasonCode: null,
        note: null,
        createdAt,
        createdBy: manager.user.id,
        lines: documentLines,
      },
    };
  }

  it.each([
    { me: manager, order: approvedDetail, receivingWarehouse: warehouse, remainder: '28.500' },
    {
      me: manager,
      order: partiallyReceivedDetail,
      receivingWarehouse: warehouse,
      remainder: '25.250',
    },
    {
      me: owner,
      order: approvedDetail,
      receivingWarehouse: { ...warehouse, branchId: null, name: 'Kho tổng' },
      remainder: '28.500',
    },
  ])(
    'opens $order.status receiving in scope with current units and an exact $remainder base remainder',
    async ({ me, order, receivingWarehouse, remainder }) => {
      navigation.search = `id=${order.id}`;
      const calls = setup({
        me,
        order: () => json(order),
        warehouses: () => json({ items: [receivingWarehouse], nextCursor: null }),
      });
      const user = userEvent.setup();
      renderScreen(<Page />);
      const dialog = await openReceipt(user);
      const fields = receiptFields(dialog);
      await within(fields.unit).findByRole('option', { name: /thùng/ });
      expect(within(fields.unit).getByRole('option', { name: /chai/ })).toBeTruthy();
      expect(within(fields.unit).getByRole('option', { name: /hộp/ })).toBeTruthy();
      expect(
        dialog.getByText(new RegExp(`${remainder.replace('.', '[.,]')}\\s*chai`)),
      ).toBeTruthy();
      await user.selectOptions(fields.unit, 'thùng');
      fireEvent.change(fields.quantity, { target: { value: '0,100' } });
      expect(await dialog.findByText(/=\s*0[.,]300\s*chai/)).toBeTruthy();
      const detail = within(screen.getByRole('region', { name: 'Chi tiết đơn đặt hàng' }));
      expect(detail.getByText('4.000')).toBeTruthy();
      expect(lotCalls(calls)).toHaveLength(0);
      expect(writeCalls(calls)).toHaveLength(0);
    },
  );

  it.each([
    { name: 'draft', me: manager, order: draftDetail, receivingWarehouse: warehouse },
    {
      name: 'completed',
      me: manager,
      order: { ...approvedDetail, ...orders[3]!, lines: approvedDetail.lines },
      receivingWarehouse: warehouse,
    },
    {
      name: 'cancelled',
      me: manager,
      order: { ...approvedDetail, ...orders[4]!, lines: approvedDetail.lines },
      receivingWarehouse: warehouse,
    },
    { name: 'view-only', me: viewer, order: approvedDetail, receivingWarehouse: warehouse },
    {
      name: 'other-branch manager',
      me: {
        ...manager,
        permissions: {
          'inventory.view': ALL,
          'inventory.manage': { ...BRANCH, branchIds: [uid(3)] },
        },
      } satisfies Me,
      order: partiallyReceivedDetail,
      receivingWarehouse: warehouse,
    },
    {
      name: 'branch manager at a central receiving warehouse',
      me: manager,
      order: approvedDetail,
      receivingWarehouse: { ...warehouse, branchId: null, name: 'Kho tổng' },
    },
  ])(
    'has no receive control, lookup or write for $name',
    async ({ me, order, receivingWarehouse }) => {
      navigation.search = `id=${order.id}`;
      const calls = setup({
        me,
        order: () => json(order),
        warehouses: () => json({ items: [receivingWarehouse], nextCursor: null }),
      });
      renderScreen(<Page />);
      const detail = within(await screen.findByRole('region', { name: 'Chi tiết đơn đặt hàng' }));
      await detail.findByRole('heading', { name: order.code });
      await screen.findByRole('option', { name: receivingWarehouse.name });
      expect(detail.queryByRole('button', { name: /nhận hàng/i })).toBeNull();
      expect(screen.queryByRole('dialog', { name: /nhận hàng/i })).toBeNull();
      expect(lotCalls(calls)).toHaveLength(0);
      expect(writeCalls(calls)).toHaveLength(0);
    },
  );

  it.each([
    {
      name: 'existing dated lot',
      result: { exists: true, expiryDate: '2027-06-30' },
      isLocked: true,
    },
    {
      name: 'existing lot without expiry',
      result: { exists: true, expiryDate: null },
      isLocked: true,
    },
    { name: 'absent lot', result: { exists: false, expiryDate: null }, isLocked: false },
  ] satisfies { name: string; result: ReceiptLot; isLocked: boolean }[])(
    'looks up the exact selected order/product/code and handles an $name',
    async ({ result, isLocked }) => {
      const order = partiallyReceivedDetail;
      const lotCode = '  Lo-AbC /+  ';
      navigation.search = `id=${order.id}`;
      const calls = setup({
        me: manager,
        order: () => json(order),
        receiptLot: () => json(result),
      });
      const user = userEvent.setup();
      renderScreen(<Page />);
      const dialog = await openReceipt(user);
      const fields = receiptFields(dialog);
      await within(fields.unit).findByRole('option', { name: /chai/ });
      fireEvent.change(fields.lot, { target: { value: '   ' } });
      fireEvent.blur(fields.lot);
      fireEvent.change(fields.lot, { target: { value: '' } });
      fireEvent.blur(fields.lot);
      expect(lotCalls(calls)).toHaveLength(0);
      fireEvent.change(fields.lot, { target: { value: lotCode } });
      fireEvent.blur(fields.lot);
      await waitFor(() => expect(lotCalls(calls)).toHaveLength(1));
      expect(lotCalls(calls)[0]).toMatchObject({
        method: 'GET',
        path: `/inventory/purchase-orders/${order.id}/receipt-lot`,
        body: {},
      });
      expect(Object.fromEntries(new URLSearchParams(lotCalls(calls)[0]!.search))).toEqual({
        productId: order.lines[0]!.productId,
        lotCode,
      } satisfies ReceiptLotQuery);
      await waitFor(() => {
        expect(fields.expiry.value).toBe(result.expiryDate ?? '');
        expect(locked(fields.expiry)).toBe(isLocked);
      });
      expect(fields.lot.value).toBe(lotCode);
      if (!isLocked) {
        fireEvent.change(fields.expiry, { target: { value: '2028-02-29' } });
        expect(fields.expiry.value).toBe('2028-02-29');
      }
      expect(calls.some((call) => call.path.startsWith('/inventory/stock'))).toBe(false);
      expect(writeCalls(calls)).toHaveLength(0);
    },
  );

  it('ignores a late lookup after the row code changes and retains the new editable expiry', async () => {
    navigation.search = `id=${approvedDetail.id}`;
    let release!: (response: Response) => void;
    const calls = setup({
      me: manager,
      order: () => json(approvedDetail),
      receiptLot: (call) =>
        new URLSearchParams(call.search).get('lotCode') === 'OLD'
          ? new Promise<Response>((resolve) => {
              release = resolve;
            })
          : json({ exists: false, expiryDate: null } satisfies ReceiptLot),
    });
    const user = userEvent.setup();
    renderScreen(<Page />);
    const dialog = await openReceipt(user);
    const fields = receiptFields(dialog);
    await user.selectOptions(fields.unit, 'thùng');
    fireEvent.change(fields.quantity, { target: { value: '0,100' } });
    fireEvent.change(fields.lot, { target: { value: 'OLD' } });
    fireEvent.blur(fields.lot);
    await waitFor(() => expect(lotCalls(calls)).toHaveLength(1));
    await user.click(submitReceipt(dialog));
    expect(writeCalls(calls)).toHaveLength(0);
    fireEvent.change(fields.lot, { target: { value: 'new' } });
    fireEvent.blur(fields.lot);
    await waitFor(() => expect(lotCalls(calls)).toHaveLength(2));
    await waitFor(() => expect(locked(fields.expiry)).toBe(false));
    fireEvent.change(fields.expiry, { target: { value: '2028-02-29' } });
    await act(async () =>
      release(json({ exists: true, expiryDate: '2027-01-01' } satisfies ReceiptLot)),
    );
    expect(fields.lot.value).toBe('new');
    expect(fields.expiry.value).toBe('2028-02-29');
    expect(locked(fields.expiry)).toBe(false);
    expect(writeCalls(calls)).toHaveLength(0);
  });

  it('ignores a late lookup for another order even when product and exact code match', async () => {
    navigation.search = `id=${approvedDetail.id}`;
    let release!: (response: Response) => void;
    const calls = setup({
      me: manager,
      order: (call) =>
        json(call.path.endsWith(approvedDetail.id) ? approvedDetail : partiallyReceivedDetail),
      receiptLot: (call) =>
        call.path === `/inventory/purchase-orders/${approvedDetail.id}/receipt-lot`
          ? new Promise<Response>((resolve) => {
              release = resolve;
            })
          : json({ exists: false, expiryDate: null } satisfies ReceiptLot),
    });
    const user = userEvent.setup();
    renderScreen(<ReopenablePurchaseOrderPage />);
    const firstDialog = await openReceipt(user);
    fireEvent.change(receiptFields(firstDialog).lot, { target: { value: 'SAME' } });
    fireEvent.blur(receiptFields(firstDialog).lot);
    await waitFor(() => expect(lotCalls(calls)).toHaveLength(1));
    await user.click(screen.getByRole('button', { name: 'Close selected purchase order' }));
    navigation.search = `id=${partiallyReceivedDetail.id}`;
    await user.click(await screen.findByRole('button', { name: 'Reopen selected purchase order' }));
    const nextDialog = await openReceipt(user);
    const fields = receiptFields(nextDialog);
    fireEvent.change(fields.lot, { target: { value: 'SAME' } });
    fireEvent.blur(fields.lot);
    await waitFor(() => expect(lotCalls(calls)).toHaveLength(2));
    expect(lotCalls(calls)[1]!.path).toBe(
      `/inventory/purchase-orders/${partiallyReceivedDetail.id}/receipt-lot`,
    );
    await waitFor(() => expect(locked(fields.expiry)).toBe(false));
    fireEvent.change(fields.expiry, { target: { value: '2028-02-29' } });
    await act(async () =>
      release(json({ exists: true, expiryDate: '2027-01-01' } satisfies ReceiptLot)),
    );
    expect(fields.expiry.value).toBe('2028-02-29');
    expect(locked(fields.expiry)).toBe(false);
    expect(writeCalls(calls)).toHaveLength(0);
  });

  it('posts split lots for one order line with decimal strings, a valid key, and refreshes detail and list', async () => {
    const order = partiallyReceivedDetail;
    navigation.search = `id=${order.id}`;
    const firstLot = '  Lo-AbC /+  ';
    const secondLot = '  lo-abc /+  ';
    const note = 'Nhận hai lô:  giữ nguyên mã và đơn vị.';
    const received: OrderDetail = {
      ...order,
      version: order.version + 1,
      lines: order.lines.map((line) => ({ ...line, receivedQuantity: '4.150' })),
    };
    let currentDetail = order;
    let release!: (response: Response) => void;
    const calls = setup({
      me: manager,
      list: () => json({ items: [currentDetail], nextCursor: null } satisfies OrderPage),
      order: () => json(currentDetail),
      receiptLot: (call) =>
        json({
          exists: new URLSearchParams(call.search).get('lotCode') === firstLot,
          expiryDate:
            new URLSearchParams(call.search).get('lotCode') === firstLot ? '2027-06-30' : null,
        } satisfies ReceiptLot),
      receipt: () =>
        new Promise<Response>((resolve) => {
          release = resolve;
        }),
    });
    const requests = captureReceiptRequests();
    const user = userEvent.setup();
    renderScreen(<Page />);
    const dialog = await openReceipt(user);
    const first = receiptFields(dialog);
    await user.selectOptions(first.unit, 'thùng');
    fireEvent.change(first.quantity, { target: { value: '0,100' } });
    fireEvent.change(first.lot, { target: { value: firstLot } });
    fireEvent.blur(first.lot);
    await waitFor(() => expect(first.expiry.value).toBe('2027-06-30'));
    await user.click(dialog.getByRole('button', { name: /thêm (dòng|lô)/i }));
    const second = receiptFields(dialog, 1);
    await user.selectOptions(second.unit, 'thùng');
    fireEvent.change(second.quantity, { target: { value: '0,200' } });
    fireEvent.change(second.lot, { target: { value: secondLot } });
    fireEvent.blur(second.lot);
    await waitFor(() => expect(lotCalls(calls)).toHaveLength(2));
    await waitFor(() => expect(locked(second.expiry)).toBe(false));
    fireEvent.change(second.expiry, { target: { value: '2028-02-29' } });
    await user.type(dialog.getByRole('textbox', { name: /ghi chú/i }), note);
    expect(dialog.getByText(/=\s*0[.,]300\s*chai/)).toBeTruthy();
    expect(dialog.getByText(/=\s*0[.,]600\s*chai/)).toBeTruthy();
    const body: PurchaseOrderReceipt = {
      lines: [
        {
          lineId: order.lines[0]!.id,
          enteredUnit: 'thùng',
          enteredQuantity: '0.100',
          lotCode: firstLot,
          expiryDate: '2027-06-30',
        },
        {
          lineId: order.lines[0]!.id,
          enteredUnit: 'thùng',
          enteredQuantity: '0.200',
          lotCode: secondLot,
          expiryDate: '2028-02-29',
        },
      ],
      note,
    };
    const confirm = submitReceipt(dialog);
    fireEvent.click(confirm);
    fireEvent.click(confirm);
    await waitFor(() => expect(receiptCalls(calls)).toHaveLength(1));
    expect(writeCalls(calls)).toEqual([
      { method: 'POST', path: `/inventory/purchase-orders/${order.id}/receipts`, search: '', body },
    ]);
    expect(requests).toHaveLength(1);
    expect(requests[0]!.headers.get('Idempotency-Key')).toMatch(uuid);
    expect(await requests[0]!.json()).toEqual(body);
    expect(detailCalls(calls, order.id)).toHaveLength(1);
    expect(listCalls(calls)).toHaveLength(1);

    currentDetail = received;
    const movements = body.lines.map((line, index) => ({
      id: uid(81 + index),
      lineNo: index + 1,
      kind: 'receipt' as const,
      warehouseId: order.warehouseId,
      productId: order.lines[0]!.productId,
      enteredQuantity: line.enteredQuantity,
      enteredUnit: line.enteredUnit,
      unitFactor: '3.000000',
      quantity: index === 0 ? '0.300' : '0.600',
      countedQuantity: null,
      lotCode: line.lotCode!,
      expiryDate: line.expiryDate!,
      reversesMovementId: null,
    }));
    const result = receiptResult(received, movements);
    result.document.note = note;
    await act(async () => release(json(result, 201)));
    await waitFor(() => {
      expect(detailCalls(calls, order.id)).toHaveLength(2);
      expect(listCalls(calls)).toHaveLength(2);
    });
    const detail = within(screen.getByRole('region', { name: 'Chi tiết đơn đặt hàng' }));
    expect(await detail.findByText('4.150')).toBeTruthy();
    expect(detail.getByText('Nhận một phần')).toBeTruthy();
    expect(within(orderList()).getByText('Nhận một phần')).toBeTruthy();
    expect((await screen.findAllByText(/PN-261205-NHAN/)).length).toBeGreaterThan(0);
    expect(writeCalls(calls)).toHaveLength(1);
  });

  it.each([
    { name: 'zero', quantity: '0', unit: 'thùng' },
    { name: 'four decimal places', quantity: '0,1001', unit: 'thùng' },
    { name: 'inexact base precision', quantity: '0,011', unit: 'hộp' },
    { name: 'over-receipt by 0.001 base units', quantity: '8,417', unit: 'thùng' },
  ])(
    'rejects $name locally and allows a corrected decimal quantity',
    async ({ quantity, unit }) => {
      navigation.search = `id=${partiallyReceivedDetail.id}`;
      const calls = setup({
        me: manager,
        order: () => json(partiallyReceivedDetail),
        receipt: () => problem(409, 'RECEIVE_EXCEEDS_ORDERED'),
      });
      const user = userEvent.setup();
      renderScreen(<Page />);
      const dialog = await openReceipt(user);
      const fields = receiptFields(dialog);
      await user.selectOptions(fields.unit, unit);
      fireEvent.change(fields.quantity, { target: { value: quantity } });
      await user.click(submitReceipt(dialog));
      expect((await dialog.findAllByRole('alert')).length).toBeGreaterThan(0);
      expect(writeCalls(calls)).toHaveLength(0);
      await user.selectOptions(fields.unit, 'thùng');
      fireEvent.change(fields.quantity, { target: { value: '6,500' } });
      await user.click(submitReceipt(dialog));
      await waitFor(() => expect(receiptCalls(calls)).toHaveLength(1));
      expect(receiptCalls(calls)[0]!.body).toEqual({
        lines: [
          {
            lineId: partiallyReceivedDetail.lines[0]!.id,
            enteredUnit: 'thùng',
            enteredQuantity: '6.500',
          },
        ],
      } satisfies PurchaseOrderReceipt);
    },
  );

  it('rejects combined split-lot overage by 0.001 even when each row fits the remainder', async () => {
    const order = partiallyReceivedDetail;
    navigation.search = `id=${order.id}`;
    const calls = setup({
      me: manager,
      order: () => json(order),
      receiptLot: () => json({ exists: true, expiryDate: null } satisfies ReceiptLot),
      receipt: () => problem(409, 'RECEIVE_EXCEEDS_ORDERED'),
    });
    const user = userEvent.setup();
    renderScreen(<Page />);
    const dialog = await openReceipt(user);
    const first = receiptFields(dialog);
    await user.selectOptions(first.unit, 'thùng');
    fireEvent.change(first.quantity, { target: { value: '8,000' } });
    fireEvent.change(first.lot, { target: { value: 'SPLIT-A' } });
    fireEvent.blur(first.lot);
    await waitFor(() => expect(locked(first.expiry)).toBe(true));
    await user.click(dialog.getByRole('button', { name: /thêm (dòng|lô)/i }));
    const second = receiptFields(dialog, 1);
    await user.selectOptions(second.unit, 'thùng');
    fireEvent.change(second.quantity, { target: { value: '0,417' } });
    fireEvent.change(second.lot, { target: { value: 'SPLIT-B' } });
    fireEvent.blur(second.lot);
    await waitFor(() => expect(locked(second.expiry)).toBe(true));
    await user.click(submitReceipt(dialog));
    expect((await dialog.findAllByRole('alert')).length).toBeGreaterThan(0);
    expect(writeCalls(calls)).toHaveLength(0);
    fireEvent.change(second.quantity, { target: { value: '0,416' } });
    await user.click(submitReceipt(dialog));
    await waitFor(() => expect(receiptCalls(calls)).toHaveLength(1));
    expect(receiptCalls(calls)[0]!.body).toEqual({
      lines: [
        {
          lineId: order.lines[0]!.id,
          enteredUnit: 'thùng',
          enteredQuantity: '8.000',
          lotCode: 'SPLIT-A',
        },
        {
          lineId: order.lines[0]!.id,
          enteredUnit: 'thùng',
          enteredQuantity: '0.416',
          lotCode: 'SPLIT-B',
        },
      ],
    } satisfies PurchaseOrderReceipt);
  });

  it('rejects duplicate product/lot pairs but accepts case-sensitive distinct lot codes on one line', async () => {
    const order = approvedDetail;
    navigation.search = `id=${order.id}`;
    const calls = setup({
      me: manager,
      order: () => json(order),
      receiptLot: () => json({ exists: true, expiryDate: null } satisfies ReceiptLot),
      receipt: () => problem(409, 'LOT_EXPIRY_MISMATCH'),
    });
    const user = userEvent.setup();
    renderScreen(<Page />);
    const dialog = await openReceipt(user);
    const first = receiptFields(dialog);
    await user.selectOptions(first.unit, 'thùng');
    fireEvent.change(first.quantity, { target: { value: '0,100' } });
    fireEvent.change(first.lot, { target: { value: 'LOT-A' } });
    fireEvent.blur(first.lot);
    await waitFor(() => expect(locked(first.expiry)).toBe(true));
    await user.click(dialog.getByRole('button', { name: /thêm (dòng|lô)/i }));
    const second = receiptFields(dialog, 1);
    await user.selectOptions(second.unit, 'thùng');
    fireEvent.change(second.quantity, { target: { value: '0,200' } });
    fireEvent.change(second.lot, { target: { value: 'LOT-A' } });
    fireEvent.blur(second.lot);
    await waitFor(() => expect(locked(second.expiry)).toBe(true));
    await user.click(submitReceipt(dialog));
    expect((await dialog.findAllByRole('alert')).length).toBeGreaterThan(0);
    expect(writeCalls(calls)).toHaveLength(0);
    fireEvent.change(second.lot, { target: { value: 'lot-a' } });
    fireEvent.blur(second.lot);
    await waitFor(() =>
      expect(
        lotCalls(calls).some((call) => new URLSearchParams(call.search).get('lotCode') === 'lot-a'),
      ).toBe(true),
    );
    await waitFor(() => expect(locked(second.expiry)).toBe(true));
    await user.click(submitReceipt(dialog));
    await waitFor(() => expect(receiptCalls(calls)).toHaveLength(1));
    expect(receiptCalls(calls)[0]!.body).toEqual({
      lines: [
        {
          lineId: order.lines[0]!.id,
          enteredUnit: 'thùng',
          enteredQuantity: '0.100',
          lotCode: 'LOT-A',
        },
        {
          lineId: order.lines[0]!.id,
          enteredUnit: 'thùng',
          enteredQuantity: '0.200',
          lotCode: 'lot-a',
        },
      ],
    } satisfies PurchaseOrderReceipt);
    expect(first.quantity.value).toBe('0,100');
    expect(second.quantity.value).toBe('0,200');
    expect(second.lot.value).toBe('lot-a');
  });

  it('rejects expiry without a lot and sends it only after an exact absent-lot lookup', async () => {
    const order = approvedDetail;
    navigation.search = `id=${order.id}`;
    const calls = setup({
      me: manager,
      order: () => json(order),
      receipt: () => problem(409, 'LOT_EXPIRY_MISMATCH'),
    });
    const user = userEvent.setup();
    renderScreen(<Page />);
    const dialog = await openReceipt(user);
    const fields = receiptFields(dialog);
    await user.selectOptions(fields.unit, 'thùng');
    fireEvent.change(fields.quantity, { target: { value: '0,100' } });
    fireEvent.change(fields.expiry, { target: { value: '2028-02-29' } });
    await user.click(submitReceipt(dialog));
    expect((await dialog.findAllByRole('alert')).length).toBeGreaterThan(0);
    expect(lotCalls(calls)).toHaveLength(0);
    expect(writeCalls(calls)).toHaveLength(0);
    fireEvent.change(fields.lot, { target: { value: 'NEW-LOT' } });
    fireEvent.blur(fields.lot);
    await waitFor(() => expect(lotCalls(calls)).toHaveLength(1));
    await waitFor(() => expect(locked(fields.expiry)).toBe(false));
    fireEvent.change(fields.expiry, { target: { value: '2028-02-29' } });
    await user.click(submitReceipt(dialog));
    await waitFor(() => expect(receiptCalls(calls)).toHaveLength(1));
    expect(receiptCalls(calls)[0]!.body).toEqual({
      lines: [
        {
          lineId: order.lines[0]!.id,
          enteredUnit: 'thùng',
          enteredQuantity: '0.100',
          lotCode: 'NEW-LOT',
          expiryDate: '2028-02-29',
        },
      ],
    } satisfies PurchaseOrderReceipt);
  });

  it('converts 0.290 of a current factor-100 unit exactly and permits receiving the full 29.000 remainder', async () => {
    const order: OrderDetail = {
      ...approvedDetail,
      lines: approvedDetail.lines.map((line) => ({
        ...line,
        orderedEnteredQuantity: '7.250',
        orderedQuantity: '29.000',
      })),
    };
    navigation.search = `id=${order.id}`;
    const calls = setup({
      me: manager,
      order: () => json(order),
      receipt: () => problem(409, 'RECEIVE_EXCEEDS_ORDERED'),
    });
    const user = userEvent.setup();
    renderScreen(<Page />);
    const dialog = await openReceipt(user);
    const fields = receiptFields(dialog);
    await user.selectOptions(fields.unit, 'kiện');
    fireEvent.change(fields.quantity, { target: { value: '0,290' } });
    expect(await dialog.findByText(/=\s*29[.,]000\s*chai/)).toBeTruthy();
    await user.click(submitReceipt(dialog));
    await waitFor(() => expect(receiptCalls(calls)).toHaveLength(1));
    expect(receiptCalls(calls)[0]!.body).toEqual({
      lines: [{ lineId: order.lines[0]!.id, enteredUnit: 'kiện', enteredQuantity: '0.290' }],
    } satisfies PurchaseOrderReceipt);
  });

  it.each(['network', '503'] as const)(
    'freezes an uncertain %s body/key and edits, never auto-replays, and explicitly retries the same pair',
    async (failure) => {
      const order = approvedDetail;
      navigation.search = `id=${order.id}`;
      const received: OrderDetail = {
        ...order,
        status: 'partially_received',
        version: order.version + 1,
        lines: order.lines.map((line) => ({ ...line, receivedQuantity: '0.300' })),
      };
      let currentDetail = order;
      let attempts = 0;
      let release!: (response: Response) => void;
      const calls = setup({
        me: manager,
        order: () => json(currentDetail),
        receipt: () => {
          attempts += 1;
          if (attempts === 1) {
            if (failure === 'network') throw new TypeError('Failed to fetch');
            return problem(503, 'SERVICE_UNAVAILABLE');
          }
          return new Promise<Response>((resolve) => {
            release = resolve;
          });
        },
      });
      const requests = captureReceiptRequests();
      const client = new QueryClient({
        defaultOptions: { queries: { retry: false }, mutations: { retry: 3, retryDelay: 0 } },
      });
      const user = userEvent.setup();
      renderScreen(<Page />, client);
      const dialog = await openReceipt(user);
      const fields = receiptFields(dialog);
      await user.selectOptions(fields.unit, 'thùng');
      fireEvent.change(fields.quantity, { target: { value: '0,100' } });
      const note = dialog.getByRole('textbox', { name: /ghi chú/i }) as HTMLTextAreaElement;
      await user.type(note, 'Giữ nguyên phiếu khi chưa rõ kết quả.');
      await user.click(submitReceipt(dialog));
      await dialog.findByRole('alert');
      expect(receiptCalls(calls)).toHaveLength(1);
      expect(requests).toHaveLength(1);
      const originalBody = await requests[0]!.text();
      const originalKey = requests[0]!.headers.get('Idempotency-Key');
      expect(originalKey).toMatch(uuid);
      expect(JSON.parse(originalBody)).toEqual({
        lines: [{ lineId: order.lines[0]!.id, enteredUnit: 'thùng', enteredQuantity: '0.100' }],
        note: 'Giữ nguyên phiếu khi chưa rõ kết quả.',
      } satisfies PurchaseOrderReceipt);
      expect(locked(fields.quantity)).toBe(true);
      expect(fields.unit.disabled).toBe(true);
      expect(locked(fields.lot)).toBe(true);
      expect(locked(fields.expiry)).toBe(true);
      expect(locked(note)).toBe(true);
      const add = dialog.getByRole('button', { name: /thêm (dòng|lô)/i });
      expect(
        (add as HTMLButtonElement).disabled || add.getAttribute('aria-disabled') === 'true',
      ).toBe(true);
      await user.type(fields.quantity, '999');
      await user.type(note, ' thay đổi');
      expect(fields.quantity.value).toBe('0,100');
      expect(note.value).toBe('Giữ nguyên phiếu khi chưa rõ kết quả.');
      await user.click(add);
      for (const remove of dialog.queryAllByRole('button', { name: /^xóa (dòng|lô)/i })) {
        expect(
          (remove as HTMLButtonElement).disabled || remove.getAttribute('aria-disabled') === 'true',
        ).toBe(true);
        await user.click(remove);
      }
      expect(dialog.getAllByRole('textbox', { name: /^số lượng/i })).toHaveLength(1);

      const previousReads = detailCalls(calls, order.id).length;
      await act(async () => {
        await client.invalidateQueries({ queryKey: PURCHASE_ORDERS_KEY });
        window.dispatchEvent(new Event('focus'));
        window.dispatchEvent(new Event('online'));
      });
      await waitFor(() =>
        expect(detailCalls(calls, order.id).length).toBeGreaterThan(previousReads),
      );
      expect(receiptCalls(calls)).toHaveLength(1);
      expect(locked(fields.quantity)).toBe(true);
      expect(note.value).toBe('Giữ nguyên phiếu khi chưa rõ kết quả.');
      const retry = dialog.getByRole('button', { name: /thử lại/i });
      fireEvent.click(retry);
      fireEvent.click(retry);
      await waitFor(() => expect(receiptCalls(calls)).toHaveLength(2));
      expect(requests).toHaveLength(2);
      expect(requests[1]!.headers.get('Idempotency-Key')).toBe(originalKey);
      expect(await requests[1]!.text()).toBe(originalBody);
      expect(receiptCalls(calls)[1]).toEqual(receiptCalls(calls)[0]);
      currentDetail = received;
      const result = receiptResult(received);
      result.document.note = 'Giữ nguyên phiếu khi chưa rõ kết quả.';
      await act(async () => release(json(result)));
      const detail = within(screen.getByRole('region', { name: 'Chi tiết đơn đặt hàng' }));
      expect(await detail.findByText('0.300')).toBeTruthy();
      expect(writeCalls(calls)).toHaveLength(2);
    },
  );

  it('keeps an uncertain receipt frozen after a 403 retry until the same receipt succeeds', async () => {
    const order = approvedDetail;
    navigation.search = `id=${order.id}`;
    const noteText = 'Giữ nguyên phiếu khi quyền vừa được kiểm tra lại.';
    const body: PurchaseOrderReceipt = {
      lines: [
        {
          lineId: order.lines[0]!.id,
          enteredUnit: 'thùng',
          enteredQuantity: '0.100',
        },
        {
          lineId: order.lines[0]!.id,
          enteredUnit: 'thùng',
          enteredQuantity: '0.100',
          lotCode: 'LOT-B',
        },
      ],
      note: noteText,
    };
    const received: OrderDetail = {
      ...order,
      status: 'partially_received',
      version: order.version + 1,
      lines: order.lines.map((line) => ({ ...line, receivedQuantity: '0.600' })),
    };
    const movements: PurchaseOrderReceiptResult['document']['lines'] = body.lines.map(
      (line, index) => ({
        id: uid(81 + index),
        lineNo: index + 1,
        kind: 'receipt' as const,
        warehouseId: order.warehouseId,
        productId: order.lines[0]!.productId,
        enteredQuantity: line.enteredQuantity,
        enteredUnit: line.enteredUnit,
        unitFactor: '3.000000',
        quantity: '0.300',
        countedQuantity: null,
        lotCode: line.lotCode ?? null,
        expiryDate: line.expiryDate ?? null,
        reversesMovementId: null,
      }),
    );
    let currentDetail = order;
    let currentListOrder = { ...orders.find((item) => item.id === order.id)! };
    let attempts = 0;
    const calls = setup({
      me: manager,
      list: () => json({ items: [currentListOrder], nextCursor: null } satisfies OrderPage),
      order: () => json(currentDetail),
      receiptLot: () => json({ exists: false, expiryDate: null } satisfies ReceiptLot),
      receipt: () => {
        attempts += 1;
        if (attempts === 1) throw new TypeError('Failed to fetch');
        if (attempts === 2) return problem(403, 'PERMISSION_DENIED');
        currentDetail = received;
        currentListOrder = { ...currentListOrder, status: 'partially_received' };
        const result = receiptResult(received, movements);
        result.document.note = noteText;
        return json(result);
      },
    });
    const requests = captureReceiptRequests();
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: 3, retryDelay: 0 } },
    });
    const user = userEvent.setup();
    renderScreen(<Page />, client);

    const dialog = await openReceipt(user);
    const first = receiptFields(dialog);
    await user.selectOptions(first.unit, 'thùng');
    fireEvent.change(first.quantity, { target: { value: '0,100' } });
    await user.click(dialog.getByRole('button', { name: /thêm (dòng|lô)/i }));
    const second = receiptFields(dialog, 1);
    await user.selectOptions(second.unit, 'thùng');
    fireEvent.change(second.quantity, { target: { value: '0,100' } });
    fireEvent.change(second.lot, { target: { value: 'LOT-B' } });
    fireEvent.blur(second.lot);
    await waitFor(() => expect(lotCalls(calls)).toHaveLength(1));
    await waitFor(() => expect(locked(second.expiry)).toBe(false));
    await user.type(dialog.getByRole('textbox', { name: /ghi chú/i }), noteText);
    await user.click(submitReceipt(dialog));

    await dialog.findByRole('alert');
    expect(receiptCalls(calls)).toHaveLength(1);
    expect(requests).toHaveLength(1);
    const originalBody = await requests[0]!.text();
    const originalKey = requests[0]!.headers.get('Idempotency-Key');
    expect(originalKey).toMatch(uuid);
    expect(JSON.parse(originalBody)).toEqual(body);
    expect(receiptCalls(calls)[0]!.body).toEqual(body);

    const meReads = calls.filter((call) => call.path === '/me').length;
    await user.click(dialog.getByRole('button', { name: /thử lại/i }));
    await waitFor(() => expect(receiptCalls(calls)).toHaveLength(2));
    expect(requests).toHaveLength(2);
    expect(requests[1]!.headers.get('Idempotency-Key')).toBe(originalKey);
    expect(await requests[1]!.text()).toBe(originalBody);

    await waitFor(() =>
      expect(calls.filter((call) => call.path === '/me').length).toBeGreaterThan(meReads),
    );
    const previousReads = detailCalls(calls, order.id).length;
    await act(async () => {
      await client.invalidateQueries({ queryKey: PURCHASE_ORDERS_KEY });
      window.dispatchEvent(new Event('focus'));
      window.dispatchEvent(new Event('online'));
    });
    await waitFor(() => expect(detailCalls(calls, order.id).length).toBeGreaterThan(previousReads));
    expect(receiptCalls(calls)).toHaveLength(2);
    expect(requests).toHaveLength(2);

    const retry = dialog.getByRole('button', { name: /thử lại/i });
    expect((retry as HTMLButtonElement).disabled).toBe(false);
    expect(
      dialog.queryByRole('button', {
        name: /^(xác nhận nhận hàng|nhận hàng|ghi phiếu)$/i,
      }),
    ).toBeNull();
    const note = dialog.getByRole('textbox', { name: /ghi chú/i }) as HTMLInputElement;
    expect(locked(first.quantity)).toBe(true);
    expect(first.unit.disabled).toBe(true);
    expect(locked(first.lot)).toBe(true);
    expect(locked(first.expiry)).toBe(true);
    expect(locked(second.quantity)).toBe(true);
    expect(second.unit.disabled).toBe(true);
    expect(locked(second.lot)).toBe(true);
    expect(locked(second.expiry)).toBe(true);
    expect(locked(note)).toBe(true);
    expect(note.value).toBe(noteText);
    const add = dialog.getByRole('button', { name: /thêm (dòng|lô)/i });
    expect((add as HTMLButtonElement).disabled).toBe(true);
    const removeButtons = dialog.getAllByRole('button', { name: /^xóa (dòng|lô)/i });
    expect(removeButtons).toHaveLength(2);
    for (const remove of removeButtons) {
      expect((remove as HTMLButtonElement).disabled).toBe(true);
      await user.click(remove);
    }
    await user.click(add);
    await user.type(first.quantity, '999');
    await user.type(note, ' altered');
    expect(dialog.getAllByRole('textbox', { name: /^số lượng/i })).toHaveLength(2);
    expect(first.quantity.value).toBe('0,100');
    expect(note.value).toBe(noteText);
    expect(receiptCalls(calls)).toHaveLength(2);

    const readsBeforeSuccess = detailCalls(calls, order.id).length;
    const listsBeforeSuccess = listCalls(calls).length;
    await user.click(retry);
    await waitFor(() => expect(receiptCalls(calls)).toHaveLength(3));
    expect(requests).toHaveLength(3);
    expect(requests[2]!.headers.get('Idempotency-Key')).toBe(originalKey);
    expect(await requests[2]!.text()).toBe(originalBody);
    expect(receiptCalls(calls)[2]).toEqual(receiptCalls(calls)[0]);

    await waitFor(() => expect(screen.queryByRole('dialog', { name: /nhận hàng/i })).toBeNull());
    await waitFor(() => {
      expect(detailCalls(calls, order.id).length).toBeGreaterThan(readsBeforeSuccess);
      expect(listCalls(calls).length).toBeGreaterThan(listsBeforeSuccess);
    });
    const detail = within(screen.getByRole('region', { name: 'Chi tiết đơn đặt hàng' }));
    expect(await detail.findByText('0.600')).toBeTruthy();
    expect(detail.getByText('Nhận một phần')).toBeTruthy();
    expect(await within(orderList()).findByText('Nhận một phần')).toBeTruthy();
    expect((await screen.findAllByText(/PN-261205-NHAN/)).length).toBeGreaterThan(0);
    expect(writeCalls(calls)).toHaveLength(3);
  });
});
