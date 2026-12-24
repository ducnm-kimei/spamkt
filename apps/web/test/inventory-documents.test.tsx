// @vitest-environment jsdom
import type { StockDocument } from '@spamkt/shared';
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Page from '../app/(main)/(app)/kho/phieu/page';
import type { Me } from '../lib/auth/use-me';
import { canReverseDocument, creatorKey } from '../lib/inventory/documents';
import type { Warehouse } from '../lib/inventory/warehouses';
import type { Product } from '../lib/inventory/products';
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

vi.mock('next/navigation', () => ({ usePathname: () => '/kho/phieu' }));

const ALL = { all: true, branchIds: [], assigned: false, own: false };
const owner: Me = {
  ...ownerMe,
  memberships: [{ branch: null, role: { ...ownerMe.memberships[0]!.role, systemKey: 'owner' } }],
  permissions: { 'inventory.view': ALL, 'inventory.manage': ALL },
};
const viewer: Me = { ...owner, permissions: { 'inventory.view': ALL } };
const manager: Me = {
  ...owner,
  isOwner: false,
  permissions: {
    'inventory.view': ALL,
    'inventory.manage': { ...ALL, all: false, branchIds: [uid(2)] },
  },
};
const warehouses: Warehouse[] = [uid(2), uid(3), null].map((branchId, i) => ({
  id: uid(20 + i),
  branchId,
  name: ['Kho Q1', 'Kho Q3', 'Kho trung tâm'][i]!,
  status: 'active',
  archivedAt: null,
  isDefault: false,
  version: 1,
  createdAt: '2026-12-01T00:00:00Z',
  updatedAt: '2026-12-01T00:00:00Z',
}));
const warehouseMap = new Map(warehouses.map((w) => [w.id.toLowerCase(), w]));
const receipt: StockDocument = {
  id: uid(40),
  code: 'PN-261201-AAAA',
  kind: 'receipt',
  source: 'manual',
  warehouseId: uid(20),
  destWarehouseId: null,
  createdBy: owner.user.id,
  createdAt: '2026-12-01T00:00:00Z',
  note: 'Nhập vật tư',
  appointmentId: null,
  reasonCode: null,
  reversesDocumentId: null,
  lines: [
    {
      id: uid(50),
      lineNo: 1,
      kind: 'receipt',
      warehouseId: uid(20),
      productId: uid(60),
      quantity: '15.000',
      enteredQuantity: '1.500',
      enteredUnit: 'hộp',
      unitFactor: '10.000000',
      lotCode: 'LO-01',
      expiryDate: '2027-12-01',
      countedQuantity: null,
      reversesMovementId: null,
    },
  ],
};
const transfer: StockDocument = {
  ...receipt,
  id: uid(41),
  code: 'CK-261201-BBBB',
  kind: 'transfer',
  destWarehouseId: uid(21),
  createdBy: uid(4),
  lines: [
    { ...receipt.lines[0]!, kind: 'transfer_out', quantity: '-15.000' },
    { ...receipt.lines[0]!, id: uid(51), lineNo: 2, warehouseId: uid(21), kind: 'transfer_in' },
  ],
};
const reversal: StockDocument = {
  ...receipt,
  id: uid(42),
  code: 'DP-261201-CCCC',
  kind: 'reversal',
  reversesDocumentId: receipt.id,
  lines: [
    {
      ...receipt.lines[0]!,
      id: uid(52),
      kind: 'reversal',
      quantity: '-15.000',
      reversesMovementId: uid(50),
    },
  ],
};
const product: Product = {
  id: uid(60),
  name: 'Bông y tế',
  imageUrl: null,
  hasImage: false,
  code: 'BONG',
  baseUnit: 'miếng',
  kind: 'consumable',
  category: null,
  status: 'active',
  archivedAt: null,
  createdAt: receipt.createdAt,
  updatedAt: receipt.createdAt,
  version: 1,
  units: [{ id: uid(61), name: 'hộp', factor: '10.000000' }],
};

describe('document permissions and creators', () => {
  it.each([
    ['owner receipt', owner, receipt, true],
    ['branch receipt', manager, receipt, true],
    ['uncovered transfer', manager, transfer, false],
    ['central warehouse', manager, { ...receipt, warehouseId: uid(22) }, false],
    ['view only', viewer, receipt, false],
    ['reversal', owner, reversal, false],
    ['sale issue', owner, { ...receipt, kind: 'sale_issue' }, false],
    ['sale return', owner, { ...receipt, kind: 'sale_return' }, false],
    ['purchase receipt', owner, { ...receipt, source: 'purchase_receipt' }, false],
    ['unknown warehouse', owner, { ...receipt, warehouseId: uid(99) }, false],
    ['uppercase ids', manager, { ...receipt, warehouseId: uid(20).toUpperCase() }, true],
  ] as const)('%s', (_name, me, doc, expected) =>
    expect(canReverseDocument(me, doc, warehouseMap)).toBe(expected),
  );
  it.each([
    [null, 'system'],
    [owner.user.id, 'me'],
    [uid(4), 'other'],
    [owner.user.id.toUpperCase(), 'me'],
  ] as const)('labels creator %s as %s', (id, expected) =>
    expect(creatorKey(id, owner.user.id)).toBe(expected),
  );
});

function setup(
  options: {
    me?: Me;
    docs?: StockDocument[];
    list?: (call: Call) => Response;
    detail?: (call: Call) => Response;
    write?: () => Response | Promise<Response>;
    product?: Response;
  } = {},
) {
  return mockApi((call) => {
    if (call.path === '/me') return json(options.me ?? owner);
    if (call.path === '/inventory/warehouses') return json({ items: warehouses, nextCursor: null });
    if (call.path === '/inventory/documents')
      return (
        options.list?.(call) ??
        json({
          items: (options.docs ?? [receipt]).map(({ lines, ...doc }) => ({
            ...doc,
            lineCount: lines.length,
          })),
          nextCursor: null,
        })
      );
    if (call.path.endsWith('/reversal') && call.method === 'POST')
      return options.write?.() ?? json(reversal, 201);
    if (call.path.startsWith('/inventory/documents/'))
      return (
        options.detail?.(call) ??
        json(
          [...(options.docs ?? []), receipt, transfer, reversal].find((doc) =>
            call.path.endsWith(doc.id),
          ),
        )
      );
    if (call.path === `/inventory/products/${product.id}`) return options.product ?? json(product);
    if (call.path === '/inventory/products') return json({ items: [product], nextCursor: null });
    return undefined;
  });
}
const documentCalls = (calls: Call[]) => calls.filter((c) => c.path === '/inventory/documents');
const posts = (calls: Call[]) => calls.filter((c) => c.method === 'POST');
async function openDetail(user: ReturnType<typeof userEvent.setup>, doc = receipt) {
  await user.click(await screen.findByRole('button', { name: `Xem chi tiết ${doc.code}` }));
  const dialog = within(screen.getByRole('dialog', { name: 'Chi tiết phiếu kho' }));
  await dialog.findByText(doc.code);
  return dialog;
}
beforeEach(polyfillDialog);
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('stock document history', () => {
  it('stacks owner filters below the desktop breakpoint', async () => {
    setup({ me: owner });
    renderScreen(<Page />);
    await screen.findByRole('list', { name: 'Lịch sử phiếu kho' });
    const form = screen.getByRole('button', { name: 'Áp dụng' }).closest('form');
    expect(form).not.toBeNull();
    for (const className of ['grid', 'lg:flex', 'lg:flex-wrap', 'lg:items-end']) {
      expect(form!.classList.contains(className)).toBe(true);
    }
    expect(form!.classList.contains('flex')).toBe(false);
  });

  it('renders kinds, creators, transfer warehouses and sources without sale wording', async () => {
    setup({
      docs: [
        receipt,
        { ...receipt, id: uid(43), kind: 'consumption', source: 'auto_deduct', createdBy: null },
        transfer,
      ],
    });
    renderScreen(<Page />);
    const list = within(await screen.findByRole('list', { name: 'Lịch sử phiếu kho' }));
    for (const text of [
      'Nhập kho',
      'Xuất tiêu hao',
      'Chuyển kho',
      'Bạn',
      'Hệ thống',
      'Nhân viên khác',
      'Kho Q1 → Kho Q3',
      'Tay',
      'Tự trừ',
      '2 dòng',
    ])
      expect(list.getAllByText(text).length).toBeGreaterThan(0);
    expect(screen.queryByText(/Bán/)).toBeNull();
    expect(
      within(screen.getByRole('combobox', { name: 'Loại phiếu' })).queryByRole('option', {
        name: /Bán/,
      }),
    ).toBeNull();
    expect(
      (screen.getByRole('combobox', { name: 'Loại phiếu' }) as HTMLSelectElement).querySelector(
        '[value="sale_issue"]',
      ),
    ).toBeNull();
  });
  it('applies filters with limit 50 and preserves them across cursor pagination', async () => {
    const user = userEvent.setup();
    const calls = setup({
      list: (call) =>
        json({
          items: [
            {
              ...receipt,
              lineCount: 1,
              id: new URLSearchParams(call.search).has('cursor') ? uid(44) : receipt.id,
            },
          ],
          nextCursor: new URLSearchParams(call.search).has('cursor') ? null : 'c1',
        }),
    });
    renderScreen(<Page />);
    await screen.findByRole('list', { name: 'Lịch sử phiếu kho' });
    expect(new URLSearchParams(documentCalls(calls)[0]!.search).get('limit')).toBe('50');
    await user.selectOptions(screen.getByRole('combobox', { name: 'Loại phiếu' }), 'stocktake');
    await user.selectOptions(screen.getByRole('combobox', { name: 'Kho' }), uid(20));
    await user.click(screen.getByRole('button', { name: 'Áp dụng' }));
    await waitFor(() => expect(documentCalls(calls)).toHaveLength(2));
    await user.click(await screen.findByRole('button', { name: 'Xem thêm' }));
    await waitFor(() => expect(documentCalls(calls)).toHaveLength(3));
    expect(Object.fromEntries(new URLSearchParams(documentCalls(calls)[2]!.search))).toEqual({
      limit: '50',
      kind: 'stocktake',
      warehouseId: uid(20),
      cursor: 'c1',
    });
  });
  it('shows product names, entered quantities, signed base quantities, lots and expiry', async () => {
    const user = userEvent.setup();
    const calls = setup();
    renderScreen(<Page />);
    const dialog = await openDetail(user);
    await dialog.findByText(product.name);
    for (const text of ['1,5 hộp', '+15', 'LO-01', 'Hệ số: 10'])
      expect(dialog.getByText(text)).toBeTruthy();
    expect(dialog.getByRole('cell', { name: /1\/12\/(20)?27/ })).toBeTruthy();
    expect(dialog.getByRole('table', { name: 'Dòng phiếu' })).toBeTruthy();
    expect(dialog.queryByText(/Bán/)).toBeNull();
    expect(calls.filter((call) => call.path === `/inventory/products/${product.id}`)).toHaveLength(
      1,
    );
  });
  it('shows the recorded receipt unit cost column only when the API returns it', async () => {
    const user = userEvent.setup();
    const withCost = {
      ...receipt,
      lines: [{ ...receipt.lines[0]!, unitCostVnd: 12000 }],
    };
    setup({ docs: [withCost] });
    renderScreen(<Page />);
    let dialog = await openDetail(user, withCost);
    expect(await dialog.findByRole('columnheader', { name: 'Giá vốn' })).toBeTruthy();
    expect(dialog.getByText('12.000đ')).toBeTruthy();
    cleanup();

    setup({ docs: [receipt] });
    renderScreen(<Page />);
    dialog = await openDetail(user);
    expect(dialog.queryByRole('columnheader', { name: 'Giá vốn' })).toBeNull();
  });
  it('posts a reversal once on double click, shows its toast and opens its detail and original', async () => {
    const user = userEvent.setup();
    let release!: (response: Response) => void;
    const calls = setup({
      write: () =>
        new Promise<Response>((resolve) => {
          release = resolve;
        }),
    });
    renderScreen(<Page />);
    const dialog = await openDetail(user);
    await user.click(dialog.getByRole('button', { name: 'Đảo phiếu' }));
    const confirm = screen.getByRole('button', { name: 'Xác nhận đảo' });
    fireEvent.click(confirm);
    fireEvent.click(confirm);
    await waitFor(() => expect(posts(calls)).toHaveLength(1));
    expect(posts(calls)[0]).toMatchObject({
      path: `/inventory/documents/${receipt.id}/reversal`,
      body: {},
    });
    release(json(reversal, 201));
    await screen.findByText(`Đã đảo phiếu ${receipt.code}`);
    await dialog.findByText(reversal.code);
    await user.click(dialog.getByRole('button', { name: 'Xem phiếu gốc' }));
    await dialog.findByText(receipt.code);
    expect(dialog.queryByRole('button', { name: 'Đảo phiếu' })).toBeNull();
  });
  it.each([
    ['ALREADY_REVERSED', 'Phiếu đã được đảo.'],
    ['REVERSAL_NOT_ALLOWED', 'Phiếu này không đảo được.'],
  ])('hides reversal after %s', async (code, text) => {
    const user = userEvent.setup();
    setup({ write: () => problem(409, code) });
    renderScreen(<Page />);
    const dialog = await openDetail(user);
    await user.click(dialog.getByRole('button', { name: 'Đảo phiếu' }));
    await user.click(screen.getByRole('button', { name: 'Xác nhận đảo' }));
    expect((await dialog.findByRole('alert')).textContent).toContain(text);
    expect(dialog.queryByRole('button', { name: 'Đảo phiếu' })).toBeNull();
  });
  it.each([
    [409, 'INSUFFICIENT_STOCK', 'Không đủ tồn kho.'],
    [404, 'NOT_FOUND', 'Không tìm thấy dữ liệu.'],
  ] as const)('keeps %s errors in the confirmation', async (status, code, text) => {
    const user = userEvent.setup();
    setup({ write: () => problem(status, code) });
    renderScreen(<Page />);
    const dialog = await openDetail(user);
    await user.click(dialog.getByRole('button', { name: 'Đảo phiếu' }));
    await user.click(screen.getByRole('button', { name: 'Xác nhận đảo' }));
    const confirm = within(screen.getByRole('dialog', { name: 'Đảo phiếu?' }));
    expect((await confirm.findByRole('alert')).textContent).toContain(text);
    await user.click(confirm.getByRole('button', { name: 'Quay lại' }));
    expect(dialog.getByRole('button', { name: 'Đảo phiếu' })).toBeTruthy();
  });
  it.each([
    [viewer, receipt],
    [manager, transfer],
    [owner, reversal],
    [owner, { ...receipt, source: 'purchase_receipt' }],
  ] as const)('does not offer reversal outside eligible scope (%#)', async (me, doc) => {
    const user = userEvent.setup();
    setup({ me, docs: [doc] });
    renderScreen(<Page />);
    const dialog = await openDetail(user, doc);
    expect(dialog.queryByRole('button', { name: 'Đảo phiếu' })).toBeNull();
    if (doc.kind === 'transfer') {
      await dialog.findByText('Xuất chuyển');
      expect(dialog.getByText('Nhận chuyển')).toBeTruthy();
    }
  });
  it('shows empty and filtered empty states and clears filters for a viewer', async () => {
    const user = userEvent.setup();
    setup({ me: viewer, docs: [] });
    renderScreen(<Page />);
    await screen.findByText('Chưa có phiếu kho');
    expect(screen.queryByRole('button', { name: 'Lập phiếu' })).toBeNull();
    await user.selectOptions(screen.getByRole('combobox', { name: 'Loại phiếu' }), 'stocktake');
    await user.click(screen.getByRole('button', { name: 'Áp dụng' }));
    await screen.findByText('Không có kết quả phù hợp.');
    await user.click(screen.getAllByRole('button', { name: 'Xóa bộ lọc' })[0]!);
    await screen.findByText('Chưa có phiếu kho');
  });
  it('reuses the create dialog and displays a missing detail as not found', async () => {
    const user = userEvent.setup();
    setup({ detail: () => problem(404, 'NOT_FOUND') });
    renderScreen(<Page />);
    await user.click(await screen.findByRole('button', { name: 'Lập phiếu' }));
    expect(screen.getByRole('dialog', { name: 'Lập phiếu kho' })).toBeTruthy();
    await user.click(
      within(screen.getByRole('dialog', { name: 'Lập phiếu kho' })).getByRole('button', {
        name: 'Hủy',
      }),
    );
    await user.click(screen.getByRole('button', { name: `Xem chi tiết ${receipt.code}` }));
    await screen.findByText('Không tìm thấy dữ liệu.');
  });
  it('uses dashes for unavailable products, absent lot and expiry, and omits a unit factor of one', async () => {
    const user = userEvent.setup();
    const doc = {
      ...receipt,
      lines: [{ ...receipt.lines[0]!, unitFactor: '1.000000', lotCode: null, expiryDate: null }],
    };
    setup({ docs: [doc], product: problem(404, 'NOT_FOUND') });
    renderScreen(<Page />);
    const dialog = await openDetail(user);
    expect(dialog.getAllByText('—').length).toBeGreaterThanOrEqual(4);
    expect(dialog.queryByText(/Hệ số/)).toBeNull();
  });
  it('shows a list error and reloads when retry is chosen', async () => {
    const user = userEvent.setup();
    let fail = true;
    setup({
      list: () =>
        fail
          ? problem(500, 'INTERNAL_ERROR')
          : json({ items: [{ ...receipt, lineCount: 1 }], nextCursor: null }),
    });
    renderScreen(<Page />);
    expect((await screen.findByRole('alert')).textContent).toContain(
      'Đã xảy ra lỗi. Vui lòng thử lại.',
    );
    fail = false;
    await user.click(screen.getByRole('button', { name: 'Thử lại' }));
    expect(await screen.findByRole('list', { name: 'Lịch sử phiếu kho' })).toBeTruthy();
  });
});
