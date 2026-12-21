// @vitest-environment jsdom
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Page from '../app/(main)/(app)/kho/san-pham/page';
import { LowStockBadge } from '../components/inventory/low-stock-badge';
import { ProductsTab } from '../components/inventory/products-tab';
import type { Me } from '../lib/auth/use-me';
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

vi.mock('next/navigation', () => ({ usePathname: () => '/kho/san-pham' }));

const ALL = { all: true, branchIds: [], own: false, assigned: false };
const owner: Me = {
  ...ownerMe,
  memberships: [{ branch: null, role: { ...ownerMe.memberships[0]!.role, systemKey: 'owner' } }],
  permissions: { 'inventory.view': ALL, 'inventory.manage': ALL },
};
const product: Product = {
  id: uid(40),
  code: 'VT01',
  name: 'Tinh chất',
  imageUrl: null,
  hasImage: false,
  category: 'Da',
  kind: 'consumable',
  baseUnit: 'ống',
  units: [{ id: uid(41), name: 'hộp', factor: '10' }],
  status: 'active',
  version: 7,
  archivedAt: null,
  createdAt: '2026-12-01T00:00:00Z',
  updatedAt: '2026-12-01T00:00:00Z',
};
const archived: Product = {
  ...product,
  id: uid(42),
  code: 'BL01',
  name: 'Kem dưỡng',
  kind: 'retail',
  status: 'archived',
  baseUnit: 'chai',
  units: [],
};
const retailProduct: Product = {
  ...product,
  id: uid(43),
  code: 'BL02',
  name: 'Kem bán',
  kind: 'retail',
  baseUnit: 'chai',
  units: [],
  salePriceVnd: 5000,
};
const page = (items: Product[] = [product, archived], nextCursor: string | null = null) =>
  json({ items, nextCursor });

function setup(
  options: {
    me?: Me;
    list?: (call: Call) => Response;
    write?: (call: Call) => Response | Promise<Response>;
    detail?: () => Response;
  } = {},
) {
  return mockApi((call) => {
    if (call.path === '/me') return json(options.me ?? owner);
    if (call.path === '/inventory/warehouses') return json({ items: [], nextCursor: null });
    if (call.path === '/inventory/products' && call.method === 'GET')
      return options.list?.(call) ?? page();
    if (call.path === `/inventory/products/${product.id}` && call.method === 'GET')
      return options.detail?.() ?? json(product);
    if (call.path.startsWith('/inventory/products') && call.method !== 'GET')
      return options.write?.(call) ?? json(product);
    return undefined;
  });
}
const writes = (calls: Call[]) => calls.filter((call) => call.method !== 'GET');
const lists = (calls: Call[]) =>
  calls.filter((call) => call.path === '/inventory/products' && call.method === 'GET');
const table = () => within(screen.getByRole('table', { name: 'Danh sách sản phẩm' }));
async function loaded() {
  await screen.findByRole('table', { name: 'Danh sách sản phẩm' });
}
async function openCreate(user: ReturnType<typeof userEvent.setup>) {
  await loaded();
  await user.click(screen.getAllByRole('button', { name: 'Thêm sản phẩm' })[0]!);
  const dialog = within(screen.getByRole('dialog', { name: 'Thêm sản phẩm' }));
  await user.type(dialog.getByLabelText('Mã sản phẩm'), 'VT02');
  await user.type(dialog.getByLabelText('Tên sản phẩm'), 'Bông');
  await user.type(dialog.getByLabelText('Đơn vị gốc'), 'miếng');
  return dialog;
}
async function openEdit(user: ReturnType<typeof userEvent.setup>) {
  await loaded();
  await user.click(table().getByRole('button', { name: 'Sửa Tinh chất' }));
  return within(screen.getByRole('dialog', { name: 'Sửa sản phẩm' }));
}

beforeEach(polyfillDialog);
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('inventory products', () => {
  it('renders the gated products route with header action, table caption, units and mobile cards', async () => {
    setup();
    renderScreen(<Page />);
    await loaded();
    expect(screen.getByRole('heading', { level: 1, name: 'Sản phẩm & kho' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Thêm sản phẩm' }).closest('main')).toBeTruthy();
    expect(table().getByText('1 hộp = 10 ống')).toBeTruthy();
    expect(table().getByText('Đang dùng')).toBeTruthy();
    expect(table().getByText('Đã lưu trữ')).toBeTruthy();
    expect(
      within(screen.getByRole('list', { name: 'Danh sách sản phẩm' })).getByRole('heading', {
        name: 'Tinh chất',
      }),
    ).toBeTruthy();
    expect(screen.queryByText('Sắp hết hàng')).toBeNull();
  });

  it('submits q/kind/status, limits pages to 50, and keeps filters with the next cursor', async () => {
    const user = userEvent.setup();
    const calls = setup({
      list: (call) =>
        new URLSearchParams(call.search).has('cursor') ? page([archived]) : page([product], 'c1'),
    });
    renderScreen(<ProductsTab me={owner} />);
    await loaded();
    expect(new URLSearchParams(lists(calls)[0]!.search).get('status')).toBe('active');
    await user.type(screen.getByRole('searchbox', { name: 'Tên hoặc mã' }), ' tinh ');
    await user.selectOptions(screen.getByRole('combobox', { name: 'Loại' }), 'consumable');
    await user.selectOptions(screen.getByRole('combobox', { name: 'Trạng thái' }), 'all');
    expect(lists(calls)).toHaveLength(1);
    await user.click(screen.getByRole('button', { name: 'Áp dụng' }));
    await waitFor(() => expect(lists(calls)).toHaveLength(2));
    await user.click(await screen.findByRole('button', { name: 'Xem thêm' }));
    await waitFor(() => expect(lists(calls)).toHaveLength(3));
    expect(Object.fromEntries(new URLSearchParams(lists(calls)[2]!.search))).toEqual({
      limit: '50',
      status: 'all',
      q: 'tinh',
      kind: 'consumable',
      cursor: 'c1',
    });
    expect(table().getByText('Tinh chất')).toBeTruthy();
    expect(table().getByText('Kem dưỡng')).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'Xóa bộ lọc' }));
    await waitFor(() => expect(screen.getByRole('searchbox').getAttribute('value')).toBe(''));
  });

  it.each(['view', 'branch', 'all'] as const)(
    'only exposes writes to manage-all, including custom roles (%s)',
    async (scope) => {
      const me: Me = {
        ...owner,
        isOwner: false,
        permissions:
          scope === 'view'
            ? { 'inventory.view': ALL }
            : {
                'inventory.manage': {
                  ...ALL,
                  all: scope === 'all',
                  branchIds: scope === 'branch' ? [uid(2)] : [],
                },
              },
      };
      const calls = setup({ me });
      renderScreen(<ProductsTab me={me} />);
      await loaded();
      for (const name of [
        'Thêm sản phẩm',
        'Sửa Tinh chất',
        'Lưu trữ Tinh chất',
        'Mở lại Kem dưỡng',
      ]) {
        expect(screen.queryAllByRole('button', { name }).length > 0).toBe(scope === 'all');
      }
      expect(writes(calls)).toHaveLength(0);
    },
  );

  it('creates with the complete unit set and suggests categories from loaded products', async () => {
    const user = userEvent.setup();
    const calls = setup();
    renderScreen(<ProductsTab me={owner} />);
    const dialog = await openCreate(user);
    expect(dialog.getByLabelText('Nhóm').getAttribute('list')).toBeTruthy();
    expect(
      (dialog.getByLabelText('Nhóm') as HTMLInputElement).list?.querySelector('option')?.value,
    ).toBe('Da');
    await user.type(dialog.getByLabelText('Nhóm'), 'Vật tư');
    await user.click(dialog.getByRole('button', { name: 'Thêm đơn vị' }));
    await user.type(dialog.getByLabelText('Tên đơn vị 1'), 'túi');
    await user.type(dialog.getByLabelText('Hệ số 1'), '50.000001');
    expect(dialog.getByText('1 túi = 50.000001 miếng')).toBeTruthy();
    await user.click(dialog.getByRole('button', { name: 'Lưu' }));
    await screen.findByText('Đã thêm sản phẩm.');
    expect(writes(calls)[0]).toMatchObject({
      method: 'POST',
      path: '/inventory/products',
      body: {
        code: 'VT02',
        name: 'Bông',
        category: 'Vật tư',
        kind: 'consumable',
        baseUnit: 'miếng',
        units: [{ name: 'túi', factor: '50.000001' }],
      },
    });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(lists(calls).length).toBeGreaterThan(1);
  });

  it('edits with expectedVersion and replaces removed conversion units with an empty set', async () => {
    const user = userEvent.setup();
    const calls = setup();
    renderScreen(<ProductsTab me={owner} />);
    const dialog = await openEdit(user);
    expect((dialog.getByLabelText('Mã sản phẩm') as HTMLInputElement).disabled).toBe(true);
    expect((dialog.getByLabelText('Loại') as HTMLSelectElement).disabled).toBe(true);
    await user.clear(dialog.getByLabelText('Tên sản phẩm'));
    await user.type(dialog.getByLabelText('Tên sản phẩm'), 'Tinh chất mới');
    await user.clear(dialog.getByLabelText('Nhóm'));
    await user.click(dialog.getByRole('button', { name: 'Xóa dòng quy đổi 1' }));
    await user.click(dialog.getByRole('button', { name: 'Lưu' }));
    await screen.findByText('Đã lưu sản phẩm.');
    expect(writes(calls)[0]).toMatchObject({
      method: 'PATCH',
      path: `/inventory/products/${product.id}`,
      body: {
        expectedVersion: 7,
        name: 'Tinh chất mới',
        category: null,
        baseUnit: 'ống',
        units: [],
      },
    });
    expect(writes(calls)[0]!.body).not.toHaveProperty('code');
    expect(writes(calls)[0]!.body).not.toHaveProperty('kind');
  });

  it('shows the sale price field only for retail products', async () => {
    const user = userEvent.setup();
    setup();
    renderScreen(<ProductsTab me={owner} />);
    const dialog = await openCreate(user);
    expect(dialog.queryByLabelText('Giá bán (VND)')).toBeNull();
    await user.selectOptions(dialog.getByLabelText('Loại'), 'retail');
    const input = dialog.getByLabelText('Giá bán (VND)');
    expect(input.getAttribute('inputmode')).toBe('numeric');
    expect(
      dialog.getByText('Để trống nếu chưa niêm yết. Chỉ sản phẩm bán lẻ có giá bán.'),
    ).toBeTruthy();
  });

  it('hides the sale price field when editing a consumable product', async () => {
    const user = userEvent.setup();
    setup();
    renderScreen(<ProductsTab me={owner} />);
    const dialog = await openEdit(user);
    expect(dialog.queryByLabelText('Giá bán (VND)')).toBeNull();
  });

  it('prefills the stored sale price when editing a retail product and clears it with null', async () => {
    const user = userEvent.setup();
    const calls = setup({ list: () => page([product, retailProduct]) });
    renderScreen(<ProductsTab me={owner} />);
    await loaded();
    await user.click(table().getByRole('button', { name: 'Sửa Kem bán' }));
    const dialog = within(screen.getByRole('dialog', { name: 'Sửa sản phẩm' }));
    const input = dialog.getByLabelText('Giá bán (VND)') as HTMLInputElement;
    expect(input.value).toBe('5000');
    await user.clear(input);
    await user.click(dialog.getByRole('button', { name: 'Lưu' }));
    await screen.findByText('Đã lưu sản phẩm.');
    expect(writes(calls)[0]).toMatchObject({
      method: 'PATCH',
      path: `/inventory/products/${retailProduct.id}`,
      body: { expectedVersion: 7, salePriceVnd: null },
    });
  });

  it('shows an inline alert and focuses an invalid sale price without saving', async () => {
    const user = userEvent.setup();
    const calls = setup();
    renderScreen(<ProductsTab me={owner} />);
    const dialog = await openCreate(user);
    await user.selectOptions(dialog.getByLabelText('Loại'), 'retail');
    await user.type(dialog.getByLabelText('Giá bán (VND)'), '12.5');
    await user.click(dialog.getByRole('button', { name: 'Lưu' }));
    expect((await dialog.findByRole('alert')).textContent).toBe(
      'Giá bán phải là số nguyên từ 0 đến 2.147.483.647.',
    );
    await waitFor(() =>
      expect(document.activeElement).toBe(dialog.getByLabelText('Giá bán (VND)')),
    );
    expect(writes(calls)).toHaveLength(0);
  });

  it('requires confirmation to archive and restores archived products', async () => {
    const user = userEvent.setup();
    const calls = setup();
    renderScreen(<ProductsTab me={owner} />);
    await loaded();
    await user.click(table().getByRole('button', { name: 'Lưu trữ Tinh chất' }));
    expect(writes(calls)).toHaveLength(0);
    const confirmation = within(screen.getByRole('dialog', { name: 'Lưu trữ sản phẩm?' }));
    await user.click(confirmation.getByRole('button', { name: 'Hủy' }));
    expect(writes(calls)).toHaveLength(0);
    await user.click(table().getByRole('button', { name: 'Lưu trữ Tinh chất' }));
    await user.click(screen.getByRole('button', { name: 'Xác nhận lưu trữ' }));
    await screen.findByText('Đã lưu trữ sản phẩm.');
    await user.click(table().getByRole('button', { name: 'Mở lại Kem dưỡng' }));
    await screen.findByText('Đã mở lại sản phẩm.');
    expect(writes(calls).map(({ method, path }) => ({ method, path }))).toEqual([
      { method: 'POST', path: `/inventory/products/${product.id}/archive` },
      { method: 'POST', path: `/inventory/products/${archived.id}/restore` },
    ]);
  });

  it('keeps the archive confirmation open with PURCHASE_ORDER_OPEN', async () => {
    const user = userEvent.setup();
    setup({ write: () => problem(409, 'PURCHASE_ORDER_OPEN') });
    renderScreen(<ProductsTab me={owner} />);
    await loaded();
    await user.click(table().getByRole('button', { name: 'Lưu trữ Tinh chất' }));
    await user.click(screen.getByRole('button', { name: 'Xác nhận lưu trữ' }));
    const dialog = within(screen.getByRole('dialog'));
    expect((await dialog.findByRole('alert')).textContent).toBe(
      'Còn đơn đặt hàng đang mở tham chiếu sản phẩm hoặc kho này.',
    );
  });

  it.each([
    [409, 'PRODUCT_CODE_TAKEN', 'Mã sản phẩm đã được sử dụng.', 'Mã sản phẩm'],
    [409, 'UNIT_NAME_DUPLICATE', 'Tên đơn vị quy đổi đã tồn tại.', 'Tên đơn vị 1'],
    [403, 'PERMISSION_DENIED', 'Bạn không có quyền thực hiện thao tác này.', null],
    [404, 'NOT_FOUND', 'Không tìm thấy dữ liệu.', null],
  ] as const)(
    'renders %s %s in Vietnamese without losing the draft',
    async (status, code, message, field) => {
      const user = userEvent.setup();
      setup({ write: () => problem(status, code) });
      renderScreen(<ProductsTab me={owner} />);
      const dialog = await openCreate(user);
      await user.click(dialog.getByRole('button', { name: 'Thêm đơn vị' }));
      await user.type(dialog.getByLabelText('Tên đơn vị 1'), 'túi');
      await user.type(dialog.getByLabelText('Hệ số 1'), '50');
      await user.click(dialog.getByRole('button', { name: 'Lưu' }));
      expect((await dialog.findByRole('alert')).textContent).toContain(message);
      expect((dialog.getByLabelText('Tên sản phẩm') as HTMLInputElement).value).toBe('Bông');
      if (field)
        await waitFor(() => expect(document.activeElement).toBe(dialog.getByLabelText(field)));
    },
  );

  it('preserves a conflicting draft until explicit reload and then uses the new version', async () => {
    const user = userEvent.setup();
    let conflict = true;
    const calls = setup({
      write: () => (conflict ? problem(409, 'VERSION_CONFLICT') : json(product)),
      detail: () => json({ ...product, name: 'Bản mới từ máy chủ', version: 8 }),
    });
    renderScreen(<ProductsTab me={owner} />);
    const dialog = await openEdit(user);
    await user.type(dialog.getByLabelText('Tên sản phẩm'), ' đang nhập');
    await user.click(dialog.getByRole('button', { name: 'Lưu' }));
    expect((await dialog.findByRole('alert')).textContent).toContain(
      'Dữ liệu vừa thay đổi ở nơi khác. Tải lại rồi thử lại.',
    );
    expect((dialog.getByLabelText('Tên sản phẩm') as HTMLInputElement).value).toBe(
      'Tinh chất đang nhập',
    );
    await user.type(dialog.getByLabelText('Tên sản phẩm'), ' tiếp');
    expect(dialog.getByRole('button', { name: 'Tải lại' })).toBeTruthy();
    expect(
      calls.filter(
        (call) => call.path === `/inventory/products/${product.id}` && call.method === 'GET',
      ),
    ).toHaveLength(0);
    await user.click(dialog.getByRole('button', { name: 'Tải lại' }));
    await waitFor(() =>
      expect((dialog.getByLabelText('Tên sản phẩm') as HTMLInputElement).value).toBe(
        'Bản mới từ máy chủ',
      ),
    );
    conflict = false;
    await user.click(dialog.getByRole('button', { name: 'Lưu' }));
    await screen.findByText('Đã lưu sản phẩm.');
    expect(writes(calls).map((call) => call.body.expectedVersion)).toEqual([7, 8]);
  });

  it('locks the base unit after BASE_UNIT_LOCKED while keeping other edits', async () => {
    const user = userEvent.setup();
    const calls = setup({ write: () => problem(409, 'BASE_UNIT_LOCKED') });
    renderScreen(<ProductsTab me={owner} />);
    const dialog = await openEdit(user);
    await user.type(dialog.getByLabelText('Tên sản phẩm'), ' mới');
    await user.clear(dialog.getByLabelText('Đơn vị gốc'));
    await user.type(dialog.getByLabelText('Đơn vị gốc'), 'ml');
    await user.click(dialog.getByRole('button', { name: 'Lưu' }));
    expect((await dialog.findByRole('alert')).textContent).toBe(
      'Sản phẩm đã có sổ kho, không đổi được đơn vị gốc.',
    );
    const base = dialog.getByLabelText('Đơn vị gốc') as HTMLInputElement;
    expect(base.disabled).toBe(true);
    expect(base.value).toBe('ống');
    expect((dialog.getByLabelText('Tên sản phẩm') as HTMLInputElement).value).toBe('Tinh chất mới');
    await user.click(dialog.getByRole('button', { name: 'Lưu' }));
    await waitFor(() => expect(writes(calls)).toHaveLength(2));
    expect(writes(calls)[1]!.body.baseUnit).toBe('ống');
  });

  it('focuses the first invalid input and does not send an invalid form', async () => {
    const user = userEvent.setup();
    const calls = setup();
    renderScreen(<ProductsTab me={owner} />);
    await loaded();
    await user.click(screen.getByRole('button', { name: 'Thêm sản phẩm' }));
    const dialog = within(screen.getByRole('dialog'));
    await user.click(dialog.getByRole('button', { name: 'Lưu' }));
    await waitFor(() => expect(document.activeElement).toBe(dialog.getByLabelText('Mã sản phẩm')));
    expect(dialog.getByText('Mã sản phẩm phải có từ 1 đến 40 ký tự.')).toBeTruthy();
    expect(writes(calls)).toHaveLength(0);
  });

  it.each([true, false])(
    'shows the empty state with create only for manage-all (%s)',
    async (manage) => {
      const me: Me = {
        ...owner,
        permissions: manage ? owner.permissions : { 'inventory.view': ALL },
      };
      setup({ list: () => page([]), me });
      renderScreen(<ProductsTab me={me} />);
      await screen.findByText('Chưa có sản phẩm');
      expect(screen.queryAllByRole('button', { name: 'Thêm sản phẩm' }).length > 0).toBe(manage);
    },
  );

  it('shows a distinct filtered empty state and clears back to the default list', async () => {
    const user = userEvent.setup();
    const calls = setup({
      list: (call) => (new URLSearchParams(call.search).get('q') ? page([]) : page()),
    });
    renderScreen(<ProductsTab me={owner} />);
    await loaded();
    await user.type(screen.getByRole('searchbox'), 'không có');
    await user.click(screen.getByRole('button', { name: 'Áp dụng' }));
    await screen.findByText('Không có kết quả phù hợp.');
    expect(screen.queryByText('Chưa có sản phẩm')).toBeNull();
    await user.click(screen.getAllByRole('button', { name: 'Xóa bộ lọc' }).at(-1)!);
    await loaded();
    expect((screen.getByRole('searchbox') as HTMLInputElement).value).toBe('');
    await waitFor(() =>
      expect(new URLSearchParams(lists(calls).at(-1)!.search).get('q')).toBeNull(),
    );
  });

  it('shows skeletons and disables create until products load', async () => {
    let finish: ((response: Response) => void) | undefined;
    mockApi((call) =>
      call.path === '/inventory/products'
        ? new Promise<Response>((resolve) => {
            finish = resolve;
          })
        : undefined,
    );
    renderScreen(<ProductsTab me={owner} />);
    expect(screen.getByRole('status', { name: 'Đang tải sản phẩm…' })).toBeTruthy();
    expect(
      (screen.getByRole('button', { name: 'Thêm sản phẩm' }) as HTMLButtonElement).disabled,
    ).toBe(true);
    await waitFor(() => expect(finish).toBeTypeOf('function'));
    finish!(page());
    await loaded();
  });

  it('keeps filters and retries after a list failure', async () => {
    const user = userEvent.setup();
    let fail = false;
    const calls = setup({ list: () => (fail ? problem(500, 'INTERNAL') : page()) });
    renderScreen(<ProductsTab me={owner} />);
    await loaded();
    fail = true;
    await user.type(screen.getByRole('searchbox'), 'Tinh');
    await user.click(screen.getByRole('button', { name: 'Áp dụng' }));
    await screen.findByText('Không tải được dữ liệu.');
    expect((screen.getByRole('searchbox') as HTMLInputElement).value).toBe('Tinh');
    fail = false;
    await user.click(screen.getByRole('button', { name: 'Thử lại' }));
    await loaded();
    expect(new URLSearchParams(lists(calls).at(-1)!.search).get('q')).toBe('Tinh');
  });

  it.each([
    [403, 'PERMISSION_DENIED', 'Bạn không có quyền thực hiện thao tác này.'],
    [404, 'NOT_FOUND', 'Không tìm thấy dữ liệu.'],
  ] as const)('renders a list %s in Vietnamese', async (status, code, message) => {
    setup({ list: () => problem(status, code) });
    renderScreen(<ProductsTab me={owner} />);
    expect(await screen.findByText(message)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Thử lại' })).toBeTruthy();
  });
});

describe('inventory product images', () => {
  const SLOT = 'https://storage.test/slot';
  const png = () => new File([new Uint8Array([1, 2, 3])], 'a.png', { type: 'image/png' });
  const imageCalls = (calls: Call[]) =>
    calls.filter((call) => call.path.includes('/image') || call.path === '/slot');

  function setupImage({
    conflict = false,
    storage,
    initial,
  }: {
    conflict?: boolean;
    storage?: () => Response;
    initial?: Partial<Product>;
  } = {}) {
    let current: Product = { ...product, ...initial };
    const calls = mockApi((call) => {
      if (call.path === '/me') return json(owner);
      if (call.path === '/inventory/warehouses') return json({ items: [], nextCursor: null });
      if (call.path === '/inventory/products' && call.method === 'GET') return page([current]);
      if (call.path === '/inventory/products/image-uploads')
        return json({
          url: SLOT,
          fields: { key: 'k' },
          uploadKey: 'up-1',
          expiresAt: '2026-12-20T00:00:00Z',
        });
      if (call.path === '/slot') return storage?.() ?? new Response(null, { status: 204 });
      if (call.path === `/inventory/products/${current.id}/image`) {
        if (conflict) return problem(409, 'VERSION_CONFLICT');
        current = {
          ...current,
          hasImage: true,
          imageUrl: 'https://cdn.test/p.png',
          version: current.version + 1,
        };
        return json(current);
      }
      if (call.path === `/inventory/products/${current.id}/image/remove`) {
        current = { ...current, hasImage: false, imageUrl: null, version: current.version + 1 };
        return json(current);
      }
      if (call.path === `/inventory/products/${current.id}` && call.method === 'PATCH') {
        current = {
          ...current,
          name: String(call.body.name ?? current.name),
          version: current.version + 1,
        };
        return json(current);
      }
      return undefined;
    });
    return calls;
  }

  it('shows lazy thumbnails on desktop and mobile only when an imageUrl exists', async () => {
    const withImage: Product = {
      ...product,
      id: uid(44),
      name: 'Tinh chất có ảnh',
      imageUrl: 'https://cdn.test/p.png',
      hasImage: true,
    };
    setup({ list: () => page([withImage]) });
    const view = renderScreen(<ProductsTab me={owner} />);
    await loaded();
    const images = view.container.querySelectorAll('img');
    expect(images).toHaveLength(2);
    for (const img of images) {
      expect(img.getAttribute('src')).toBe('https://cdn.test/p.png');
      expect(img.getAttribute('alt')).toBe('');
      expect(img.getAttribute('loading')).toBe('lazy');
      expect(img.getAttribute('width')).toBe('48');
      expect(img.getAttribute('height')).toBe('48');
    }
  });

  it('shows a fixed-size placeholder without an img when imageUrl is null', async () => {
    setup({ list: () => page([product]) });
    const view = renderScreen(<ProductsTab me={owner} />);
    await loaded();
    expect(view.container.querySelectorAll('img')).toHaveLength(0);
    expect(view.container.querySelectorAll('[aria-hidden="true"].h-12.w-12')).toHaveLength(2);
  });

  it('uploads, stores and associates with the expectedVersion, then saves with the new version', async () => {
    const user = userEvent.setup();
    const calls = setupImage();
    renderScreen(<ProductsTab me={owner} />);
    const dialog = await openEdit(user);
    fireEvent.change(dialog.getByLabelText('Tải ảnh lên'), { target: { files: [png()] } });
    await screen.findByText('Đã lưu ảnh sản phẩm');
    expect(imageCalls(calls).map((call) => call.path)).toEqual([
      '/inventory/products/image-uploads',
      '/slot',
      `/inventory/products/${product.id}/image`,
    ]);
    expect(imageCalls(calls)[0]!.body).toEqual({ contentType: 'image/png' });
    expect(imageCalls(calls)[2]!.body).toEqual({ uploadKey: 'up-1', expectedVersion: 7 });
    expect(await dialog.findByRole('img', { name: 'Tinh chất' })).toBeTruthy();
    await user.clear(dialog.getByLabelText('Tên sản phẩm'));
    await user.type(dialog.getByLabelText('Tên sản phẩm'), 'Tinh chất ảnh');
    await user.click(dialog.getByRole('button', { name: 'Lưu' }));
    await screen.findByText('Đã lưu sản phẩm.');
    expect(calls.find((call) => call.method === 'PATCH')!.body).toMatchObject({
      expectedVersion: 8,
      name: 'Tinh chất ảnh',
    });
  });

  it('removes the image after confirmation with the current version', async () => {
    const user = userEvent.setup();
    const calls = setupImage({ initial: { hasImage: true, imageUrl: 'https://cdn.test/a.png' } });
    renderScreen(<ProductsTab me={owner} />);
    const dialog = await openEdit(user);
    fireEvent.click(dialog.getByRole('button', { name: 'Gỡ ảnh' }));
    const confirm = await screen.findByRole('dialog', { name: 'Gỡ ảnh sản phẩm?' });
    fireEvent.click(within(confirm).getByRole('button', { name: 'Gỡ ảnh' }));
    await screen.findByText('Đã gỡ ảnh sản phẩm');
    expect(calls.find((call) => call.path.endsWith('/image/remove'))!.body).toEqual({
      expectedVersion: 7,
    });
  });

  it('create mode asks to save first and has no file input', async () => {
    const user = userEvent.setup();
    setupImage();
    renderScreen(<ProductsTab me={owner} />);
    const dialog = await openCreate(user);
    expect(dialog.getByText('Lưu sản phẩm trước, rồi chọn Sửa để thêm ảnh.')).toBeTruthy();
    expect(dialog.queryByLabelText('Tải ảnh lên')).toBeNull();
  });

  it('shows the version conflict with a reload action on associate 409', async () => {
    const user = userEvent.setup();
    setupImage({ conflict: true });
    renderScreen(<ProductsTab me={owner} />);
    const dialog = await openEdit(user);
    fireEvent.change(dialog.getByLabelText('Tải ảnh lên'), { target: { files: [png()] } });
    await waitFor(() =>
      expect(
        dialog.getAllByText('Dữ liệu vừa thay đổi ở nơi khác. Tải lại rồi thử lại.').length,
      ).toBeGreaterThan(0),
    );
    expect(dialog.getByRole('button', { name: 'Tải lại' })).toBeTruthy();
  });
});

describe('LowStockBadge', () => {
  it.each([undefined, false, true])('only renders an explicit true value (%s)', (lowStock) => {
    renderScreen(<LowStockBadge lowStock={lowStock} />);
    expect(screen.queryByText('Sắp hết hàng') !== null).toBe(lowStock === true);
    if (lowStock) expect(screen.getByText('Sắp hết hàng').className).toContain('bg-warning-soft');
  });
});
