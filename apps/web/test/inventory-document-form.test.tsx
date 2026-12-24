// @vitest-environment jsdom
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  buildDocumentBody,
  linePreview,
  newLine,
  normalizeQuantity,
  unitOptions,
  writableWarehouses,
  type LineDraft,
} from '../lib/inventory/document-form';
import { ApiError } from '../lib/api/client';
import { errorLineNo } from '../lib/inventory/errors';
import type { Me } from '../lib/auth/use-me';
import type { Product } from '../lib/inventory/products';
import type { Warehouse } from '../lib/inventory/warehouses';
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
import Page from '../app/(main)/(app)/kho/ton/page';

const product: Product = {
  id: uid(40),
  code: 'VT01',
  name: 'Tinh chất',
  imageUrl: null,
  hasImage: false,
  category: null,
  kind: 'consumable',
  baseUnit: 'ống',
  units: [{ id: uid(41), name: 'hộp', factor: '10' }],
  status: 'active',
  version: 1,
  archivedAt: null,
  createdAt: '2026-12-01T00:00:00Z',
  updatedAt: '2026-12-01T00:00:00Z',
};
const product2: Product = {
  ...product,
  id: uid(42),
  code: 'VT02',
  name: 'Mặt nạ',
  baseUnit: 'cái',
  units: [],
};
const product3: Product = {
  ...product,
  id: uid(43),
  code: 'VT03',
  name: 'Hết tồn',
};
const balanceRow = (
  item: Product,
  warehouseId: string,
  lotCode: string | null,
  quantity: string,
) => ({
  warehouseId,
  productId: item.id,
  productCode: item.code,
  productName: item.name,
  baseUnit: item.baseUnit,
  lotCode,
  expiryDate: null,
  quantity,
  updatedAt: '2026-12-01T00:00:00Z',
});
const line = (key: string, values: Partial<LineDraft> = {}): LineDraft => ({
  ...newLine(key),
  product,
  unit: 'hộp',
  quantity: '1',
  lotCode: '',
  expiryDate: '',
  ...values,
});
const q1 = uid(2);
const q3 = uid(3);
const central = uid(4);
const warehouse = (id: string, branchId: string | null, status: 'active' | 'archived' = 'active') =>
  ({
    id,
    branchId,
    status,
    name: id,
    isDefault: false,
    version: 1,
    archivedAt: null,
    createdAt: '',
    updatedAt: '',
  }) as Warehouse;
const allScope = { all: true, branchIds: [], assigned: false, own: false };
const ownerMemberships: Me['memberships'] = [
  { branch: null, role: { id: uid(30), name: 'Chủ sở hữu', systemKey: 'owner' } },
];
const baseMe: Me = { ...ownerMe, memberships: ownerMemberships };
const manager: Me = {
  ...baseMe,
  permissions: {
    'inventory.view': allScope,
    'inventory.manage': { ...allScope, all: false, branchIds: [q1] },
  },
};
const owner: Me = {
  ...baseMe,
  permissions: { ...baseMe.permissions, 'inventory.view': allScope, 'inventory.manage': allScope },
};
const viewOnly: Me = { ...baseMe, permissions: { 'inventory.view': allScope } };
const uiWarehouses = [
  { ...warehouse(uid(2), uid(2)), name: 'Kho Q1' },
  { ...warehouse(uid(3), uid(3)), name: 'Kho Q3' },
  { ...warehouse(uid(4), null), name: 'Kho tổng' },
];
const documentResult = (code = 'PN-261203-ABCD') => json({ code });

function setupPage(
  options: {
    me?: Me;
    warehouses?: Warehouse[];
    write?: (call: Call) => Response | Promise<Response>;
    products?: Product[];
    balances?: (query: Record<string, string>, call: Call) => Response | undefined;
  } = {},
) {
  const products = options.products ?? [product];
  return mockApi((call) => {
    if (call.path === '/me') return json(options.me ?? owner);
    if (call.path === '/inventory/warehouses')
      return json({ items: options.warehouses ?? uiWarehouses, nextCursor: null });
    if (call.path === '/inventory/products') return json({ items: products, nextCursor: null });
    if (call.path.startsWith('/inventory/products/')) {
      const id = call.path.slice('/inventory/products/'.length);
      const found = products.find((item) => item.id === id);
      return found ? json(found) : problem(404, 'NOT_FOUND');
    }
    if (call.path === '/inventory/balances') {
      const query = Object.fromEntries(new URLSearchParams(call.search));
      return options.balances?.(query, call) ?? json({ items: [], nextCursor: null });
    }
    if (call.path === '/inventory/documents' && call.method === 'POST')
      return options.write?.(call) ?? documentResult();
    return undefined;
  });
}

async function openDocumentDialog() {
  await screen.findByRole('button', { name: 'Lập phiếu' });
  fireEvent.click(screen.getByRole('button', { name: 'Lập phiếu' }));
  return within(await screen.findByRole('dialog', { name: 'Lập phiếu kho' }));
}

async function pickProduct(dialog: ReturnType<typeof within>, index = 0) {
  const combos = dialog.getAllByRole('combobox', { name: 'Sản phẩm' });
  fireEvent.click(combos[index]!);
  fireEvent.click(await dialog.findByRole('option', { name: 'VT01 · Tinh chất' }));
}

async function pickStockedProduct(
  dialog: ReturnType<typeof within>,
  optionText: string,
  index = 0,
) {
  const combos = dialog.getAllByRole('combobox', { name: 'Sản phẩm' });
  fireEvent.click(combos[index]!);
  fireEvent.click(await dialog.findByRole('option', { name: new RegExp(optionText) }));
}

async function enterOneReceipt(dialog: ReturnType<typeof within>) {
  fireEvent.change(dialog.getByLabelText('Kho'), { target: { value: uid(2) } });
  await pickProduct(dialog);
  fireEvent.change(dialog.getByLabelText('Số lượng'), { target: { value: '1' } });
}

function postKeys(): (string | null)[] {
  return vi
    .mocked(globalThis.fetch)
    .mock.calls.map(([request]) => request as Request)
    .filter(({ method }) => method === 'POST')
    .map(({ headers }) => headers.get('Idempotency-Key'));
}

function describedText(el: HTMLElement): string {
  return (el.getAttribute('aria-describedby') ?? '')
    .split(/\s+/)
    .filter(Boolean)
    .map((id) => document.getElementById(id)?.textContent ?? '')
    .join(' ');
}

describe('inventory document form helpers', () => {
  it('normalizes decimal commas and lists base and converted units', () => {
    expect(normalizeQuantity(' 1,5 ')).toBe('1.5');
    expect(unitOptions(product)).toEqual([
      { name: 'ống', factor: '1' },
      { name: 'hộp', factor: '10' },
    ]);
    expect(linePreview(line('one', { quantity: '1,5' }))).toEqual({ ok: true, base: '15.000' });
    expect(linePreview(line('two', { unit: 'ống', quantity: '2' }))).toEqual({
      ok: true,
      base: '2.000',
    });
    expect(linePreview(line('three', { quantity: '0.0001' }))).toEqual({ ok: false });
    expect(linePreview(newLine('empty'))).toBeNull();
  });

  it('rejects grouped thousands without rejecting decimal-comma quantities', () => {
    expect(linePreview(line('grouped', { quantity: ' 1.000 ' }))).toEqual({ ok: false });
    expect(linePreview(line('grouped-many', { quantity: '12.345.678' }))).toEqual({ ok: false });
    expect(linePreview(line('zero-decimal', { quantity: '0.500' }))).toMatchObject({ ok: true });
    expect(linePreview(line('decimal', { quantity: '1.5' }))).toMatchObject({ ok: true });
    expect(linePreview(line('comma-decimal', { quantity: '1,000' }))).toMatchObject({ ok: true });

    const stocktake = (quantity: string) =>
      buildDocumentBody({
        kind: 'stocktake',
        warehouseId: q1,
        destWarehouseId: '',
        note: '',
        lines: [line('count', { quantity })],
      });
    expect(stocktake('1.000')).toMatchObject({ ok: false, lineErrors: { count: 'quantity' } });
    expect(stocktake('1000')).toMatchObject({
      ok: true,
      body: { lines: [{ countedQuantity: '1000' }] },
    });
    expect(stocktake('0,500')).toMatchObject({
      ok: true,
      body: { lines: [{ countedQuantity: '0.500' }] },
    });
    expect(stocktake('0.500')).toMatchObject({
      ok: true,
      body: { lines: [{ countedQuantity: '0.500' }] },
    });
    expect(stocktake('1,000')).toMatchObject({
      ok: true,
      body: { lines: [{ countedQuantity: '1.000' }] },
    });

    const receipt = (quantity: string) =>
      buildDocumentBody({
        kind: 'receipt',
        warehouseId: q1,
        destWarehouseId: '',
        note: '',
        lines: [line('receipt', { quantity })],
      });
    expect(receipt('1.000')).toMatchObject({ ok: false, lineErrors: { receipt: 'quantity' } });
    expect(receipt('1000')).toMatchObject({ ok: true });
    expect(receipt('0,500')).toMatchObject({ ok: true });
    expect(receipt('0.500')).toMatchObject({ ok: true });
    expect(receipt('1,000')).toMatchObject({ ok: true });
  });

  it('stores receipt unit cost only when the caller can enter it and validates the bound', () => {
    const receipt = (unitCost: string, costAllowed = true) =>
      buildDocumentBody({
        kind: 'receipt',
        warehouseId: q1,
        destWarehouseId: '',
        note: '',
        costAllowed,
        lines: [line('one', { unitCost })],
      });
    const priced = receipt('12000');
    expect(priced).toMatchObject({ ok: true, body: { lines: [{ unitCostVnd: 12000 }] } });
    const blank = receipt('');
    expect(blank).toMatchObject({ ok: true });
    if (blank.ok) expect(blank.body.lines[0]).not.toHaveProperty('unitCostVnd');
    const forbidden = receipt('12000', false);
    expect(forbidden).toMatchObject({ ok: true });
    if (forbidden.ok) expect(forbidden.body.lines[0]).not.toHaveProperty('unitCostVnd');
    expect(receipt('0')).toMatchObject({ ok: true, body: { lines: [{ unitCostVnd: 0 }] } });
    expect(receipt('2147483647')).toMatchObject({
      ok: true,
      body: { lines: [{ unitCostVnd: 2147483647 }] },
    });
    for (const invalid of ['-1', '1.5', '1,000', 'abc', '2147483648'])
      expect(receipt(invalid)).toMatchObject({ ok: false, lineErrors: { one: 'cost' } });
  });

  it('builds a receipt body using entered units and limits expiry to receipt lots', () => {
    const result = buildDocumentBody({
      kind: 'receipt',
      warehouseId: q1,
      destWarehouseId: '',
      note: '  Ghi chú  ',
      lines: [line('one', { quantity: '1,5', lotCode: ' L1 ', expiryDate: '2027-01-01' })],
    });
    expect(result).toEqual({
      ok: true,
      body: {
        kind: 'receipt',
        warehouseId: q1,
        note: 'Ghi chú',
        lines: [
          {
            productId: product.id,
            enteredUnit: 'hộp',
            enteredQuantity: '1.5',
            lotCode: 'L1',
            expiryDate: '2027-01-01',
          },
        ],
      },
    });
    const blankLot = buildDocumentBody({
      kind: 'receipt',
      warehouseId: q1,
      destWarehouseId: '',
      note: '',
      lines: [line('one', { expiryDate: '2027-01-01' })],
    });
    expect(blankLot).toMatchObject({
      ok: true,
      body: { lines: [{ expiryDate: '2027-01-01' }] },
    });
    if (!blankLot.ok) throw new Error('expected ok');
    expect(blankLot.body.lines[0]).not.toHaveProperty('lotCode');
    const twoBlank = buildDocumentBody({
      kind: 'receipt',
      warehouseId: q1,
      destWarehouseId: '',
      note: '',
      lines: [line('a'), line('b')],
    });
    expect(twoBlank.ok).toBe(true);
    const withCost = buildDocumentBody({
      kind: 'receipt',
      warehouseId: q1,
      destWarehouseId: '',
      note: '',
      costAllowed: true,
      lines: [line('a', { unitCost: '1500', expiryDate: '2027-01-01' })],
    });
    expect(withCost).toMatchObject({
      ok: true,
      body: { lines: [{ unitCostVnd: 1500, expiryDate: '2027-01-01' }] },
    });
    const disposal = buildDocumentBody({
      kind: 'disposal',
      warehouseId: q1,
      destWarehouseId: '',
      note: '',
      lines: [line('one', { lotCode: 'L1', expiryDate: '2027-01-01' })],
    });
    expect(disposal).toMatchObject({ ok: true, body: { lines: [{ lotCode: 'L1' }] } });
    if (disposal.ok) expect(disposal.body.lines[0]).not.toHaveProperty('expiryDate');
  });

  it('validates transfers and stocktake counts and marks only later duplicate lots', () => {
    const transfer = (destWarehouseId: string) =>
      buildDocumentBody({
        kind: 'transfer',
        warehouseId: q1,
        destWarehouseId,
        note: '',
        lines: [line('one', { expiryDate: '2027-01-01' })],
      });
    expect(transfer('')).toMatchObject({ ok: false, formError: 'destination' });
    expect(transfer(q1.toUpperCase())).toMatchObject({ ok: false, formError: 'sameWarehouse' });
    expect(transfer(q3)).toMatchObject({
      ok: true,
      body: {
        destWarehouseId: q3,
        lines: [{ productId: product.id, enteredUnit: 'hộp', enteredQuantity: '1' }],
      },
    });
    const stocktake = buildDocumentBody({
      kind: 'stocktake',
      warehouseId: q1,
      destWarehouseId: '',
      note: '',
      lines: [line('one', { unit: 'hộp', quantity: '0', lotCode: ' L1 ' })],
    });
    expect(stocktake).toMatchObject({
      ok: true,
      body: { lines: [{ productId: product.id, countedQuantity: '0', lotCode: 'L1' }] },
    });
    if (stocktake.ok) expect(stocktake.body.lines[0]).not.toHaveProperty('enteredUnit');
    expect(
      buildDocumentBody({
        kind: 'stocktake',
        warehouseId: q1,
        destWarehouseId: '',
        note: '',
        lines: [line('one', { lotCode: 'L1' }), line('two', { lotCode: ' L1 ' })],
      }),
    ).toMatchObject({ ok: false, lineErrors: { two: 'duplicateLot' } });
  });

  it.each(['0', '-1', '1.2345', 'abc', ''])('rejects invalid entered quantity %j', (quantity) => {
    expect(
      buildDocumentBody({
        kind: 'disposal',
        warehouseId: q1,
        destWarehouseId: '',
        note: '',
        lines: [line('one', { quantity })],
      }),
    ).toMatchObject({ ok: false, lineErrors: { one: 'quantity' } });
  });

  it('requires a product, bounds line counts, and filters writable warehouses by scope and status', () => {
    expect(
      buildDocumentBody({
        kind: 'receipt',
        warehouseId: q1,
        destWarehouseId: '',
        note: '',
        lines: [{ ...newLine('one'), quantity: '1' }],
      }),
    ).toMatchObject({ ok: false, lineErrors: { one: 'product' } });
    const many = (n: number) => Array.from({ length: n }, (_, i) => line(String(i)));
    expect(
      buildDocumentBody({
        kind: 'transfer',
        warehouseId: q1,
        destWarehouseId: q3,
        note: '',
        lines: many(101),
      }),
    ).toMatchObject({ ok: false, formError: 'tooManyLines' });
    expect(
      buildDocumentBody({
        kind: 'receipt',
        warehouseId: q1,
        destWarehouseId: '',
        note: '',
        lines: many(201),
      }),
    ).toMatchObject({ ok: false, formError: 'tooManyLines' });
    expect(
      writableWarehouses({ permissions: { 'inventory.manage': allScope } }, [
        warehouse(q1, q1),
        warehouse(q3, q3),
        warehouse(central, null),
      ]).map(({ id }) => id),
    ).toEqual([q1, q3, central]);
    expect(
      writableWarehouses(manager, [warehouse(q1, q1), warehouse(q3, q3), warehouse(central, null)]),
    ).toEqual([warehouse(q1, q1)]);
    expect(writableWarehouses(manager, [warehouse(q1, q1, 'archived')])).toEqual([]);
    expect(writableWarehouses({ permissions: {} }, [warehouse(q1, q1)])).toEqual([]);
  });

  it('reads a failing line number only from a structured API problem', () => {
    const structured = new ApiError(
      409,
      {
        type: 'about:blank',
        title: 'Conflict',
        status: 409,
        code: 'INSUFFICIENT_STOCK',
        instance: '/',
        requestId: 'r',
        lineNo: 2,
      },
      'r',
    );
    expect(errorLineNo(structured)).toBe(2);
    expect(errorLineNo(new ApiError(409, null, 'r'))).toBeUndefined();
    expect(errorLineNo(new Error('x'))).toBeUndefined();
  });
});

beforeEach(polyfillDialog);
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('stock document form', () => {
  it('rejects grouped thousands in a stocktake line without posting', async () => {
    const calls = setupPage();
    renderScreen(<Page />);
    const dialog = await openDocumentDialog();
    fireEvent.change(dialog.getByLabelText('Loại phiếu'), { target: { value: 'stocktake' } });
    fireEvent.change(dialog.getByLabelText('Kho'), { target: { value: q1 } });
    await pickProduct(dialog);
    fireEvent.change(dialog.getByLabelText('Số đếm (ống)'), { target: { value: '1.000' } });
    fireEvent.click(dialog.getByRole('button', { name: 'Ghi phiếu' }));
    expect(
      await dialog.findByText(
        'Số lượng không hợp lệ. Dùng dấu phẩy cho phần thập phân, không dùng dấu chấm ngăn cách hàng nghìn.',
      ),
    ).toBeTruthy();
    expect(
      calls.filter(({ path, method }) => path === '/inventory/documents' && method === 'POST'),
    ).toHaveLength(0);
  });

  it('shows the action only for managers with a writable active warehouse', async () => {
    setupPage({ me: viewOnly });
    renderScreen(<Page />);
    await screen.findByRole('heading', { name: 'Sản phẩm & kho' });
    expect(screen.queryByRole('button', { name: 'Lập phiếu' })).toBeNull();
    cleanup();
    setupPage({ me: manager });
    renderScreen(<Page />);
    const dialog = await openDocumentDialog();
    fireEvent.change(dialog.getByLabelText('Loại phiếu'), { target: { value: 'transfer' } });
    expect(
      Array.from((dialog.getByLabelText('Kho') as HTMLSelectElement).options).map(
        ({ text }) => text,
      ),
    ).toContain('Kho Q1');
    expect(
      Array.from((dialog.getByLabelText('Kho nhận') as HTMLSelectElement).options).map(
        ({ text }) => text,
      ),
    ).not.toEqual(expect.arrayContaining(['Kho Q3', 'Kho tổng']));
    cleanup();
    setupPage({ me: manager, warehouses: [warehouse(uid(2), uid(2), 'archived')] });
    renderScreen(<Page />);
    await screen.findByRole('heading', { name: 'Sản phẩm & kho' });
    expect(screen.queryByRole('button', { name: 'Lập phiếu' })).toBeNull();
  });

  it('shows the cost field only for receipts covered by inventory.cost_view and posts it', async () => {
    const costOwner: Me = {
      ...owner,
      permissions: {
        ...owner.permissions,
        'inventory.view': allScope,
        'inventory.manage': allScope,
        'inventory.cost_view': allScope,
      },
    };
    const calls = setupPage({ me: costOwner });
    renderScreen(<Page />);
    const dialog = await openDocumentDialog();
    fireEvent.change(dialog.getByLabelText('Kho'), { target: { value: uid(2) } });
    await pickProduct(dialog);
    fireEvent.change(dialog.getByLabelText('Số lượng'), { target: { value: '1' } });
    const cost = dialog.getByLabelText('Giá vốn') as HTMLInputElement;
    expect(cost.getAttribute('inputmode')).toBe('numeric');
    fireEvent.change(cost, { target: { value: '12000' } });
    fireEvent.click(dialog.getByRole('button', { name: 'Ghi phiếu' }));
    await waitFor(() =>
      expect(
        calls.filter(({ path, method }) => path === '/inventory/documents' && method === 'POST'),
      ).toHaveLength(1),
    );
    expect(
      calls.find(({ path, method }) => path === '/inventory/documents' && method === 'POST')!.body,
    ).toMatchObject({ kind: 'receipt', lines: [{ productId: product.id, unitCostVnd: 12000 }] });
  });

  it('marks only the cost field invalid and focuses it when the receipt cost is invalid', async () => {
    const costOwner: Me = {
      ...owner,
      permissions: {
        ...owner.permissions,
        'inventory.view': allScope,
        'inventory.manage': allScope,
        'inventory.cost_view': allScope,
      },
    };
    const calls = setupPage({ me: costOwner });
    renderScreen(<Page />);
    const dialog = await openDocumentDialog();
    fireEvent.change(dialog.getByLabelText('Kho'), { target: { value: uid(2) } });
    await pickProduct(dialog);
    fireEvent.change(dialog.getByLabelText('Số lượng'), { target: { value: '1' } });
    const cost = dialog.getByLabelText('Giá vốn') as HTMLInputElement;
    fireEvent.change(cost, { target: { value: '-1' } });
    fireEvent.click(dialog.getByRole('button', { name: 'Ghi phiếu' }));
    await waitFor(() => expect(cost.getAttribute('aria-invalid')).toBe('true'));
    expect(dialog.getByLabelText('Số lượng').getAttribute('aria-invalid')).toBe('false');
    expect(document.activeElement).toBe(cost);
    expect(
      calls.filter(({ path, method }) => path === '/inventory/documents' && method === 'POST'),
    ).toHaveLength(0);
  });

  it('hides receipt cost without inventory.cost_view, outside its branch scope, and for other kinds', async () => {
    setupPage({ me: owner });
    renderScreen(<Page />);
    let dialog = await openDocumentDialog();
    await enterOneReceipt(dialog);
    expect(dialog.queryByLabelText('Giá vốn')).toBeNull();
    cleanup();

    const branchCost: Me = {
      ...owner,
      permissions: {
        ...owner.permissions,
        'inventory.view': allScope,
        'inventory.manage': allScope,
        'inventory.cost_view': { ...allScope, all: false, branchIds: [uid(2)] },
      },
    };
    setupPage({ me: branchCost, warehouses: uiWarehouses });
    renderScreen(<Page />);
    dialog = await openDocumentDialog();
    await enterOneReceipt(dialog);
    expect(dialog.queryByLabelText('Giá vốn')).not.toBeNull();
    fireEvent.change(dialog.getByLabelText('Kho'), { target: { value: uid(4) } });
    expect(dialog.queryByLabelText('Giá vốn')).toBeNull();
    fireEvent.change(dialog.getByLabelText('Kho'), { target: { value: uid(2) } });
    expect(dialog.queryByLabelText('Giá vốn')).not.toBeNull();
    fireEvent.change(dialog.getByLabelText('Loại phiếu'), { target: { value: 'transfer' } });
    expect(dialog.queryByLabelText('Giá vốn')).toBeNull();
  });

  it('explains auto lot codes on receipts only', async () => {
    setupPage();
    renderScreen(<Page />);
    const dialog = await openDocumentDialog();
    await enterOneReceipt(dialog);
    expect(describedText(dialog.getByLabelText('Số lô'))).toMatch(/tự cấp mã lô/);
    fireEvent.change(dialog.getByLabelText('Loại phiếu'), { target: { value: 'disposal' } });
    expect(describedText(dialog.getByLabelText('Số lô'))).not.toMatch(/tự cấp mã lô/);
  });

  it('offers only the four supported document kinds', async () => {
    setupPage();
    renderScreen(<Page />);
    const dialog = await openDocumentDialog();
    expect(
      Array.from((dialog.getByLabelText('Loại phiếu') as HTMLSelectElement).options).map(
        ({ text }) => text,
      ),
    ).toEqual(['Nhập kho', 'Chuyển kho', 'Kiểm kê', 'Hủy hàng']);
    expect(dialog.queryByText(/Bán/)).toBeNull();
  });

  it('submits a deferred post once and closes with the returned document code', async () => {
    let resolveWrite: ((response: Response) => void) | undefined;
    const calls = setupPage({
      write: () =>
        new Promise<Response>((resolve) => {
          resolveWrite = resolve;
        }),
    });
    renderScreen(<Page />);
    const dialog = await openDocumentDialog();
    await enterOneReceipt(dialog);
    const submit = dialog.getByRole('button', { name: 'Ghi phiếu' });
    fireEvent.click(submit);
    fireEvent.click(submit);
    await waitFor(() =>
      expect(
        calls.filter(({ path, method }) => path === '/inventory/documents' && method === 'POST'),
      ).toHaveLength(1),
    );
    resolveWrite?.(documentResult());
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Lập phiếu kho' })).toBeNull());
    expect(await screen.findByText('Đã ghi phiếu PN-261203-ABCD')).toBeTruthy();
  });

  it('retries network failures with the same key and creates a fresh key after reopening', async () => {
    let attempt = 0;
    const calls = setupPage({
      write: () => (++attempt === 1 ? Promise.reject(new TypeError('offline')) : documentResult()),
    });
    renderScreen(<Page />);
    let dialog = await openDocumentDialog();
    await enterOneReceipt(dialog);
    fireEvent.click(dialog.getByRole('button', { name: 'Ghi phiếu' }));
    await screen.findByRole('alert');
    fireEvent.click(dialog.getByRole('button', { name: 'Ghi phiếu' }));
    await waitFor(() =>
      expect(
        calls.filter(({ path, method }) => path === '/inventory/documents' && method === 'POST'),
      ).toHaveLength(2),
    );
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Lập phiếu kho' })).toBeNull());
    expect(postKeys()[0]).toBeTruthy();
    expect(postKeys()).toEqual([postKeys()[0], postKeys()[0]]);
    dialog = await openDocumentDialog();
    await enterOneReceipt(dialog);
    fireEvent.click(dialog.getByRole('button', { name: 'Ghi phiếu' }));
    await waitFor(() =>
      expect(
        calls.filter(({ path, method }) => path === '/inventory/documents' && method === 'POST'),
      ).toHaveLength(3),
    );
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Lập phiếu kho' })).toBeNull());
    expect(postKeys()[2]).not.toBe(postKeys()[0]);
  });

  it('maps an insufficient-stock problem to only the reported line and focuses it', async () => {
    const calls = setupPage({
      write: () =>
        new Response(
          JSON.stringify({
            type: 'about:blank',
            title: 'Conflict',
            status: 409,
            code: 'INSUFFICIENT_STOCK',
            instance: '/',
            requestId: 'r',
            lineNo: 2,
          }),
          { status: 409, headers: { 'Content-Type': 'application/problem+json' } },
        ),
    });
    renderScreen(<Page />);
    const dialog = await openDocumentDialog();
    await enterOneReceipt(dialog);
    fireEvent.click(dialog.getByRole('button', { name: '+ Thêm dòng' }));
    const quantities = dialog.getAllByLabelText('Số lượng');
    await pickProduct(dialog, 1);
    fireEvent.change(quantities[1]!, { target: { value: '2' } });
    fireEvent.click(dialog.getByRole('button', { name: 'Ghi phiếu' }));
    await screen.findByText('Không đủ tồn kho.');
    await waitFor(() => expect(document.activeElement).toBe(quantities[1]));
    expect(quantities[0]?.getAttribute('aria-invalid')).toBe('false');
    expect(quantities[1]?.getAttribute('aria-invalid')).toBe('true');
    expect((quantities[0] as HTMLInputElement | undefined)?.value).toBe('1');
    expect((quantities[1] as HTMLInputElement | undefined)?.value).toBe('2');
    expect(
      calls.filter(({ path, method }) => path === '/inventory/documents' && method === 'POST'),
    ).toHaveLength(1);
  });

  it('shows a form-level stock error when a response has no line number', async () => {
    setupPage({ write: () => problem(409, 'INSUFFICIENT_STOCK') });
    renderScreen(<Page />);
    const dialog = await openDocumentDialog();
    await enterOneReceipt(dialog);
    fireEvent.click(dialog.getByRole('button', { name: 'Ghi phiếu' }));
    const alert = await dialog.findByRole('alert');
    expect(alert.textContent).toBe('Không đủ tồn kho.');
    expect(dialog.getByLabelText('Số lượng').getAttribute('aria-invalid')).toBe('false');
  });

  it('keeps the form and warns to check history when the key was used for other content', async () => {
    setupPage({ write: () => problem(409, 'IDEMPOTENCY_KEY_REUSED') });
    renderScreen(<Page />);
    const dialog = await openDocumentDialog();
    await enterOneReceipt(dialog);
    fireEvent.click(dialog.getByRole('button', { name: 'Ghi phiếu' }));
    expect(
      await dialog.findByText(
        'Phiếu có thể đã được ghi với nội dung trước. Kiểm tra lịch sử phiếu trước khi lập lại.',
      ),
    ).toBeTruthy();
    expect((dialog.getByLabelText('Số lượng') as HTMLInputElement).value).toBe('1');
    expect(screen.getByRole('dialog', { name: 'Lập phiếu kho' })).toBeTruthy();
  });

  it('disables the product picker until a source warehouse is chosen', async () => {
    setupPage();
    renderScreen(<Page />);
    const dialog = await openDocumentDialog();
    fireEvent.change(dialog.getByLabelText('Loại phiếu'), { target: { value: 'transfer' } });
    const combo = dialog.getByRole('combobox', { name: 'Sản phẩm' });
    expect((combo as HTMLInputElement).disabled).toBe(true);
    expect(describedText(combo)).toContain('Chọn kho nguồn trước');
  });

  it('lists only in-stock products of the chosen source warehouse with quantity and lot count', async () => {
    setupPage({
      products: [product, product3],
      balances: (query) => {
        if (query.warehouseId === uid(2))
          return json({
            items: [
              balanceRow(product, uid(2), 'L1', '10.000'),
              balanceRow(product, uid(2), 'L2', '2.000'),
              balanceRow(product3, uid(2), 'L3', '0.000'),
            ],
            nextCursor: null,
          });
        if (query.warehouseId === uid(3))
          return json({
            items: [balanceRow(product2, uid(3), null, '5.000')],
            nextCursor: null,
          });
        return json({ items: [], nextCursor: null });
      },
    });
    renderScreen(<Page />);
    const dialog = await openDocumentDialog();
    fireEvent.change(dialog.getByLabelText('Loại phiếu'), { target: { value: 'transfer' } });
    fireEvent.change(dialog.getByLabelText('Kho'), { target: { value: uid(2) } });
    const combo = dialog.getByRole('combobox', { name: 'Sản phẩm' });
    expect((combo as HTMLInputElement).disabled).toBe(false);
    fireEvent.click(combo);
    const option = await dialog.findByRole('option', { name: /VT01 · Tinh chất/ });
    expect(option.textContent).toContain('Còn 12 ống');
    expect(option.textContent).toContain('2 lô');
    expect(dialog.queryByRole('option', { name: /VT03/ })).toBeNull();
    expect(dialog.queryByRole('option', { name: /VT02/ })).toBeNull();
  });

  it('explains when the chosen source warehouse has no stock', async () => {
    setupPage({ balances: () => json({ items: [], nextCursor: null }) });
    renderScreen(<Page />);
    const dialog = await openDocumentDialog();
    fireEvent.change(dialog.getByLabelText('Loại phiếu'), { target: { value: 'transfer' } });
    fireEvent.change(dialog.getByLabelText('Kho'), { target: { value: uid(2) } });
    fireEvent.click(dialog.getByRole('combobox', { name: 'Sản phẩm' }));
    expect(await dialog.findByText('Kho này chưa có sản phẩm còn tồn')).toBeTruthy();
  });

  it('debounces the stock search query by 250 ms', async () => {
    const calls = setupPage({
      balances: (query) =>
        json({
          items: query.q === 'vt' ? [balanceRow(product, uid(2), null, '12.000')] : [],
          nextCursor: null,
        }),
    });
    const stockQueries = () =>
      calls
        .filter((call) => call.path === '/inventory/balances')
        .map((call) => Object.fromEntries(new URLSearchParams(call.search)));
    renderScreen(<Page />);
    const dialog = await openDocumentDialog();
    fireEvent.change(dialog.getByLabelText('Loại phiếu'), { target: { value: 'transfer' } });
    fireEvent.change(dialog.getByLabelText('Kho'), { target: { value: uid(2) } });
    const combo = dialog.getByRole('combobox', { name: 'Sản phẩm' });
    fireEvent.click(combo);
    await dialog.findByText('Kho này chưa có sản phẩm còn tồn');
    fireEvent.change(combo, { target: { value: 'vt' } });
    expect(stockQueries().some((query) => query.q === 'vt')).toBe(false);
    await waitFor(() => expect(stockQueries().some((query) => query.q === 'vt')).toBe(true), {
      timeout: 1500,
    });
    expect(stockQueries().find((query) => query.q === 'vt')).toMatchObject({
      warehouseId: uid(2),
      limit: '50',
      q: 'vt',
    });
  });

  it('loads product detail when an in-stock option is picked and resets the unit to base', async () => {
    const calls = setupPage({
      balances: () =>
        json({ items: [balanceRow(product, uid(2), null, '12.000')], nextCursor: null }),
    });
    renderScreen(<Page />);
    const dialog = await openDocumentDialog();
    fireEvent.change(dialog.getByLabelText('Loại phiếu'), { target: { value: 'transfer' } });
    fireEvent.change(dialog.getByLabelText('Kho'), { target: { value: uid(2) } });
    fireEvent.change(dialog.getByLabelText('Kho nhận'), { target: { value: uid(3) } });
    await pickStockedProduct(dialog, 'VT01 · Tinh chất');
    await waitFor(() =>
      expect((dialog.getByLabelText('Đơn vị') as HTMLSelectElement).value).toBe('ống'),
    );
    fireEvent.change(dialog.getByLabelText('Đơn vị'), { target: { value: 'hộp' } });
    expect((dialog.getByLabelText('Đơn vị') as HTMLSelectElement).value).toBe('hộp');
    await pickStockedProduct(dialog, 'VT01 · Tinh chất');
    await waitFor(() =>
      expect((dialog.getByLabelText('Đơn vị') as HTMLSelectElement).value).toBe('ống'),
    );
    fireEvent.change(dialog.getByLabelText('Số lượng'), { target: { value: '2' } });
    fireEvent.click(dialog.getByRole('button', { name: 'Ghi phiếu' }));
    await waitFor(() =>
      expect(
        calls.filter(({ path, method }) => path === '/inventory/documents' && method === 'POST'),
      ).toHaveLength(1),
    );
    expect(calls.some((call) => call.path === `/inventory/products/${product.id}`)).toBe(true);
    expect(
      calls.find(({ path, method }) => path === '/inventory/documents' && method === 'POST')!.body,
    ).toMatchObject({
      kind: 'transfer',
      warehouseId: uid(2),
      destWarehouseId: uid(3),
      lines: [{ productId: product.id, enteredUnit: 'ống', enteredQuantity: '2' }],
    });
  });

  it('flags lines without stock after changing source warehouse, blocks submit, and posts once fixed', async () => {
    const calls = setupPage({
      products: [product, product2],
      balances: (query) => {
        const rowsFor = (productId: string) => {
          if (query.warehouseId === uid(2) && productId === product.id)
            return [balanceRow(product, uid(2), 'L1', '12.000')];
          if (query.warehouseId === uid(3) && productId === product2.id)
            return [balanceRow(product2, uid(3), null, '5.000')];
          return [];
        };
        if (query.productId) return json({ items: rowsFor(query.productId), nextCursor: null });
        return json({
          items: [...rowsFor(product.id), ...rowsFor(product2.id)],
          nextCursor: null,
        });
      },
    });
    renderScreen(<Page />);
    const dialog = await openDocumentDialog();
    fireEvent.change(dialog.getByLabelText('Loại phiếu'), { target: { value: 'transfer' } });
    fireEvent.change(dialog.getByLabelText('Kho'), { target: { value: uid(2) } });
    fireEvent.change(dialog.getByLabelText('Kho nhận'), { target: { value: uid(3) } });
    await pickStockedProduct(dialog, 'VT01 · Tinh chất');
    await waitFor(() =>
      expect((dialog.getByLabelText('Đơn vị') as HTMLSelectElement).value).toBe('ống'),
    );
    fireEvent.change(dialog.getByLabelText('Số lượng'), { target: { value: '1' } });

    fireEvent.change(dialog.getByLabelText('Kho'), { target: { value: uid(3) } });
    const notInStock = 'Sản phẩm không còn tồn ở kho nguồn. Chọn sản phẩm khác hoặc xóa dòng.';
    expect(await dialog.findByText(notInStock)).toBeTruthy();
    expect((dialog.getByRole('combobox', { name: 'Sản phẩm' }) as HTMLInputElement).value).toBe(
      'VT01 · Tinh chất',
    );
    fireEvent.change(dialog.getByLabelText('Kho nhận'), { target: { value: uid(2) } });
    fireEvent.click(dialog.getByRole('button', { name: 'Ghi phiếu' }));
    expect(await dialog.findByRole('alert')).toHaveProperty('textContent', notInStock);
    expect(
      calls.filter(({ path, method }) => path === '/inventory/documents' && method === 'POST'),
    ).toHaveLength(0);

    await pickStockedProduct(dialog, 'VT02 · Mặt nạ');
    await waitFor(() =>
      expect((dialog.getByLabelText('Đơn vị') as HTMLSelectElement).value).toBe('cái'),
    );
    expect(dialog.queryByRole('alert')).toBeNull();
    fireEvent.click(dialog.getByRole('button', { name: 'Ghi phiếu' }));
    await waitFor(() =>
      expect(
        calls.filter(({ path, method }) => path === '/inventory/documents' && method === 'POST'),
      ).toHaveLength(1),
    );
    expect(
      calls.find(({ path, method }) => path === '/inventory/documents' && method === 'POST')!.body,
    ).toMatchObject({
      kind: 'transfer',
      lines: [{ productId: product2.id, enteredUnit: 'cái', enteredQuantity: '1' }],
    });
  });

  it('shows a soft over-stock warning above on-hand while still allowing submit', async () => {
    const calls = setupPage({
      balances: () =>
        json({ items: [balanceRow(product, uid(2), null, '12.000')], nextCursor: null }),
    });
    renderScreen(<Page />);
    const dialog = await openDocumentDialog();
    fireEvent.change(dialog.getByLabelText('Loại phiếu'), { target: { value: 'transfer' } });
    fireEvent.change(dialog.getByLabelText('Kho'), { target: { value: uid(2) } });
    fireEvent.change(dialog.getByLabelText('Kho nhận'), { target: { value: uid(3) } });
    await pickStockedProduct(dialog, 'VT01 · Tinh chất');
    await waitFor(() =>
      expect((dialog.getByLabelText('Đơn vị') as HTMLSelectElement).value).toBe('ống'),
    );
    expect(await dialog.findByText('Tồn hiện có: 12 ống')).toBeTruthy();
    fireEvent.change(dialog.getByLabelText('Số lượng'), { target: { value: '13' } });
    expect(await dialog.findByText('Số lượng vượt tồn hiện có. Kho có thể từ chối.')).toBeTruthy();
    fireEvent.click(dialog.getByRole('button', { name: 'Ghi phiếu' }));
    await waitFor(() =>
      expect(
        calls.filter(({ path, method }) => path === '/inventory/documents' && method === 'POST'),
      ).toHaveLength(1),
    );
  });

  it('shows the stock load error and retries on demand', async () => {
    let fail = true;
    const calls = setupPage({
      balances: (query) => {
        if (query.productId) return json({ items: [], nextCursor: null });
        return fail
          ? problem(500, 'INTERNAL_ERROR')
          : json({ items: [balanceRow(product, uid(2), null, '12.000')], nextCursor: null });
      },
    });
    renderScreen(<Page />);
    const dialog = await openDocumentDialog();
    fireEvent.change(dialog.getByLabelText('Loại phiếu'), { target: { value: 'transfer' } });
    fireEvent.change(dialog.getByLabelText('Kho'), { target: { value: uid(2) } });
    fireEvent.click(dialog.getByRole('combobox', { name: 'Sản phẩm' }));
    expect(await dialog.findByText('Không tải được danh sách sản phẩm.')).toBeTruthy();
    expect(dialog.getByRole('alert')).toBeTruthy();
    fail = false;
    fireEvent.click(dialog.getByRole('button', { name: 'Thử lại' }));
    expect(await dialog.findByRole('option', { name: /VT01 · Tinh chất/ })).toBeTruthy();
    expect(
      calls.filter((call) => call.path === '/inventory/balances').length,
    ).toBeGreaterThanOrEqual(2);
  });

  it('keeps the full catalog for receipts without stock option queries', async () => {
    const calls = setupPage({ products: [product, product3] });
    renderScreen(<Page />);
    const dialog = await openDocumentDialog();
    fireEvent.change(dialog.getByLabelText('Kho'), { target: { value: uid(2) } });
    fireEvent.click(dialog.getByRole('combobox', { name: 'Sản phẩm' }));
    expect(await dialog.findByRole('option', { name: /VT01 · Tinh chất/ })).toBeTruthy();
    expect(dialog.getByRole('option', { name: /VT03 · Hết tồn/ })).toBeTruthy();
    // The stock page behind the dialog makes its own unfiltered list request; option rows the
    // dialog would fetch carry the chosen warehouse, a product id or a search query.
    expect(
      calls.filter((call) => {
        if (call.path !== '/inventory/balances') return false;
        const query = Object.fromEntries(new URLSearchParams(call.search));
        return query.warehouseId === uid(2) || !!query.productId || !!query.q;
      }),
    ).toHaveLength(0);
  });

  it('keeps the full catalog for stocktakes without stock option queries', async () => {
    const calls = setupPage({ products: [product, product3] });
    renderScreen(<Page />);
    const dialog = await openDocumentDialog();
    fireEvent.change(dialog.getByLabelText('Loại phiếu'), { target: { value: 'stocktake' } });
    fireEvent.change(dialog.getByLabelText('Kho'), { target: { value: uid(2) } });
    fireEvent.click(dialog.getByRole('combobox', { name: 'Sản phẩm' }));
    expect(await dialog.findByRole('option', { name: /VT01 · Tinh chất/ })).toBeTruthy();
    expect(dialog.getByRole('option', { name: /VT03 · Hết tồn/ })).toBeTruthy();
    expect(
      calls.filter((call) => {
        if (call.path !== '/inventory/balances') return false;
        const query = Object.fromEntries(new URLSearchParams(call.search));
        return query.warehouseId === uid(2) || !!query.productId || !!query.q;
      }),
    ).toHaveLength(0);
  });

  it('uses in-stock choices for disposal documents', async () => {
    const calls = setupPage({
      balances: (query) =>
        json({
          items: query.warehouseId === uid(2) ? [balanceRow(product, uid(2), 'L1', '8.000')] : [],
          nextCursor: null,
        }),
    });
    renderScreen(<Page />);
    const dialog = await openDocumentDialog();
    fireEvent.change(dialog.getByLabelText('Loại phiếu'), { target: { value: 'disposal' } });
    fireEvent.change(dialog.getByLabelText('Kho'), { target: { value: uid(2) } });
    fireEvent.click(dialog.getByRole('combobox', { name: 'Sản phẩm' }));
    const option = await dialog.findByRole('option', { name: /VT01 · Tinh chất/ });
    expect(option.textContent).toContain('Còn 8 ống');
    fireEvent.click(option);
    await waitFor(() =>
      expect((dialog.getByLabelText('Đơn vị') as HTMLSelectElement).value).toBe('ống'),
    );
    fireEvent.change(dialog.getByLabelText('Số lượng'), { target: { value: '2' } });
    fireEvent.click(dialog.getByRole('button', { name: 'Ghi phiếu' }));
    await waitFor(() =>
      expect(
        calls.filter(({ path, method }) => path === '/inventory/documents' && method === 'POST'),
      ).toHaveLength(1),
    );
    expect(
      calls.find(({ path, method }) => path === '/inventory/documents' && method === 'POST')!.body,
    ).toMatchObject({
      kind: 'disposal',
      lines: [{ productId: product.id, enteredUnit: 'ống', enteredQuantity: '2' }],
    });
  });

  it('lays out product, unit and quantity in one grid row and stocktake beside its count', async () => {
    setupPage();
    renderScreen(<Page />);
    const dialog = await openDocumentDialog();
    fireEvent.change(dialog.getByLabelText('Kho'), { target: { value: uid(2) } });
    const productCombo = dialog.getByRole('combobox', { name: 'Sản phẩm' });
    const unit = dialog.getByLabelText('Đơn vị');
    const quantity = dialog.getByLabelText('Số lượng');
    const grid = productCombo.closest('div.grid');
    expect(grid).not.toBeNull();
    expect(grid!.className).toContain('sm:grid-cols-[minmax(0,1fr)_9rem_8rem]');
    expect(grid!.contains(unit)).toBe(true);
    expect(grid!.contains(quantity)).toBe(true);
    cleanup();

    setupPage();
    renderScreen(<Page />);
    const stocktakeDialog = await openDocumentDialog();
    fireEvent.change(stocktakeDialog.getByLabelText('Loại phiếu'), {
      target: { value: 'stocktake' },
    });
    fireEvent.change(stocktakeDialog.getByLabelText('Kho'), { target: { value: uid(2) } });
    const stockCombo = stocktakeDialog.getByRole('combobox', { name: 'Sản phẩm' });
    const counted = stocktakeDialog.getByLabelText(/Số đếm/);
    const stockGrid = stockCombo.closest('div.grid');
    expect(stockGrid).not.toBeNull();
    expect(stockGrid!.className).toContain('sm:grid-cols-[minmax(0,1fr)_10rem]');
    expect(stockGrid!.contains(counted)).toBe(true);
    expect(stocktakeDialog.queryByLabelText('Đơn vị')).toBeNull();
  });

  it('fetches stock once for two lines with the same product', async () => {
    const calls = setupPage({
      balances: (query) =>
        json({
          items: query.warehouseId === uid(2) ? [balanceRow(product, uid(2), null, '12.000')] : [],
          nextCursor: null,
        }),
    });
    renderScreen(<Page />);
    const dialog = await openDocumentDialog();
    fireEvent.change(dialog.getByLabelText('Loại phiếu'), { target: { value: 'transfer' } });
    fireEvent.change(dialog.getByLabelText('Kho'), { target: { value: uid(2) } });
    await pickStockedProduct(dialog, 'VT01 · Tinh chất');
    await waitFor(() =>
      expect((dialog.getByLabelText('Đơn vị') as HTMLSelectElement).value).toBe('ống'),
    );
    fireEvent.click(dialog.getByRole('button', { name: '+ Thêm dòng' }));
    await pickStockedProduct(dialog, 'VT01 · Tinh chất', 1);
    await waitFor(() =>
      expect(
        calls.filter((call) => {
          if (call.path !== '/inventory/balances') return false;
          const query = Object.fromEntries(new URLSearchParams(call.search));
          return query.warehouseId === uid(2) && query.productId === product.id;
        }),
      ).toHaveLength(1),
    );
  });
});
