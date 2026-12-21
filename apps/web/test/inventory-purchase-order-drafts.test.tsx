// @vitest-environment jsdom
import { QueryClient } from '@tanstack/react-query';
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState, type ComponentProps, type ComponentType } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PurchaseOrderFormDialog } from '../components/inventory/purchase-order-form-dialog';
import type { components, operations } from '../lib/api/schema';
import { useAuthSession } from '../lib/auth/auth-provider';
import type { Me } from '../lib/auth/use-me';
import type { PurchaseOrderDraft } from '../lib/inventory/purchase-order-form';
import { buildPurchasePrefill } from '../lib/inventory/purchase-prefill';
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

type Order = operations['getPurchaseOrder']['responses'][200]['content']['application/json'];
const at = '2026-12-01T01:00:00Z';
const product: components['schemas']['ProductDto'] = {
  id: uid(10),
  code: 'TC-01',
  name: 'Tinh chất',
  imageUrl: null,
  hasImage: false,
  category: null,
  kind: 'retail',
  baseUnit: 'ml',
  units: [{ id: uid(11), name: 'Chai', factor: '12.500000' }],
  status: 'active',
  archivedAt: null,
  version: 1,
  createdAt: at,
  updatedAt: at,
};
const replacement = { ...product, id: uid(12), code: 'TC-02', name: 'Tinh chất mới' };
const supplier: components['schemas']['SupplierDto'] = {
  id: uid(20),
  name: 'Vật tư An Tâm',
  contactName: 'Liên hệ bí mật',
  phoneE164: '+84901234567',
  email: 'secret@example.test',
  note: null,
  status: 'active',
  archivedAt: null,
  version: 1,
  createdAt: at,
  updatedAt: at,
};
const warehouse: components['schemas']['WarehouseDto'] = {
  id: uid(30),
  name: 'Kho Q1',
  branchId: uid(2),
  isDefault: true,
  status: 'active',
  archivedAt: null,
  version: 1,
  createdAt: at,
  updatedAt: at,
};
const draft: Order = {
  id: uid(40),
  tenantId: uid(9),
  code: 'DH-261201-AAAA',
  supplierId: supplier.id,
  warehouseId: warehouse.id,
  status: 'draft',
  note: 'Giao sáng',
  version: 3,
  lineCount: 1,
  createdBy: ownerMe.user.id,
  approvedBy: null,
  approvedAt: null,
  cancelledBy: null,
  cancelledAt: null,
  cancelReason: null,
  closedShort: false,
  closeReason: null,
  completedAt: null,
  createdAt: at,
  updatedAt: at,
  lines: [
    {
      id: uid(41),
      lineNo: 1,
      productId: product.id,
      orderedUnit: 'Chai',
      orderedUnitFactor: '12.500000',
      orderedEnteredQuantity: '2.500',
      orderedQuantity: '31.250',
      receivedQuantity: '0.000',
    },
  ],
};
type Options = {
  write?: (call: Call) => Response | Promise<Response>;
  reload?: () => Response | Promise<Response>;
  catalogs?: (call: Call) => Response | undefined;
};
// Explicit inventory grants: the dialog never relies on an owner role name.
const ALL = { all: true, branchIds: [], assigned: false, own: false };
const inventoryOwner: Me = {
  ...ownerMe,
  // The harness owner holds only the owner role; restate its key as the Me enum literal.
  memberships: ownerMe.memberships.map((m) => ({
    ...m,
    role: { ...m.role, systemKey: 'owner' as const },
  })),
  permissions: { ...ownerMe.permissions, 'inventory.view': ALL, 'inventory.manage': ALL },
};
function setup(options: Options = {}) {
  return mockApi((call) => {
    if (call.path === '/me') return json(inventoryOwner);
    const create = call.method === 'POST' && call.path === '/inventory/purchase-orders';
    const update =
      call.method === 'PATCH' && call.path === `/inventory/purchase-orders/${draft.id}`;
    if (create || update) return options.write?.(call) ?? json(draft, create ? 201 : 200);
    if (call.method !== 'GET') return problem(404, 'NOT_FOUND');
    if (call.path === `/inventory/purchase-orders/${draft.id}`)
      return options.reload?.() ?? json(draft);
    const catalog = options.catalogs?.(call);
    if (catalog) return catalog;
    if (call.path === '/inventory/suppliers') return json({ items: [supplier], nextCursor: null });
    if (call.path === '/inventory/warehouses')
      return json({ items: [warehouse], nextCursor: null });
    if (call.path === '/inventory/products')
      return json({ items: [product, replacement], nextCursor: null });
    return problem(404, 'NOT_FOUND');
  });
}
function Host({
  order,
  supplierId,
  warehouseId,
}: {
  order?: Order;
  supplierId?: string;
  warehouseId?: string;
}) {
  const [open, setOpen] = useState(true);
  return (
    <PurchaseOrderFormDialog
      open={open}
      onOpenChange={setOpen}
      order={order}
      supplierId={supplierId}
      warehouseId={warehouseId}
    />
  );
}
const writes = (calls: Call[]) => calls.filter((call) => call.method !== 'GET');
const noteInput = () => screen.getByRole('textbox', { name: 'Ghi chú' }) as HTMLInputElement;
const quantityInput = () =>
  screen.getByRole('textbox', { name: 'Số lượng đặt' }) as HTMLInputElement;
async function fillCreate() {
  const user = userEvent.setup();
  await screen.findByRole('option', { name: supplier.name });
  await user.selectOptions(screen.getByRole('combobox', { name: 'Nhà cung cấp' }), supplier.id);
  await user.selectOptions(screen.getByRole('combobox', { name: 'Kho nhận' }), warehouse.id);
  await user.selectOptions(screen.getByRole('combobox', { name: 'Sản phẩm' }), product.id);
  await user.selectOptions(screen.getByRole('combobox', { name: 'Đơn vị đặt' }), 'Chai');
  await user.type(quantityInput(), '2,5');
  return user;
}

beforeEach(polyfillDialog);
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('standalone purchase-order draft dialog', () => {
  it('creates through one explicit POST, previews exact base units, and closes after success', async () => {
    const calls = setup();
    renderScreen(<Host />);
    const user = await fillCreate();
    expect(screen.getByRole('dialog', { name: 'Tạo nháp đơn đặt hàng' })).toBeTruthy();
    expect(screen.getByText('Quy đổi: 31,25 ml')).toBeTruthy();
    expect(writes(calls)).toHaveLength(0);
    expect(screen.queryByText(/Liên hệ bí mật|84901234567|secret@example/)).toBeNull();
    await user.type(noteInput(), 'Giao chiều');
    await user.click(screen.getByRole('button', { name: 'Tạo nháp' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(writes(calls)).toHaveLength(1);
    expect(writes(calls)[0]).toMatchObject({
      method: 'POST',
      path: '/inventory/purchase-orders',
      body: {
        supplierId: supplier.id,
        warehouseId: warehouse.id,
        note: 'Giao chiều',
        lines: [{ productId: product.id, enteredUnit: 'Chai', enteredQuantity: '2.5' }],
      },
    });
  });

  it('guards repeated submit and keeps entered values locked while pending', async () => {
    let release!: (response: Response) => void;
    const calls = setup({
      write: () =>
        new Promise<Response>((resolve) => {
          release = resolve;
        }),
    });
    renderScreen(<Host />);
    const user = await fillCreate();
    const button = screen.getByRole('button', { name: 'Tạo nháp' });
    await user.dblClick(button);
    fireEvent.submit(quantityInput().closest('form')!);
    await waitFor(() => expect(writes(calls)).toHaveLength(1));
    expect(quantityInput().disabled).toBe(true);
    expect(button.getAttribute('aria-disabled')).toBe('true');
    await user.click(screen.getByRole('button', { name: 'Đóng' }));
    expect(screen.getByRole('dialog')).toBeTruthy();
    const cancel = new Event('cancel', { cancelable: true });
    screen.getByRole('dialog').dispatchEvent(cancel);
    expect(cancel.defaultPrevented).toBe(true);
    release(json(draft, 201));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it.each(['network', 'server', 'invalidResponse'] as const)(
    'preserves values after uncertain %s create failure without replay',
    async (failure) => {
      const calls = setup({
        write: () => {
          if (failure === 'network') throw new TypeError('Failed to fetch');
          return failure === 'server'
            ? problem(503, 'SERVICE_UNAVAILABLE')
            : new Response('<html>proxy</html>', { status: 201 });
        },
      });
      const client = new QueryClient({
        defaultOptions: { queries: { retry: false }, mutations: { retry: 3 } },
      });
      renderScreen(<Host />, client);
      const user = await fillCreate();
      await user.type(noteInput(), 'Giữ ghi chú');
      await user.click(screen.getByRole('button', { name: 'Tạo nháp' }));
      await screen.findByText(/Chưa xác định được đơn đã được tạo/);
      expect(quantityInput().value).toBe('2,5');
      expect(noteInput().value).toBe('Giữ ghi chú');
      fireEvent.submit(quantityInput().closest('form')!);
      fireEvent(window, new Event('online'));
      fireEvent(window, new Event('focus'));
      await act(async () => {
        await Promise.resolve();
      });
      expect(writes(calls)).toHaveLength(1);
      expect(screen.getByRole('button', { name: 'Tạo nháp' }).getAttribute('aria-disabled')).toBe(
        'true',
      );
    },
  );

  it('announces required fields, associates errors and focuses the first invalid control', async () => {
    const calls = setup();
    renderScreen(<Host />);
    await screen.findByRole('option', { name: supplier.name });
    await userEvent.click(screen.getByRole('button', { name: 'Tạo nháp' }));
    const field = screen.getByRole('combobox', { name: 'Nhà cung cấp' });
    expect(field.getAttribute('aria-invalid')).toBe('true');
    expect(document.activeElement).toBe(field);
    const message = document.getElementById(field.getAttribute('aria-describedby')!);
    expect(message?.textContent).toBe('Chọn nhà cung cấp đang hoạt động.');
    expect(message?.getAttribute('role')).toBe('alert');
    expect(writes(calls)).toHaveLength(0);
  });

  it.each(['0', '0,0001', '1.000', '1 000'])(
    'retains invalid quantity %s and focuses its accessible error',
    async (value) => {
      const calls = setup();
      renderScreen(<Host />);
      const user = await fillCreate();
      await user.clear(quantityInput());
      await user.type(quantityInput(), value);
      await user.click(screen.getByRole('button', { name: 'Tạo nháp' }));
      expect(quantityInput().value).toBe(value);
      expect(quantityInput().getAttribute('aria-invalid')).toBe('true');
      expect(document.activeElement).toBe(quantityInput());
      expect(
        document.getElementById(quantityInput().getAttribute('aria-describedby')!)?.textContent,
      ).toContain('3 chữ số');
      expect(writes(calls)).toHaveLength(0);
    },
  );

  it('rejects duplicate products with a named row error and supports explicit removal', async () => {
    const calls = setup();
    renderScreen(<Host />);
    const user = await fillCreate();
    await user.click(screen.getByRole('button', { name: 'Thêm sản phẩm' }));
    const row = within(screen.getByRole('group', { name: 'Sản phẩm 2' }));
    expect(document.activeElement).toBe(row.getByRole('combobox', { name: 'Sản phẩm' }));
    await user.selectOptions(row.getByRole('combobox', { name: 'Sản phẩm' }), product.id);
    await user.type(row.getByRole('textbox', { name: 'Số lượng đặt' }), '1');
    await user.click(screen.getByRole('button', { name: 'Tạo nháp' }));
    expect(row.getByRole('alert').textContent).toContain('Mỗi sản phẩm');
    expect(document.activeElement).toBe(row.getByRole('combobox', { name: 'Sản phẩm' }));
    await user.click(row.getByRole('button', { name: 'Xóa sản phẩm 2' }));
    expect(screen.getAllByRole('group')).toHaveLength(1);
    expect(writes(calls)).toHaveLength(0);
  });

  it('loads all lookup pages, keeps archived prefills visible, and requires explicit active replacements', async () => {
    const oldSupplier = { ...supplier, id: uid(21), name: 'Nhà cung cấp cũ', status: 'archived' };
    const oldWarehouse = { ...warehouse, id: uid(31), name: 'Kho cũ', status: 'archived' };
    const calls = setup({
      catalogs: (call) => {
        const next = new URLSearchParams(call.search).has('cursor');
        if (call.path === '/inventory/suppliers')
          return json({ items: next ? [supplier] : [oldSupplier], nextCursor: next ? null : 's2' });
        if (call.path === '/inventory/warehouses')
          return json({
            items: next ? [warehouse] : [oldWarehouse],
            nextCursor: next ? null : 'w2',
          });
        if (call.path === '/inventory/products')
          return json({ items: next ? [product] : [], nextCursor: next ? null : 'p2' });
        return undefined;
      },
    });
    renderScreen(<Host supplierId={oldSupplier.id} warehouseId={oldWarehouse.id} />);
    await screen.findByRole('option', { name: supplier.name });
    const s = screen.getByRole('combobox', { name: 'Nhà cung cấp' }) as HTMLSelectElement;
    const w = screen.getByRole('combobox', { name: 'Kho nhận' }) as HTMLSelectElement;
    expect(s.value).toBe(oldSupplier.id);
    expect(w.value).toBe(oldWarehouse.id);
    expect(screen.getByRole('option', { name: 'Nhà cung cấp cũ (đã lưu trữ)' })).toBeTruthy();
    expect(screen.getByRole('option', { name: 'Kho cũ (đã lưu trữ)' })).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: 'Tạo nháp' }));
    expect(writes(calls)).toHaveLength(0);
    await fillCreate();
    await userEvent.click(screen.getByRole('button', { name: 'Tạo nháp' }));
    await waitFor(() => expect(writes(calls)).toHaveLength(1));
    for (const call of calls.filter(
      (c) => c.method === 'GET' && c.path.startsWith('/inventory/'),
    )) {
      expect(new URLSearchParams(call.search).get('limit')).toBe('50');
      expect(new URLSearchParams(call.search).get('status')).toBe('all');
    }
  });

  it('retries failed catalogs explicitly without a write or losing prefills', async () => {
    let fail = true;
    const calls = setup({
      catalogs: () => (fail ? problem(503, 'SERVICE_UNAVAILABLE') : undefined),
    });
    renderScreen(<Host supplierId={supplier.id} />);
    await screen.findByText('Chưa tải được lựa chọn cho đơn đặt hàng.');
    expect(writes(calls)).toHaveLength(0);
    fail = false;
    await userEvent.click(screen.getByRole('button', { name: 'Thử lại' }));
    await screen.findByRole('option', { name: supplier.name });
    expect(
      (screen.getByRole('combobox', { name: 'Nhà cung cấp' }) as HTMLSelectElement).value,
    ).toBe(supplier.id);
  });

  it('PATCHes changed note only, preserves saved quantities and omits immutable references', async () => {
    const calls = setup();
    renderScreen(<Host order={draft} />);
    await screen.findByRole('option', { name: /TC-01/ });
    expect(quantityInput().value).toBe('2,500');
    expect(screen.getByText('Quy đổi: 31,25 ml')).toBeTruthy();
    expect(
      (screen.getByRole('combobox', { name: 'Nhà cung cấp' }) as HTMLSelectElement).disabled,
    ).toBe(true);
    expect((screen.getByRole('combobox', { name: 'Kho nhận' }) as HTMLSelectElement).disabled).toBe(
      true,
    );
    await userEvent.clear(noteInput());
    await userEvent.click(screen.getByRole('button', { name: 'Lưu nháp' }));
    await waitFor(() => expect(writes(calls)).toHaveLength(1));
    expect(writes(calls)[0]).toMatchObject({
      method: 'PATCH',
      path: `/inventory/purchase-orders/${draft.id}`,
      body: { expectedVersion: 3, note: null },
    });
  });

  it('PATCHes entered quantities and unit names, never converted base quantities or factors', async () => {
    const calls = setup();
    renderScreen(<Host order={draft} />);
    await screen.findByRole('option', { name: /TC-01/ });
    await userEvent.clear(quantityInput());
    await userEvent.type(quantityInput(), '3,5');
    await userEvent.click(screen.getByRole('button', { name: 'Lưu nháp' }));
    await waitFor(() => expect(writes(calls)).toHaveLength(1));
    expect(writes(calls)[0]!.body).toEqual({
      expectedVersion: 3,
      lines: [{ productId: product.id, enteredUnit: 'Chai', enteredQuantity: '3.5' }],
    });
  });

  it('rejects a no-op update without sending PATCH', async () => {
    const calls = setup();
    renderScreen(<Host order={draft} />);
    await screen.findByRole('option', { name: /TC-01/ });
    await userEvent.click(screen.getByRole('button', { name: 'Lưu nháp' }));
    await screen.findByText('Chưa có thay đổi để lưu.');
    expect(writes(calls)).toHaveLength(0);
  });

  it('retains archived product snapshots and requires explicit replacement for a line update', async () => {
    const calls = setup({
      catalogs: (call) =>
        call.path === '/inventory/products'
          ? json({ items: [{ ...product, status: 'archived' }, replacement], nextCursor: null })
          : undefined,
    });
    renderScreen(<Host order={draft} />);
    await screen.findByRole('option', { name: 'TC-01 · Tinh chất (đã lưu trữ)' });
    expect(quantityInput().value).toBe('2,500');
    await userEvent.clear(quantityInput());
    await userEvent.type(quantityInput(), '3');
    await userEvent.click(screen.getByRole('button', { name: 'Lưu nháp' }));
    await screen.findByText('Sản phẩm đã lưu trữ. Hãy chọn sản phẩm thay thế.');
    expect(writes(calls)).toHaveLength(0);
    await userEvent.selectOptions(
      screen.getByRole('combobox', { name: 'Sản phẩm' }),
      replacement.id,
    );
    expect(quantityInput().value).toBe('3');
    await userEvent.click(screen.getByRole('button', { name: 'Lưu nháp' }));
    await waitFor(() => expect(writes(calls)).toHaveLength(1));
    expect(writes(calls)[0]!.body.lines).toEqual([
      { productId: replacement.id, enteredUnit: 'ml', enteredQuantity: '3' },
    ]);
  });

  it('shows archived supplier/warehouse identities without offering to PATCH them', async () => {
    const calls = setup({
      catalogs: (call) => {
        if (call.path === '/inventory/suppliers')
          return json({ items: [{ ...supplier, status: 'archived' }], nextCursor: null });
        if (call.path === '/inventory/warehouses')
          return json({ items: [{ ...warehouse, status: 'archived' }], nextCursor: null });
        return undefined;
      },
    });
    renderScreen(<Host order={draft} />);
    await screen.findByRole('option', { name: 'Vật tư An Tâm (đã lưu trữ)' });
    expect(screen.getByRole('option', { name: 'Kho Q1 (đã lưu trữ)' })).toBeTruthy();
    expect(screen.getByText(/Tạo nháp mới nếu cần thay nhà cung cấp hoặc kho/)).toBeTruthy();
    await userEvent.type(noteInput(), ' mới');
    await userEvent.click(screen.getByRole('button', { name: 'Lưu nháp' }));
    await waitFor(() => expect(writes(calls)).toHaveLength(1));
    expect(writes(calls)[0]!.body).toEqual({ expectedVersion: 3, note: 'Giao sáng mới' });
  });

  it('requires explicit unit reselection when the current factor changed, preserving entered quantity', async () => {
    const calls = setup({
      catalogs: (call) =>
        call.path === '/inventory/products'
          ? json({
              items: [{ ...product, units: [{ ...product.units[0]!, factor: '25.000000' }] }],
              nextCursor: null,
            })
          : undefined,
    });
    renderScreen(<Host order={draft} />);
    await screen.findByRole('option', { name: /TC-01/ });
    await userEvent.clear(quantityInput());
    await userEvent.type(quantityInput(), '3');
    await userEvent.click(screen.getByRole('button', { name: 'Lưu nháp' }));
    await screen.findByText('Quy đổi đã thay đổi. Hãy chọn lại đơn vị hiện tại.');
    expect(writes(calls)).toHaveLength(0);
    await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Đơn vị đặt' }), 'Chai');
    expect(quantityInput().value).toBe('3');
    expect(screen.getByText('Quy đổi: 75 ml')).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: 'Lưu nháp' }));
    await waitFor(() => expect(writes(calls)).toHaveLength(1));
  });

  it('retains edited values after conflict and replaces them only on explicit reload', async () => {
    const latest = {
      ...draft,
      note: 'Bản mới từ máy khác',
      version: 4,
      lines: [{ ...draft.lines[0]!, orderedEnteredQuantity: '4.000', orderedQuantity: '50.000' }],
    };
    const calls = setup({
      write: () => problem(409, 'VERSION_CONFLICT'),
      reload: () => json(latest),
    });
    renderScreen(<Host order={draft} />);
    await screen.findByRole('option', { name: /TC-01/ });
    await userEvent.clear(quantityInput());
    await userEvent.type(quantityInput(), '9');
    await userEvent.type(noteInput(), ' của tôi');
    await userEvent.click(screen.getByRole('button', { name: 'Lưu nháp' }));
    await screen.findByRole('button', { name: 'Tải lại bản mới' });
    expect(quantityInput().value).toBe('9');
    expect(noteInput().value).toBe('Giao sáng của tôi');
    expect(
      calls.filter((c) => c.method === 'GET' && c.path.includes('/purchase-orders/')),
    ).toHaveLength(0);
    fireEvent.submit(quantityInput().closest('form')!);
    expect(writes(calls)).toHaveLength(1);
    await userEvent.click(screen.getByRole('button', { name: 'Tải lại bản mới' }));
    await waitFor(() => expect(noteInput().value).toBe(latest.note));
    expect(quantityInput().value).toBe('4,000');
    await userEvent.type(noteInput(), '!');
    await userEvent.click(screen.getByRole('button', { name: 'Lưu nháp' }));
    await waitFor(() => expect(writes(calls)).toHaveLength(2));
    expect(writes(calls)[1]!.body).toEqual({ expectedVersion: 4, note: `${latest.note}!` });
  });

  it('keeps values when explicit reload fails, and becomes read-only if reload returns approved', async () => {
    let fail = true;
    const calls = setup({
      write: () => problem(409, 'PURCHASE_ORDER_NOT_EDITABLE'),
      reload: () =>
        fail
          ? problem(503, 'SERVICE_UNAVAILABLE')
          : json({ ...draft, status: 'approved', version: 4 }),
    });
    renderScreen(<Host order={draft} />);
    await screen.findByRole('option', { name: /TC-01/ });
    await userEvent.type(noteInput(), ' mới');
    await userEvent.click(screen.getByRole('button', { name: 'Lưu nháp' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Tải lại bản mới' }));
    await screen.findByText('Chưa tải lại được đơn. Nội dung bạn nhập vẫn được giữ.');
    expect(noteInput().value).toBe('Giao sáng mới');
    fail = false;
    await userEvent.click(screen.getByRole('button', { name: 'Tải lại bản mới' }));
    await screen.findByText('Chỉ đơn nháp mới được chỉnh sửa.');
    expect(noteInput().disabled).toBe(true);
    expect(writes(calls)).toHaveLength(1);
  });

  it.each(['approved', 'partially_received', 'completed', 'cancelled'] as const)(
    'renders %s as noneditable',
    async (status) => {
      const calls = setup();
      renderScreen(<Host order={{ ...draft, status }} />);
      await screen.findByText('Chỉ đơn nháp mới được chỉnh sửa.');
      expect(noteInput().disabled).toBe(true);
      fireEvent.submit(noteInput().closest('form')!);
      expect(writes(calls)).toHaveLength(0);
    },
  );

  it.each([400, 403, 404])(
    'retains the input on server %i and lets validation guide an explicit resubmit',
    async (status) => {
      let reject = true;
      const calls = setup({
        write: () =>
          reject
            ? problem(
                status,
                status === 403 ? 'PERMISSION_DENIED' : status === 404 ? 'NOT_FOUND' : 'BAD_REQUEST',
              )
            : json(draft, 201),
      });
      renderScreen(<Host />);
      const user = await fillCreate();
      await user.type(noteInput(), 'Giữ lại');
      await user.click(screen.getByRole('button', { name: 'Tạo nháp' }));
      const alert = await screen.findByRole('alert');
      expect(alert.textContent).toBeTruthy();
      expect(document.activeElement).toBe(alert);
      expect(noteInput().value).toBe('Giữ lại');
      expect(quantityInput().value).toBe('2,5');
      reject = false;
      await user.click(screen.getByRole('button', { name: 'Tạo nháp' }));
      await waitFor(() => expect(writes(calls)).toHaveLength(2));
    },
  );

  it('requires an explicit supplier replacement when server validation reports archival', async () => {
    const nextSupplier = { ...supplier, id: uid(22), name: 'Nhà cung cấp mới' };
    const calls = setup({
      catalogs: (call) =>
        call.path === '/inventory/suppliers'
          ? json({ items: [supplier, nextSupplier], nextCursor: null })
          : undefined,
      write: () => problem(422, 'SUPPLIER_ARCHIVED'),
    });
    renderScreen(<Host />);
    const user = await fillCreate();
    await user.type(noteInput(), 'Giữ lại');
    await user.click(screen.getByRole('button', { name: 'Tạo nháp' }));
    await screen.findByRole('option', { name: 'Vật tư An Tâm (đã lưu trữ)' });
    expect(noteInput().value).toBe('Giữ lại');
    expect(quantityInput().value).toBe('2,5');
    await user.click(screen.getByRole('button', { name: 'Tạo nháp' }));
    expect(writes(calls)).toHaveLength(1);
    await user.selectOptions(
      screen.getByRole('combobox', { name: 'Nhà cung cấp' }),
      nextSupplier.id,
    );
    await user.click(screen.getByRole('button', { name: 'Tạo nháp' }));
    await waitFor(() => expect(writes(calls)).toHaveLength(2));
    expect(writes(calls)[1]!.body.supplierId).toBe(nextSupplier.id);
  });

  it('enforces the 100-line UI cap and restores focus when removing a line', async () => {
    const products = Array.from({ length: 100 }, (_, index) => ({
      ...product,
      id: `0190b2ca-0000-7000-8000-${String(index + 100).padStart(12, '0')}`,
    }));
    const order = {
      ...draft,
      lineCount: 100,
      lines: products.map((p, index) => ({
        ...draft.lines[0]!,
        id: `0190b2cb-0000-7000-8000-${String(index + 100).padStart(12, '0')}`,
        lineNo: index + 1,
        productId: p.id,
      })),
    };
    setup({
      catalogs: (call) =>
        call.path === '/inventory/products'
          ? json({
              items: new URLSearchParams(call.search).has('cursor')
                ? products.slice(50)
                : products.slice(0, 50),
              nextCursor: new URLSearchParams(call.search).has('cursor') ? null : 'products-2',
            })
          : undefined,
    });
    renderScreen(<Host order={order} />);
    await screen.findAllByRole('option', { name: /TC-01/ }, { timeout: 10_000 });
    const add = screen.getByRole('button', { name: 'Thêm sản phẩm' });
    expect(add.getAttribute('aria-disabled')).toBe('true');
    fireEvent.click(add);
    expect(screen.getAllByRole('group')).toHaveLength(100);
    await userEvent.click(screen.getByRole('button', { name: 'Xóa sản phẩm 100' }));
    expect(screen.getAllByRole('group')).toHaveLength(99);
    expect(add.getAttribute('aria-disabled')).toBe('false');
    expect(document.activeElement).toBe(
      within(screen.getByRole('group', { name: 'Sản phẩm 99' })).getByRole('combobox', {
        name: 'Sản phẩm',
      }),
    );
  });

  it('keeps edits on background catalog refresh and uses a mobile card layout', async () => {
    vi.stubGlobal('innerWidth', 390);
    setup();
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    renderScreen(<Host order={draft} />, client);
    await screen.findByRole('option', { name: /TC-01/ });
    await userEvent.type(noteInput(), ' của tôi');
    await client.invalidateQueries({ queryKey: ['inventory'] });
    expect(noteInput().value).toBe('Giao sáng của tôi');
    const dialog = screen.getByRole('dialog');
    expect(dialog.className).toContain('overflow-y-auto');
    expect(dialog.className).toContain('phone:w-full');
    expect(screen.getByRole('group', { name: 'Sản phẩm 1' }).className).toContain('min-w-0');
    expect(screen.queryByRole('table')).toBeNull();
    expect(quantityInput().getAttribute('inputmode')).toBe('decimal');
  });

  it('validates note boundaries in the screen without truncating the entered note', async () => {
    const calls = setup();
    renderScreen(<Host order={draft} />);
    await screen.findByRole('option', { name: /TC-01/ });
    fireEvent.change(noteInput(), { target: { value: '🌿'.repeat(1001) } });
    await userEvent.click(screen.getByRole('button', { name: 'Lưu nháp' }));
    expect(noteInput().getAttribute('aria-invalid')).toBe('true');
    expect(document.activeElement).toBe(noteInput());
    expect(noteInput().value).toBe('🌿'.repeat(1001));
    expect(writes(calls)).toHaveLength(0);
    fireEvent.change(noteInput(), { target: { value: '🌿'.repeat(1000) } });
    await userEvent.click(screen.getByRole('button', { name: 'Lưu nháp' }));
    await waitFor(() => expect(writes(calls)).toHaveLength(1));
    expect(writes(calls)[0]!.body.note).toBe('🌿'.repeat(1000));
  });

  it('does not overwrite user values on a same-order parent refetch', async () => {
    setup();
    function RefetchHost() {
      const [order, setOrder] = useState(draft);
      return (
        <>
          <button onClick={() => setOrder({ ...draft, note: 'Từ máy chủ', version: 4 })}>
            Làm mới dữ liệu
          </button>
          <PurchaseOrderFormDialog open onOpenChange={() => undefined} order={order} />
        </>
      );
    }
    renderScreen(<RefetchHost />);
    await screen.findByRole('option', { name: /TC-01/ });
    await userEvent.type(noteInput(), ' của tôi');
    fireEvent.click(screen.getByRole('button', { name: 'Làm mới dữ liệu', hidden: true }));
    expect(noteInput().value).toBe('Giao sáng của tôi');
  });

  it('preserves an unsaved order during context switch and ignores a late response for the previous order', async () => {
    let release!: (response: Response) => void;
    const other = { ...draft, id: uid(45), code: 'DH-261201-BBBB', note: 'Đơn B' };
    const calls = setup({
      write: () =>
        new Promise<Response>((resolve) => {
          release = resolve;
        }),
    });
    function ContextHost() {
      const [order, setOrder] = useState(draft);
      const [open, setOpen] = useState(true);
      return (
        <>
          <button onClick={() => setOrder(other)}>Chọn đơn B</button>
          <PurchaseOrderFormDialog open={open} onOpenChange={setOpen} order={order} />
        </>
      );
    }
    renderScreen(<ContextHost />);
    await screen.findByRole('option', { name: /TC-01/ });
    await userEvent.type(noteInput(), ' của tôi');
    await userEvent.click(screen.getByRole('button', { name: 'Lưu nháp' }));
    await waitFor(() => expect(writes(calls)).toHaveLength(1));
    fireEvent.click(screen.getByRole('button', { name: 'Chọn đơn B', hidden: true }));
    expect(noteInput().value).toBe('Giao sáng của tôi');
    await act(async () => {
      release(json({ ...draft, version: 4 }));
    });
    expect(screen.getByRole('dialog')).toBeTruthy();
    expect(screen.queryByText(/Đã lưu đơn/)).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Bỏ nội dung và mở đơn đã chọn' }));
    expect(noteInput().value).toBe('Đơn B');
    expect(document.activeElement).toBe(noteInput());
    expect(writes(calls)).toHaveLength(1);
  });

  it('clears form state on identity change and ignores a late create success', async () => {
    let release!: (response: Response) => void;
    function Switch() {
      const session = useAuthSession();
      return <button onClick={() => session.establish('other')}>Đổi phiên</button>;
    }
    const calls = setup({
      write: () =>
        new Promise<Response>((resolve) => {
          release = resolve;
        }),
    });
    renderScreen(
      <>
        <Switch />
        <Host />
      </>,
    );
    const user = await fillCreate();
    await user.type(noteInput(), 'Riêng tư');
    await user.click(screen.getByRole('button', { name: 'Tạo nháp' }));
    await waitFor(() => expect(writes(calls)).toHaveLength(1));
    fireEvent.click(screen.getByRole('button', { name: 'Đổi phiên', hidden: true }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await act(async () => {
      release(json(draft, 201));
    });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.queryByText(/Đã lưu đơn/)).toBeNull();
  });
  it('seeds an editable low-stock draft without selecting a supplier', async () => {
    // Planned optional prop of the real dialog; the adapter only widens the props type.
    type PrefillProps = ComponentProps<typeof PurchaseOrderFormDialog> & {
      prefill?: PurchaseOrderDraft;
    };
    const PrefillDialog: ComponentType<PrefillProps> = PurchaseOrderFormDialog;
    const suggestion = buildPurchasePrefill({
      warehouseId: warehouse.id,
      alerts: [
        {
          kind: 'low_stock',
          warehouseId: warehouse.id,
          productId: product.id,
          productCode: product.code,
          productName: product.name,
          baseUnit: 'ml',
          quantity: '12.500',
          minQuantity: '12.501',
        },
      ],
      products: [product, replacement],
    });
    expect(suggestion.lines).toEqual([
      { key: product.id, productId: product.id, unit: 'ml', factor: '1', quantity: '0,001' },
    ]);
    const prefill: PurchaseOrderDraft = {
      supplierId: '',
      warehouseId: warehouse.id,
      note: '',
      lines: suggestion.lines,
    };
    const calls = setup();
    renderScreen(
      <PrefillDialog
        open
        onOpenChange={() => undefined}
        warehouseId={warehouse.id}
        prefill={prefill}
      />,
    );
    await screen.findByRole('option', { name: supplier.name });
    expect(screen.getByRole('dialog', { name: 'Tạo nháp đơn đặt hàng' })).toBeTruthy();
    expect(
      (screen.getByRole('combobox', { name: 'Nhà cung cấp' }) as HTMLSelectElement).value,
    ).toBe('');
    expect((screen.getByRole('combobox', { name: 'Kho nhận' }) as HTMLSelectElement).value).toBe(
      warehouse.id,
    );
    expect((screen.getByRole('combobox', { name: 'Sản phẩm' }) as HTMLSelectElement).value).toBe(
      product.id,
    );
    const unit = screen.getByRole('combobox', { name: 'Đơn vị đặt' }) as HTMLSelectElement;
    expect(unit.value).toBe('ml');
    expect(unit.disabled).toBe(false);
    expect(quantityInput().value).toBe('0,001');
    expect(quantityInput().disabled).toBe(false);
    expect(screen.getByText('Quy đổi: 0,001 ml')).toBeTruthy();
    expect(screen.getAllByRole('group')).toHaveLength(1);
    expect(writes(calls)).toHaveLength(0);
    // The suggestion stays editable; only an explicit, valid save creates the order.
    const user = userEvent.setup();
    await user.clear(quantityInput());
    await user.type(quantityInput(), '2');
    await user.click(screen.getByRole('button', { name: 'Tạo nháp' }));
    const field = screen.getByRole('combobox', { name: 'Nhà cung cấp' });
    expect(field.getAttribute('aria-invalid')).toBe('true');
    expect(document.activeElement).toBe(field);
    expect(writes(calls)).toHaveLength(0);
    await user.selectOptions(field, supplier.id);
    await user.click(screen.getByRole('button', { name: 'Tạo nháp' }));
    await waitFor(() => expect(writes(calls)).toHaveLength(1));
    expect(writes(calls)[0]).toMatchObject({
      method: 'POST',
      path: '/inventory/purchase-orders',
      body: {
        supplierId: supplier.id,
        warehouseId: warehouse.id,
        lines: [{ productId: product.id, enteredUnit: 'ml', enteredQuantity: '2' }],
      },
    });
  });

  it('keeps an edited prefill when the parent passes a new suggestion or catalogs refetch', async () => {
    type PrefillProps = ComponentProps<typeof PurchaseOrderFormDialog> & {
      prefill?: PurchaseOrderDraft;
    };
    const PrefillDialog: ComponentType<PrefillProps> = PurchaseOrderFormDialog;
    const first: PurchaseOrderDraft = {
      supplierId: '',
      warehouseId: warehouse.id,
      note: '',
      lines: [{ key: product.id, productId: product.id, unit: 'ml', factor: '1', quantity: '3' }],
    };
    const later: PurchaseOrderDraft = {
      ...first,
      lines: [{ ...first.lines[0]!, quantity: '9' }],
    };
    const calls = setup();
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    function LateHost() {
      const [prefill, setPrefill] = useState(first);
      return (
        <>
          <button onClick={() => setPrefill(later)}>Dữ liệu đến muộn</button>
          <PrefillDialog
            open
            onOpenChange={() => undefined}
            warehouseId={warehouse.id}
            prefill={prefill}
          />
        </>
      );
    }
    renderScreen(<LateHost />, client);
    await screen.findByRole('option', { name: supplier.name });
    await waitFor(() => expect(quantityInput().value).toBe('3'));
    await userEvent.clear(quantityInput());
    await userEvent.type(quantityInput(), '4,5');
    fireEvent.click(screen.getByRole('button', { name: 'Dữ liệu đến muộn', hidden: true }));
    await client.invalidateQueries({ queryKey: ['inventory'] });
    await act(async () => {
      await Promise.resolve();
    });
    expect(quantityInput().value).toBe('4,5');
    expect(writes(calls)).toHaveLength(0);
  });
});
